# Prompt Engineering at Production Scale

The system ran four production prompt families: the research extractor, the email writer, the quality gate, and the reply handler. This doc covers how they were designed, versioned, and tested, and the one rewrite that mattered most.

## The voice fingerprint

Every prompt that produced prospect-facing text included the same XML voice block, pasted verbatim, so the "person" writing step 1, step 3, and a reply to an objection was recognizably the same human. The fingerprint specified:

- Peer-to-peer solo-founder tone, 5th-grade reading level, always "I" never "we"
- **40+ banned words** (leverage, synergy, delve, utilize, streamline...), zero em dashes, zero exclamation points
- Max 6 sentences. Lowercase 3-6 word subject lines.
- Interest-based CTAs only ("worth a look?"), never meeting-demands ("do you have 15 minutes Tuesday?")
- An exact sign-off format, and a specificity rule: every email must reference something that is only true of *this* prospect, sourced from the research brief

Centralizing voice in one shared block meant a tone change was one edit, not eight. The banned-word list and the em-dash ban came from studying what makes text read as AI-generated; the lowercase subjects from deliverability and open-rate testing.

## The writer prompt and the anti-hallucination contract

The step-1 writer evolved through three majorish versions. The ideas that carried the final one:

**A frozen signal-priority ladder.** The research brief contains tiered signals (company news > hiring activity > tech stack > website facts). The prompt walks the ladder and uses the highest tier present. Tier selection is deterministic; the model's creativity is spent on phrasing, not on choosing what to talk about.

**`NO_SIGNAL` is a contract, not a hint.** The research service emits the literal string `NO_SIGNAL` (never null, never empty) for any signal it couldn't verify. The writer prompt's hard rule: a `NO_SIGNAL` field may never be referenced or paraphrased. Fact or silence. One of the test fixtures is specifically an anti-hallucination counter-case: a brief that is almost all NO_SIGNAL, where the correct output uses only the website-fallback tier.

**Structural variation to avoid template fingerprinting.** At scale, even good copy becomes recognizable if every email has the same skeleton. The final writer randomized across 4 opener styles × 4 mechanism explanations × 5 CTA forms × 5 P.S. lines: 400 structural combinations, with a 60-100 word floor so variation never came at the cost of substance.

**Defense in depth.** The writer prompt ends with a self-check block (does this email violate any rule above? fix before output), and then a *separate* Haiku call grades the result PASS / FIX / REJECT against 15+ fields of the research brief. Two cheap layers caught what one expensive layer missed.

## The reply handler: 13 intents

Classification-plus-action in one structured call. The full intent set:

`INTERESTED · BOOKING · OBJECTION · QUESTION · CONFUSED · NOT_INTERESTED · DO_NOT_CONTACT · OUT_OF_OFFICE · REFERRAL · MANUAL_TAKEOVER · TIMING_OBJECTION · COMPETITOR_MENTION · MEETING_BOOKED_CONFIRMED`

Design decisions that held up:

- **Output is structured JSON with a `state_updates` object** the workflow writes straight to Postgres. The model doesn't "decide to update the database"; it emits a diff and deterministic code applies it.
- **TIMING_OBJECTION does real NLP.** "Reach back out in Q3" → compute months until Q3. "After summer" → 4 months. Vague deferral → 3-month default. The output sets `next_due_at_override`, so a timing objection pauses the sequence instead of killing the relationship.
- **Deterministic beats probabilistic wherever possible.** Booking confirmations are recognized by from-header domain before the LLM is ever consulted. Same for bounces and warmup traffic.
- **Unknowns fail safe.** The workflow validates the returned intent against a whitelist; anything else downgrades to CONFUSED and flips `manual_takeover = true`. A misclassification escalates to a human instead of generating a wrong automated reply.
- **Persona routing.** Eight intents got an automated reply in the founder's voice; OOO / DNC / booked / takeover got silence; bookings and takeovers additionally alerted a human.

The handler shipped with three fixture files (a 13-intent comprehensive set, 10 timing-NLP variations, a booking-confirmation case) and a shell test harness that replayed all of them against the live prompt. Prompt changes were regression-tested like code, because they are code.

## The "it sounds AI" rewrite

The most valuable prompt feedback came from outside the building: an uninvolved reader looked at a step-2 email and said it sounded like AI. That triggered a one-day rewrite of all eight prospect-facing prompts around a researched thesis about the actual audience (small-business owners, 40-60, blue-collar trades): casual reads as human, but this audience also *respects* formal, so the voice became "casual structure, formal courtesy":

- "Hi {FirstName}," greeting, capital I, contractions everywhere
- Exactly one conversational marker per email, not a pile of them
- Soft CTAs (which had been winning ~3x over hard CTAs in the data anyway)
- Never self-describe as an AI, a system, or an automation

The rewrite was then re-validated by the same outside reader, who this time judged it human. That loop (outside reader → research → rewrite → outside re-validation) is cheap and beats any internal review, because the author of a prompt is the person least able to hear its tells.

## Versioning lessons

- **Prompts and parsers version together.** The worst bug in the system's history (the triple-signature incident in [debugging-stories.md](debugging-stories.md)) came from editing a prompt's output format while a downstream regex still expected the old one.
- **Per-niche prompts beat one mega-prompt.** The research extractor uses a dedicated prompt per target niche, each with concrete true/false exemplars ("a CAD/CAM software vendor selling tools TO machine shops is FALSE"). The branching version of a single combined prompt ballooned context and measurably degraded extraction quality.
- **Exemplars move accuracy more than instructions.** The wrong-audience filter went from ~50% miss rate to production-grade primarily by adding ~50 negative exemplars across the niche prompts, not by sharpening the instructions.
- **Tell the model when to be unsure.** The enrichment-only fallback prompt explicitly says its confidence should usually land in 0.5-0.8 and that faking high confidence is failure. Honest uncertainty downstream is worth more than impressive-looking certainty.

# Nine Production Incidents

Every state-guard column and defensive parser in this system exists because something broke in production first. These are the nine incidents worth retelling, each with root cause and fix. Names and companies are anonymized; the bugs are verbatim.

---

## 1. The triple-signature bug

**Symptom:** Follow-up emails went out signed "Jayden / Jayden / Jayden", three times.

**Root cause:** The signature-stripping regex in the `parse-followup` node anchored on the literal separator `"Best,"` because the v3 writer prompt always emitted it. The v4 prompt rewrite dropped "Best," entirely. The regex silently stopped matching, so the LLM's own signature stayed in the body; the n8n node then appended a second signature, and the footer logic added a third.

**Fix:** Rewrote the parser to anchor on the sender name itself regardless of what precedes it, strip signatures exactly once, and handle both HTML and plain-text variants. The same root cause had also silently broken P.S.-line extraction.

**Lesson:** Any parser that depends on the *format* of LLM output is coupled to the prompt version. Change one, audit the other. Better: make the model emit structured fields so there's nothing to parse.

## 2. Calendly spam

**Symptom:** After the first meeting ever booked, the reply handler re-sent the calendar link on every single reply in the thread.

**Root cause:** The agent was stateless. Each reply was classified in isolation; "interested reply → send link" fired every time because nothing recorded that the link had already gone out.

**Fix:** This bug and its two siblings (the agent replying on top of a human's manual reply, and duplicate "ready to close" alerts) all got the same class of fix: state columns. `calendly_sent`, `manual_takeover`, `close_notified`, and a full `conversation_log`, enforced by IF nodes *before* the LLM, with prompt guards as a second layer.

**Lesson:** You cannot prompt your way out of missing state. The model behaves; the system around it has amnesia.

## 3. The broken first-hot-lead email

**Symptom:** The first genuinely interested prospect received a reply containing a literal `[CALENDAR_LINK]` placeholder and no line breaks.

**Root cause:** The send node referenced the parse node's output directly, bypassing the code node that substituted the placeholder and formatted the body. Worst possible timing: the one email that mattered most.

**Fix:** Re-wired the reference and manually recovered the prospect. The same session uncovered two siblings: nodes reading `$json` *after* a Postgres update node (which replaces the item with the DB result, wiping the email fields and producing empty replies), and SQL breaking on apostrophes in email bodies ("it's" → `syntax error near 's'`), fixed first with quote-escaping and properly with dollar-quoted strings (`$body$...$body$`).

**Lesson:** n8n's data flow makes it easy to read from the wrong point in the chain, and the failure is silent. Test the send path with a fixture contact before a real one is in it.

## 4. The HTML that never arrived

**Symptom:** `tech_stack` came back empty for every prospect, and big websites returned HTTP 413.

**Root cause:** Two separate bugs in the same payload chain. The n8n node calling the research service never sent the HTML field at all. And once it did, Express's default 256KB body limit threw `PayloadTooLargeError` on any non-trivial site.

**Fix:** Send the field (sliced to 80KB), raise the body limit to 10MB.

**Lesson:** When a downstream service degrades politely (the service treated missing HTML as a no-signal case), upstream omissions can run for days unnoticed. Loud asserts on "this field should basically always exist" beat graceful silence.

## 5. The day 77% of briefs were null

**Symptom:** 20 of 26 research briefs in one day came back NULL.

**Root cause:** Haiku started wrapping its JSON in conversational preamble ("Based on the results, here is the synthesis:") plus markdown fences. The extractor stripped fences but not prose, so `JSON.parse` failed on nearly every call.

**Fix:** Preamble-tolerant extraction: strip fences, then take the substring from the first `{` to the last `}`. Three lines, shipped same day. (The code is in [research-service/index.js](../research-service/index.js).)

**Lesson:** Preamble despite instructions will happen at scale, so plan for it. Parse defensively, then validate with a schema, and return partials with the raw payload attached so failures are debuggable.

## 6. The dashboard that flattered us

**Symptom:** The dashboard reply rate looked great, comfortably above industry benchmarks.

**Root cause:** The bounce handler's SQL set `replied = true` when marking bounces. Every bounce counted as a reply.

**Fix:** Separate `bounced` from `replied`. The corrected number was several times lower, and now trustworthy.

**Lesson:** The most dangerous bugs are the ones that tell you what you want to hear. Verify the write path of any metric you're making decisions on, and treat a number that's better than benchmark with suspicion, not celebration.

## 7. The empty conversation logs

**Symptom:** A morning audit found every sent email had an empty `conversation_log`. Zero auditability: no record of what we had actually said to anyone.

**Root cause:** The append was never wired into the send path (and a related SQL quoting issue meant some writes failed silently).

**Fix:** JSONB append on every send (`conversation_log || to_jsonb(...)`), dollar-quoted SQL, fixed at the source the same morning, together with a sibling discovery that briefs for blue-collar niches were returning all NO_SIGNAL (which became the trigger for rebuilding the research service around website extraction instead of news signals).

**Lesson:** Audit your data, not your logs. The system "worked" for days; the evidence trail just didn't exist.

## 8. Zod as the silent killer

**Symptom:** The new `niche_match` fields were computed correctly by the research service but arrived as `undefined` in n8n.

**Root cause:** Zod strips any field not declared in the schema. The service's response schema hadn't been updated, so validation quietly deleted the new fields on the way out.

**Fix:** Declare the fields.

**Lesson:** Schema-as-boundary is the right design, and it cuts both ways: the same strictness that blocks garbage also blocks features you forgot to declare. Schema changes are API changes; version them together.

## 9. A collection of small sharp edges

The ones that didn't merit a section but cost real hours:

- **Server timezone vs business timezone.** The n8n host ran Eastern; sends were scheduled in Phoenix time. "Hour 11" meant 8am local. All schedules had to be expressed in server time with a comment.
- **A trailing space in an IF node** turned a boolean comparison into a string comparison that was always false. n8n's UI happily hides it.
- **The reply handler initially had no DNC-status filter**, meaning an opted-out contact who replied again could have been re-emailed. Caught in review, fixed with a status guard in the candidate SQL.
- **A prospect opted out from a personal address** that didn't match the work address we'd emailed. Strict from-address matching missed it; flagged manually, and domain-level opt-out matching went on the roadmap.
- **A Google OAuth token expired silently**, which broke the Sheets mirror and with it the inbox-rotation fallback that still read from it. Migration-period hazard: the legacy path you "turned off" can still be load-bearing.

---

## The meta-lesson

The first eight collapse into three categories (the ninth is a grab bag of sharp edges):

1. **Missing state** (2, 3, 7): the system forgot something it had already done.
2. **Trusting unvalidated boundaries** (1, 4, 5, 8): LLM output, inter-service payloads, and schema layers all shift under you.
3. **Metrics without verified write paths** (6): instrumentation bugs are product bugs.

None of them were model failures. The models did what they were told; the engineering around them is where reliability lives. That's the whole case study in one sentence.

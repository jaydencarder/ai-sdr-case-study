# Architecture Deep Dive

How the system was actually wired: the pipeline stages, the Postgres schema that holds all state, and the n8n patterns that kept a 103-node workflow reliable in production.

## Contents

- [The five stages](#the-five-stages)
- [Postgres as the source of truth](#postgres-as-the-source-of-truth)
- [The send module: atomic caps and inbox rotation](#the-send-module)
- [The reply loop: 13 intents, fail-safe routing](#the-reply-loop)
- [The research service](#the-research-service)
- [The video system](#the-video-system)
- [Evolution: v1 monolith to modular v2](#evolution)
- [Observability](#observability)

---

## The five stages

**1. Prospect acquisition.** Apollo people-search pulls candidates by title and niche. Before anything costs money, cheap deterministic filters run: email format validation, domain checks, a mega-corp regex filter (no point cold-emailing a Fortune 500 from a 4-inbox setup), and dedup against both Postgres and the legacy Sheets mirror.

**2. Research.** Each surviving prospect goes to a self-hosted research microservice (see [research service](#the-research-service)) that scrapes the company website, detects the tech stack with ~40 regexes (zero tokens), and runs a single Claude Haiku call that classifies and extracts in one pass. Output: a Zod-validated JSON brief written back to the contact row as JSONB, including the verdict that gates everything downstream: `niche_match`.

**3. Write.** A Claude Sonnet agent gets the brief plus a voice-fingerprint prompt (see [prompt-engineering.md](prompt-engineering.md)) and writes the step-1 email. A second, cheaper Claude (Haiku) acts as a quality gate, returning PASS / FIX / REJECT before anything is allowed to send.

**4. Send.** All sending funnels through one shared sub-workflow with atomic daily counters and capacity-aware inbox rotation. Send windows are staggered weekday slots (e.g. 9:30 / 10:30 / 11:30) rather than one daily blast, so traffic looks human.

**5. Reply handling.** A 20-minute poll loop reads all 4 inboxes, dedupes processed messages, classifies each reply into one of 13 intents, executes that intent's SQL state transition, and either drafts a response, defers the sequence, halts it, or escalates to a human.

Follow-ups (4-touch sequence: day 0 / 3 / 8 / 15) are driven by a `next_due_at` timestamp in SQL, not n8n Wait nodes. An hourly scheduler selects due contacts within each inbox's remaining capacity. This matters: Wait nodes hold state inside n8n executions, which die on restart. Timestamps in Postgres survive anything.

## Postgres as the source of truth

Schema `sdrv2`, three core tables: `sdr_contacts`, `clients`, `daily_send_counter`. The interesting columns on a contact:

| Column | Why it exists |
|---|---|
| `status` | The state machine: NEW → RESEARCHED → SENT → REPLIED / BOUNCED / WRONG_AUDIENCE / DO_NOT_CONTACT / Meeting_Booked |
| `sequence_step` (0-4) | Position in the 4-touch sequence |
| `next_due_at` | When the next touch is due; nulled to halt a sequence |
| `research_brief` (JSONB) | The full structured brief, kept as evidence even for dropped prospects |
| `conversation_log` (JSONB) | Append-only: every turn appended via `conversation_log \|\| to_jsonb(...)` with turn number, their text, classified intent, our reply |
| `calendly_sent` | Guard so the calendar link is sent at most once per contact |
| `manual_takeover` | Flipped when a human steps in (or when classification is uncertain); the agent stops replying |
| `close_notified` | Guard so the "meeting booked" alert fires exactly once |
| `bounced`, `thread_id`, `sender_inbox_key`, `ab_variant` | Bounce state, Gmail threading, inbox attribution, A/B arm |

Every one of those guard columns exists because of a specific production bug (see [debugging-stories.md](debugging-stories.md)). The early system was stateless and the prompts were asked to behave; the fixed system is a state machine and the prompts just do their one job.

A second product line (a Google Maps based agent) ran in an isolated `mapsv2` schema with role-based permissions: its DB role literally could not write to `sdrv2.*`. Cheap tenant isolation, enforced by the database instead of by discipline.

**Ramp scheduling lived in data, not code.** Each client row carried a `daily_limit_schedule` JSONB (date → cap), so warming a new inbox pool up over a week (stepping the cap up every day or two) was a config update, not a deploy.

## The send module

One sub-workflow, invoked by every sender via n8n's Execute-Workflow with a sent/skipped return contract. Its core is the atomic counter:

```sql
WITH inbox_limit AS (
  SELECT COALESCE(
    (sender_inboxes -> $inbox_key ->> 'daily_limit')::int,
    default_daily_limit
  ) AS cap
  FROM sdrv2.clients WHERE id = $client_id
)
INSERT INTO sdrv2.daily_send_counter (client_id, inbox_key, day, sent_count)
VALUES ($client_id, $inbox_key, CURRENT_DATE, 1)
ON CONFLICT (client_id, inbox_key, day)
DO UPDATE SET sent_count = daily_send_counter.sent_count + 1
RETURNING sent_count, (SELECT cap FROM inbox_limit) AS cap;
```

If `sent_count > cap`, the send is skipped and the caller is told so. There is no window where two concurrent executions can both think they got the last slot, because the increment and the read are one statement.

Inbox rotation sits in front of it: a SQL pass computes `GREATEST(0, cap - sent_today)` per inbox, a JS node filters to inboxes with headroom and round-robins among them, with a graceful "all full, defer" path.

## The reply loop

Every 20 minutes, per inbox:

1. **Poll and dedupe.** Processed message IDs are kept in `workflowStaticData` with TTL garbage collection (8 days for replies, 14 for bounces). A skip list drops system senders before they cost a token: mailer-daemon, inbox-warmup tools, DMARC aggregate reports.
2. **Classify.** Claude Sonnet gets the inbound message plus the contact's `conversation_log` and outputs structured JSON: intent, a drafted reply if applicable, and `state_updates` for Postgres.
3. **Route.** A switch with one branch per intent:

| Intent | Action |
|---|---|
| INTERESTED | Reply (calendar link gated by `calendly_sent`), alert founder |
| BOOKING | Send link if not sent, mark pipeline stage |
| QUESTION / OBJECTION / CONFUSED | Reply with judgment, log turn |
| TIMING_OBJECTION | Parse the timeframe from natural language ("Q3" → months until Q3, "after summer" → 4 months, vague → 3-month default) and set `next_due_at_override`. The sequence sleeps instead of dying. |
| COMPETITOR_MENTION | Extract the competitor name for analytics; the reply never trashes the competitor |
| NOT_INTERESTED / DO_NOT_CONTACT | Suppress; DNC is permanent |
| OUT_OF_OFFICE | No reply, push `next_due_at` |
| REFERRAL | Capture the referred contact |
| MEETING_BOOKED_CONFIRMED | Detected deterministically from the calendar provider's notification email (from-header domain check, no LLM involved), join invitee → contact, halt sequence, one-shot alert |
| MANUAL_TAKEOVER | Human has engaged; agent goes silent on this thread |
| anything else | Downgraded to CONFUSED + `manual_takeover = true`. Unknown fails to a human. |

The deterministic-before-probabilistic ordering is a theme: booking confirmations, bounces, and system senders are all detected with string/header checks before any model sees them. The LLM only handles the part that actually needs judgment.

4. **Write state.** The intent's SQL transition runs, and the full turn is appended to `conversation_log`.

## The research service

Covered in depth in [its own directory](../research-service/), with real source. The short version:

- **Express microservice** on the VPS, bound to the Docker bridge address so the containerized n8n can reach it but the internet cannot. Shared-secret header auth.
- **Deterministic pre-compute first:** ~40 tech-stack regexes and a hiring probe run before any token is spent.
- **Two paths.** Target niches take Path A: multi-page scrape (up to 4 prioritized internal pages like /about, /services, /capabilities, concatenated to an 80KB labeled blob, JS-shell sites re-rendered through Crawl4AI) followed by a single Haiku call that classifies (`niche_match` first) then extracts. Everything else takes Path B: an agentic news + hiring synthesis with subagents, hard turn and dollar budgets.
- **Wrong-audience filtering is the headline feature.** `niche_match` + `niche_match_confidence` + an ≤80-char `wrong_audience_reason`, decided before extraction, with per-niche prompts containing explicit negative exemplars (a CNC software vendor is not a machine shop).
- **Apollo-only fallback:** when a website is dead or tiny but enrichment data exists, a smaller, cheaper call decides from enrichment alone, with the prompt explicitly instructed to report lower confidence rather than fake certainty.
- **30-day domain cache** (file-based, SHA-256 keyed) that only caches *decisive* results: `niche_match: null` stays uncacheable so uncertain prospects get retried.
- **Three layers between model and API response:** preamble-tolerant JSON extraction → defensive field-by-field sanitizer → Zod schema as the type boundary. Validation failure returns `status: "partial"` with the raw object attached, not a 500.

## The video system

Step-2 emails carried a personalized walkthrough video, only when four AND-conditions held: correct inbox pool, step 2 exactly, one of the target niches, and a research brief with at least one strong signal. No signal, no video; the gate kept rendering spend attached to genuine personalization.

Pipeline per prospect: Claude generates video copy from the brief → POST to a Remotion render service on the VPS (also bound to the Docker bridge, not internet-exposed) → ~30 sec render to MP4 + a 3-second 480px GIF preview (~200-500KB, embeddable in email) → published at a slug URL derived from the company domain. Landing pages were instrumented with PostHog (`identify(slug)`, pageview + `cta_clicked`), so each prospect was a distinct person in analytics and a video view was an attributable buying signal.

The video CTA used a binary close ("Reply 'yes' for a call. Reply 'no' and I'm gone for good."), with two yes/no reply routes added later on top of the 13 base intents, detected by scanning the conversation log for the video URL.

## Evolution

The version lineage was kept in n8n, and it reads like a strangler-fig migration:

| Version | State | Shape |
|---|---|---|
| v1 (59 nodes) | Google Sheets | Monolith: find → enrich → write → send → wait 3 days → check replies, all in one chain. Wait nodes, sheet rows as state. |
| v1.x variants (80-92 nodes) | Sheets | Niche experiments (e-commerce targeting with product-feed analysis, email-waterfall enrichment), per-inbox clones |
| V2 (89 nodes) | Sheets + Postgres dual-write | First atomic counters, first `conversation_log`, first `next_due_at` |
| V2.1 (92 nodes) | Postgres | Full migration. Three send windows. Booking-confirmation parsing. Timing-objection deferral. |
| Final (103 nodes + 3 sub-workflow modules) | Postgres | Modular: shared send-tracking module, dedicated scheduler, dedicated bounce handler, niche gate inline |

The whole v2 milestone (schema, research service, reply-handler consolidation, monolith sunset) was planned and built in four days, then hardened over the following six weeks by production incidents.

## Observability

- **Cost telemetry per AI call.** Research briefs store `research_cost_cents` on the contact; the Maps agent logged every asset generation (prompt hash, cost_cents, duration_ms, status) to an `asset_generations` table. "What does a prospect cost us?" was a SQL query.
- **Structured telemetry logs.** One `[telemetry]` JSON line per extraction (duration, cost, bytes, pages scraped, verdict, confidence, path taken), greppable through PM2 logs.
- **Bounce handling** as a 30-minute sweep marking `bounced = true`, with a planned circuit breaker (auto-pause sending if rolling 24h bounce rate crossed 3%).
- **Self-hosted Glitchtip + Metabase** embedded in the admin dashboard for error tracking and BI.
- The most important observability lesson cost nothing: a morning audit ritual of reading actual rows (`SELECT ... ORDER BY updated_at DESC LIMIT 20`) caught more bugs than any dashboard, including the day the dashboard itself was lying (see [debugging-stories.md](debugging-stories.md), story 6).

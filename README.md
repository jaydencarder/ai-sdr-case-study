# Anatomy of an AI SDR System

**A fully autonomous outbound sales pipeline built solo on n8n, Claude, and Postgres.**

From December 2025 to June 2026 I designed, built, and operated a multi-agent cold outreach system end to end. It researched prospects, verified they were actually in the target niche before spending a token on copy, wrote personalized emails in a controlled founder voice, rendered a personalized walkthrough video per prospect, sent across 4 rotating inboxes with race-proof daily caps, classified every inbound reply into one of 13 intents, and managed the entire conversation lifecycle in Postgres, including booking meetings without a human touching the thread.

The core v2 architecture (database schema, research microservice, reply-handler consolidation) was planned and shipped in four days, then battle-hardened over weeks of real production traffic. This repo is the engineering writeup: the architecture, the production incidents and how they were fixed, the prompt systems, and real source code.

---

## By the numbers

| Metric | Value |
|---|---|
| n8n workflows in production | 36 built (11 running concurrently at peak) |
| Flagship pipeline workflow | 103 nodes (22 Postgres, 20 Code, 13 Gmail, 4 Claude agents) |
| Reply classification | 13 intents, each with its own SQL state transition |
| Sending infrastructure | 3 dedicated sending domains, 4 rotating inboxes, 200/day capacity |
| Deliverability | SPF/DKIM/DMARC per domain; 9.8/10 on mail-tester |
| Bounce rate | 2.45% (automated bounce handler, 30-min sweep) |
| Research cost per prospect | ~$0.02, driven down ~4x through model tiering and architecture changes |
| Research latency | ~33 sec per lead, fully automated |
| Lifetime sends | Several thousand across the v1 and v2 systems |
| Core v2 build time | 4 days from schema to production |

## Architecture

```mermaid
flowchart LR
    A[Apollo prospect search] --> B[Enrichment + filters<br/>email validation, dedup,<br/>mega-corp regex filter]
    B --> C[Research service<br/>Node/Express + Claude Haiku<br/>scrape -> extract -> verify]
    C --> G{Niche gate<br/>niche_match?}
    G -- wrong audience --> X[Dropped with reason,<br/>brief kept as evidence]
    G -- match --> D[Writer agent<br/>Claude Sonnet<br/>voice-fingerprinted copy]
    D --> Q{Quality gate<br/>Claude Haiku classifier}
    Q -- FIX/REJECT --> D
    Q -- PASS --> E[Send module<br/>atomic daily counters,<br/>4-inbox rotation]
    E --> F[(Postgres<br/>contacts, conversation_log,<br/>send counters)]
    R[Reply poller<br/>every 20 min] --> H[Reply handler<br/>Claude Sonnet<br/>13-intent classification]
    H --> F
    H --> P[Per-intent actions:<br/>reply, defer, alert,<br/>halt sequence, takeover]
```

Five stages: **research → write → review → send → reply-handle.** Each stage is a separate concern with its own failure modes, and the system degrades gracefully at every layer (details in [docs/architecture.md](docs/architecture.md)).

Model tiering was deliberate: **Haiku** for high-volume extraction and classification (cheap, fast), **Sonnet** for anything needing judgment (writing copy, handling replies). Every AI call records its cost in cents back to Postgres, so unit economics per prospect were always one SQL query away.

## What's in this repo

| Path | What it is |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Deep dive: pipeline stages, Postgres schema, the n8n patterns that made it reliable (atomic send caps, idempotent reply processing, fail-safe intent routing) |
| [docs/debugging-stories.md](docs/debugging-stories.md) | Nine production incidents with root causes and fixes: the hardening process that turned a fast build into a reliable system |
| [docs/prompt-engineering.md](docs/prompt-engineering.md) | The voice fingerprint, the anti-hallucination contract, 13-intent reply handler design, and the rewrite that passed a human blind-read |
| [research-service/](research-service/) | Real source code: the Node.js microservice that turned a domain into a verified, structured research brief. Four release cycles of production iteration visible in the file headers. |

The n8n workflow JSONs themselves aren't published (they contain credentials and prospect data), but the architecture doc describes every load-bearing pattern in them, with the actual SQL and JS.

## Engineering highlights

The parts I'd point a fellow engineer at first:

1. **Atomic per-inbox send caps in one SQL statement.** `INSERT ... ON CONFLICT DO UPDATE SET sent_count = sent_count + 1 RETURNING sent_count`, wrapped in a CTE that resolves each inbox's limit from a JSONB config. Race-proof under concurrent sends, no locks in application code.

2. **Fail-safe intent routing.** The reply handler validates Claude's classification against a whitelist. Anything unknown gets downgraded to `CONFUSED` and flips `manual_takeover = true`. Unknown intents fail to a human, never to an automated reply.

3. **A verification gate before any email is written.** An audit caught wrong-audience prospects slipping into one niche (SaaS vendors and marketplaces, not operators). The fix: a dedicated classification pass that decides `niche_match` *before* extraction, with a three-way switch (true / false / null), where null means "defer and retry later," not "drop." It paid for itself immediately in list quality.

4. **Idempotent reply and bounce processing.** Gmail polling dedup via processed-message-ID maps with TTL garbage collection, plus a system-sender skip list so mailer-daemons, warmup traffic, and DMARC reports never reach the AI.

5. **Closing the loop without a webhook.** Booking confirmations are detected deterministically from the calendar provider's notification emails: extract the invitee, join back to the contact, flip status to `Meeting_Booked`, null the `next_due_at` to halt the sequence, and guard the "we got a meeting" alert with a `close_notified` flag so it fires exactly once. The system booked meetings fully autonomously, end to end.

6. **Per-prospect personalized video at send time.** Step-2 emails included a walkthrough video rendered per prospect (Remotion + ffmpeg on the VPS), published at a slug URL with a 3-second GIF preview embedded in the email, and instrumented with PostHog so a video view was an attributable buying signal.

7. **A strangler-fig migration you can read in the version lineage.** v1 was a 59-node monolith with all state in Google Sheets. V2 dual-wrote Sheets + Postgres. V2.1 moved state fully to Postgres. The final system was modular: a shared send-tracking sub-workflow with a sent/skipped return contract, called by every sender.

## What running it in production taught me

- **Measure before you fix.** Every research-service release cites a measured production failure rate and a predicted lift in its header. The v0.6 release came from a 7-day telemetry audit of exactly where research spend was going, and roughly doubled the usable-decision rate.
- **State machines beat clever prompts.** Nearly every early bug (duplicate calendar links, replying over a human's manual reply, repeated close alerts) had the same root cause: the agent was stateless. Columns like `calendly_sent`, `manual_takeover`, and `close_notified` fixed what prompt edits could not.
- Everything that crosses an AI boundary gets schema-validated. Three layers sit between the model and the API response: a preamble-tolerant JSON extractor, a defensive sanitizer, and Zod as the final type boundary.
- Verify the write path of any metric you make decisions on. A subtle instrumentation bug once made a key dashboard number look several times better than reality, and catching it changed the decisions that followed. Instrument first, celebrate later.
- **Deterministic before probabilistic.** Bounces, booking confirmations, and warmup traffic were all detected with string and header checks before any model saw them. The LLM only handles the part that genuinely needs judgment. That single principle bought most of the system's reliability and most of its cost savings.

## Stack

n8n (orchestration) · Claude Haiku + Sonnet via the Claude Agent SDK · Node.js / Express · Postgres (JSONB-heavy schema) · Zod · Apollo (enrichment) · Gmail API · Remotion + ffmpeg (video) · Crawl4AI (JS-rendered scraping) · PostHog (analytics) · PM2 + Docker on a Hetzner VPS

---

*Designed, built, and operated solo, December 2025 – June 2026, at Auxo Agency. Everything here is sanitized: no prospect data, no credentials, no sending domains.*

# research-service

The real production source for the research microservice described in the [case study](../README.md). A Node.js/Express service that turns `{ company, domain, html }` into a Zod-validated research brief, with wrong-audience filtering as its core job.

This is the most instructive code in the system, for two reasons:

1. **The version history is in the file headers.** v0.3 → v0.6 each cite a *measured* production failure (extraction hit rates, wrong-audience contamination percentages, a 7-day cost audit) and state the expected lift plus the cost/latency tradeoff of the fix.
2. **It shows the three-layer boundary pattern** for consuming LLM output in production: preamble-tolerant JSON extraction → defensive field sanitizer → Zod schema as the final type boundary.

## Map

| File | What to look at |
|---|---|
| [index.js](index.js) | Routing between the niche path and the legacy agentic path, the 30-day domain cache with its "only cache decisive results" policy, `extractJson()`, and the Docker-bridge binding rationale in the comments |
| [src/schema.js](src/schema.js) | The Zod boundary: request coercion (n8n stringifies numbers), the `NO_SIGNAL` sentinel contract, partial-vs-error response policy |
| [src/niche-extractor/extract.js](src/niche-extractor/extract.js) | Single-call Haiku extraction with per-call dollar budgets, the Apollo-only fallback path, structured `[telemetry]` logging |
| [src/niche-extractor/prompts.js](src/niche-extractor/prompts.js) | Per-niche prompts with negative exemplars; classification (`niche_match`) ordered before extraction; the honest-uncertainty instruction in the fallback prompt |
| [src/scraper/fetch-pages.js](src/scraper/fetch-pages.js) | Sparse-HTML detection, Crawl4AI re-render with plain-fetch fallback, prioritized internal-link discovery, the 4-page / 80KB aggregation |
| [src/tech-stack/detect.js](src/tech-stack/detect.js) + [patterns.js](src/tech-stack/patterns.js) | ~40 regex detectors that run before any token is spent |
| [src/hiring/probe.js](src/hiring/probe.js) | Deterministic hiring-signal waterfall (public ATS API → careers-page probe) |
| [ecosystem.config.cjs](ecosystem.config.cjs) | PM2 deployment config |

## Running it

```bash
npm install
ANTHROPIC_API_KEY=sk-ant-... RESEARCH_SERVICE_KEY=any-shared-secret node index.js
# health check
curl http://localhost:8787/healthz
```

Note: the service binds to the Docker bridge address (`172.17.0.1`) by design, because in production its only caller is an n8n container on the same host. Change `HOST` in `index.js` to `127.0.0.1` to run it standalone. Crawl4AI is optional; without it, JS-shell sites fall back to whatever plain fetch returns.

## Request/response in one example

```bash
curl -X POST http://localhost:8787/research-brief \
  -H "Content-Type: application/json" \
  -H "X-Research-Service-Key: any-shared-secret" \
  -d '{"company":"Example Machining","domain":"example.com","industry":"machine_shop","html":"<html>...</html>"}'
```

```jsonc
{
  "status": "ok",
  "version": "0.6.0",
  "brief": {
    "niche_match": true,
    "niche_match_confidence": 0.92,
    "wrong_audience_reason": null,
    "services_offered": ["CNC milling", "5-axis machining"],
    "certifications": ["AS9100", "ISO 9001"],
    "tech_stack": [],
    "brief_text": "...",          // ≤900-char narrative for the writer agent
    "news_signal": "NO_SIGNAL",   // literal sentinel, never null or ""
    "cost_usd": 0.0182,
    "model_used": "claude-haiku-4-5-20251001"
  }
}
```

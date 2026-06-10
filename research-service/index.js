// services/research-service/index.js
// Auxo SDR v2 - research brief service
// Spec: .planning/phases/01-foundation/ARCHITECTURE_DECISION.md
//       .planning/phases/02-deep-research-sub-workflow/02-RESEARCH.md
//
// v0.3.0 (2026-05-07): Added Path A (niche-specific extraction) for our 4 target niches.
//   - For machine_shop / ae_firm / logistics_3pl / equipment_rental: single Haiku call
//     extracts website-derived signals (services, certs, capabilities, family-owned,
//     years in business). News/hiring subagents skipped - hit rate too low for these
//     small-business segments to justify the cost + latency.
//   - For all other industries: legacy Path B with parallel news + hiring subagents
//     remains unchanged.
//   - Apollo passthrough fields (founded_year, employee_count, keywords, description)
//     are merged into the brief on both paths so the writer prompt downstream gets
//     a richer signal set.
//
// v0.4.0 (2026-05-08): Multi-page scraping for Path A. Many B2B niche websites keep
//   the strongest signals (certs, services, capabilities) on internal pages, not the
//   home page. n8n only sends home HTML, which produced empty briefs for AE firms +
//   logistics 3PLs (audit found ~10% extraction hit rate for those niches).
//   - extractNicheSignals() now calls aggregatePages() to fetch up to 4 internal
//     pages (/about, /services, /capabilities, /portfolio, etc.) in parallel before
//     extraction. Aggregated content (max 80KB) feeds the same Haiku call.
//   - Prompts updated to handle multi-page input + broader cert patterns (PE without
//     state, AIA chapters, state license refs, FMCSA #s, CTPAT, etc.).
//   - Cost: +~$0.005 per call from larger context. Latency +5-8 sec from parallel
//     HTTP fetching. Expected lift: AE/logistics extraction hit rate 10% -> 60%+.

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { query } = require('@anthropic-ai/claude-agent-sdk');
const { detectTechStack } = require('./src/tech-stack/detect');
const { probeHiring } = require('./src/hiring/probe');
const { extractNicheSignals, TARGET_NICHES } = require('./src/niche-extractor/extract');
const { RequestBodySchema, ResearchBriefSchema } = require('./src/schema');

const PORT = Number(process.env.PORT || 8787);
const HOST = '172.17.0.1'; // Docker bridge gateway - reachable from both host and Docker containers (n8n runs in Docker)
// WHY: 127.0.0.1 (loopback) is only visible inside the VPS host process. Docker containers have a
// separate network namespace and cannot reach the host loopback. 172.17.0.1 is the Docker bridge
// interface on the VPS host - routable from containers AND from host, but NOT internet-exposed.
// Security: 172.17.0.1 is a private Docker bridge address; it is not accessible from the internet.
// Confirmed safe during Plan 04 batch-runner test (2026-04-09).
const VERSION = '0.6.0';
const SHARED_SECRET = process.env.RESEARCH_SERVICE_SHARED_SECRET || '';

// =============================================================================
// File-based domain cache (v0.6.0 - 2026-05-13)
// Avoids re-researching the same domain twice within a 30-day window. Cheap,
// dependency-free (uses fs + crypto from stdlib). Cache MISS or any cache
// error falls through to the existing pipeline - fail-safe by design.
// =============================================================================
const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function ensureCacheDir() {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch (_e) { /* swallow */ }
}

function cacheKeyFor(domain) {
  const norm = String(domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex') + '.json';
}

function getCachedBrief(domain) {
  const key = cacheKeyFor(domain);
  if (!key) return null;
  try {
    const file = path.join(CACHE_DIR, key);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const entry = JSON.parse(raw);
    if (!entry || !entry.brief || !entry.expires_at) return null;
    if (entry.expires_at < Date.now()) {
      try { fs.unlinkSync(file); } catch (_e) { /* swallow */ }
      return null;
    }
    return entry.brief;
  } catch (_e) {
    return null; // fail-safe - never block on cache errors
  }
}

function setCachedBrief(domain, brief) {
  const key = cacheKeyFor(domain);
  if (!key) return;
  try {
    ensureCacheDir();
    const file = path.join(CACHE_DIR, key);
    fs.writeFileSync(
      file,
      JSON.stringify({
        domain: String(domain).toLowerCase(),
        brief,
        cached_at: Date.now(),
        expires_at: Date.now() + CACHE_TTL_MS,
      }),
      'utf8'
    );
  } catch (_e) { /* swallow - non-blocking */ }
}

ensureCacheDir();

// Fail fast if ANTHROPIC_API_KEY missing
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('FATAL: ANTHROPIC_API_KEY is not set in /opt/research-service/.env');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '10mb' })); // Raised from 2mb after 413 errors on large HTML payloads

// Shared-secret middleware (skipped for /healthz)
app.use((req, res, next) => {
  if (req.path === '/healthz') return next();
  if (!SHARED_SECRET) return next();
  if (req.header('X-Research-Service-Key') !== SHARED_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

// Liveness probe
app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', version: VERSION });
});

// Coerce Apollo passthrough values that may arrive as strings from n8n templating
function coerceInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseInt(String(v).replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function coerceString(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length > 0 ? s.substring(0, 500) : null;
}

// Build a brief_text narrative from niche extraction + Apollo data.
// Used on Path A (target niches). Skips empty fields gracefully.
function buildNicheBriefText({ company, niche, nicheResult, apollo, techStack }) {
  const parts = [];

  // Sentence 1: company identity (niche + age + family-owned + location)
  const ageBits = [];
  if (apollo.founded_year) ageBits.push(`founded ${apollo.founded_year}`);
  else if (nicheResult.years_in_business) ageBits.push(`${nicheResult.years_in_business} years in business`);
  if (nicheResult.is_family_owned === true) ageBits.push('family-owned');
  if (nicheResult.location_focus) ageBits.push(`serving ${nicheResult.location_focus}`);
  if (apollo.employee_count) ageBits.push(`~${apollo.employee_count} employees`);

  const nicheLabel = ({
    machine_shop: 'machine shop / custom manufacturer',
    ae_firm: 'architecture / engineering firm',
    logistics_3pl: 'logistics / 3PL',
    equipment_rental: 'equipment rental yard',
  })[niche] || 'B2B service business';

  parts.push(`${company} is a ${nicheLabel}${ageBits.length ? ' (' + ageBits.join(', ') + ')' : ''}.`);

  // Sentence 2: services + capabilities (the strongest opener material)
  const svcBits = [];
  if (nicheResult.services_offered.length > 0) {
    svcBits.push(`Services: ${nicheResult.services_offered.slice(0, 5).join(', ')}`);
  }
  if (nicheResult.capabilities.length > 0) {
    svcBits.push(`capabilities include ${nicheResult.capabilities.slice(0, 4).join(', ')}`);
  }
  if (svcBits.length > 0) parts.push(svcBits.join('; ') + '.');

  // Sentence 3: certifications + industries served (signals for opener relevance)
  const credBits = [];
  if (nicheResult.certifications.length > 0) {
    credBits.push(`Certifications: ${nicheResult.certifications.slice(0, 4).join(', ')}`);
  }
  if (nicheResult.industries_served.length > 0) {
    credBits.push(`industries served: ${nicheResult.industries_served.slice(0, 4).join(', ')}`);
  }
  if (credBits.length > 0) parts.push(credBits.join('; ') + '.');

  // Sentence 4: tech stack if any (Tier 3 fallback signal)
  if (techStack.length > 0) {
    parts.push(`Tech stack detected: ${techStack.join(', ')}.`);
  }

  // Sentence 5: unique positioning (most distinctive sentence - last so writer can quote it)
  if (nicheResult.unique_positioning && nicheResult.unique_positioning.length > 0) {
    parts.push(`Positioning: ${nicheResult.unique_positioning}`);
  }

  // Apollo description as final fallback if everything else was thin
  if (parts.length < 3 && apollo.description) {
    parts.push(`Apollo description: ${apollo.description.substring(0, 200)}`);
  }

  return parts.join(' ').substring(0, 900);
}

// Main research endpoint
app.post('/research-brief', async (req, res) => {
  const startMs = Date.now();

  // 1. Validate request body with Zod
  const parse = RequestBodySchema.safeParse(req.body);
  if (!parse.success) {
    return res.status(400).json({
      status: 'error',
      version: VERSION,
      error: parse.error.message,
      brief: null,
    });
  }
  const {
    company, domain, firstName, title, industry, html,
    apolloFoundedYear, apolloEmployeeCount, apolloKeywords, apolloDescription,
  } = parse.data;

  // 2. Pre-compute deterministic signals (no AI, no tokens)
  const techStack = html ? detectTechStack(html) : [];

  // Coerce Apollo passthroughs into a clean shape
  const apollo = {
    founded_year: coerceInt(apolloFoundedYear),
    employee_count: coerceInt(apolloEmployeeCount),
    keywords: Array.isArray(apolloKeywords) ? apolloKeywords.slice(0, 30).map(String) : [],
    description: coerceString(apolloDescription),
  };

  // 3. Branch: Path A (niche extractor) vs Path B (legacy news/hiring synthesizer)
  const isTargetNiche = TARGET_NICHES.includes(industry || '');

  console.log(
    `[research-brief] start company="${company}" domain="${domain}" ` +
    `industry="${industry}" path=${isTargetNiche ? 'A-niche' : 'B-legacy'} ` +
    `tech_stack=${techStack.length} apollo_keywords=${apollo.keywords.length}`
  );

  if (isTargetNiche) {
    return await runPathA({ company, domain, industry, html, techStack, apollo, startMs, res });
  } else {
    return await runPathB({ company, domain, firstName, title, industry, html, techStack, apollo, startMs, res });
  }
});

// === PATH A - niche-specific extraction (single Haiku call) ===
async function runPathA({ company, domain, industry, html, techStack, apollo, startMs, res }) {
  const apolloKeywordsStr = apollo.keywords.length > 0 ? apollo.keywords.join(', ') : '';
  const apolloDescStr = apollo.description || '';

  // v0.6: domain-level cache check. If we researched this domain in the last
  // 30 days AND got a successful niche_match decision, return the cached brief.
  // Skip cache on niche_match=null or sparse briefs (still worth retrying those).
  const cached = getCachedBrief(domain);
  if (cached && cached.niche === industry && cached.niche_match !== null) {
    console.log(
      `[research-brief] CACHE HIT company="${company}" domain="${domain}" ` +
      `niche_match=${cached.niche_match} (saved $${(cached.cost_usd || 0).toFixed(4)})`
    );
    // Refresh metadata so the cached response reflects this delivery
    const refreshed = {
      ...cached,
      generated_at: new Date().toISOString(),
      // Preserve original cost in 'cost_usd' field, but flag as cached
      cached: true,
    };
    return res.status(200).json({
      status: 'ok',
      version: VERSION,
      brief: refreshed,
    });
  }

  let nicheData = { result: null, cost_usd: 0 };
  try {
    nicheData = await extractNicheSignals({
      company,
      domain,
      industry,
      html: html || '',
      apolloKeywords: apolloKeywordsStr,
      apolloDescription: apolloDescStr,
    });
  } catch (err) {
    console.error(`[research-brief] Path A error company="${company}":`, err);
    return res.status(500).json({
      status: 'error',
      version: VERSION,
      error: String(err),
      brief: null,
    });
  }

  const nicheResult = nicheData.result;

  // Synthesize brief_text from niche extraction + Apollo
  const brief_text = buildNicheBriefText({ company, niche: industry, nicheResult, apollo, techStack });

  const briefObj = {
    // Legacy fields (NO_SIGNAL on Path A - we don't fetch news/hiring for target niches)
    recent_news: 'NO_SIGNAL',
    news_date: 'NO_SIGNAL',
    news_url: 'NO_SIGNAL',
    hiring_signals: 'NO_SIGNAL',
    hiring_roles: [],
    tech_stack: techStack,
    brief_text,

    // Niche-specific
    niche: industry,
    services_offered: nicheResult.services_offered,
    industries_served: nicheResult.industries_served,
    certifications: nicheResult.certifications,
    capabilities: nicheResult.capabilities,
    years_in_business: nicheResult.years_in_business,
    is_family_owned: nicheResult.is_family_owned,
    location_focus: nicheResult.location_focus,
    unique_positioning: nicheResult.unique_positioning,
    niche_match: nicheResult.niche_match,
    niche_match_confidence: nicheResult.niche_match_confidence,  // v0.6.0
    wrong_audience_reason: nicheResult.wrong_audience_reason,

    // Apollo passthrough
    apollo_founded_year: apollo.founded_year,
    apollo_employee_count: apollo.employee_count,
    apollo_keywords: apollo.keywords,
    apollo_description: apollo.description,

    // Metadata
    generated_at: new Date().toISOString(),
    cost_usd: nicheData.cost_usd || 0,
    model_used: 'claude-haiku-4-5-20251001',
  };

  const validated = ResearchBriefSchema.safeParse(briefObj);
  if (!validated.success) {
    return res.status(200).json({
      status: 'partial',
      version: VERSION,
      brief: null,
      error: 'brief failed schema validation: ' + validated.error.message,
      raw: briefObj,
      cost_usd: briefObj.cost_usd,
    });
  }

  console.log(
    `[research-brief] done(A) company="${company}" cost_usd=${briefObj.cost_usd.toFixed(4)} ` +
    `duration_ms=${Date.now() - startMs} pages=${nicheData.pagesScraped || 0} ` +
    `services=${nicheResult.services_offered.length} ` +
    `certs=${nicheResult.certifications.length} caps=${nicheResult.capabilities.length} ` +
    `family=${nicheResult.is_family_owned} years=${nicheResult.years_in_business} ` +
    `niche_match=${nicheResult.niche_match} confidence=${nicheResult.niche_match_confidence}`
  );

  // v0.6: cache successful decisions (true OR false). Skip caching when niche_match
  // is null - those are uncertain and worth re-trying later.
  if (nicheResult.niche_match !== null) {
    setCachedBrief(domain, validated.data);
  }

  res.json({
    status: 'ok',
    version: VERSION,
    brief: validated.data,
  });
}

// === PATH B - legacy news/hiring synthesizer (parallel subagents via Agent SDK) ===
async function runPathB({ company, domain, firstName, title, industry, html, techStack, apollo, startMs, res }) {
  const hiringRaw = await probeHiring(domain, company).catch(() => null);

  console.log(
    `[research-brief] Path B hiring_raw=${hiringRaw ? hiringRaw.source : 'none'}`
  );

  const prompt = buildParentPrompt({ company, domain, firstName, title, industry, techStack, hiringRaw });

  let finalResult = null;
  let totalCostUsd = 0;

  try {
    for await (const msg of query({
      prompt,
      options: {
        model: 'haiku',
        allowedTools: ['WebFetch', 'Agent'],
        maxTurns: 12,
        maxBudgetUsd: 0.10,
        settingSources: [],
        agents: {
          'news-researcher': newsSubagentDefinition(company),
          ...(hiringRaw ? { 'hiring-enrichment': hiringSubagentDefinition() } : {}),
        },
      },
    })) {
      if (msg.type === 'result') {
        finalResult = msg;
        totalCostUsd = msg.total_cost_usd || 0;
        break;
      }
    }
  } catch (err) {
    console.error(`[research-brief] Path B error company="${company}":`, err);
    return res.status(500).json({
      status: 'error',
      version: VERSION,
      error: String(err),
      brief: null,
    });
  }

  if (!finalResult || finalResult.subtype !== 'success') {
    return res.status(200).json({
      status: 'partial',
      version: VERSION,
      brief: null,
      error: finalResult?.subtype || 'unknown',
      cost_usd: totalCostUsd,
    });
  }

  let briefObj;
  try {
    const jsonText = extractJson(finalResult.result);
    briefObj = JSON.parse(jsonText);
  } catch (_e) {
    return res.status(200).json({
      status: 'partial',
      version: VERSION,
      brief: null,
      error: 'synthesizer returned invalid JSON',
      raw: finalResult.result,
      cost_usd: totalCostUsd,
    });
  }

  // Inject metadata + overwrite tech_stack with pre-computed value (defensive)
  briefObj.generated_at = new Date().toISOString();
  briefObj.cost_usd = totalCostUsd;
  briefObj.model_used = 'claude-haiku-4-5-20251001';
  briefObj.tech_stack = techStack;

  // Default niche-specific fields to empty (Path B doesn't populate them)
  briefObj.niche = industry || null;
  briefObj.services_offered = [];
  briefObj.industries_served = [];
  briefObj.certifications = [];
  briefObj.capabilities = [];
  briefObj.years_in_business = null;
  briefObj.is_family_owned = null;
  briefObj.location_focus = null;
  briefObj.unique_positioning = '';

  // Apollo passthrough
  briefObj.apollo_founded_year = apollo.founded_year;
  briefObj.apollo_employee_count = apollo.employee_count;
  briefObj.apollo_keywords = apollo.keywords;
  briefObj.apollo_description = apollo.description;

  // Ensure array/string defaults for legacy fields the synthesizer may omit
  briefObj.hiring_roles = Array.isArray(briefObj.hiring_roles) ? briefObj.hiring_roles : [];
  briefObj.recent_news = briefObj.recent_news || 'NO_SIGNAL';
  briefObj.news_date = briefObj.news_date || 'NO_SIGNAL';
  briefObj.news_url = briefObj.news_url || 'NO_SIGNAL';
  briefObj.hiring_signals = briefObj.hiring_signals || 'NO_SIGNAL';
  briefObj.brief_text = (briefObj.brief_text || '').substring(0, 900);

  const validated = ResearchBriefSchema.safeParse(briefObj);
  if (!validated.success) {
    return res.status(200).json({
      status: 'partial',
      version: VERSION,
      brief: null,
      error: 'brief failed schema validation: ' + validated.error.message,
      raw: briefObj,
      cost_usd: totalCostUsd,
    });
  }

  console.log(
    `[research-brief] done(B) company="${company}" cost_usd=${totalCostUsd.toFixed(4)} ` +
    `duration_ms=${Date.now() - startMs} news=${briefObj.recent_news !== 'NO_SIGNAL'} ` +
    `hiring=${briefObj.hiring_signals !== 'NO_SIGNAL'} tech=${techStack.length}`
  );

  res.json({
    status: 'ok',
    version: VERSION,
    brief: validated.data,
  });
}

function extractJson(text) {
  if (typeof text !== 'string') return '{}';
  // Strip markdown fences if the model added them despite instructions
  let cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  // Haiku sometimes adds preamble/postamble ("Here is the synthesis:" etc.) - extract the JSON object
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

function buildParentPrompt({ company, domain, firstName, title, industry, techStack, hiringRaw }) {
  const contactDesc = `${firstName || 'a contact'}${title ? ' (' + title + ')' : ''}`;
  const industryDesc = industry ? ' in the ' + industry + ' industry' : '';
  const techDesc = techStack.length > 0 ? techStack.join(', ') : 'NO_SIGNAL';
  const hiringDesc = hiringRaw ? JSON.stringify(hiringRaw).substring(0, 2000) : 'NO_SIGNAL';
  const hiringSubagentLine = hiringRaw
    ? '2. hiring-enrichment - analyze the raw hiring data above to extract roles + buying intent'
    : '(no hiring subagent spawned - raw data is empty, hiring fields will be NO_SIGNAL)';

  return `You are the parent research agent for a cold-email SDR workflow.
Synthesize a research brief for ${contactDesc} at ${company} (${domain})${industryDesc}.

Pre-computed facts (use these verbatim - do NOT re-fetch, do NOT second-guess):
- Tech stack detected: ${techDesc}
- Hiring raw data: ${hiringDesc}

Run the following subagents IN PARALLEL (dispatch ALL of them BEFORE waiting for any results - do not run them sequentially):
1. news-researcher - find news about "${company}" from the last 90 days via Google News RSS
${hiringSubagentLine}

After ALL subagents return, output ONLY a JSON object with this EXACT shape (no markdown code fences, no explanation text, nothing outside the JSON):

{
  "recent_news": "<one factual sentence from the news subagent, OR the literal string NO_SIGNAL>",
  "news_date": "<YYYY-MM-DD from the article, OR NO_SIGNAL>",
  "news_url": "<https:// absolute URL from the article, OR NO_SIGNAL>",
  "tech_stack": [],
  "hiring_signals": "<one factual sentence describing roles + intent, OR NO_SIGNAL>",
  "hiring_roles": [],
  "brief_text": "<3-5 sentences, maximum 600 characters, synthesizing the strongest signal>"
}

HARD RULES (any violation is a critical error):

1. NO_SIGNAL is the literal string "NO_SIGNAL". Never use null, undefined, "", "unknown", "n/a", or any variant.
2. If news-researcher returned { "found": false }, recent_news / news_date / news_url MUST all be "NO_SIGNAL". Never invent a news item. Never reuse old news. Never fabricate a news_url.
3. If hiring-enrichment was not spawned or returned { "active": false }, hiring_signals MUST be "NO_SIGNAL" and hiring_roles MUST be [].
4. tech_stack MUST be []. The handler overwrites it with the pre-computed value after JSON parsing.
5. brief_text prioritizes signals in this order: recent news > hiring > tech stack > generic positioning.
6. brief_text MUST be 3-5 sentences, <= 600 characters. Clean full sentences - the handler will truncate at 600 as a safety net but avoid mid-sentence cuts.
7. brief_text MUST reference REAL facts only. No "seems to", "looks like", "might be". Fact or silence.
8. No filler phrases: "In today's competitive landscape", "As a leading", "It's worth noting". Every sentence carries a real fact.
9. Output MUST be a valid JSON object, parseable by JSON.parse(). No trailing commas. No comments. No markdown fences.
10. Do not address the contact by name in brief_text - the email writer handles personalization. brief_text is research notes FOR the email writer, not the email body itself.`;
}

function newsSubagentDefinition(company) {
  const encoded = encodeURIComponent(`"${company}"`);
  return {
    description: `Find recent news mentions of the company ${company} from the last 90 days via Google News RSS.`,
    prompt: `You are a news research specialist for B2B cold outreach. Your job is to find REAL recent news about a specific company, or return found:false honestly.

Fetch this URL with WebFetch:
https://news.google.com/rss/search?q=${encoded}&hl=en-US&gl=US&ceid=US:en

Parse the RSS XML response (it's plain text - look for <item> blocks containing <title>, <link>, <pubDate>, <description>).

Process:
1. Filter items where pubDate is within the last 90 days from today
2. If multiple items match, rank by specificity - company name in <title> beats company name only in <description>
3. Ignore items that are obviously about a different company with a similar name

Return a JSON object with NO markdown fences:
{ "found": true, "title": "...", "url": "...", "date": "YYYY-MM-DD", "summary": "one factual sentence under 150 chars" }

OR, if nothing matches:
{ "found": false }

HARD RULES:
- If Google News returns zero items in the last 90 days, return { "found": false }. NEVER invent a news item.
- If the only matches are clearly about a different company, return { "found": false }.
- summary must be a factual extraction from the article, not commentary.
- Never return raw RSS XML in your final message - parse and summarize only.`,
    tools: ['WebFetch'], // WebSearch not needed - we know the exact URL
    model: 'haiku',
  };
}

function hiringSubagentDefinition() {
  return {
    description: 'Extract role names and assess buying intent from pre-fetched hiring data in the parent prompt. No tools needed - data is already in the prompt.',
    prompt: `You are a hiring signals analyst for B2B cold outreach. The parent prompt contains raw hiring data (Greenhouse API response OR careers-page HTML snippet).

Your job: extract clean role names AND assess whether the company is actively scaling (a buying-intent signal).

Return JSON with NO markdown fences:
{ "active": true/false, "roles": ["Role 1", "Role 2"], "intent_summary": "one factual sentence under 120 chars" }

RULES:
- "active" = true if 3+ roles are listed OR the roles include sales/marketing/ops/founder positions (buying signals).
- Cap the roles array at 5 items; pick the most strategic roles.
- intent_summary must be factual (e.g. "Hiring 5 roles including Head of Sales - actively scaling GTM").
- NEVER invent roles. If the raw data is empty or unparseable, return { "active": false, "roles": [], "intent_summary": "NO_SIGNAL" }.`,
    tools: [],
    model: 'haiku',
  };
}

app.listen(PORT, HOST, () => {
  console.log(`research-service ${VERSION} listening on ${HOST}:${PORT}`);
});

// services/research-service/src/niche-extractor/extract.js
// Niche-specific signal extraction via Haiku.
//
// v0.6.0 (2026-05-13): Three improvements driven by 7-day production failure-mode audit:
//   1. STRUCTURED TELEMETRY - JSON log line per call (event, cost, duration, outcome,
//      path, niche_match, confidence). Searchable via `grep "[telemetry]" pm2_logs`.
//   2. APOLLO-ONLY FALLBACK - when richHtml < 1500 bytes but Apollo description +
//      keywords are present, run a SECONDARY (smaller, cheaper) Haiku call using
//      ONLY Apollo data. Pre-fix, these prospects returned niche_match=null.
//      Audit (May 13) showed ~50-60% recoverable.
//   3. CONFIDENCE-SCORED niche_match - Haiku now returns niche_match_confidence
//      (0.0-1.0) alongside the boolean. Switch3 routing stays unchanged for now
//      (still routes on the boolean), but the data is captured for future routing
//      refinement once we see real distributions.
//
// v0.5.0 (Crawl4AI integration) and v0.4.0 (multi-page) preserved.

const { query } = require('@anthropic-ai/claude-agent-sdk');
const {
  TARGET_NICHES,
  buildPromptForNiche,
  buildApolloOnlyPrompt,
} = require('./prompts');
const { aggregatePages } = require('../scraper/fetch-pages');

const APOLLO_FALLBACK_MIN_HTML_BYTES = 1500;
const VERSION = '0.6.0';

function extractJson(text) {
  if (typeof text !== 'string') return '{}';
  let cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

const EMPTY_NICHE_RESULT = {
  niche_match: null,
  niche_match_confidence: null,
  wrong_audience_reason: null,
  services_offered: [],
  industries_served: [],
  certifications: [],
  capabilities: [],
  years_in_business: null,
  is_family_owned: null,
  location_focus: null,
  unique_positioning: 'Niche extraction failed; signal not available.',
};

function telemetryLog(payload) {
  // Single-line structured log for grep / aggregation. Always tagged with
  // "[telemetry]" prefix so it's easy to filter. Failures swallowed so logging
  // never breaks extraction.
  try {
    console.log('[telemetry] ' + JSON.stringify({ ts: new Date().toISOString(), ...payload }));
  } catch (_e) {
    /* swallow */
  }
}

/**
 * Run a single Haiku query with our standard guards.
 * Returns { parsed, costUsd, error }. `error` non-null on failure.
 */
async function runHaikuExtraction(prompt, { maxTurns = 3, maxBudgetUsd = 0.25 } = {}) {
  let finalResult = null;
  let costUsd = 0;

  try {
    for await (const msg of query({
      prompt,
      options: {
        model: 'haiku',
        allowedTools: [],
        maxTurns,
        maxBudgetUsd,
        settingSources: [],
      },
    })) {
      if (msg.type === 'result') {
        finalResult = msg;
        costUsd = msg.total_cost_usd || 0;
        break;
      }
    }
  } catch (err) {
    return {
      parsed: null,
      costUsd,
      error: `Extraction error: ${String(err).substring(0, 100)}`,
    };
  }

  if (!finalResult || finalResult.subtype !== 'success') {
    return {
      parsed: null,
      costUsd,
      error: `Extractor returned ${finalResult?.subtype || 'no result'}.`,
    };
  }

  try {
    const jsonText = extractJson(finalResult.result);
    const parsed = JSON.parse(jsonText);
    return { parsed, costUsd, error: null };
  } catch (_e) {
    console.error('[niche-extract] PARSE FAIL raw:', String(finalResult.result).substring(0, 1500));
    return { parsed: null, costUsd, error: 'Extractor returned unparseable JSON.' };
  }
}

/**
 * Normalize Haiku's parsed output to a sanitized brief object.
 * Defensive - Haiku occasionally drops a key or returns the wrong type.
 */
function sanitize(parsed) {
  return {
    niche_match: typeof parsed.niche_match === 'boolean' ? parsed.niche_match : null,
    niche_match_confidence:
      typeof parsed.niche_match_confidence === 'number' &&
      parsed.niche_match_confidence >= 0 &&
      parsed.niche_match_confidence <= 1
        ? Math.round(parsed.niche_match_confidence * 100) / 100
        : null,
    wrong_audience_reason:
      typeof parsed.wrong_audience_reason === 'string' &&
      parsed.wrong_audience_reason.trim().length > 0
        ? parsed.wrong_audience_reason.trim().substring(0, 80)
        : null,
    services_offered: Array.isArray(parsed.services_offered)
      ? parsed.services_offered.slice(0, 10).map(String)
      : [],
    industries_served: Array.isArray(parsed.industries_served)
      ? parsed.industries_served.slice(0, 10).map(String)
      : [],
    certifications: Array.isArray(parsed.certifications)
      ? parsed.certifications.slice(0, 10).map(String)
      : [],
    capabilities: Array.isArray(parsed.capabilities)
      ? parsed.capabilities.slice(0, 12).map(String)
      : [],
    years_in_business: Number.isFinite(parsed.years_in_business)
      ? Math.floor(parsed.years_in_business)
      : null,
    is_family_owned:
      typeof parsed.is_family_owned === 'boolean' ? parsed.is_family_owned : null,
    location_focus:
      typeof parsed.location_focus === 'string' && parsed.location_focus.trim().length > 0
        ? parsed.location_focus.trim().substring(0, 120)
        : null,
    unique_positioning:
      typeof parsed.unique_positioning === 'string' &&
      parsed.unique_positioning.trim().length > 0
        ? parsed.unique_positioning.trim().substring(0, 300)
        : 'No distinctive positioning identified on website.',
  };
}

/**
 * Extract niche-specific signals from a website.
 * Returns { result, cost_usd, pagesScraped }. result matches NicheBriefSchema (or EMPTY_NICHE_RESULT on failure).
 */
async function extractNicheSignals({
  company,
  domain,
  industry,
  html,
  apolloKeywords,
  apolloDescription,
}) {
  const t0 = Date.now();

  if (!TARGET_NICHES.includes(industry)) {
    telemetryLog({
      event: 'niche_extract_skipped',
      company,
      domain,
      industry,
      reason: 'industry_not_target',
    });
    return {
      result: { ...EMPTY_NICHE_RESULT, unique_positioning: 'Industry not in target niches.' },
      cost_usd: 0,
      pagesScraped: 0,
    };
  }

  // v0.4: aggregate home + up to 4 internal pages (now also through Crawl4AI per v0.5)
  const aggregation = await aggregatePages({ homeHtml: html || '', domain }).catch(() => ({
    aggregatedHtml: html || '',
    pagesScraped: html ? 1 : 0,
    urls: html ? ['HOME'] : [],
    homeRecoveredByCrawl4AI: false,
  }));

  const richHtml = aggregation.aggregatedHtml || html || '';
  const apolloDataPresent = !!(
    (apolloDescription && String(apolloDescription).length > 20) ||
    (apolloKeywords && String(apolloKeywords).length > 20)
  );

  console.log(
    `[niche-extract] company="${company}" niche="${industry}" ` +
      `pages_scraped=${aggregation.pagesScraped} urls=[${aggregation.urls.join(', ')}] ` +
      `aggregated_html_bytes=${richHtml.length}`
  );

  // ===========================================================================
  // v0.6 - Apollo-only fallback path
  // ---------------------------------------------------------------------------
  // If website returned little/no HTML AND Apollo gave us a real description,
  // run a SECONDARY Haiku call using ONLY Apollo data. Pre-fix, these prospects
  // came back with niche_match=null and got deferred 3 days for no reason.
  // ===========================================================================
  const useApolloOnlyPath =
    richHtml.length < APOLLO_FALLBACK_MIN_HTML_BYTES && apolloDataPresent;

  if (useApolloOnlyPath) {
    const apolloPrompt = buildApolloOnlyPrompt(industry, {
      company,
      domain,
      apolloKeywords,
      apolloDescription,
    });

    if (apolloPrompt) {
      const { parsed, costUsd, error } = await runHaikuExtraction(apolloPrompt, {
        maxTurns: 2,
        maxBudgetUsd: 0.08, // Smaller prompt, cheaper budget
      });

      if (parsed) {
        const safe = sanitize(parsed);
        telemetryLog({
          event: 'niche_extract_complete',
          company,
          domain,
          industry,
          duration_ms: Date.now() - t0,
          cost_cents: Math.round(costUsd * 100),
          html_bytes: richHtml.length,
          pages_scraped: aggregation.pagesScraped,
          niche_match: safe.niche_match,
          confidence: safe.niche_match_confidence,
          has_apollo_data: apolloDataPresent,
          path: 'apollo_only',
        });
        return { result: safe, cost_usd: costUsd, pagesScraped: aggregation.pagesScraped };
      }

      // Apollo-only failed; fall through to the website-aware path (will likely
      // also fail, but we tried both before giving up - and we log the attempt).
      telemetryLog({
        event: 'niche_extract_apollo_only_failed',
        company,
        domain,
        industry,
        cost_cents: Math.round(costUsd * 100),
        error,
      });
    }
  }

  // ===========================================================================
  // Normal website-aware path
  // ===========================================================================
  const prompt = buildPromptForNiche(industry, {
    company,
    domain,
    html: richHtml,
    apolloKeywords,
    apolloDescription,
  });
  if (!prompt) {
    return {
      result: { ...EMPTY_NICHE_RESULT, unique_positioning: 'No prompt builder for industry.' },
      cost_usd: 0,
      pagesScraped: aggregation.pagesScraped,
    };
  }

  const { parsed, costUsd, error } = await runHaikuExtraction(prompt, {
    maxTurns: 3,
    maxBudgetUsd: 0.25,
  });

  if (!parsed) {
    telemetryLog({
      event: 'niche_extract_failed',
      company,
      domain,
      industry,
      duration_ms: Date.now() - t0,
      cost_cents: Math.round(costUsd * 100),
      html_bytes: richHtml.length,
      pages_scraped: aggregation.pagesScraped,
      error,
      path: 'website',
    });
    return {
      result: { ...EMPTY_NICHE_RESULT, unique_positioning: error },
      cost_usd: costUsd,
      pagesScraped: aggregation.pagesScraped,
    };
  }

  const safe = sanitize(parsed);

  telemetryLog({
    event: 'niche_extract_complete',
    company,
    domain,
    industry,
    duration_ms: Date.now() - t0,
    cost_cents: Math.round(costUsd * 100),
    html_bytes: richHtml.length,
    pages_scraped: aggregation.pagesScraped,
    home_recovered_by_crawl4ai: aggregation.homeRecoveredByCrawl4AI || false,
    niche_match: safe.niche_match,
    confidence: safe.niche_match_confidence,
    has_apollo_data: apolloDataPresent,
    path: 'website',
  });

  return { result: safe, cost_usd: costUsd, pagesScraped: aggregation.pagesScraped };
}

module.exports = { extractNicheSignals, TARGET_NICHES, EMPTY_NICHE_RESULT, VERSION };

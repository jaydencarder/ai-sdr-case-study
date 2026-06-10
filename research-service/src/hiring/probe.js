// services/research-service/src/hiring/probe.js
// Hiring signal waterfall: Greenhouse API first, then careers-page HTTP probe.
// Returns raw data that the hiring-enrichment Haiku subagent then parses, OR null.
// RESEARCH-03 - reference docs in Plan 2.

async function probeGreenhouse(company) {
  if (!company) return null;
  const normalized = company.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const slugs = [
    normalized.replace(/\s+/g, ''),
    normalized.split(/\s+/)[0],
    normalized.replace(/\s+/g, '-'),
  ].filter(Boolean);

  for (const slug of [...new Set(slugs)]) {
    try {
      const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data.jobs && data.jobs.length > 0) {
        return {
          source: 'greenhouse',
          slug,
          job_count: data.jobs.length,
          jobs: data.jobs.slice(0, 5).map(j => ({
            title: j.title,
            location: j.location?.name || null,
            updated_at: j.updated_at || null,
          })),
        };
      }
    } catch (_e) { /* try next slug */ }
  }
  return null;
}

async function probeCareersPage(domain) {
  if (!domain) return null;
  const paths = ['/careers', '/jobs', '/company/careers', '/about/careers', '/join-us', '/open-positions'];
  const hiringKeywords = /hiring|open positions|join our team|apply now|we are hiring|current openings|we're hiring/i;

  for (const path of paths) {
    try {
      const res = await fetch(`https://${domain}${path}`, {
        signal: AbortSignal.timeout(10_000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AuxoResearch/1.0)' },
      });
      if (!res.ok) continue;
      const html = await res.text();
      if (hiringKeywords.test(html)) {
        return {
          source: 'careers-page',
          url: `https://${domain}${path}`,
          raw_html_snippet: html.substring(0, 5000),
        };
      }
    } catch (_e) { /* try next path */ }
  }
  return null;
}

async function probeHiring(domain, company) {
  const greenhouse = await probeGreenhouse(company).catch(() => null);
  if (greenhouse) return greenhouse;
  const careers = await probeCareersPage(domain).catch(() => null);
  if (careers) return careers;
  return null;
}

module.exports = { probeHiring, probeGreenhouse, probeCareersPage };

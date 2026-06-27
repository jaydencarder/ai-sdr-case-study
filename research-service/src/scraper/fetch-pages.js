// services/research-service/src/scraper/fetch-pages.js
// v0.5.0 (2026-05-13): Crawl4AI integration with direct-fetch fallback.
//
// Why this version:
//   v0.4.0 used plain `fetch()` for the home + internal pages. That works for
//   server-rendered marketing sites but FAILS on modern JS-rendered (React /
//   Next.js / Vue) sites - they return a near-empty shell with no useful content.
//   Today's deferred contacts had this pattern: niche_match=null because the
//   extractor saw "Website content unavailable for analysis."
//
// What changed:
//   1. Crawl4AI Docker container at http://172.17.0.1:11235 renders JS and
//      returns the post-hydration HTML, plus a clean markdown version.
//   2. Internal page fetches now try Crawl4AI first; fall back to plain fetch
//      if Crawl4AI is unreachable or times out.
//   3. If the home HTML received from n8n looks sparse (likely a JS shell),
//      we re-fetch via Crawl4AI before discovering internal links.
//
// Reverts safely: if Crawl4AI is down the module degrades to v0.4.0 behavior.

const TARGET_PATHS = [
  "/about",
  "/about-us",
  "/services",
  "/capabilities",
  "/our-services",
  "/what-we-do",
  "/projects",
  "/portfolio",
  "/our-work",
  "/work",
  "/markets",
  "/sectors",
  "/industries",
  "/team",
  "/our-team",
  "/expertise",
  "/equipment",
  "/fleet",
];

const MAX_PAGES = 4;
const FETCH_TIMEOUT_MS = 8000;
const CRAWL4AI_TIMEOUT_MS = 15000;
const MAX_TOTAL_HTML = 80_000;
const MIN_PAGE_BYTES = 200;
const USER_AGENT =
  "Mozilla/5.0 (compatible; AuxoResearch/0.5; +https://auxoagency.co/research-bot)";

// research-service runs natively on the VPS via PM2 (not in Docker), so it
// reaches the Crawl4AI container via 127.0.0.1. n8n callers reach research-service
// via the Docker bridge (172.17.0.1) - that's a different hop.
const CRAWL4AI_URL = process.env.CRAWL4AI_URL || "http://127.0.0.1:11235";

// Bounded retry-with-backoff for transient network failures (v0.6.x):
//   A single 5xx / socket reset / abort used to silently drop a page from the
//   aggregated brief. We now retry up to 2 times (3 attempts total) on TRANSIENT
//   failures only - thrown network/abort/timeout errors and HTTP 5xx responses.
//   HTTP 4xx is permanent (a 404/403 won't self-heal), so it returns null with
//   zero retries. Backoff is exponential (~300ms then ~900ms) plus jitter.
const MAX_FETCH_ATTEMPTS = 3; // 1 initial attempt + 2 retries
const DEFAULT_RETRY_BASE_MS = 300;

/** Promise-based sleep. setTimeout only - no new dependency. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Backoff base is read per-call so tests can neutralise the wait by setting
// FETCH_RETRY_BASE_MS=0; production leaves it unset and uses ~300ms.
function backoffMs(retryIndex) {
  const raw = Number(process.env.FETCH_RETRY_BASE_MS);
  const base = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RETRY_BASE_MS;
  const exponential = base * Math.pow(3, retryIndex); // ~300, ~900
  const jitter = Math.random() * base;
  return exponential + jitter;
}

// A failure that must NOT be retried (e.g. an HTTP 4xx). The retry wrapper
// catches it and returns null immediately.
class PermanentFetchFailure extends Error {}

/**
 * Run `attempt` (one fetch + parse) with bounded retry-with-backoff.
 *   - returns the attempt's value on success (including a benign null);
 *   - retries on any thrown TRANSIENT error (network/abort/timeout, HTTP 5xx)
 *     up to MAX_FETCH_ATTEMPTS, sleeping with exponential backoff + jitter;
 *   - returns null immediately on PermanentFetchFailure (HTTP 4xx);
 *   - returns null after the final attempt is exhausted.
 * `attempt` is responsible for its own per-attempt AbortController/timeout, so
 * each retry gets a fresh controller and total time stays bounded.
 */
async function fetchWithRetry(attempt) {
  for (let i = 0; i < MAX_FETCH_ATTEMPTS; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (err instanceof PermanentFetchFailure) return null;
      if (i >= MAX_FETCH_ATTEMPTS - 1) return null; // exhausted
      await sleep(backoffMs(i));
    }
  }
  return null;
}

/**
 * Detect whether HTML looks "sparse" - i.e. likely a JS shell that hasn't
 * rendered any actual content. Strips script/style and checks residual text.
 */
function isHtmlSparse(html) {
  if (!html) return true;
  if (html.length < 800) return true;
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length < 200;
}

/**
 * Fetch a URL via Crawl4AI. Returns rendered HTML or null on failure/timeout.
 */
async function fetchPageWithCrawl4AI(url) {
  return fetchWithRetry(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CRAWL4AI_TIMEOUT_MS);
    try {
      const res = await fetch(`${CRAWL4AI_URL}/crawl`, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls: [url], priority: 10 }),
      });
      if (!res.ok) {
        // 4xx is permanent; 5xx is transient (retry).
        if (res.status >= 400 && res.status < 500) {
          throw new PermanentFetchFailure(`crawl4ai ${res.status}`);
        }
        throw new Error(`crawl4ai ${res.status}`);
      }
      const data = await res.json();
      const result = data?.results?.[0];
      if (!result || !result.success) return null;
      return result.html || null;
    } finally {
      clearTimeout(timeout);
    }
  });
}

/**
 * Fetch a URL directly via fetch(). Returns HTML text or null on failure.
 */
async function fetchPageDirect(url) {
  return fetchWithRetry(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
        },
        redirect: "follow",
      });
      if (!res.ok) {
        // 4xx is permanent; 5xx is transient (retry).
        if (res.status >= 400 && res.status < 500) {
          throw new PermanentFetchFailure(`http ${res.status}`);
        }
        throw new Error(`http ${res.status}`);
      }
      const text = await res.text();
      if (typeof text !== "string") return null;
      return text;
    } finally {
      clearTimeout(timeout);
    }
  });
}

/**
 * Fetch with Crawl4AI primary, direct fetch fallback. Returns HTML or null.
 */
async function fetchPage(url) {
  const viaCrawl = await fetchPageWithCrawl4AI(url);
  if (viaCrawl && viaCrawl.length >= MIN_PAGE_BYTES) {
    return viaCrawl;
  }
  return fetchPageDirect(url);
}

function discoverInternalPages(homeHtml, domain) {
  if (!homeHtml || !domain) return [];

  const host = String(domain)
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "")
    .toLowerCase();
  const hostNoWww = host.replace(/^www\./, "");

  const linkRegex = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  const found = new Map();
  let match;

  while ((match = linkRegex.exec(homeHtml)) !== null) {
    const href = match[1].trim();
    if (!href) continue;
    if (
      href.startsWith("#") ||
      href.startsWith("mailto:") ||
      href.startsWith("tel:")
    )
      continue;
    if (href.startsWith("javascript:")) continue;

    let url;
    try {
      url = new URL(href, `https://${host}`);
    } catch {
      continue;
    }

    const linkHost = url.hostname.toLowerCase().replace(/^www\./, "");
    if (linkHost !== hostNoWww) continue;

    const path = url.pathname.toLowerCase().replace(/\/$/, "");
    const cleanUrl = url.toString().split("?")[0].split("#")[0];

    const priority = TARGET_PATHS.findIndex(
      (tp) => path === tp || path.endsWith(tp),
    );

    if (priority !== -1) {
      const existing = found.get(cleanUrl);
      if (existing === undefined || priority < existing) {
        found.set(cleanUrl, priority);
      }
    }
  }

  return Array.from(found.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([url]) => url)
    .slice(0, MAX_PAGES);
}

/**
 * Aggregate home + internal pages into a single labeled blob for the extractor.
 * v0.5: re-fetches sparse home pages via Crawl4AI before link discovery.
 *
 * @param {object} params
 * @param {string} params.homeHtml - Home-page HTML received from n8n
 * @param {string} params.domain - Prospect's domain
 * @returns {Promise<{aggregatedHtml: string, pagesScraped: number, urls: string[], homeRecoveredByCrawl4AI: boolean}>}
 */
async function aggregatePages({ homeHtml, domain }) {
  let homeHtmlFinal = homeHtml || "";
  let homeRecoveredByCrawl4AI = false;

  // If the home page looks sparse (JS shell), try Crawl4AI to render it
  if (isHtmlSparse(homeHtmlFinal) && domain) {
    const recovered = await fetchPageWithCrawl4AI(`https://${domain}`);
    if (recovered && !isHtmlSparse(recovered)) {
      homeHtmlFinal = recovered;
      homeRecoveredByCrawl4AI = true;
      console.log(
        `[fetch-pages v0.5] home recovered via Crawl4AI for ${domain} ` +
          `(was ${homeHtml?.length || 0} bytes -> ${recovered.length} bytes)`,
      );
    }
  }

  if (!homeHtmlFinal) {
    return {
      aggregatedHtml: "",
      pagesScraped: 0,
      urls: [],
      homeRecoveredByCrawl4AI,
    };
  }

  const internalUrls = discoverInternalPages(homeHtmlFinal, domain);

  const fetched =
    internalUrls.length > 0
      ? await Promise.allSettled(internalUrls.map(fetchPage))
      : [];

  const sections = [
    { url: "HOME", html: String(homeHtmlFinal).substring(0, 35_000) },
  ];
  let totalLength = sections[0].html.length;

  for (let i = 0; i < internalUrls.length; i++) {
    const res = fetched[i];
    if (res.status !== "fulfilled" || !res.value) continue;

    const remaining = MAX_TOTAL_HTML - totalLength;
    if (remaining <= 0) break;

    const sliced = String(res.value).substring(0, Math.min(15_000, remaining));
    if (sliced.length < MIN_PAGE_BYTES) continue;

    sections.push({ url: internalUrls[i], html: sliced });
    totalLength += sliced.length;
  }

  const aggregatedHtml = sections
    .map((s) => `--- PAGE: ${s.url} ---\n${s.html}`)
    .join("\n\n");

  return {
    aggregatedHtml: aggregatedHtml.substring(0, MAX_TOTAL_HTML),
    pagesScraped: sections.length,
    urls: sections.map((s) => s.url),
    homeRecoveredByCrawl4AI,
  };
}

module.exports = {
  aggregatePages,
  discoverInternalPages,
  isHtmlSparse,
  fetchPageWithCrawl4AI,
};

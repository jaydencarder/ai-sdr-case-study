// research-service/src/scraper/fetch-pages.test.js
//
// Unit tests for bounded retry-with-backoff in the two network fetchers.
// Mocks global `fetch` - no real network. Backoff sleep is neutralised by
// setting FETCH_RETRY_BASE_MS=0 BEFORE requiring the module, so the suite
// does not actually wait ~1.2s per retry case.

process.env.FETCH_RETRY_BASE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");

const { fetchPageWithCrawl4AI, aggregatePages } = require("./fetch-pages");

const realFetch = global.fetch;

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function crawlOk(html) {
  return jsonResponse(200, { results: [{ success: true, html }] });
}

function withFetch(impl, fn) {
  global.fetch = impl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      global.fetch = realFetch;
    });
}

test("fetchPageWithCrawl4AI: success on first try makes exactly one attempt", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return crawlOk("<html><body>hello world content</body></html>");
    },
    async () => {
      const result = await fetchPageWithCrawl4AI("https://example.com");
      assert.strictEqual(calls, 1, "should not retry on success");
      assert.ok(result, "should return non-null html");
      assert.match(result, /hello world content/);
    },
  );
});

test("fetchPageWithCrawl4AI: retries a transient 5xx then succeeds (>1 attempt, non-null)", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      if (calls < 2) return jsonResponse(503, "service unavailable");
      return crawlOk("<html><body>recovered content here</body></html>");
    },
    async () => {
      const result = await fetchPageWithCrawl4AI("https://example.com");
      assert.ok(calls > 1, `expected more than one attempt, got ${calls}`);
      assert.ok(result, "should eventually return non-null html");
      assert.match(result, /recovered content here/);
    },
  );
});

test("fetchPageWithCrawl4AI: retries a thrown network error then succeeds", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      if (calls < 2) throw new Error("socket hang up");
      return crawlOk("<html><body>after a reset</body></html>");
    },
    async () => {
      const result = await fetchPageWithCrawl4AI("https://example.com");
      assert.ok(calls > 1, `expected retry after thrown error, got ${calls}`);
      assert.ok(result, "should recover after a transient throw");
    },
  );
});

test("fetchPageWithCrawl4AI: a 404 (4xx) is permanent - one attempt, null", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse(404, "not found");
    },
    async () => {
      const result = await fetchPageWithCrawl4AI("https://example.com");
      assert.strictEqual(calls, 1, "4xx must not be retried");
      assert.strictEqual(result, null);
    },
  );
});

test("fetchPageWithCrawl4AI: gives up after max attempts (capped at 3) on persistent 5xx", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return jsonResponse(500, "boom");
    },
    async () => {
      const result = await fetchPageWithCrawl4AI("https://example.com");
      assert.strictEqual(calls, 3, "should cap at 3 attempts (2 retries)");
      assert.strictEqual(result, null);
    },
  );
});

test("aggregatePages: fetchPage Crawl4AI->direct fallback still works", async () => {
  // A non-sparse home page with one internal /about link.
  const homeHtml =
    "<html><head><title>Acme Co</title></head><body>" +
    '<nav><a href="/about">About us</a></nav>' +
    "<p>" +
    "Acme builds widgets for industrial clients. ".repeat(40) +
    "</p>" +
    "</body></html>";
  const aboutBody =
    "<html><body><h1>About Acme</h1>" +
    "<p>" +
    "We are a family owned machine shop since 1985. ".repeat(20) +
    "</p>" +
    "</body></html>";

  let crawlCalls = 0;
  let directCalls = 0;
  await withFetch(
    async (url) => {
      if (String(url).includes("/crawl")) {
        // Crawl4AI is reachable but cannot render -> fetchPage should fall back.
        crawlCalls++;
        return jsonResponse(200, { results: [{ success: false }] });
      }
      directCalls++;
      return jsonResponse(200, aboutBody);
    },
    async () => {
      const out = await aggregatePages({ homeHtml, domain: "acme.example" });
      assert.ok(crawlCalls >= 1, "Crawl4AI should be tried first");
      assert.ok(directCalls >= 1, "direct fetch fallback should run");
      assert.strictEqual(out.pagesScraped, 2, "home + the about page");
      assert.match(out.aggregatedHtml, /About Acme/);
    },
  );
});

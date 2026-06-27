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

// A non-sparse home page carrying exactly one internal /about link, plus a
// substantial about page. Used to drive the DIRECT fetcher through the
// production aggregatePages -> fetchPage -> (crawl miss) -> fetchPageDirect
// path so its 5xx-retry / 4xx-permanent / 3-attempt-cap classification is
// actually exercised (not just the Crawl4AI fetcher's).
function homePageWithAboutLink() {
  return (
    "<html><head><title>Acme Co</title></head><body>" +
    '<nav><a href="/about">About us</a></nav>' +
    "<p>" +
    "Acme builds widgets for industrial clients. ".repeat(40) +
    "</p>" +
    "</body></html>"
  );
}
function aboutPageBody() {
  return (
    "<html><body><h1>About Acme</h1>" +
    "<p>" +
    "We are a family owned machine shop since 1985. ".repeat(20) +
    "</p>" +
    "</body></html>"
  );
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
  const homeHtml = homePageWithAboutLink();
  const aboutBody = aboutPageBody();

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

// --- DIRECT fetcher retry/classification, exercised via the production path ---
// These drive aggregatePages -> fetchPage, where Crawl4AI is reachable but
// returns a non-renderable result so fetchPage falls back to fetchPageDirect.
// That makes the direct fetcher's transient-retry behavior observable through
// `directCalls`, which the prior attempt never covered.

test("aggregatePages: DIRECT fetcher retries a transient 5xx then succeeds (>1 direct attempt)", async () => {
  const homeHtml = homePageWithAboutLink();
  const aboutBody = aboutPageBody();

  let directCalls = 0;
  await withFetch(
    async (url) => {
      if (String(url).includes("/crawl")) {
        return jsonResponse(200, { results: [{ success: false }] });
      }
      directCalls++;
      // 503, 503, then 200 -> direct fetcher must retry twice then recover.
      if (directCalls < 3) return jsonResponse(503, "service unavailable");
      return jsonResponse(200, aboutBody);
    },
    async () => {
      const out = await aggregatePages({ homeHtml, domain: "acme.example" });
      assert.ok(
        directCalls > 1,
        `direct fetcher must retry the 5xx, got ${directCalls} attempt(s)`,
      );
      assert.strictEqual(
        directCalls,
        3,
        "two retries then success = 3 attempts",
      );
      assert.strictEqual(
        out.pagesScraped,
        2,
        "home + the recovered about page",
      );
      assert.match(out.aggregatedHtml, /About Acme/);
    },
  );
});

test("aggregatePages: DIRECT fetcher treats a 404 as permanent (exactly 1 attempt, page dropped)", async () => {
  const homeHtml = homePageWithAboutLink();

  let directCalls = 0;
  await withFetch(
    async (url) => {
      if (String(url).includes("/crawl")) {
        return jsonResponse(200, { results: [{ success: false }] });
      }
      directCalls++;
      return jsonResponse(404, "not found");
    },
    async () => {
      const out = await aggregatePages({ homeHtml, domain: "acme.example" });
      assert.strictEqual(
        directCalls,
        1,
        "a 4xx is permanent - the direct fetcher must NOT retry it",
      );
      assert.strictEqual(
        out.pagesScraped,
        1,
        "only home; the 404 page is dropped",
      );
    },
  );
});

test("aggregatePages: DIRECT fetcher caps at 3 attempts on a persistent 5xx then gives up", async () => {
  const homeHtml = homePageWithAboutLink();

  let directCalls = 0;
  await withFetch(
    async (url) => {
      if (String(url).includes("/crawl")) {
        return jsonResponse(200, { results: [{ success: false }] });
      }
      directCalls++;
      return jsonResponse(500, "boom");
    },
    async () => {
      const out = await aggregatePages({ homeHtml, domain: "acme.example" });
      assert.strictEqual(
        directCalls,
        3,
        "direct fetcher caps at 3 attempts (2 retries) - no unbounded loop",
      );
      assert.strictEqual(
        out.pagesScraped,
        1,
        "about page dropped after retries exhausted",
      );
    },
  );
});

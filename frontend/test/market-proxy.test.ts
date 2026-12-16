// The market-data fallback: when the browser cannot reach a venue (region
// block, corporate proxy, CORS), the page asks its own server for the same
// klines page. No DOM, no network — `fetch` is stubbed.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { downloadBars, downloadTicker, proxyKlineUrl, proxyTickerUrl, RateLimitedError, resolveExchange } from "../src/market/exchanges.ts";
import { apiUrl, wsUrl } from "../src/websocket/origins.ts";

const ORIGIN = "http://127.0.0.1:19010";
const realFetch = globalThis.fetch;
const calls: string[] = [];

function binancePage(rows: number): string {
  return JSON.stringify(
    Array.from({ length: rows }, (_, i) => [
      1_700_000_000_000 + i * 300_000,
      "100.0",
      "101.0",
      "99.0",
      "100.5",
      "10.0",
    ]),
  );
}

beforeEach(() => {
  calls.length = 0;
  // `apiUrl()` reads the origin the server injected into index.html.
  (globalThis as unknown as { window: unknown }).window = {
    __SIMCCXT_ORIGIN__: ORIGIN,
    location: { hostname: "127.0.0.1", protocol: "http:", host: "127.0.0.1:19010" },
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe("market fallback proxy", () => {
  it("builds the same request on the server's own origin", () => {
    const url = proxyKlineUrl("http://127.0.0.1:19010/", {
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1000,
      endMs: 2000,
      limit: 1000,
    });
    assert.equal(
      url,
      "http://127.0.0.1:19010/api/market/klines?exchange=binance&symbol=BTC%2FUSDT&start_ms=1000&end_ms=2000&limit=1000",
    );
  });

  it("downloads BingX bars with a hyphen pair and parses its data array", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      assert.ok(url.startsWith("https://open-api.bingx.com/"));
      assert.match(url, /symbol=BTC-USDT/);
      return new Response(
        JSON.stringify({
          code: 0,
          data: [[1_700_000_000_000, "100.0", "101.0", "99.0", "100.5", "10.0", 0, "0"]],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "bingx",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0][4], 100.5);
    // 2023 is older than BingX's 24 h cut-off: the history endpoint is used.
    assert.ok(calls[0].includes("/openApi/market/his/v1/kline?"));
  });

  it("reads a BingX watchlist quote", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ code: 0, data: [{ symbol: "BTC-USDT", price: "123.45" }] }),
        { status: 200 },
      )) as typeof fetch;
    assert.equal(await downloadTicker("bingx", "BTC/USDT"), 123.45);
  });

  it("falls back to the BingX perpetual for a delisted spot pair", async () => {
    const step = 300_000;
    const start = 1_700_000_000_000;
    const end = start + 10 * step;
    const calls: string[] = [];
    const swapPage = JSON.stringify({
      code: 0,
      data: Array.from({ length: 10 }, (_, i) => ({
        time: end - (i + 1) * step,
        open: "1",
        high: "2",
        low: "0.5",
        close: "1.5",
        volume: "10",
      })),
    });
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      // The browser cannot reach BingX directly in this test, and the spot
      // pair is delisted on both the direct and the proxied path.
      if (url.startsWith("https://open-api.bingx.com/openApi/swap/")) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("market=swap")) {
        return new Response(swapPage, { status: 200 });
      }
      return new Response(
        JSON.stringify({ code: 100204, msg: "symbol not found.", data: [] }),
        { status: 200 },
      );
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "bingx",
      symbol: "IDOL/USDT",
      startMs: start,
      endMs: end,
    });

    assert.equal(rows.length, 10);
    assert.equal(rows[0][0], start);
    assert.equal(rows[rows.length - 1][0], end - step);
    assert.ok(calls.some((url) => url.includes("market=swap")));
  });

  it("reads the BingX perpetual quote when spot is delisted", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/swap/v2/quote/ticker")) {
        return new Response(
          JSON.stringify({ code: 0, data: { symbol: "IDOL-USDT", lastPrice: "0.023488" } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ code: 100204, msg: "symbol not found.", data: [] }),
        { status: 200 },
      );
    }) as typeof fetch;

    assert.equal(await downloadTicker("bingx", "IDOL/USDT"), 0.023488);
    assert.ok(calls[0].includes("/spot/v2/ticker/price"));
    assert.ok(calls.some((url) => url.includes("/swap/v2/quote/ticker")));
  });

  it("retries a transient BingX throttle instead of failing the quote", async () => {
    // BingX answers bursts with code 100410 / 请稍后重试 ("try again later"):
    // the same request succeeds a moment later, so it must be retried.
    let hits = 0;
    globalThis.fetch = (async () => {
      hits += 1;
      if (hits < 3) {
        return new Response(JSON.stringify({ code: 100410, msg: "请稍后重试" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ code: 0, data: [{ symbol: "BTC-USDT", price: "45031.28" }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    assert.equal(await downloadTicker("bingx", "BTC/USDT"), 45031.28);
    assert.equal(hits, 3);
  });

  it("retries a throttled BingX klines page and then downloads it", async () => {
    let hits = 0;
    globalThis.fetch = (async () => {
      hits += 1;
      if (hits === 1) {
        return new Response(JSON.stringify({ code: 100410, msg: "请稍后重试" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: [[1_700_000_000_000, "100.0", "101.0", "99.0", "100.5", "10.0"]],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "bingx",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0][4], 100.5);
    assert.ok(hits >= 2); // first hit was the throttle, then the retry
  });

  it("probes the venues in parallel and picks the first success in order", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      // The server fallback is not available in this test: a direct miss is a
      // miss for that venue.
      if (url.includes("127.0.0.1")) throw new TypeError("proxy offline");
      if (url.includes("binance")) {
        // Both Binance hosts answer "this pair does not exist".
        return new Response(JSON.stringify({ code: -1121, msg: "Invalid symbol" }), { status: 200 });
      }
      if (url.includes("api.bybit.com")) {
        return new Response(JSON.stringify({ retCode: 10001, retMsg: "params error" }), { status: 200 });
      }
      if (url.includes("okx.com")) {
        return new Response(JSON.stringify({ code: "0", data: [{ last: "5.0" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: [{ price: "6.0" }] }), { status: 200 });
    }) as typeof fetch;

    assert.equal(await resolveExchange("XYZ/USDT", "binance"), "okx");
    // Every venue is probed at once (a blocked one must not add seconds), and
    // the selected venue wins the tie when several list the coin.
    assert.ok(calls.some((url) => url.includes("data-api.binance.vision")));
    assert.ok(calls.some((url) => url.includes("api.bybit.com")));
    assert.ok(calls.some((url) => url.includes("okx.com")));
    assert.ok(calls.some((url) => url.includes("bingx.com")));
  });

  it("walks OKX history backwards, page by page", async () => {
    const step = 300_000;
    const end = 200 * step;
    const afterCalls: number[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      const after = Number(url.searchParams.get("after"));
      afterCalls.push(after);
      // OKX returns bars immediately OLDER than `after`, newest first.
      const data = Array.from({ length: 100 }, (_, i) => {
        const ts = after - (i + 1) * step;
        return [String(ts), "100", "101", "99", "100.5", "10"];
      }).filter((row) => Number(row[0]) >= 0);
      return new Response(JSON.stringify({ code: "0", data }), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "okx",
      symbol: "BTC/USDT",
      startMs: 0,
      endMs: end,
    });

    assert.equal(rows.length, 200);
    assert.equal(rows[0][0], 0);
    assert.equal(rows[rows.length - 1][0], end - step);
    assert.deepEqual(afterCalls, [end, 100 * step]);
  });

  it("retries through the server when the venue is unreachable", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://data-api.binance.vision/")
        || url.startsWith("https://api.binance.com/")) {
        throw new TypeError("Failed to fetch");
      }
      assert.ok(url.startsWith(`${ORIGIN}/api/market/klines?`));
      return new Response(binancePage(1), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0][4], 100.5);
    // The mirror first, then the canonical host, then our server.
    assert.equal(calls.length, 3);
    assert.ok(calls[0].startsWith("https://data-api.binance.vision/"));
    assert.ok(calls[1].startsWith("https://api.binance.com/"));
    assert.ok(calls[2].startsWith(`${ORIGIN}/api/market/klines?`));
  });

  it("uses the Binance public mirror instead of the region-blocked host", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      assert.ok(url.startsWith("https://data-api.binance.vision/"));
      return new Response(binancePage(1), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
    });

    assert.equal(rows.length, 1);
    assert.equal(calls.length, 1);
  });

  it("falls back to api.binance.com when the mirror itself is down", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://data-api.binance.vision/")) {
        throw new TypeError("mirror offline");
      }
      assert.ok(url.startsWith("https://api.binance.com/"));
      return new Response(binancePage(1), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
    });

    assert.equal(rows.length, 1);
    assert.equal(calls.length, 2);
  });

  it("never reroutes a rate limit: that is not an outage", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      calls.push(String(input));
      return new Response("{}", { status: 429 });
    }) as typeof fetch;

    await assert.rejects(
      downloadBars({
        exchange: "binance",
        symbol: "BTC/USDT",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_300_000,
      }),
      (error: unknown) => error instanceof RateLimitedError,
    );
    assert.equal(calls.length, 1);
  });

  it("reports both failures when neither path works", async () => {    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://")) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ error: "venue request failed: blocked" }), {
        status: 502,
      });
    }) as typeof fetch;

    await assert.rejects(
      downloadBars({
        exchange: "binance",
        symbol: "BTC/USDT",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_300_000,
      }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /нет связи с (data-api\.binance\.vision|api\.binance\.com)/);
        assert.match(message, /через сервер тоже не вышло/);
        return true;
      },
    );
  });

  it("prefers the server's shared cache when asked, without touching the venue", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      assert.ok(url.startsWith(`${ORIGIN}/api/market/klines?`));
      return new Response(binancePage(1), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
      preferProxy: true,
    });

    assert.equal(rows.length, 1);
    assert.equal(calls.length, 1);
  });

  it("falls back to the venue directly when the preferred server path is down", async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith(`${ORIGIN}/api/market/klines?`)) {
        throw new TypeError("server offline");
      }
      assert.ok(url.startsWith("https://data-api.binance.vision/")
        || url.startsWith("https://api.binance.com/"));
      return new Response(binancePage(1), { status: 200 });
    }) as typeof fetch;

    const rows = await downloadBars({
      exchange: "binance",
      symbol: "BTC/USDT",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_300_000,
      preferProxy: true,
    });

    assert.equal(rows.length, 1);
    assert.ok(calls.length >= 2);
    assert.ok(calls[0].startsWith(`${ORIGIN}/api/market/klines?`));
    assert.ok(calls.slice(1).some((url) => url.startsWith("https://")));
  });

  it("fetches a watchlist quote through the server too", async () => {
    assert.equal(
      proxyTickerUrl(ORIGIN, { exchange: "bybit", symbol: "ETH/USDT" }),
      `${ORIGIN}/api/market/ticker?exchange=bybit&symbol=ETH%2FUSDT`,
    );

    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://data-api.binance.vision/")
        || url.startsWith("https://api.binance.com/")) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(JSON.stringify({ price: "123.45" }), { status: 200 });
    }) as typeof fetch;

    assert.equal(await downloadTicker("binance", "BTC/USDT"), 123.45);
    assert.equal(calls.length, 3);
    assert.ok(calls[2].startsWith(`${ORIGIN}/api/market/ticker?`));
  });
});

describe("api origin behind a proxy", () => {
  const w = globalThis as unknown as { window?: unknown };

  it("keeps the API on the page's own host when the socket shares it", () => {
    // `ssh -R 5173:localhost:19010`: the page and the socket are both on
    // :5173, so `/api/*` is on :5173 as well — NOT :5174.
    w.window = {
      location: {
        hostname: "130.49.178.95",
        host: "130.49.178.95:5173",
        origin: "http://130.49.178.95:5173",
        protocol: "http:",
      },
    };
    assert.equal(wsUrl(), "ws://130.49.178.95:5173");
    assert.equal(apiUrl(), "http://130.49.178.95:5173");
  });

  it("still points the API at ws_port + 1 in local vite dev", () => {
    w.window = {
      location: {
        hostname: "localhost",
        host: "localhost:5173",
        origin: "http://localhost:5173",
        protocol: "http:",
      },
    };
    assert.equal(wsUrl(), "ws://127.0.0.1:9001");
    assert.equal(apiUrl(), "http://127.0.0.1:9002");
  });
});

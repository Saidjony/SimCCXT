// The coin catalog: what the venues actually list. Pure ranking plus one
// merge test with a stubbed network; no real browser storage or requests.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadCatalog, readCatalogCache, searchCatalog } from "../src/market/catalog.ts";
import type { CatalogEntry } from "../src/market/catalog.ts";

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;

class MemoryStorage {
  readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

beforeEach(() => {
  (globalThis as unknown as { window: unknown }).window = { localStorage: new MemoryStorage() };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as unknown as { window?: unknown }).window = realWindow;
});

const entries: CatalogEntry[] = [
  { symbol: "PEPE/USDT", venues: ["binance", "okx"], last: 0.00001 },
  { symbol: "1000PEPE/USDT", venues: ["bingx"], last: 0.01 },
  { symbol: "SHIB/USDT", venues: ["binance"], last: 0.00002 },
  { symbol: "1000SHIB/USDT", venues: ["binance"], last: 0.02 },
  { symbol: "BTC/USDT", venues: ["binance"], last: 100 },
  { symbol: "ETH/BTC", venues: ["okx"], last: 0.05 },
];

describe("searchCatalog", () => {
  it("puts the exact base before contract-multiplier variants", () => {
    assert.deepEqual(
      searchCatalog(entries, "pepe").map((entry) => entry.symbol),
      ["PEPE/USDT", "1000PEPE/USDT"],
    );
    assert.deepEqual(
      searchCatalog(entries, "shib").map((entry) => entry.symbol),
      ["SHIB/USDT", "1000SHIB/USDT"],
    );
  });

  it("prefers the USDT pair over USDC for the same base", () => {
    const stablecoins: CatalogEntry[] = [
      { symbol: "TON/USDC", venues: ["binance"], last: 1.6 },
      { symbol: "TON/USDT", venues: ["binance"], last: 1.6 },
    ];
    assert.deepEqual(
      searchCatalog(stablecoins, "ton").map((entry) => entry.symbol),
      ["TON/USDT", "TON/USDC"],
    );
  });

  it("understands exchange spellings, spaces and case", () => {
    assert.equal(searchCatalog(entries, "PEPEUSDT")[0]?.symbol, "PEPE/USDT");
    assert.equal(searchCatalog(entries, " 1000-pepe ")[0]?.symbol, "1000PEPE/USDT");
    assert.equal(searchCatalog(entries, "pepe/usdt")[0]?.symbol, "PEPE/USDT");
  });

  it("can match the quote when the letters run together", () => {
    assert.deepEqual(
      searchCatalog(entries, "btc").map((entry) => entry.symbol),
      ["BTC/USDT", "ETH/BTC"],
    );
  });

  it("returns nothing for an empty query and honours the limit", () => {
    assert.deepEqual(searchCatalog(entries, "   "), []);
    assert.equal(searchCatalog(entries, "usdt", 2).length, 2);
  });
});

describe("loadCatalog", () => {
  it("merges reachable venues, skips a blocked one and caches the result", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://data-api.binance.vision/")) {
        return new Response(
          JSON.stringify([
            { symbol: "PEPEUSDT", lastPrice: "0.00001", closeTime: Date.now() },
            { symbol: "BTCUSDT", lastPrice: "100", closeTime: Date.now() },
            // Delisted months ago but still present in the all-tickers list:
            // a stale last price must not become a suggestion.
            { symbol: "TONUSDT", lastPrice: "1.60", closeTime: Date.now() - 90 * 86_400_000 },
          ]),
          { status: 200 },
        );
      }
      if (url.startsWith("https://api.bybit.com/")) {
        throw new TypeError("region blocked");
      }
      if (url.includes("okx.com")) {
        return new Response(
          JSON.stringify({
            code: "0",
            data: [
              { instId: "PEPE-USDT", last: "0.000011" },
              { instId: "ETH-USDT", last: "2500" },
              // Non-USDT quotes are deliberately not catalogued.
              { instId: "ETH-BTC", last: "0.05" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("bingx.com")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [
              { symbol: "1000PEPE-USDT", price: "0.01" },
              { symbol: "BTC_USDT", price: "101" },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const catalog = await loadCatalog();

    assert.deepEqual(
      catalog.find((entry) => entry.symbol === "PEPE/USDT")?.venues,
      ["binance", "okx"],
    );
    assert.ok(catalog.some((entry) => entry.symbol === "1000PEPE/USDT"));
    assert.ok(catalog.some((entry) => entry.symbol === "BTC/USDT"));
    assert.ok(!catalog.some((entry) => entry.symbol === "ETH/BTC"));
    assert.ok(!catalog.some((entry) => entry.symbol === "TON/USDT"));
    // Binance is queried on the public mirror, never the blocked canonical host.
    assert.ok(calls.some((url) => url.startsWith("https://data-api.binance.vision/")));
    assert.ok(!calls.some((url) => url.startsWith("https://api.binance.com/")));
    // The next page load reads this without touching the network.
    assert.equal(readCatalogCache()?.length, catalog.length);
  });
});

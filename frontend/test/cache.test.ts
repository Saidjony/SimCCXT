// Provider cache rules, tested without a browser.
//
// OPFS, IndexedDB and `fetch` are replaced with in-memory fakes, so these tests
// pin down exactly what the user sees: a window is downloaded once, a reload or
// a coin switch costs nothing, cached data never refreshes while the coin stays
// in the watchlist, and a removed coin loses its cache so re-adding downloads
// it once again.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const BAR = 300_000;
const DAY = 86_400_000;

/** In-memory stand-in state, shared with the fakes that live on `globalThis`. */
interface Harness {
  files: Map<string, ArrayBuffer>;
  idbFiles: Map<string, ArrayBuffer>;
  manifest: Map<string, Array<{ from: number; to: number; freshUntil: number }>>;
  fetches: Array<{ symbol: string; start: number; end: number }>;
}
const harness: Harness = {
  files: new Map(),
  idbFiles: new Map(),
  manifest: new Map(),
  fetches: [],
};

function installBrowserFakes(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  // --- OPFS ---
  const navigatorStub = {
    storage: {
      async getDirectory() {
        return {
          async getFileHandle(name: string, options?: { create?: boolean }) {
            if (!harness.files.has(name) && !options?.create) throw new Error("NotFound");
            return {
              async getFile() {
                const buffer = harness.files.get(name);
                if (!buffer) throw new Error("NotFound");
                return { arrayBuffer: async () => buffer };
              },
              async createWritable() {
                let pending: ArrayBuffer = new ArrayBuffer(0);
                return {
                  async write(buffer: ArrayBuffer) {
                    pending = buffer;
                  },
                  async close() {
                    harness.files.set(name, pending);
                  },
                };
              },
            };
          },
          async removeEntry(name: string) {
            if (!harness.files.delete(name)) throw new Error("NotFound");
          },
          [Symbol.asyncIterator]: () => {
            const names = [...harness.files.keys()];
            let index = 0;
            return {
              async next() {
                return index < names.length
                  ? { done: false as const, value: [names[index++], {}] }
                  : { done: true as const, value: undefined };
              },
            };
          },
        };
      },
    },
  };

  // `navigator` already exists in Node; it is defined as a getter, so replace it.
  Object.defineProperty(globalThis, "navigator", {
    value: navigatorStub,
    configurable: true,
    writable: true,
  });

  // --- IndexedDB (only the tiny surface cache.ts uses) ---
  const openRequests: Array<{ onsuccess?: () => void }> = [];
  class FakeDb {
    objectStoreNames = { contains: () => true };
    transaction(storeName: string, mode: string) {
      const table = storeName === "files" ? harness.idbFiles : harness.manifest;
      const keyed = {
        get(key: string) {
          const request: Record<string, unknown> = {};
          queueMicrotask(() => {
            if (mode === "readonly") {
              request["result"] =
                storeName === "files"
                  ? table.get(key)
                  : harness.manifest.has(key)
                    ? { key, ranges: harness.manifest.get(key) }
                    : undefined;
              (request["onsuccess"] as () => void)?.();
            } else {
              (request["oncomplete"] as () => void)?.();
            }
          });
          return request;
        },
        getKey(key: string) {
          const request: Record<string, unknown> = {};
          queueMicrotask(() => {
            request["result"] = table.has(key) ? key : undefined;
            (request["onsuccess"] as () => void)?.();
          });
          return request;
        },
        put(recordOrBuffer: unknown, maybeKey?: string) {
          if (storeName === "files") {
            harness.idbFiles.set(String(maybeKey), recordOrBuffer as ArrayBuffer);
          } else {
            const record = recordOrBuffer as { key: string; ranges: unknown };
            harness.manifest.set(record.key, record.ranges as never);
          }
        },
        delete(key: string) {
          table.delete(key);
        },
        clear() {
          table.clear();
        },
        getAll() {
          const request: Record<string, unknown> = {};
          queueMicrotask(() => {
            request["result"] = [...harness.manifest.entries()].map(([key, ranges]) => ({ key, ranges }));
            (request["onsuccess"] as () => void)?.();
          });
          return request;
        },
      };
      const transaction: Record<string, unknown> = {
        objectStore: () => keyed,
        oncomplete: null as null | (() => void),
        onerror: null,
        onabort: null,
      };
      queueMicrotask(() => (transaction["oncomplete"] as (() => void) | null)?.());
      return transaction;
    }
  }
  g.indexedDB = {
    open() {
      const request: Record<string, unknown> = { result: new FakeDb() };
      openRequests.push(request as never);
      queueMicrotask(() => (request["onsuccess"] as () => void)?.());
      return request;
    },
  };

  // --- localStorage (provider pins the request window there) ---
  const storage = new Map<string, string>();
  g.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    },
  };

  // --- venue ---
  g.fetch = async (url: string) => {
    const query = new URL(url).searchParams;
    const symbol = query.get("symbol") ?? "";
    const start = Number(query.get("startTime"));
    const end = Number(query.get("endTime"));
    harness.fetches.push({ symbol, start, end });
    const rows: unknown[] = [];
    let ts = Math.ceil(start / BAR) * BAR;
    // At most one page (1000 bars), like the real venue.
    while (ts <= end && rows.length < 1000) {
      rows.push([ts, 100, 101, 99, 100.5, 1]);
      ts += BAR;
    }
    return { ok: true, json: async () => rows };
  };
}

let provider: typeof import("../src/market/provider.ts");

beforeEach(async () => {
  harness.files.clear();
  harness.idbFiles.clear();
  harness.manifest.clear();
  harness.fetches.length = 0;
  installBrowserFakes();
  provider = await import("../src/market/provider.ts");
  await provider.clearAllSeries();
  harness.fetches.length = 0;
});

afterEach(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.navigator;
  delete g.indexedDB;
  delete g.fetch;
  delete g.localStorage;
});

const WINDOW = { start: 20_000 * BAR, end: 21_700 * BAR };

describe("provider: download once", () => {
  it("downloads a window once and serves repeats from memory", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    const first = harness.fetches.length;
    assert.ok(first > 0, "the first load must hit the venue");

    const again = await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    assert.equal(harness.fetches.length, first, "a repeat must not fetch again");
    assert.ok(again.length > 0);
  });

  it("keeps a downloaded window across a simulated page reload (manifest only)", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    const first = harness.fetches.length;
    // A reload throws away all module state; only OPFS + IndexedDB survive.
    const fresh = await import(`../src/market/provider.ts?reload=${Date.now()}`);
    const rows = await fresh.loadBaseBars("binance", "BTC/USDT", WINDOW.start + BAR, WINDOW.end);
    assert.equal(harness.fetches.length, first, "a reload must not re-download");
    assert.ok(rows.length > 0);
  });

  it("does not extend or re-download a recent end-now window on reload", async () => {
    const end = Math.floor(Date.now() / BAR) * BAR;
    const start = end - 100 * BAR;
    for (const symbol of ["BTC/USDT", "ETH/USDT", "SOL/USDT", "XRP/USDT"]) {
      await provider.loadBaseBars("binance", symbol, start, end);
    }
    const before = harness.fetches.length;
    const fresh = await import(`../src/market/provider.ts?now=${Date.now()}`);
    await fresh.loadBaseBars("binance", "BTC/USDT", start, end);
    assert.equal(harness.fetches.length, before, "reload must not download a tail for the same window");
  });

  it("never refreshes a cached window, even after its old expiry day", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    const first = harness.fetches.length;
    // Older builds wrote an expiry day into the manifest; existing caches with
    // an expired value must also stay local for good.
    const key = "binance|BTC/USDT";
    const windows = harness.manifest.get(key)!;
    harness.manifest.set(key, windows.map((w) => ({ ...w, freshUntil: Date.now() - DAY })));
    const fresh = await import(`../src/market/provider.ts?expired=${Date.now()}`);
    const rows = await fresh.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    assert.equal(harness.fetches.length, first, "cached data must not refresh by age");
    assert.ok(rows.length > 0);
  });
});

describe("provider: disjoint windows (one per trade)", () => {
  // The diary asks for one small window around each trade, not for the days
  // between them. Each window must be downloaded and returned; treating the
  // first one as "covering" the rest left later trades with no candles.
  const SPAN = 100 * BAR;
  const first = { start: 30_000 * BAR, end: 30_000 * BAR + SPAN };
  const second = { start: 30_000 * BAR + 500 * BAR, end: 30_000 * BAR + 600 * BAR };

  it("downloads a window far after the first instead of reusing its bars", async () => {
    const a = await provider.loadBaseBars("binance", "BTC/USDT", first.start, first.end);
    assert.ok(a.length > 0, "the first window loads");
    const before = harness.fetches.length;

    const b = await provider.loadBaseBars("binance", "BTC/USDT", second.start, second.end);
    assert.ok(harness.fetches.length > before, "the later window must reach the venue");
    assert.ok(b.length > 0, "and must not come back empty");
    assert.equal(b[0][0], second.start);
    assert.ok(b[b.length - 1][0] > first.end, "its bars lie past the first window");
  });

  it("does not download the gap between the windows", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", first.start, first.end);
    await provider.loadBaseBars("binance", "BTC/USDT", second.start, second.end);
    for (const call of harness.fetches) {
      const insideFirst = call.start >= first.start && call.end <= first.end + BAR;
      const insideSecond = call.start >= second.start && call.end <= second.end + BAR;
      assert.ok(
        insideFirst || insideSecond,
        `fetch ${call.start}..${call.end} must stay inside a trade window`,
      );
    }
  });

  it("extends a window that overlaps the loaded bars", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", first.start, first.end);
    const before = harness.fetches.length;
    const overlap = { start: first.end - 50 * BAR, end: first.end + 50 * BAR };
    const rows = await provider.loadBaseBars("binance", "BTC/USDT", overlap.start, overlap.end);
    assert.ok(harness.fetches.length > before, "the missing tail is fetched");
    assert.ok(rows.some((row) => row[0] >= first.end), "bars past the first window are returned");
  });

  it("serves both windows after a reload without fetching", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", first.start, first.end);
    await provider.loadBaseBars("binance", "BTC/USDT", second.start, second.end);
    const before = harness.fetches.length;
    const fresh = await import(`../src/market/provider.ts?windows=${Date.now()}`);
    const a = await fresh.loadBaseBars("binance", "BTC/USDT", first.start, first.end);
    const b = await fresh.loadBaseBars("binance", "BTC/USDT", second.start, second.end);
    assert.equal(harness.fetches.length, before, "both windows survive the reload");
    assert.ok(a.length > 0 && b.length > 0);
  });
});

describe("provider: mergeRows", () => {
  const row = (ts: number, close: number): [number, number, number, number, number, number] =>
    [ts, close, close, close, close, 1];

  it("merges two sorted series linearly and keeps the newer duplicate", () => {
    const a = [row(0, 10), row(5, 11), row(10, 12)];
    const b = [row(5, 99), row(15, 13)];
    assert.deepEqual(provider.mergeRows(a, b), [
      row(0, 10),
      row(5, 99),
      row(10, 12),
      row(15, 13),
    ]);
  });

  it("handles either side empty and a full overlap", () => {
    const a = [row(0, 10), row(5, 11)];
    assert.deepEqual(provider.mergeRows(a, []), a);
    assert.deepEqual(provider.mergeRows([], a), a);
    assert.deepEqual(provider.mergeRows(a, [row(5, 20)]), [row(0, 10), row(5, 20)]);
  });
});

describe("provider: eviction", () => {
  it("removing a coin deletes only its cache and leaves the others intact", async () => {
    await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    await provider.loadBaseBars("binance", "ETH/USDT", WINDOW.start, WINDOW.end);
    assert.deepEqual([...harness.files.keys()].sort(), [
      "binance_BTCUSDT_5m.bin",
      "binance_ETHUSDT_5m.bin",
    ]);

    await provider.evictSeries("binance", "ETH/USDT");
    assert.deepEqual([...harness.files.keys()], ["binance_BTCUSDT_5m.bin"]);
    assert.equal(harness.manifest.has("binance|ETH/USDT"), false);

    // The surviving coin still costs nothing...
    const before = harness.fetches.length;
    await provider.loadBaseBars("binance", "BTC/USDT", WINDOW.start, WINDOW.end);
    assert.equal(harness.fetches.length, before, "an untouched coin must not be re-downloaded");

    // ...and the removed one downloads again when it comes back.
    const fresh = await import(`../src/market/provider.ts?readd=${Date.now()}`);
    await fresh.loadBaseBars("binance", "ETH/USDT", WINDOW.start, WINDOW.end);
    assert.ok(harness.fetches.length > before, "a re-added coin is downloaded fresh");
  });
});

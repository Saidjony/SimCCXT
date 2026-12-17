// Candle cache on an insecure HTTP origin: `navigator.storage` (OPFS) is
// unavailable, so the binary series must still persist in IndexedDB across a
// page reload. This is exactly the deployment case behind a plain IP address.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const BAR = 300_000;

const files = new Map<string, ArrayBuffer>();
const manifest = new Map<string, Array<{ from: number; to: number; freshUntil: number }>>();

function installFakes(): void {
  Object.defineProperty(globalThis, "navigator", {
    value: {}, // no `storage` at all, like http://<ip>:port
    configurable: true,
    writable: true,
  });

  class FakeDb {
    objectStoreNames = { contains: () => true };
    transaction(storeName: string, mode: string) {
      const table = storeName === "files" ? files : manifest;
      const keyed = {
        get(key: string) {
          const request: Record<string, unknown> = {};
          queueMicrotask(() => {
            if (mode === "readonly") {
              request["result"] =
                storeName === "files"
                  ? table.get(key)
                  : manifest.has(key)
                    ? { key, ranges: manifest.get(key) }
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
            files.set(String(maybeKey), recordOrBuffer as ArrayBuffer);
          } else {
            const record = recordOrBuffer as { key: string; ranges: unknown };
            manifest.set(record.key, record.ranges as never);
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
            request["result"] = [...manifest.entries()].map(([key, ranges]) => ({ key, ranges }));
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
  (globalThis as unknown as Record<string, unknown>).indexedDB = {
    open() {
      const request: Record<string, unknown> = { result: new FakeDb() };
      queueMicrotask(() => (request["onsuccess"] as () => void)?.());
      return request;
    },
  };
}

beforeEach(() => {
  files.clear();
  manifest.clear();
  installFakes();
});

afterEach(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.navigator;
  delete g.indexedDB;
});

describe("cache: IndexedDB fallback without OPFS", () => {
  it("persists bars and windows across a reload over plain HTTP", async () => {
    const cache = await import(`../src/market/cache.ts?noopfs=${Date.now()}`);
    const range = { from: 20_000 * BAR, to: 20_010 * BAR, freshUntil: Number.MAX_SAFE_INTEGER };
    const rows: Array<[number, number, number, number, number, number]> = [
      [20_000 * BAR, 100, 101, 99, 100.5, 1],
      [20_001 * BAR, 100.5, 102, 100, 101.5, 2],
    ];
    assert.equal(await cache.writeCachedBars("binance", "BTC/USDT", rows, range), true);
    assert.ok(files.has("binance|BTC/USDT"));
    assert.ok(manifest.has("binance|BTC/USDT"));

    // Fresh module state: only IndexedDB survives, as after a page refresh.
    const fresh = await import(`../src/market/cache.ts?noopfs=${Date.now()}-reload`);
    assert.deepEqual(await fresh.readCachedBars("binance", "BTC/USDT"), rows);
    assert.equal(await fresh.isRangeCached("binance", "BTC/USDT", range.from, range.to), true);
    const windows = await fresh.loadAllWindows();
    assert.deepEqual(windows.get("binance|BTC/USDT"), [range]);

    await fresh.clearCachedBars("binance", "BTC/USDT");
    assert.deepEqual(await fresh.readCachedBars("binance", "BTC/USDT"), []);
    assert.equal(await fresh.isRangeCached("binance", "BTC/USDT", range.from, range.to), false);
    assert.equal(files.has("binance|BTC/USDT"), false);
    assert.equal(manifest.has("binance|BTC/USDT"), false);
  });
});

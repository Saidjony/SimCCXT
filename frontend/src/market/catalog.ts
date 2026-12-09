// What is actually listed right now.
//
// The add-coin box used to be a shot in the dark: type a pair, probe four
// exchanges, maybe get "not found". This catalog downloads each venue's public
// all-tickers list (a few hundred KB at most), keeps only USDT/USDC pairs and
// caches the compact result in localStorage for a few hours. The box can then
// show real matches with their venue instead of making the user guess —
// important where one venue is region-blocked and only another one lists the
// coin.
//
// The catalog is a convenience, never a gate: if it is empty or stale the box
// falls back to probing the venues (see `scanVenues` in ./exchanges.ts).

import type { ExchangeId } from "../types/protocol.ts";
import { EXCHANGE_IDS } from "../types/protocol.ts";
import { venueHosts } from "./exchanges.ts";
import { normalizeSymbol } from "./symbols.ts";

export interface CatalogEntry {
  /** Canonical `BASE/QUOTE`. */
  symbol: string;
  /** Venues whose public ticker list contained the pair. */
  venues: ExchangeId[];
  /** Last price at catalog time; 0 when a venue listed it without a price. */
  last: number;
}

const KEY = "simccxt.catalog.v2";
const TTL_MS = 6 * 3_600_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_ROWS = 4000;
/** Quote assets worth showing in the coin box. */
const QUOTES = ["USDT", "USDC"];

interface StoredCatalog {
  at: number;
  /** [symbol, venue bitmask, last] — compact enough to stay far from quota. */
  rows: Array<[string, number, number]>;
}

interface RawPair {
  symbol: string;
  last: number;
}

interface CatalogSource {
  exchange: ExchangeId;
  path: string;
  parse: (body: unknown) => RawPair[];
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function joinPair(base: unknown, quote: unknown): string | null {
  if (typeof base !== "string" || typeof quote !== "string") return null;
  if (!QUOTES.includes(quote.toUpperCase())) return null;
  return normalizeSymbol(`${base.toUpperCase()}/${quote.toUpperCase()}`);
}

/** `BTCUSDT` / `BTC-USDT` / `BTC_USDT` / `BTC/USDT` -> `BTC/USDT`. */
function listedSymbol(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const symbol = raw.trim().toUpperCase();
  if (symbol.includes("-") || symbol.includes("_") || symbol.includes("/")) {
    const parts = symbol.split(/[-_/]/).filter((part) => part.length > 0);
    if (parts.length !== 2) return null;
    return joinPair(parts[0], parts[1]);
  }
  for (const quote of [...QUOTES].sort((a, b) => b.length - a.length)) {
    if (symbol.length <= quote.length || !symbol.endsWith(quote)) continue;
    return joinPair(symbol.slice(0, -quote.length), quote);
  }
  return null;
}

function pairsFromArray(body: unknown, baseKey: string, priceKey: string): RawPair[] {
  const data = (body as Record<string, unknown>)?.[baseKey];
  if (!Array.isArray(data)) return [];
  const out: RawPair[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const symbol = listedSymbol(record.symbol);
    if (!symbol) continue;
    out.push({ symbol, last: num(record[priceKey]) });
  }
  return out;
}

const SOURCES: CatalogSource[] = [
  {
    exchange: "binance",
    // The 24 h list (MINI) carries `closeTime`, so a delisted pair that still
    // answers `/ticker/price` with a stale last price is not suggested.
    path: "/api/v3/ticker/24hr?type=MINI",
    parse: (body) => {
      if (!Array.isArray(body)) return [];
      const now = Date.now();
      const out: RawPair[] = [];
      for (const entry of body) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as { symbol?: unknown; lastPrice?: unknown; closeTime?: unknown };
        const closeTime = num(record.closeTime);
        if (closeTime > 0 && now - closeTime > 48 * 3_600_000) continue;
        const symbol = listedSymbol(record.symbol);
        if (symbol) out.push({ symbol, last: num(record.lastPrice) });
      }
      return out;
    },
  },
  {
    exchange: "bybit",
    path: "/v5/market/tickers?category=spot",
    parse: (body) => pairsFromArray(
      (body as { result?: unknown })?.result,
      "list",
      "lastPrice",
    ),
  },
  {
    exchange: "okx",
    path: "/api/v5/market/tickers?instType=SPOT",
    parse: (body) => {
      const data = (body as { data?: unknown })?.data;
      if (!Array.isArray(data)) return [];
      const out: RawPair[] = [];
      for (const entry of data) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as { instId?: unknown; last?: unknown };
        const symbol = listedSymbol(record.instId);
        if (symbol) out.push({ symbol, last: num(record.last) });
      }
      return out;
    },
  },
  {
    exchange: "bingx",
    path: "/openApi/spot/v2/ticker/price",
    parse: (body) => pairsFromArray(body, "data", "price"),
  },
];

function maskOf(venues: readonly ExchangeId[]): number {
  let mask = 0;
  for (const venue of venues) {
    const index = EXCHANGE_IDS.indexOf(venue);
    if (index >= 0) mask |= 1 << index;
  }
  return mask;
}

function venuesOf(mask: number): ExchangeId[] {
  return EXCHANGE_IDS.filter((_, index) => (mask & (1 << index)) !== 0);
}

function readStored(): StoredCatalog | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as { at?: unknown; rows?: unknown };
    if (!Array.isArray(record.rows)) return null;
    const rows: Array<[string, number, number]> = [];
    for (const row of record.rows) {
      if (!Array.isArray(row) || row.length !== 3) continue;
      const [symbol, mask, last] = row as [unknown, unknown, unknown];
      if (typeof symbol !== "string") continue;
      const canonical = normalizeSymbol(symbol);
      if (!canonical) continue;
      const venueMask = typeof mask === "number" ? mask : 0;
      if (venuesOf(venueMask).length === 0) continue;
      rows.push([canonical, venueMask, num(last)]);
    }
    return {
      at: typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0,
      rows,
    };
  } catch {
    return null;
  }
}

/** Cached catalog, fresh or stale; null when this browser has never built one. */
export function readCatalogCache(): CatalogEntry[] | null {
  const stored = readStored();
  if (!stored) return null;
  return stored.rows.map(([symbol, mask, last]) => ({
    symbol,
    venues: venuesOf(mask),
    last,
  }));
}

function persist(entries: CatalogEntry[]): void {
  try {
    const rows = entries
      .slice(0, MAX_ROWS)
      .map((entry) => [entry.symbol, maskOf(entry.venues), entry.last] as [string, number, number]);
    const stored: StoredCatalog = { at: Date.now(), rows };
    window.localStorage.setItem(KEY, JSON.stringify(stored));
  } catch {
    // Quota/private mode: the in-memory result still powers this page.
  }
}

async function fetchDirect(exchange: ExchangeId, path: string, signal: AbortSignal): Promise<unknown> {
  let lastError: unknown = null;
  for (const host of venueHosts(exchange)) {
    try {
      const response = await fetch(`${host}${path}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error(`${exchange}: нет доступных хостов`);
}

function merge(lists: Array<{ exchange: ExchangeId; pairs: RawPair[] }>): CatalogEntry[] {
  const bySymbol = new Map<string, CatalogEntry>();
  for (const { exchange, pairs } of lists) {
    for (const pair of pairs) {
      const existing = bySymbol.get(pair.symbol);
      if (!existing) {
        bySymbol.set(pair.symbol, { symbol: pair.symbol, venues: [exchange], last: pair.last });
        continue;
      }
      if (!existing.venues.includes(exchange)) existing.venues.push(exchange);
      if (!(existing.last > 0) && pair.last > 0) existing.last = pair.last;
    }
  }
  return [...bySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

let inflight: Promise<CatalogEntry[]> | null = null;

/**
 * The coin catalog: cached immediately when fresh, otherwise refreshed from
 * every reachable venue. A failed venue simply contributes nothing (Bybit is
 * region-blocked in some countries); the rest still build a useful list.
 */
export async function loadCatalog(): Promise<CatalogEntry[]> {
  const stored = readStored();
  const cached = stored
    ? stored.rows.map(([symbol, mask, last]) => ({
        symbol,
        venues: venuesOf(mask),
        last,
      }))
    : null;
  if (stored && cached && Date.now() - stored.at < TTL_MS && cached.length > 0) {
    return cached;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const results = await Promise.allSettled(
        SOURCES.map(async (source) => ({
          exchange: source.exchange,
          pairs: source.parse(await fetchDirect(source.exchange, source.path, controller.signal)),
        })),
      );
      const lists = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : []);
      const merged = merge(lists);
      if (merged.length > 0) persist(merged);
      // Keep a stale list rather than blanking the box when every venue is
      // temporarily unreachable.
      return merged.length > 0 ? merged : cached ?? [];
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/**
 * Rank catalog matches for what the user typed.
 *
 * Exact base (`PEPE`) first, then base prefix (`PEPE...`), then compact
 * prefix (`PEPEUSDT`), then substrings; shorter bases before longer ones so
 * `SHIB` outranks `1000SHIB` for "shib". Pure and cheap — the box runs it on
 * every keystroke.
 */
export function searchCatalog(
  entries: readonly CatalogEntry[],
  query: string,
  limit = 8,
): CatalogEntry[] {
  const raw = query.trim().toUpperCase();
  const q = raw.replace(/[^A-Z0-9]/g, "");
  if (!q) return [];

  const scored: Array<{ entry: CatalogEntry; score: number; size: number }> = [];
  for (const entry of entries) {
    const [base, quote] = entry.symbol.split("/");
    const compact = `${base}${quote}`;
    let score = -1;
    if (compact === q || entry.symbol === raw) score = 0;
    else if (base === q) score = 1;
    else if (base.startsWith(q)) score = 2;
    else if (compact.startsWith(q)) score = 3;
    else if (base.includes(q)) score = 4;
    else if (compact.includes(q)) score = 5;
    if (score >= 0) scored.push({ entry, score, size: base.length });
  }

  scored.sort((a, b) =>
    a.score - b.score
    || a.size - b.size
    // The terminal quotes in USDT by default; prefer it over USDC when both
    // venues list the same base.
    || Number(b.entry.symbol.endsWith("/USDT")) - Number(a.entry.symbol.endsWith("/USDT"))
    || a.entry.symbol.localeCompare(b.entry.symbol));
  return scored.slice(0, limit).map((item) => item.entry);
}

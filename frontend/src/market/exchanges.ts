// Direct exchange REST access from the browser.
//
// The terminal downloads its own market data: no candle request ever leaves
// the user's browser for our server, and our server keeps no coin data at
// all. All three venues send permissive CORS headers on these public
// endpoints (Binance `Access-Control-Allow-Origin: *`, Bybit and OKX echo
// the request Origin), so a plain `fetch` is enough — no proxy, no CORS
// workaround, no keys.
//
// Only 5m klines are requested (BASE_TIMEFRAME); 1h and 1d are aggregated
// locally (./aggregate.ts).

import type { CandleRow, ExchangeId } from "../types/protocol.ts";
import { EXCHANGE_IDS } from "../types/protocol.ts";
import { apiUrl } from "../websocket/origins.ts";

/** Most rows one venue returns per request. */
export const MAX_BARS_PER_REQUEST = 1000;
/** Weight budget: Binance allows 6000/min per IP and a kline page costs 2
 *  (limit ≤ 1000). Staying under a third of it leaves room for a few tabs
 *  sharing one NAT address. */
const REQUEST_BUDGET_PER_MINUTE = 2000;

/** BingX keeps recent bars on the spot endpoint and anything older under
 *  `market/his`; its history endpoint stops ~24 h before now. */
const BINGX_HISTORY_CUTOFF_MS = 24 * 3_600_000;

/** Some BingX pairs are delisted from spot while the USDT-M perpetual still
 *  trades (IDOL/USDT). The terminal falls back to the swap market for those. */
type BingxMarket = "spot" | "swap";

export interface SeriesRequest {
  exchange: ExchangeId;
  /** `BTC/USDT` — the terminal's unified form. */
  symbol: string;
  startMs: number;
  endMs: number;
  signal?: AbortSignal;
}

function venueSymbol(symbol: string): { base: string; quote: string; pair: string } {
  const [base, quote] = symbol.split("/");
  return { base, quote, pair: `${base}${quote}` };
}

/** One page of klines for a venue: normalized, ascending, deduped. */
function klineUrl(
  exchange: ExchangeId,
  symbol: string,
  startMs: number,
  endMs: number,
  limit: number,
  bingxMarket: BingxMarket = "spot",
): string {
  const { base, quote, pair } = venueSymbol(symbol);
  switch (exchange) {
    case "binance":
      return "https://api.binance.com/api/v3/klines"
        + `?symbol=${pair}&interval=5m&limit=${limit}`
        + `&startTime=${startMs}&endTime=${endMs}`;
    case "bybit":
      return "https://api.bybit.com/v5/market/kline"
        + `?category=spot&symbol=${pair}&interval=5&limit=${limit}`
        + `&start=${startMs}&end=${endMs}`;
    case "okx": {
      const instId = pair.replace(/[A-Z]+$/, (quote) => `-${quote}`);
      // `after=<ts>` returns the page of bars immediately OLDER than `<ts>`,
      // so the download loop walks backward from the window end.
      return "https://www.okx.com/api/v5/market/history-candles"
        + `?instId=${instId}&bar=5m&limit=${Math.min(limit, 100)}&after=${endMs}`;
    }
    case "bingx": {
      // BingX pairs use a hyphen. Recent spot bars live on `spot/v1`;
      // anything older than ~24 h is only served by `market/his/v1`, which
      // itself stops at that boundary. Picking per page keeps the download
      // loop advancing.
      const bingxPair = `${base}-${quote}`;
      if (bingxMarket === "swap") {
        // Delisted spot pairs may still have a perpetual. This endpoint
        // returns the NEWEST `limit` bars inside the range (max 1440), so the
        // caller pages backward.
        return "https://open-api.bingx.com/openApi/swap/v3/quote/klines"
          + `?symbol=${bingxPair}&interval=5m&startTime=${startMs}&endTime=${endMs}&limit=${Math.min(limit, 1440)}`;
      }
      const history = startMs < Date.now() - BINGX_HISTORY_CUTOFF_MS;
      return history
        ? "https://open-api.bingx.com/openApi/market/his/v1/kline"
          + `?symbol=${bingxPair}&interval=5m&startTime=${startMs}&endTime=${endMs}&limit=${limit}`
        : "https://open-api.bingx.com/openApi/spot/v1/market/kline"
          + `?symbol=${bingxPair}&interval=5m&startTime=${startMs}&endTime=${endMs}&limit=${limit}`;
    }
  }
}

interface Page {
  rows: CandleRow[];
  /** Latest timestamp seen in the raw page (drives the pagination cursor). */
  latestMs: number;
}

function number(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function row(ts: unknown, o: unknown, h: unknown, l: unknown, c: unknown, v: unknown): CandleRow | null {
  const values = [number(ts), number(o), number(h), number(l), number(c), number(v)];
  if (values.some((value) => value === null)) return null;
  return values as CandleRow;
}

/** Pauses between retries of a transient venue error (see `fetchJson`). */
const TRANSIENT_BACKOFF_MS = [600, 1500, 3200];

/**
 * Venue error codes that mean "try again in a moment", not "this symbol does
 * not exist": BingX answers `100410` / 请稍后重试 ("please try again later")
 * when it throttles a burst, Bybit uses `10006` and OKX `50011` for their
 * rate limits. Retrying a real error (unknown pair, bad params) would only
 * waste seconds, so only these codes — and that one message — are retried.
 * HTTP 429 deliberately stays out: `loadPage` turns it into a
 * `RateLimitedError` so the caller backs off instead of hammering.
 */
function isTransientVenueError(code: unknown, message: string): boolean {
  if (message.includes("请稍后重试")) return true;
  const text = String(code);
  return text === "100410" || text === "10006" || text === "50011";
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const host = new URL(url).hostname;
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, { signal, headers: { Accept: "application/json" } });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      // "Failed to fetch" says nothing: name the host and the likely cause.
      // Network failures are NOT retried here: the caller falls back to our
      // server, which is the useful second path.
      throw new Error(
        `нет связи с ${host} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!response.ok) {
      if (response.status === 503 && attempt < TRANSIENT_BACKOFF_MS.length) {
        await wait(TRANSIENT_BACKOFF_MS[attempt], signal);
        continue;
      }
      throw new Error(`HTTP ${response.status} from ${host}`);
    }
    const body: unknown = await response.json();
    // Venue-level errors arrive with HTTP 200.
    const err = body as { code?: unknown; msg?: unknown; retCode?: unknown; retMsg?: unknown };
    const codeFailed = (typeof err.code === "string" || typeof err.code === "number")
      && String(err.code) !== "0";
    const retFailed = typeof err.retCode === "number" && err.retCode !== 0;
    if (codeFailed || retFailed) {
      const message = String(
        (codeFailed ? err.msg : err.retMsg) ?? `code ${codeFailed ? err.code : err.retCode}`,
      );
      const code = codeFailed ? err.code : err.retCode;
      if (isTransientVenueError(code, message) && attempt < TRANSIENT_BACKOFF_MS.length) {
        // BingX throttles in bursts (100410 请稍后重试): the same page usually
        // succeeds a moment later, so wait and ask again instead of failing
        // the whole download.
        await wait(TRANSIENT_BACKOFF_MS[attempt], signal);
        continue;
      }
      throw new Error(message);
    }
    return body;
  }
}

/**
 * Same klines request, but fetched by our own server.
 *
 * A browser can be cut off from a venue by an IP/region block, a corporate
 * proxy or CORS, while the machine that runs simccxt-server still reaches it.
 * The server only forwards the page (it stores nothing), and the browser uses
 * it only after its own direct request failed — see `downloadBars`.
 */
export function proxyKlineUrl(
  base: string,
  request: {
    exchange: ExchangeId;
    symbol: string;
    startMs: number;
    endMs: number;
    limit: number;
    market?: BingxMarket;
  },
): string {
  const query = new URLSearchParams({
    exchange: request.exchange,
    symbol: request.symbol,
    start_ms: String(request.startMs),
    end_ms: String(request.endMs),
    limit: String(request.limit),
  });
  if (request.market === "swap") query.set("market", "swap");
  return `${base.replace(/\/+$/, "")}/api/market/klines?${query.toString()}`;
}

function parseBinancePage(body: unknown): Page {
  if (!Array.isArray(body)) throw new Error("unexpected kline payload");
  const rows: CandleRow[] = [];
  let latestMs = 0;
  for (const entry of body) {
    if (!Array.isArray(entry)) continue;
    const candle = row(entry[0], entry[1], entry[2], entry[3], entry[4], entry[5]);
    if (!candle) continue;
    rows.push(candle);
    latestMs = Math.max(latestMs, candle[0]);
  }
  return { rows, latestMs };
}

function parseBybitPage(body: unknown): Page {
  const list = (body as { result?: { list?: unknown } }).result?.list;
  if (!Array.isArray(list)) throw new Error("unexpected kline payload");
  const rows: CandleRow[] = [];
  let latestMs = 0;
  for (const entry of list) {
    if (!Array.isArray(entry)) continue;
    const candle = row(entry[0], entry[1], entry[2], entry[3], entry[4], entry[5]);
    if (!candle) continue;
    rows.push(candle);
    latestMs = Math.max(latestMs, candle[0]);
  }
  return { rows, latestMs };
}

function parseOkxPage(body: unknown): Page {
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error("unexpected kline payload");
  const rows: CandleRow[] = [];
  let latestMs = 0;
  for (const entry of data) {
    if (!Array.isArray(entry)) continue;
    const candle = row(entry[0], entry[1], entry[2], entry[3], entry[4], entry[5]);
    if (!candle) continue;
    rows.push(candle);
    latestMs = Math.max(latestMs, candle[0]);
  }
  return { rows, latestMs };
}

function parseBingxPage(body: unknown): Page {
  // Spot answers with `data: [[ts,o,h,l,c,v,...], ...]`; the swap market
  // answers with `data: [{time,open,high,low,close,volume}, ...]`.
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error("unexpected kline payload");
  const rows: CandleRow[] = [];
  let latestMs = 0;
  for (const entry of data) {
    let candle: CandleRow | null = null;
    if (Array.isArray(entry)) {
      candle = row(entry[0], entry[1], entry[2], entry[3], entry[4], entry[5]);
    } else if (entry && typeof entry === "object") {
      const swap = entry as {
        time?: unknown;
        open?: unknown;
        high?: unknown;
        low?: unknown;
        close?: unknown;
        volume?: unknown;
      };
      candle = row(swap.time, swap.open, swap.high, swap.low, swap.close, swap.volume);
    }
    if (!candle) continue;
    rows.push(candle);
    latestMs = Math.max(latestMs, candle[0]);
  }
  return { rows, latestMs };
}

function parsePage(exchange: ExchangeId, body: unknown): Page {
  switch (exchange) {
    case "binance":
      return parseBinancePage(body);
    case "bybit":
      return parseBybitPage(body);
    case "okx":
      return parseOkxPage(body);
    case "bingx":
      return parseBingxPage(body);
  }
}

/** Thrown when a venue answers 429/418: the caller must back off, not retry. */
export class RateLimitedError extends Error {}

/**
 * Download 5m klines for [startMs, endMs] page by page.
 *
 * Public venues cap a page at 1000 bars and a rate limit per IP; the loop is
 * therefore sequential (never a burst), advances by the newest timestamp it
 * received, and stops on an empty or non-advancing page so a venue quirk can
 * never spin forever.
 *
 * BingX gets a second chance on its perpetual market: some pairs are delisted
 * from spot while still trading as USDT-M (IDOL/USDT), and a chart of the
 * perpetual is far more useful than "not found".
 */
export async function downloadBars(
  request: SeriesRequest,
  onProgress?: (done: number, total: number) => void,
): Promise<CandleRow[]> {
  try {
    return await downloadBarsFrom(request, onProgress, "spot");
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === "AbortError";
    if (request.exchange !== "bingx" || aborted || error instanceof RateLimitedError) {
      throw error;
    }
    console.info(
      `[market] bingx spot ${request.symbol} недоступен — пробую perpetual`,
    );
    return downloadBarsFrom(request, onProgress, "swap");
  }
}

async function downloadBarsFrom(
  request: SeriesRequest,
  onProgress: ((done: number, total: number) => void) | undefined,
  bingxMarket: BingxMarket,
): Promise<CandleRow[]> {
  const { exchange, symbol, startMs, endMs, signal } = request;
  if (!(startMs < endMs)) return [];
  const step = 300_000;
  const expected = Math.ceil((endMs - startMs) / step);
  const byTime = new Map<number, CandleRow>();
  let requests = 0;

  /** One page, direct first and through our server when the venue is blocked. */
  const loadPage = async (pageStart: number, pageEnd: number, limit: number): Promise<unknown> => {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const url = klineUrl(exchange, symbol, pageStart, pageEnd, limit, bingxMarket);
    try {
      return await fetchJson(url, signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      const message = error instanceof Error ? error.message : String(error);
      // A rate limit is not an outage: back off, never reroute it (the
      // server shares the same venue budget).
      if (message.includes("429") || message.includes("418")) {
        throw new RateLimitedError(`${exchange}: rate limited (${message})`);
      }
      // The venue is unreachable from THIS network (region block, proxy,
      // CORS). Our server usually still sees it — ask it for this one page.
      const proxied = proxyKlineUrl(apiUrl(), {
        exchange,
        symbol,
        startMs: pageStart,
        endMs: pageEnd,
        limit,
        market: bingxMarket,
      });
      try {
        const body = await fetchJson(proxied, signal);
        console.info(
          `[market] ${exchange} недоступна напрямую (${message}) — страница через сервер`,
        );
        return body;
      } catch (proxyError) {
        if (proxyError instanceof DOMException && proxyError.name === "AbortError") {
          throw proxyError;
        }
        throw new Error(
          `${message}; через сервер тоже не вышло: ${
            proxyError instanceof Error ? proxyError.message : String(proxyError)
          }`,
        );
      }
    }
  };

  const collect = (page: Page, from: number, to: number): void => {
    for (const candle of page.rows) {
      if (candle[0] >= from && candle[0] <= to) byTime.set(candle[0], candle);
    }
    onProgress?.(byTime.size, expected);
  };

  const rollover = async (): Promise<void> => {
    if (requests * 2 < REQUEST_BUDGET_PER_MINUTE) return;
    // Weight budget spent: let the venue's window roll over before the next
    // page instead of hammering it into a 429.
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    requests = 0;
  };

  if (exchange === "bingx" && bingxMarket === "swap") {
    // The swap endpoint ignores `startTime` for paging and returns the NEWEST
    // `limit` bars inside the range, so walk backward from the window end
    // (same idea as OKX) instead of jumping to the newest bar and stopping.
    let pageEnd = endMs;
    const limit = MAX_BARS_PER_REQUEST;
    while (pageEnd > startMs) {
      if (requests > 0 && requests > 200) break; // hard stop: >200k bars one call
      const page = parsePage(exchange, await loadPage(startMs, pageEnd, limit));
      requests += 1;
      if (page.rows.length === 0) break;
      collect(page, startMs, endMs);
      const oldest = page.rows.reduce((min, candle) => Math.min(min, candle[0]), Infinity);
      if (!Number.isFinite(oldest) || oldest >= pageEnd) break; // no progress
      pageEnd = oldest - 1;
      if (page.rows.length < limit) break; // reached the contract's oldest bar
      await rollover();
    }
  } else if (exchange === "okx") {
    // OKX's history-candles pages BACKWARDS: `after=<ts>` returns the 100 bars
    // immediately older than `<ts>`. Walking forward with `after=start` returns
    // bars from before the window and then filtered them all out.
    let pageEnd = endMs;
    const limit = 100;
    while (pageEnd > startMs) {
      if (requests > 0 && requests > 400) break; // hard stop: >200k bars one call
      const page = parsePage(exchange, await loadPage(startMs, pageEnd, limit));
      requests += 1;
      if (page.rows.length === 0) break;
      collect(page, startMs, endMs);
      const oldest = page.rows.reduce((min, candle) => Math.min(min, candle[0]), Infinity);
      if (!Number.isFinite(oldest) || oldest >= pageEnd) break; // no progress
      pageEnd = oldest;
      if (page.rows.length < limit) break; // reached the venue's oldest bar
      await rollover();
    }
  } else {
    let cursor = startMs;
    while (cursor <= endMs) {
      if (requests > 0 && requests > 200) break; // hard stop: >200k bars one call
      const limit = MAX_BARS_PER_REQUEST;
      const page = parsePage(exchange, await loadPage(cursor, endMs, limit));
      requests += 1;
      if (page.rows.length === 0) break;
      collect(page, startMs, endMs);
      if (page.latestMs < cursor) break; // venue did not advance
      cursor = page.latestMs + step;
      if (page.rows.length < limit && page.rows.length < 100) {
        // A short page means the venue has nothing more in this range. BingX's
        // history endpoint deliberately stops at its 24 h boundary, so it needs
        // the next request (on the recent endpoint) to prove there is more.
        if (exchange !== "bingx") break;
      }
      await rollover();
    }
  }

  const rows = [...byTime.values()].sort((a, b) => a[0] - b[0]);
  if (rows.length === 0) {
    throw new Error(`${exchange} has no ${symbol} candles between the selected dates`);
  }
  return rows;
}

/** Watchlist quote through our own server (see `downloadTicker`). */
export function proxyTickerUrl(
  base: string,
  request: { exchange: ExchangeId; symbol: string; market?: BingxMarket },
): string {
  const query = new URLSearchParams({
    exchange: request.exchange,
    symbol: request.symbol,
  });
  if (request.market === "swap") query.set("market", "swap");
  return `${base.replace(/\/+$/, "")}/api/market/ticker?${query.toString()}`;
}

/** One BingX quote, spot first and the perpetual for delisted spot pairs. */
async function bingxTicker(market: BingxMarket, symbol: string): Promise<number | null> {
  const { base, quote } = venueSymbol(symbol);
  const pair = `${base}-${quote}`;
  const url = market === "swap"
    ? `https://open-api.bingx.com/openApi/swap/v2/quote/ticker?symbol=${pair}`
    : `https://open-api.bingx.com/openApi/spot/v2/ticker/price?symbol=${pair}`;
  let body: unknown;
  try {
    body = await fetchJson(url);
  } catch {
    // Quotes are cosmetic, so a blocked venue must not blank the watchlist:
    // the server usually still sees it.
    body = await fetchJson(proxyTickerUrl(apiUrl(), { exchange: "bingx", symbol, market }));
  }
  if (market === "swap") {
    return number((body as { data?: { lastPrice?: unknown } }).data?.lastPrice);
  }
  const data = (body as { data?: Array<{ price?: unknown }> }).data;
  return number(data?.[0]?.price);
}

/** Current public price per symbol (watchlist quotes). */
export async function downloadTicker(exchange: ExchangeId, symbol: string): Promise<number | null> {
  if (exchange === "bingx") {
    // Spot first; a delisted spot pair may still trade as a perpetual.
    for (const market of ["spot", "swap"] as const) {
      try {
        const last = await bingxTicker(market, symbol);
        if (last !== null && last > 0) return last;
      } catch {
        // Not listed on this BingX market: try the other one.
      }
    }
    return null;
  }
  const { pair } = venueSymbol(symbol);
  const url = exchange === "binance"
    ? `https://api.binance.com/api/v3/ticker/price?symbol=${pair}`
    : exchange === "bybit"
      ? `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${pair}`
      : `https://www.okx.com/api/v5/market/ticker?instId=${pair.replace(/([A-Z]+)$/, "-$1")}`;
  let body: unknown;
  try {
    body = await fetchJson(url);
  } catch {
    // Quotes are cosmetic, so a blocked venue must not blank the watchlist:
    // the server usually still sees it.
    const proxied = proxyTickerUrl(apiUrl(), { exchange, symbol });
    body = await fetchJson(proxied);
  }
  if (exchange === "binance") {
    return number((body as { price?: unknown }).price);
  }
  if (exchange === "bybit") {
    const list = (body as { result?: { list?: Array<{ lastPrice?: unknown }> } }).result?.list;
    return number(list?.[0]?.lastPrice);
  }
  const data = (body as { data?: Array<{ last?: unknown }> }).data;
  return number(data?.[0]?.last);
}

/**
 * Which venue lists `symbol`, for a coin joining the watchlist.
 *
 * The selected venue is tried first; the rest of the ladder follows so a coin
 * missing from one exchange still lands on a venue that has it. Only a price
 * probe is sent (no candles), and every failure — network, unknown pair,
 * region block — just moves to the next venue. Null means no venue had it.
 */
export async function resolveExchange(
  symbol: string,
  preferred: ExchangeId,
): Promise<ExchangeId | null> {
  const order: ExchangeId[] = [preferred, ...EXCHANGE_IDS.filter((id) => id !== preferred)];
  for (const exchange of order) {
    try {
      const last = await downloadTicker(exchange, symbol);
      if (last !== null && last > 0) return exchange;
    } catch {
      // Not listed here (or unreachable): try the next venue.
    }
  }
  return null;
}

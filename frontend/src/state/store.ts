import { useEffect, useReducer, useRef } from "react";
import type {
  AccountSnapshot,
  CandleRow,
  ChallengeEntry,
  ExchangeId,
  FillLine,
  OrderLine,
  ReplayState,
  ReplayWindow,
} from "../types/protocol";
import { EXCHANGE_IDS, applyCandleDelta, protectionSymbol } from "../types/protocol";
import { CRITERIA } from "../trade/criteria";
import { isTimeframe, type Timeframe } from "../market/timeframes";
import { normalizeSymbol } from "../market/symbols";
import { DEFAULT_DRAW_COLOR, normalizeDrawColor } from "../chart/palette";

// Persisted watchlists and saved sessions were always validated in the
// canonical `BASE/QUOTE` form; this stays the single implementation.
export { normalizeSymbol };

// Visual-only drawing objects. Never sent to Rust, never trade signals.
// - ray:      horizontal level starting at t0 (1 click), rendered as overlay
// - vline:    replay barrier (1 click): resets the replay clock to its bar;
//             bars right of it hide and reveal one by one on play
// - zone:     rectangle (t1,p1)-(t2,p2) (2 clicks), rendered as HTML overlay
// - position: long/short entry + SL + TP (3 clicks), rendered as HTML overlay
// Ruler is deliberately NOT stored: it is a transient local measurement.
export type Drawing =
  | { id: string; kind: "ray"; t0: number; price: number; color: string; title: string }
  | { id: string; kind: "vline"; t: number; color: string; title: string }
  | { id: string; kind: "zone"; t1: number; p1: number; t2: number; p2: number; color: string; title: string }
  | { id: string; kind: "position"; t1: number; t2: number; entry: number; sl: number; tp: number; color: string; title: string }
  | { id: string; kind: "note"; t0: number; price: number; color: string; title: string }
  | { id: string; kind: "arrow"; t0: number; price: number; t1: number; price1: number; color: string; title: string }
  | { id: string; kind: "brush"; points: Array<{ t: number; p: number }>; color: string; title: string };

export type Tool = "none" | "ray" | "vline" | "zone" | "position" | "ruler" | "note" | "arrow" | "brush";

/** A drawing without its id (id is assigned by the store). Distributive over the union. */
export type NewDrawing =
  | { kind: "ray"; t0: number; price: number; color: string; title: string }
  | { kind: "arrow"; t0: number; price: number; t1: number; price1: number; color: string; title: string }
  | { kind: "vline"; t: number; color: string; title: string }
  | { kind: "zone"; t1: number; p1: number; t2: number; p2: number; color: string; title: string }
  | { kind: "position"; t1: number; t2: number; entry: number; sl: number; tp: number; color: string; title: string }
  | { kind: "note"; t0: number; price: number; color: string; title: string }
  | { kind: "brush"; points: Array<{ t: number; p: number }>; color: string; title: string };

// ---------------------------------------------------------------------------
// Watchlist: the right-panel coin list. Persisted per browser (localStorage);
// trading state itself lives in the Rust session, this is pure UI preference.
// ---------------------------------------------------------------------------
export interface CoinEntry {
  symbol: string;
  flagged: boolean;
  /** Venue this coin was downloaded from. Kept per coin so changing the
   *  picker (or adding a coin elsewhere) never re-downloads other coins. */
  exchange: ExchangeId;
}

export interface MarketQuote {
  exchange: ExchangeId | null;
  last: number;
  error?: string;
}

/**
 * Watchlist quotes are fetched ONCE when the coin is added and then kept in
 * localStorage, so reopening the site (or going offline) never re-requests a
 * ticker for an already-added coin. Removing the coin drops its quote, so
 * adding it back later fetches it once again.
 */
const MARKET_QUOTES_KEY = "simccxt.market-quotes.v1";

function loadMarketQuotes(): Record<string, MarketQuote> {
  try {
    const raw = window.localStorage.getItem(MARKET_QUOTES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, MarketQuote> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const rec = value as { exchange?: unknown; last?: unknown; error?: unknown };
      if (EXCHANGE_IDS.includes(rec.exchange as ExchangeId)
        && typeof rec.last === "number" && Number.isFinite(rec.last) && rec.last > 0) {
        out[key] = { exchange: rec.exchange as ExchangeId, last: rec.last };
      } else if (rec.exchange === null && typeof rec.error === "string") {
        out[key] = { exchange: null, last: 0, error: rec.error };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistMarketQuotes(quotes: Record<string, MarketQuote>): void {
  try {
    window.localStorage.setItem(MARKET_QUOTES_KEY, JSON.stringify(quotes));
  } catch {
    // storage unavailable: quotes still work for this page load
  }
}

/** One quote slot per coin AND venue: the same symbol may be watched twice. */
export function quoteKey(exchange: ExchangeId, symbol: string): string {
  return `${exchange}|${symbol}`;
}

function loadExchange(): ExchangeId {
  try {
    const saved = window.localStorage.getItem(EXCHANGE_KEY);
    if (EXCHANGE_IDS.includes(saved as ExchangeId)) return saved as ExchangeId;
  } catch {
    // Use Binance when storage is unavailable.
  }
  return "binance";
}

function persistExchange(exchange: ExchangeId): void {
  try {
    window.localStorage.setItem(EXCHANGE_KEY, exchange);
  } catch {
    // Keep the selected exchange for this page load.
  }
}

const WATCHLIST_KEY = "simccxt.watchlist.v1";
const EXCHANGE_KEY = "simccxt.exchange.v1";
const REPLAY_WINDOW_KEY = "simccxt.replay-window.v1";
const TIMEFRAME_KEY = "simccxt.timeframe.v1";
const DRAWINGS_KEY = "simccxt.drawings.v1";
const DRAW_COLOR_KEY = "simccxt.draw-color.v1";
const DEFAULT_WATCHLIST: Array<{ symbol: string; flagged: boolean }> = [
  { symbol: "BTC/USDT", flagged: false },
  { symbol: "ETH/USDT", flagged: false },
  { symbol: "SOL/USDT", flagged: false },
  { symbol: "XRP/USDT", flagged: false },
];

function defaultReplayWindow(): ReplayWindow {
  const end = Date.now();
  const day = 24 * 60 * 60_000;
  // Two months of context; the first month is pre-revealed and the last
  // month is what the replay acts on tick by tick.
  return { start_ms: end - 60 * day, reveal_start_ms: end - 30 * day, end_ms: end };
}

/** Drawings are visual-only, but losing them on reload is still data loss. */
function loadDrawings(): Record<string, Drawing[]> {
  try {
    const raw = window.localStorage.getItem(DRAWINGS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Drawing[]> = {};
    for (const [symbol, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) out[symbol] = value as Drawing[];
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Drawing persistence is debounced: dragging a level fires on every
 * `pointermove`, and stringifying the whole per-coin stash + a synchronous
 * localStorage write at ~60 Hz caused visible jank with a few drawings.
 * The in-memory state still updates per move; a pointer release, tab hide or
 * blur flushes the latest snapshot.
 */
const DRAWINGS_PERSIST_MS = 250;
let drawingsPersistTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDrawings: Record<string, Drawing[]> | null = null;

function writeDrawings(all: Record<string, Drawing[]>): void {
  try {
    window.localStorage.setItem(DRAWINGS_KEY, JSON.stringify(all));
  } catch {
    // storage full/unavailable: drawings still work for this page load
  }
}

/** Write the latest pending drawings immediately (pointerup/pagehide/blur). */
export function flushDrawings(): void {
  if (drawingsPersistTimer !== undefined) {
    clearTimeout(drawingsPersistTimer);
    drawingsPersistTimer = undefined;
  }
  const pending = pendingDrawings;
  pendingDrawings = null;
  if (pending) writeDrawings(pending);
}

function persistDrawings(all: Record<string, Drawing[]>): void {
  pendingDrawings = all;
  if (drawingsPersistTimer !== undefined) return;
  drawingsPersistTimer = setTimeout(flushDrawings, DRAWINGS_PERSIST_MS);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushDrawings);
  window.addEventListener("blur", flushDrawings);
}

/** Selected color for new level/geometry drawings (see chart/palette.ts). */
function loadDrawColor(): string {
  try {
    return normalizeDrawColor(window.localStorage.getItem(DRAW_COLOR_KEY));
  } catch {
    return DEFAULT_DRAW_COLOR;
  }
}

function persistDrawColor(color: string): void {
  try {
    window.localStorage.setItem(DRAW_COLOR_KEY, color);
  } catch {
    // The picker still works for this page load.
  }
}

function loadReplayWindow(): ReplayWindow {
  const fallback = defaultReplayWindow();
  try {
    const raw = window.localStorage.getItem(REPLAY_WINDOW_KEY);
    if (raw) {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object") {
        const saved = value as Partial<ReplayWindow>;
        if (
          Number.isFinite(saved.start_ms) &&
          Number.isFinite(saved.reveal_start_ms) &&
          Number.isFinite(saved.end_ms) &&
          saved.start_ms! < saved.reveal_start_ms! &&
          saved.reveal_start_ms! <= saved.end_ms!
        ) {
          return {
            start_ms: saved.start_ms!,
            reveal_start_ms: saved.reveal_start_ms!,
            end_ms: saved.end_ms!,
          };
        }
      }
    }
  } catch {
    // Keep the default range when local storage is unavailable.
  }
  return fallback;
}

/** Normalize user input to BASE/QUOTE; null when the format is wrong. */
/** Restore the last main-chart interval, dropping removed ones (1m, 15m, 4h). */
function loadTimeframe(): Timeframe {
  try {
    const saved = window.localStorage.getItem(TIMEFRAME_KEY);
    if (isTimeframe(saved)) return saved;
  } catch {
    // private mode: default below
  }
  return "5m";
}

function persistTimeframe(timeframe: Timeframe): void {
  try {
    window.localStorage.setItem(TIMEFRAME_KEY, timeframe);
  } catch {
    // keep it for this page load
  }
}

/** Last coin shown on the main chart; keeps an offline reload on that coin. */
const SYMBOL_KEY = "simccxt.symbol.v1";

function loadSymbol(): string {
  try {
    const saved = window.localStorage.getItem(SYMBOL_KEY);
    if (typeof saved === "string" && saved.trim() !== "") return saved.trim();
  } catch {
    // private mode: default below
  }
  return "BTC/USDT";
}

function persistSymbol(symbol: string): void {
  if (!symbol) return;
  try {
    window.localStorage.setItem(SYMBOL_KEY, symbol);
  } catch {
    // keep it for this page load
  }
}

function loadWatchlist(): CoinEntry[] {
  const fallback = loadExchange();
  try {
    const raw = window.localStorage.getItem(WATCHLIST_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const out: CoinEntry[] = [];
        for (const e of parsed) {
          if (e && typeof e === "object") {
            const rec = e as { symbol?: unknown; flagged?: unknown; exchange?: unknown };
            const sym = normalizeSymbol(String(rec.symbol ?? ""));
            if (sym && !out.some((c) => c.symbol === sym)) {
              // Watchlists written before per-coin venues have no `exchange`:
              // assign the venue that was selected back then, not today's.
              const exchange = EXCHANGE_IDS.includes(rec.exchange as ExchangeId)
                ? (rec.exchange as ExchangeId)
                : fallback;
              out.push({ symbol: sym, flagged: Boolean(rec.flagged), exchange });
            }
          }
        }
        if (out.length) return out;
      }
    }
  } catch {
    // private mode / corrupt data: fall through to defaults
  }
  return DEFAULT_WATCHLIST.map((c) => ({ ...c, exchange: fallback }));
}

function persistWatchlist(list: CoinEntry[]): void {
  try {
    window.localStorage.setItem(WATCHLIST_KEY, JSON.stringify(list));
  } catch {
    // storage unavailable: the list still works for this page load
  }
}

// ---------------------------------------------------------------------------
// Setup checklist: 30 criteria, toggled in the sidebar, shown as chips on
// the chart overlay. Pure UI preference, persisted per browser.
// ---------------------------------------------------------------------------

const CRITERIA_KEY = "simccxt.criteria.v1";
const CHART_CRITERIA_KEY = "simccxt.chart-criteria.v1";
const CRITERION_IDS = new Set(CRITERIA.map((c) => c.id));

function loadCriteria(): string[] {
  try {
    const raw = window.localStorage.getItem(CRITERIA_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const out: string[] = [];
        for (const e of parsed) {
          if (typeof e === "string" && CRITERION_IDS.has(e) && !out.includes(e)) {
            out.push(e);
          }
        }
        return out;
      }
    }
  } catch {
    // private mode / corrupt data: start empty
  }
  return [];
}

function persistCriteria(list: string[]): void {
  try {
    window.localStorage.setItem(CRITERIA_KEY, JSON.stringify(list));
  } catch {
    // storage unavailable: selection still works for this page load
  }
}

export function chartCriteriaKey(symbol: string, timeframe: string): string {
  return `${symbol}::${timeframe}`;
}

function loadChartCriteria(): Record<string, string[]> {
  const validList = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    return value.filter(
      (id): id is string => typeof id === "string" && CRITERION_IDS.has(id),
    );
  };
  try {
    const raw = window.localStorage.getItem(CHART_CRITERIA_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const values = parsed as Record<string, unknown>;
        const next: Record<string, string[]> = {};
        for (const [panel, timeframe] of [["top", "5m"], ["hour", "1h"], ["day", "1d"]]) {
          if (Array.isArray(values[panel]) && !Array.isArray(values[timeframe])) {
            next[chartCriteriaKey("BTC/USDT", timeframe)] = validList(values[panel]);
          }
        }
        for (const [key, value] of Object.entries(values)) {
          // Only the three supported intervals survive a reload: criteria saved
          // for the removed 1m/15m/4h charts are dropped, not re-created.
          if (/^(5m|1h|1d)$/.test(key)) {
            next[chartCriteriaKey("BTC/USDT", key)] = validList(value);
          } else if (/^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}::(5m|1h|1d)$/.test(key)) {
            next[key] = validList(value);
          }
        }
        return next;
      }
    }
  } catch {
    // Private mode or corrupt data: use the legacy top-chart selection.
  }
  return { [chartCriteriaKey("BTC/USDT", "5m")]: loadCriteria() };
}

function persistChartCriteria(criteria: Record<string, string[]>): void {
  try {
    window.localStorage.setItem(CHART_CRITERIA_KEY, JSON.stringify(criteria));
  } catch {
    // Selection still works for this page load when storage is unavailable.
  }
}

// ---------------------------------------------------------------------------
// Challenge identity: display nick (+ whether we publish on the shared
// board). Passwordless by design; the server assigns a random nick per
// session when no nick is provided; the confirmed nick is persisted per browser.
// ---------------------------------------------------------------------------

const USER_KEY = "simccxt.user.v1";

function loadUser(): { name: string; inChallenge: boolean } {
  try {
    const raw = window.localStorage.getItem(USER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { name?: unknown; inChallenge?: unknown };
      return {
        name: typeof parsed.name === "string" ? parsed.name : "",
        // Every session participates on the shared board now (the "видно
        // всем" opt-in toggle is gone) — ignore the stored flag.
        inChallenge: true,
      };
    }
  } catch {
    // private mode / corrupt data: start anonymous
  }
  return { name: "", inChallenge: true };
}

function persistUser(name: string, inChallenge: boolean): void {
  try {
    window.localStorage.setItem(USER_KEY, JSON.stringify({ name, inChallenge }));
  } catch {
    // storage unavailable: identity still works for this page load
  }
}

const FILL_HISTORY_KEY = "simccxt.trade-history.v1";
const FILL_HISTORY_LIMIT = 500;

function loadFillHistory(): FillLine[] {
  try {
    const raw = window.localStorage.getItem(FILL_HISTORY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is FillLine => {
      if (!value || typeof value !== "object") return false;
      const fill = value as Partial<FillLine>;
      return typeof fill.id === "string"
        && typeof fill.symbol === "string"
        && (fill.side === "buy" || fill.side === "sell")
        && typeof fill.type === "string"
        && [fill.price, fill.amount, fill.cost, fill.fee, fill.timestamp].every(
          (number) => typeof number === "number" && Number.isFinite(number),
        )
        && typeof fill.orderId === "string"
        && typeof fill.datetime === "string"
        && typeof fill.maker === "boolean";
    }).slice(0, FILL_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function fillKey(fill: FillLine): string {
  return `${fill.id}|${fill.symbol}|${fill.timestamp}|${fill.price}|${fill.amount}`;
}

function mergeFills(...groups: FillLine[][]): FillLine[] {
  const unique = new Map<string, FillLine>();
  for (const fill of groups.flat()) unique.set(fillKey(fill), fill);
  return [...unique.values()]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, FILL_HISTORY_LIMIT);
}

function persistFillHistory(fills: FillLine[]): void {
  try {
    window.localStorage.setItem(FILL_HISTORY_KEY, JSON.stringify(fills));
  } catch {
    // The live trade table remains available for this page load.
  }
}

// ---------------------------------------------------------------------------
// Last live marks and replay clock.
//
// "Мои сделки" now opens in a separate tab. That tab has the persisted fills
// (so it can rebuild the open position) but no live `state.account` or
// `state.replay.now_ms`, because it must not open a second trading session.
// Keeping a tiny mark/clock snapshot in localStorage lets the diary mark the
// open lot at the price/time the terminal actually saw.
// ---------------------------------------------------------------------------

export interface LiveDiaryMarks {
  time: number;
  prices: Record<string, number>;
}

const LIVE_MARKS_KEY = "simccxt.live-marks.v1";
let lastLiveMarksWrite = 0;
let lastLiveMarksShape = "";

function persistLiveMarks(replay: ReplayState, account: AccountSnapshot | null, force: boolean): void {
  const time =
    replay.now_ms > 0
      ? replay.now_ms
      : account && Number.isFinite(account.time) && account.time > 0
        ? account.time
        : 0;
  const prices: Record<string, number> = {};
  for (const position of account?.positions ?? []) {
    if (
      position.symbol &&
      Number.isFinite(position.markPrice) &&
      position.markPrice > 0
    ) {
      prices[position.symbol] = position.markPrice;
    }
  }
  if (time <= 0 && Object.keys(prices).length === 0) return;
  const shape = Object.keys(prices).sort().join(",");
  const now = Date.now();
  if (!force && shape === lastLiveMarksShape && now - lastLiveMarksWrite < 1000) {
    return;
  }
  lastLiveMarksShape = shape;
  lastLiveMarksWrite = now;
  try {
    window.localStorage.setItem(LIVE_MARKS_KEY, JSON.stringify({ time, prices }));
  } catch {
    // Private mode/storage full: the same-tab diary still has live state.
  }
}

export function loadLiveMarks(): LiveDiaryMarks {
  try {
    const raw = window.localStorage.getItem(LIVE_MARKS_KEY);
    if (!raw) return { time: 0, prices: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { time: 0, prices: {} };
    }
    const rawRecord = parsed as { time?: unknown; prices?: unknown };
    const time =
      typeof rawRecord.time === "number" &&
      Number.isFinite(rawRecord.time) &&
      rawRecord.time > 0
        ? rawRecord.time
        : 0;
    const prices: Record<string, number> = {};
    if (
      rawRecord.prices &&
      typeof rawRecord.prices === "object" &&
      !Array.isArray(rawRecord.prices)
    ) {
      for (const [symbol, value] of Object.entries(rawRecord.prices)) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          prices[symbol] = value;
        }
      }
    }
    return { time, prices };
  } catch {
    return { time: 0, prices: {} };
  }
}

/** Write the current marks/clock immediately (called before opening the diary tab). */
export function flushLiveMarks(): void {
  persistLiveMarks(state.replay, state.account, true);
}

// ---------------------------------------------------------------------------
// Planned stops per entry order (the engine's `entry_protections` mirror).
// The chart draws a closed trade's risk zone from this, and it must survive a
// reload just like the fill history does.
//
// Keys are opaque `symbol|orderId|entryTimestamp` strings built by the engine
// and by `protectionKey()` — never a bare order id, which is only unique per
// symbol and per session.
// ---------------------------------------------------------------------------

export interface TradeProtection {
  stopPrice: number | null;
  takePrice: number | null;
}

const PROTECTIONS_KEY = "simccxt.trade-protections.v2";
const PROTECTIONS_LIMIT = 500;

function positivePrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Engine payload: `entry_protections` arrives as snake_case JSON. */
function parseEngineProtection(value: unknown): TradeProtection | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { stop_price?: unknown; take_price?: unknown };
  const stopPrice = positivePrice(raw.stop_price);
  const takePrice = positivePrice(raw.take_price);
  return stopPrice === null && takePrice === null ? null : { stopPrice, takePrice };
}

/** localStorage payload: written by `persistProtections`, so camelCase. */
function parseStoredProtection(value: unknown): TradeProtection | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { stopPrice?: unknown; takePrice?: unknown };
  const stopPrice = positivePrice(raw.stopPrice);
  const takePrice = positivePrice(raw.takePrice);
  return stopPrice === null && takePrice === null ? null : { stopPrice, takePrice };
}

function loadProtections(): Record<string, TradeProtection> {
  try {
    const raw = window.localStorage.getItem(PROTECTIONS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, TradeProtection> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const protection = parseStoredProtection(value);
      if (protection) out[id] = protection;
    }
    return out;
  } catch {
    return {};
  }
}

function persistProtections(protections: Record<string, TradeProtection>): void {
  try {
    window.localStorage.setItem(PROTECTIONS_KEY, JSON.stringify(protections));
  } catch {
    // Stop lines are visual context; losing them must not break trading.
  }
}

// ---------------------------------------------------------------------------
// UI preferences: collapsed cards. Pure UI, per browser.
// ---------------------------------------------------------------------------

const UI_KEY = "simccxt.ui.v1";

interface UiPrefs {
  collapsedMarket: boolean;
  collapsedCriteria: boolean;
  /** Risk terminal inputs: reloading the page must not reset sizing. */
  initialCapitalUsdt: number;
  fixedRiskUsdt: number;
}

function loadUi(): UiPrefs {
  const dflt: UiPrefs = {
    collapsedMarket: false,
    collapsedCriteria: false,
    initialCapitalUsdt: 1000,
    fixedRiskUsdt: 10,
  };
  try {
    const raw = window.localStorage.getItem(UI_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UiPrefs>;
      return {
        collapsedMarket: parsed.collapsedMarket === true,
        collapsedCriteria: parsed.collapsedCriteria === true,
        initialCapitalUsdt:
          Number.isFinite(parsed.initialCapitalUsdt) && parsed.initialCapitalUsdt! > 0
            ? parsed.initialCapitalUsdt!
            : dflt.initialCapitalUsdt,
        fixedRiskUsdt:
          Number.isFinite(parsed.fixedRiskUsdt) && parsed.fixedRiskUsdt! > 0
            ? parsed.fixedRiskUsdt!
            : dflt.fixedRiskUsdt,
      };
    }
  } catch {
    // private mode / corrupt data: defaults
  }
  return dflt;
}

function persistUi(p: UiPrefs): void {
  try {
    window.localStorage.setItem(UI_KEY, JSON.stringify(p));
  } catch {
    // storage unavailable: still works for this page load
  }
}

function currentUi(): UiPrefs {
  return {
    initialCapitalUsdt: state.initialCapitalUsdt,
    fixedRiskUsdt: state.fixedRiskUsdt,
    collapsedMarket: state.collapsedMarket,
    collapsedCriteria: state.collapsedCriteria,
  };
}

export interface SimState {
  status: "connecting" | "open" | "closed";
  clientId: number | null;
  symbol: string;
  exchange: ExchangeId;
  timeframe: Timeframe;
  candles: CandleRow[];
  /** Bumped on every candle change; chart applies setData/update incrementally. */
  candlesVersion: number;
  /** True when the chart must replace the whole series (new snapshot). */
  fullReset: boolean;
  lastPrice: number;
  account: AccountSnapshot | null;
  fills: FillLine[];
  /** Planned stop/take per entry order id: chart risk zones for closed trades. */
  entryProtections: Record<string, TradeProtection>;
  lastOrder: OrderLine | null;
  replay: ReplayState;
  replayWindow: ReplayWindow;
  error: string | null;
  /** Non-null while a cold series is being downloaded off the engine thread. */
  seriesLoading: string | null;
  /** Background market-data warm-up progress for watchlist x timeframes. */
  preload: PreloadProgress;
  bgLoaded: boolean;
  /** Drawings of the ACTIVE coin (what the charts render). */
  drawings: Drawing[];
  /**
   * Per-coin stash: every coin keeps its own drawings, `drawings` above is
   * just the active coin's set (swapped in `applySnapshot` on a coin switch).
   */
  drawingsBySymbol: Record<string, Drawing[]>;
  tool: Tool;
  /** Selected drawing (highlight + Delete key). Null = none. */
  selectedId: string | null;
  /** Color assigned to new level/geometry drawings (chart/palette.ts). */
  drawColor: string;
  /** Position-tool notional in USDT (entry size = usdt / entry price). */
  positionSizeUsdt: number;
  /** Risk terminal: starting capital (reference) and fixed risk per trade. */
  initialCapitalUsdt: number;
  fixedRiskUsdt: number;
  /**
   * Venue commission rates (fractions) from the last snapshot. Risk-based
   * sizing needs them: a tight stop means a big notional, and the fee on that
   * notional is part of what a losing trade costs. Null until the first
   * snapshot arrives.
   */
  feeRates: { maker: number; taker: number } | null;
  /** Right-panel coin list: add / remove / flag (pinned to the top). */
  watchlist: CoinEntry[];
  /** Latest public ticker and source venue for each watchlist symbol. */
  marketQuotes: Record<string, MarketQuote>;
  /** Setup checklist: selected criterion ids → chips on the chart overlay. */
  criteria: string[];
  /** Independent checklist selection for each chart panel. */
  chartCriteria: Record<string, string[]>;
  /** Challenge display nick ("" = use the server-assigned random one). */
  nick: string;
  /** Effective nick from the last login_ok (random or override). */
  serverNick: string;
  /** Publish our nick+stats on the shared challenge board (opt-in). */
  inChallenge: boolean;
  /** Last challenge board broadcast by the server (no `to`: for everyone). */
  board: ChallengeEntry[];
  /** Collapsed right-panel cards (persisted UI preference). */
  collapsedMarket: boolean;
  collapsedCriteria: boolean;
  /** Wall-clock ms of the last message from Rust (any type). */
  lastMsgAt: number;
  /** How many reconnects this page has done (diagnostics). */
  reconnects: number;
  /**
   * Another tab took this browser's one session over. The terminal is paused
   * behind an overlay until the user resumes it here.
   */
  sessionTakenOver: boolean;
}

const initialReplay: ReplayState = {
  type: "replay_state",
  paused: true,
  now_ms: 0,
  speed: 1,
  step_ms: 60000,
  done: false,
  fed: 0,
  total: 0,
};

/**
 * Progress of the background market-data warm-up (Rust fills the disk caches
 * for the whole watchlist x every timeframe, so switching is instant). Pure UI
 * state: it never gates anything, it only tells the user what is loading.
 */
export interface PreloadProgress {
  /** A warm-up is queued or running. */
  active: boolean;
  /** Series finished so far (cache hit or downloaded). */
  done: number;
  /** Series in this warm-up batch. */
  total: number;
  /** Series that failed (offline, unknown pair, rate limit). */
  failed: number;
  /** Symbol/timeframe currently being warmed (empty between batches). */
  current: string;
}

const initialPreload: PreloadProgress = {
  active: false,
  done: 0,
  total: 0,
  failed: 0,
  current: "",
};

const initialUi = loadUi();

let state: SimState = {
  status: "connecting",
  clientId: null,
  symbol: loadSymbol(),
  exchange: loadExchange(),
  timeframe: loadTimeframe(),
  candles: [],
  candlesVersion: 0,
  fullReset: false,
  lastPrice: 0,
  account: null,
  fills: loadFillHistory(),
  entryProtections: loadProtections(),
  lastOrder: null,
  replay: initialReplay,
  replayWindow: loadReplayWindow(),
  error: null,
  seriesLoading: null,
  preload: initialPreload,
  // Pre-load all watchlist symbols for all timeframes (background).
  bgLoaded: false,
  drawings: [],
  drawingsBySymbol: loadDrawings(),
  tool: "none",
  selectedId: null,
  drawColor: loadDrawColor(),
  positionSizeUsdt: 100,
  initialCapitalUsdt: initialUi.initialCapitalUsdt,
  fixedRiskUsdt: initialUi.fixedRiskUsdt,
  feeRates: null,
  watchlist: loadWatchlist(),
  marketQuotes: loadMarketQuotes(),
  criteria: loadCriteria(),
  chartCriteria: loadChartCriteria(),
  nick: loadUser().name,
  serverNick: "",
  inChallenge: loadUser().inChallenge,
  board: [],
  collapsedMarket: initialUi.collapsedMarket,
  collapsedCriteria: initialUi.collapsedCriteria,
  lastMsgAt: 0,
  reconnects: 0,
  sessionTakenOver: false,
};

const listeners = new Set<() => void>();

/** Notifications are coalesced to one animation frame: a burst of WS messages
 *  (snapshot + candles + account + fills) renders once, not five times. The
 *  state itself is updated synchronously, so `getState()` is always current. */
let notifyScheduled = false;
function scheduleNotify(): void {
  if (notifyScheduled) return;
  notifyScheduled = true;
  const flush = (): void => {
    notifyScheduled = false;
    for (const l of listeners) l();
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(flush);
  } else {
    setTimeout(flush, 16);
  }
}

function set(patch: Partial<SimState>): void {
  state = { ...state, ...patch };
  scheduleNotify();
}

function get(): SimState {
  return state;
}

/** Shallow equality with array awareness: selectors may build fresh arrays
 *  (`positions ?? []`), which must not force a re-render. */
function sameValue<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  return false;
}

/** Per-field subscription: a component re-renders only when ITS selected
 *  value changes.
 *
 * `useSyncExternalStore` re-renders every subscriber on every `set` (the
 * snapshot object is new), so a 100 tick/s replay re-rendered the whole
 * terminal 100 times a second. Here the selector runs on each store update
 * and the component is woken only on an actual change. */
export function useSim<T>(sel: (s: SimState) => T): T {
  const selRef = useRef(sel);
  selRef.current = sel;
  const valueRef = useRef<{ value: T } | null>(null);
  if (valueRef.current === null) valueRef.current = { value: sel(state) };
  const [, force] = useReducer((n: number) => n + 1, 0);

  // Selector identity may change between renders (closure over props): keep
  // the cached value in step without waiting for the next store update.
  const next = sel(state);
  if (!sameValue(next, valueRef.current.value)) {
    valueRef.current = { value: next };
  }

  useEffect(() => {
    const check = (): void => {
      const current = selRef.current(state);
      if (!sameValue(current, valueRef.current!.value)) {
        valueRef.current = { value: current };
        force();
      }
    };
    // Catch a store update that landed between render and effect.
    check();
    listeners.add(check);
    return () => {
      listeners.delete(check);
    };
  }, []);

  return valueRef.current.value;
}

let drawingSeq = 1;
function nextDrawingId(): string {
  drawingSeq += 1;
  return "d" + drawingSeq.toString(36) + Date.now().toString(36).slice(-4);
}

/**
 * Drop one coin's trades from the browser copy: fills, the stops/targets
 * attached to them and the last-order hint. Drawings and the results
 * checklist stay — deleting trades must not touch the chart. Persisted
 * history is rewritten so a reload cannot resurrect the trades.
 */
function forgetSymbolTrades(symbol: string): void {
  const fills = state.fills.filter((fill) => fill.symbol !== symbol);
  const protections: Record<string, TradeProtection> = {};
  for (const [key, value] of Object.entries(state.entryProtections)) {
    // Keys are `engine|symbol|orderId|timestamp` (see `protectionKey`).
    if (protectionSymbol(key) !== symbol) protections[key] = value;
  }
  set({
    fills,
    entryProtections: protections,
    lastOrder: state.lastOrder?.symbol === symbol ? null : state.lastOrder,
  });
  persistFillHistory(fills);
  persistProtections(protections);
}

export const store = {
  setStatus(s: SimState["status"]): void {
    set({ status: s });
  },
  /** Main-chart interval. Only 5m/1h/1d exist; anything else is ignored. */
  setTimeframe(timeframe: Timeframe): void {
    if (!isTimeframe(timeframe) || state.timeframe === timeframe) return;
    set({ timeframe });
    persistTimeframe(timeframe);
  },
  setExchange(exchange: ExchangeId): void {
    if (!EXCHANGE_IDS.includes(exchange)) return;
    set({ exchange });
    persistExchange(exchange);
  },
  setClientId(id: number): void {
    set({ clientId: id });
  },
  setSessionTakenOver(taken: boolean): void {
    if (state.sessionTakenOver === taken) return;
    set({ sessionTakenOver: taken });
  },
  /** Full historical dataset: afterwards only deltas arrive. */
  applySnapshot(
    symbol: string,
    exchange: ExchangeId,
    timeframe: Timeframe,
    candles: CandleRow[],
    account: AccountSnapshot,
    replay: ReplayState,
    fills: FillLine[] = [],
  ): void {
    const selectedExchange = EXCHANGE_IDS.includes(exchange) ? exchange : state.exchange;
    // A fresh snapshot normally carries no fills (only a reconnect/first load
    // does). Do not rebuild and sort the whole history for an empty delta.
    const mergedFills = fills.length > 0 ? mergeFills(state.fills, fills) : state.fills;
    // The active series is authoritative for the coin's venue: after an
    // explicit venue switch (or a restored session) the watchlist row follows
    // the data that was actually loaded, so a later click loads the same file.
    const active = state.watchlist.find((coin) => coin.symbol === symbol);
    const watchlist = active && active.exchange !== selectedExchange
      ? state.watchlist.map((coin) =>
          coin.symbol === symbol ? { ...coin, exchange: selectedExchange } : coin)
      : state.watchlist;
    if (watchlist !== state.watchlist) persistWatchlist(watchlist);
    // Coin switch: stash the active coin's drawings, pull in the incoming
    // coin's own set (empty if never drawn on). Same coin (replay reset,
    // reconnect, timeframe change): drawings stay untouched — they are
    // anchored to absolute time, so they still fit the new series.
    const switching = symbol !== state.symbol;
    const drawingsBySymbol = switching
      ? { ...state.drawingsBySymbol, [state.symbol]: state.drawings }
      : state.drawingsBySymbol;
    const drawings = switching ? (drawingsBySymbol[symbol] ?? []) : state.drawings;
    if (switching) persistDrawings(drawingsBySymbol);
    set({
      symbol,
      exchange: selectedExchange,
      timeframe,
      candles,
      candlesVersion: state.candlesVersion + 1,
      fullReset: true,
      lastPrice: candles.length ? candles[candles.length - 1][4] : 0,
      account,
      replay,
      fills: mergedFills,
      error: null,
      drawings,
      drawingsBySymbol,
      watchlist,
      // Risk-based sizing needs the venue's fee rates; keep the last known.
      feeRates: account.fees ?? state.feeRates,
      // A selection points into the stashed set: drop it when coins change.
      selectedId: switching ? null : state.selectedId,
    });
    persistExchange(selectedExchange);
    persistSymbol(symbol);
    persistFillHistory(mergedFills);
    persistLiveMarks(replay, account, false);
  },
  applyLocalUpdate(
    candlesDelta: CandleRow[],
    account: AccountSnapshot,
    replay: ReplayState,
    fills: FillLine[] = [],
  ): void {
    let candles = state.candles;
    let candlesChanged = false;
    for (const candle of candlesDelta) {
      const last = candles[candles.length - 1];
      if (last && candle[0] < last[0]) continue;
      if (last && candle[0] === last[0]) {
        if (!candlesChanged) candles = candles.slice();
        candles[candles.length - 1] = candle;
        candlesChanged = true;
      } else {
        if (!candlesChanged) candles = candles.slice();
        candles.push(candle);
        candlesChanged = true;
      }
    }
    const mergedFills = fills.length > 0 ? mergeFills(state.fills, fills) : state.fills;
    const fillsChanged = mergedFills !== state.fills
      && (mergedFills.length !== state.fills.length
        || mergedFills.some((fill, index) => fillKey(fill) !== fillKey(state.fills[index])));
    set({
      candles,
      candlesVersion: candlesChanged ? state.candlesVersion + 1 : state.candlesVersion,
      lastPrice: candlesChanged ? candles[candles.length - 1][4] : state.lastPrice,
      account,
      replay,
      fills: fillsChanged ? mergedFills : state.fills,
      feeRates: account.fees ?? state.feeRates,
    });
    if (fillsChanged) persistFillHistory(mergedFills);
    persistLiveMarks(replay, account, false);
  },
  /** Merge the engine's `entry_protections` (stop/take per entry order). */
  mergeEntryProtections(raw: Record<string, Record<string, unknown>>): void {
    const parsed: Record<string, TradeProtection> = {};
    for (const [id, value] of Object.entries(raw)) {
      const protection = parseEngineProtection(value);
      if (protection) parsed[id] = protection;
    }
    if (Object.keys(parsed).length === 0) return;
    const merged = { ...state.entryProtections, ...parsed };
    const ids = Object.keys(merged);
    if (ids.length > PROTECTIONS_LIMIT) {
      for (const id of ids.slice(0, ids.length - PROTECTIONS_LIMIT)) delete merged[id];
    }
    set({ entryProtections: merged });
    persistProtections(merged);
  },
  consumedReset(): void {
    if (state.fullReset) set({ fullReset: false });
  },
  /** Incremental update: new bar appended, current bar replaced in place. */
  applyCandle(candle: CandleRow): void {
    set({
      candles: applyCandleDelta(state.candles, { candle }),
      candlesVersion: state.candlesVersion + 1,
      lastPrice: candle[4],
    });
  },
  applyMarket(last: number): void {
    set({ lastPrice: last });
  },
  applyMarketLookup(
    quotes: Array<{ symbol: string; exchange: ExchangeId; last: number }>,
    failures: Array<{ symbol: string; exchange: ExchangeId; error: string }>,
  ): void {
    const marketQuotes = { ...state.marketQuotes };
    for (const quote of quotes) {
      if (Number.isFinite(quote.last) && quote.last > 0) {
        marketQuotes[quoteKey(quote.exchange, quote.symbol)] = {
          exchange: quote.exchange,
          last: quote.last,
        };
      }
    }
    for (const failure of failures) {
      marketQuotes[quoteKey(failure.exchange, failure.symbol)] = {
        exchange: null,
        last: 0,
        error: failure.error,
      };
    }
    set({ marketQuotes });
    persistMarketQuotes(marketQuotes);
  },
  applyAccount(account: AccountSnapshot): void {
    set({ account });
    persistLiveMarks(state.replay, account, false);
  },
  applyReplay(replay: ReplayState): void {
    set({ replay });
    persistLiveMarks(replay, state.account, false);
  },
  /**
   * Optimistic speed change. The server echoes its own idea of the speed back,
   * but two quick hotkey presses must chain off the value the user just chose —
   * reading the last (still stale) echo makes rapid presses collapse into one.
   */
  setReplaySpeed(speed: number): void {
    set({ replay: { ...state.replay, speed } });
  },
  setReplayWindow(replayWindow: ReplayWindow): void {
    if (
      !Number.isFinite(replayWindow.start_ms) ||
      !Number.isFinite(replayWindow.reveal_start_ms) ||
      !Number.isFinite(replayWindow.end_ms) ||
      replayWindow.start_ms >= replayWindow.reveal_start_ms ||
      replayWindow.reveal_start_ms > replayWindow.end_ms
    ) return;
    set({ replayWindow });
    try {
      window.localStorage.setItem(REPLAY_WINDOW_KEY, JSON.stringify(replayWindow));
    } catch {
      // Keep the selected interval for this page load.
    }
  },
  applyOrder(order: OrderLine): void {
    set({ lastOrder: order, error: null });
  },
  applyFill(fill: FillLine): void {
    const fills = mergeFills([fill], state.fills);
    if (fills.length === state.fills.length && fills.every((item, i) => item === state.fills[i])) return;
    set({ fills });
    persistFillHistory(fills);
  },
  setSeriesLoading(message: string | null): void {
    if (state.seriesLoading !== message) set({ seriesLoading: message });
  },
  setError(message: string): void {
    set({ error: message });
  },
  clearError(): void {
    if (state.error) set({ error: null });
  },
  /** A warm-up batch was accepted by Rust (progress events follow). */
  startPreload(total: number): void {
    set({ preload: { active: true, done: 0, total, failed: 0, current: "" } });
  },
  /** One `symbol@timeframe` finished (cache hit, download or failure). */
  advancePreload(done: number, total: number, failed: number, current: string): void {
    set({ preload: { active: true, done, total, failed, current } });
  },
  /** The batch finished: keep the counters visible, stop the spinner. */
  finishPreload(done: number, total: number, failed: number): void {
    set({ preload: { active: false, done, total, failed, current: "" } });
  },
  /** Warm-up was refused (offline loader, no valid pairs): show nothing. */
  cancelPreload(): void {
    if (state.preload.active) set({ preload: initialPreload });
  },
  setTool(tool: Tool): void {
    set({ tool });
    if (tool !== "none") set({ selectedId: null });
  },
  setDrawColor(color: string): void {
    const next = normalizeDrawColor(color);
    set({ drawColor: next });
    persistDrawColor(next);
  },
  selectDrawing(id: string | null): void {
    set({ selectedId: id });
  },
  setPositionSizeUsdt(v: number): void {
    if (Number.isFinite(v) && v > 0) set({ positionSizeUsdt: v });
  },
  setInitialCapitalUsdt(v: number): void {
    if (!Number.isFinite(v) || v <= 0) return;
    set({ initialCapitalUsdt: v });
    persistUi(currentUi());
  },
  setFixedRiskUsdt(v: number): void {
    if (!Number.isFinite(v) || v <= 0) return;
    set({ fixedRiskUsdt: v });
    persistUi(currentUi());
  },
  /** Adopt the server's risk/capital after a restored session: the UI must
   *  show what the round is actually scored with. */
  restoreChallenge(riskUsdt: number, capitalUsdt: number, joined: boolean): void {
    const patch: Partial<SimState> = { inChallenge: joined };
    if (Number.isFinite(riskUsdt) && riskUsdt > 0) patch.fixedRiskUsdt = riskUsdt;
    if (Number.isFinite(capitalUsdt) && capitalUsdt > 0) patch.initialCapitalUsdt = capitalUsdt;
    set(patch);
    persistUi(currentUi());
  },
  /** Toggle a setup criterion (unknown ids ignored). */
  toggleCriterion(id: string): void {
    if (!CRITERION_IDS.has(id)) return;
    const criteria = state.criteria.includes(id)
      ? state.criteria.filter((c) => c !== id)
      : [...state.criteria, id];
    set({ criteria });
    persistCriteria(criteria);
  },
  clearCriteria(): void {
    if (state.criteria.length) {
      set({ criteria: [] });
      persistCriteria([]);
    }
  },
  toggleChartCriterion(symbol: string, timeframe: string, id: string): void {
    if (!CRITERION_IDS.has(id)) return;
    const key = chartCriteriaKey(symbol, timeframe);
    const current = state.chartCriteria[key] ?? [];
    const selected = current.includes(id)
      ? current.filter((criterion) => criterion !== id)
      : [...current, id];
    const chartCriteria = { ...state.chartCriteria, [key]: selected };
    set({ chartCriteria });
    persistChartCriteria(chartCriteria);
  },
  clearChartCriteria(symbol: string, timeframe: string): void {
    const key = chartCriteriaKey(symbol, timeframe);
    if (!state.chartCriteria[key]?.length) return;
    const chartCriteria = { ...state.chartCriteria, [key]: [] };
    set({ chartCriteria });
    persistChartCriteria(chartCriteria);
  },
  /** Display nick for the challenge ("" = server-assigned random nick). */
  setNick(name: string): void {
    if (state.nick === name) return;
    set({ nick: name });
    persistUser(name, state.inChallenge);
  },
  /** Server confirmed the effective nick (echo of login_ok). */
  applyLogin(nick: string): void {
    if (state.nick.trim() === "") {
      set({ nick, serverNick: nick });
      persistUser(nick, state.inChallenge);
    } else if (state.serverNick !== nick) {
      set({ serverNick: nick });
    }
  },
  setInChallenge(v: boolean): void {
    if (state.inChallenge === v) return;
    set({ inChallenge: v });
    persistUser(state.nick, v);
  },
  applyBoard(board: ChallengeEntry[]): void {
    set({ board });
  },
  setCollapsedMarket(v: boolean): void {
    if (state.collapsedMarket === v) return;
    set({ collapsedMarket: v });
    persistUi({ ...currentUi(), collapsedMarket: v });
  },
  setCollapsedCriteria(v: boolean): void {
    if (state.collapsedCriteria === v) return;
    set({ collapsedCriteria: v });
    persistUi({ ...currentUi(), collapsedCriteria: v });
  },
  /** The persisted replay window, or null when this browser has none yet. */
  replayWindowFromStorage(): ReplayWindow | null {
    try {
      const raw = window.localStorage.getItem(REPLAY_WINDOW_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw) as Partial<ReplayWindow>;
      if (
        Number.isFinite(value.start_ms) &&
        Number.isFinite(value.reveal_start_ms) &&
        Number.isFinite(value.end_ms) &&
        value.start_ms! < value.reveal_start_ms! &&
        value.reveal_start_ms! <= value.end_ms!
      ) {
        return {
          start_ms: value.start_ms!,
          reveal_start_ms: value.reveal_start_ms!,
          end_ms: value.end_ms!,
        };
      }
    } catch {
      // storage unavailable
    }
    return null;
  },
  /** Add a coin (already-normalized symbol) on the venue it resolved to.
   *  Returns null if it is a duplicate or invalid. */
  addCoin(raw: string, exchange: ExchangeId): string | null {
    const sym = normalizeSymbol(raw);
    if (!sym || state.watchlist.some((c) => c.symbol === sym)) return null;
    if (!EXCHANGE_IDS.includes(exchange)) return null;
    const watchlist = [...state.watchlist, { symbol: sym, flagged: false, exchange }];
    set({ watchlist });
    persistWatchlist(watchlist);
    return sym;
  },
  removeCoin(symbol: string): void {
    if (!state.watchlist.some((c) => c.symbol === symbol)) return;
    const watchlist = state.watchlist.filter((c) => c.symbol !== symbol);
    set({ watchlist });
    persistWatchlist(watchlist);
  },
  /** Flag/unflag: flagged coins sort to the top of the list. */
  toggleFlag(symbol: string): void {
    const watchlist = state.watchlist.map((c) =>
      c.symbol === symbol ? { ...c, flagged: !c.flagged } : c,
    );
    set({ watchlist });
    persistWatchlist(watchlist);
  },
  /** Any inbound traffic resets the liveness clock (see the watchdog).
   *  Throttled to 1 Hz: at 100 ticks/s this used to `set` the whole store a
   *  hundred times a second just to update a badge. */
  noteMessage(at: number): void {
    if (at - state.lastMsgAt < 1000) return;
    set({ lastMsgAt: at });
  },
  noteReconnect(): void {
    set({ reconnects: state.reconnects + 1, status: "connecting" });
  },
  addDrawing(d: NewDrawing): void {
    set({ drawings: [...state.drawings, { ...d, id: nextDrawingId() } as Drawing] });
    persistDrawings({ ...state.drawingsBySymbol, [state.symbol]: state.drawings });
  },
  removeDrawing(id: string): void {
    set({
      drawings: state.drawings.filter((d) => d.id !== id),
      selectedId: state.selectedId === id ? null : state.selectedId,
    });
    persistDrawings({ ...state.drawingsBySymbol, [state.symbol]: state.drawings });
  },
  /** Patch one drawing (drag-move). Pure fn keeps the kind intact. */
  updateDrawing(id: string, fn: (d: Drawing) => Drawing): void {
    set({ drawings: state.drawings.map((d) => (d.id === id ? fn(d) : d)) });
    persistDrawings({ ...state.drawingsBySymbol, [state.symbol]: state.drawings });
  },
  clearDrawings(): void {
    if (!state.drawings.length) return;
    set({ drawings: [] });
    persistDrawings({ ...state.drawingsBySymbol, [state.symbol]: [] });
  },
  /**
   * Delete one coin's trades (fills + their protections) from the browser
   * copy. Drawings and the results checklist are deliberately kept: this is
   * what the drawing toolbar's trash button does.
   *
   * This is only the browser's copy. The caller must also run
   * `clearLocalSymbol(symbol)` (see `chart/DrawBar.tsx`): the WASM engine and
   * the server's mirrored ledger keep their own fills, and leaving them
   * behind is exactly what made deleted trades reappear after a diary
   * refresh.
   */
  deleteSymbolTrades(symbol: string): void {
    forgetSymbolTrades(symbol);
  },
  /**
   * Forget everything a coin accumulated: trades, drawings, results
   * checklist and its watchlist quote. Used when the coin is removed from
   * the list, so re-adding it later starts from a clean slate instead of
   * resurrecting old drawings and statistics. The caller must also evict
   * the cached series and run `clearLocalSymbol(symbol)` for the engine and
   * server copies (see `components/CoinList.tsx`).
   */
  purgeSymbolData(symbol: string): void {
    forgetSymbolTrades(symbol);
    // Results (setup checklist) are per symbol AND timeframe; drop every
    // interval so switching the chart does not bring the chips back.
    const chartCriteria = { ...state.chartCriteria };
    const prefix = `${symbol}::`;
    for (const key of Object.keys(chartCriteria)) {
      if (key.startsWith(prefix)) delete chartCriteria[key];
    }
    const drawingsBySymbol = { ...state.drawingsBySymbol };
    delete drawingsBySymbol[symbol];
    // Quotes are keyed `exchange|symbol`; drop the removed coin's slot too.
    const marketQuotes: SimState["marketQuotes"] = {};
    for (const [key, value] of Object.entries(state.marketQuotes)) {
      if (!key.endsWith(`|${symbol}`)) marketQuotes[key] = value;
    }
    const patch: Partial<SimState> = { drawingsBySymbol, chartCriteria, marketQuotes };
    // Only the chart on screen holds a live copy; other coins keep theirs.
    if (state.symbol === symbol) {
      patch.drawings = [];
      patch.selectedId = null;
    }
    set(patch);
    persistDrawings(drawingsBySymbol);
    persistChartCriteria(chartCriteria);
    persistMarketQuotes(marketQuotes);
  },
};

export function getState(): SimState {
  return get();
}

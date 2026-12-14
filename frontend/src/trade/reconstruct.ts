// FIFO round-trip reconstruction, shared by the local diary.
//
// This is the browser's port of `src/server/src/diary.rs`: per engine instance,
// oldest fill first, closing the oldest open lot first (FIFO), splitting fees
// pro-rata on partial closes, supporting shorts and flips. It is pure — the
// store/protection wiring lives in `localDiary.ts` — so it can be tested with
// plain fill arrays.

import type { DiaryPosition, DiaryTrade, FillLine } from "../types/protocol";

/** Quantity comparison slack, mirroring the Rust reconstructor. */
const EPS = 1e-9;

interface Lot {
  qty: number;
  price: number;
  fee: number;
  timeMs: number;
  orderId: string;
}

interface SymState {
  /** +1 long, -1 short (meaningful while `lots` is not empty). */
  side: number;
  lots: Lot[];
  lastPrice: number;
}

export interface ProtectionLookup {
  (engine: string, symbol: string, orderId: string, timeMs: number): {
    stopPrice: number | null;
    takePrice: number | null;
  } | undefined;
}

export interface ExitReasonLookup {
  (engine: string, symbol: string, orderId: string, timeMs: number): string | undefined;
}

export interface ReconstructOptions {
  engineId: string;
  riskUsdt: number;
  markPrices?: ReadonlyMap<string, number>;
  protection?: ProtectionLookup;
  exitReason?: ExitReasonLookup;
}

export interface ReconstructResult {
  trades: DiaryTrade[];
  positions: DiaryPosition[];
}

/** `pnl / (qty x |entry - stop|)`, falling back to the configured USDT risk. */
function tradeR(pnl: number, qty: number, entry: number, stop: number | null, riskUsdt: number): number {
  if (stop !== null && Number.isFinite(stop)) {
    const risk = qty * Math.abs(entry - stop);
    if (Number.isFinite(risk) && risk > 0) return pnl / risk;
  }
  return riskUsdt > 0 && Number.isFinite(riskUsdt) ? pnl / riskUsdt : 0;
}

function pushLot(state: SymState, price: number, qty: number, fee: number, timeMs: number, orderId: string): void {
  state.lots.push({ qty, price, fee, timeMs, orderId });
}

/** Engine order ids are `1`, `2`, ...; non-numeric ids sort after numeric. */
function orderRank(fill: FillLine): number {
  const value = Number(fill.orderId);
  return Number.isFinite(value) && fill.orderId.trim() !== "" ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * FIFO round trips for ONE engine instance.
 *
 * Persisted history is not reliably ordered for fills inside one millisecond:
 * the store sorts by timestamp only, so a market entry and its immediate exit
 * can arrive in either order. Order ids are sequential within an engine
 * instance, so they break that tie chronologically.
 */
export function reconstructTrades(
  fills: readonly FillLine[],
  options: ReconstructOptions,
): ReconstructResult {
  const { engineId, riskUsdt } = options;
  const markPrices = options.markPrices ?? new Map<string, number>();
  const protection: ProtectionLookup = options.protection ?? (() => undefined);
  const exitReason: ExitReasonLookup = options.exitReason ?? (() => undefined);
  const chrono = [...fills];
  chrono.sort((a, b) =>
    a.timestamp - b.timestamp
    || orderRank(a) - orderRank(b)
    || a.id.localeCompare(b.id));

  const bySymbol = new Map<string, SymState>();
  const trades: DiaryTrade[] = [];
  const positions: DiaryPosition[] = [];

  for (const fill of chrono) {
    const symbol = fill.symbol;
    if (!symbol) continue;
    const price = fill.price;
    const amount = fill.amount;
    const fee = Number.isFinite(fill.fee) ? fill.fee : 0;
    if (!(amount > 0) || !Number.isFinite(price)) continue;
    let state = bySymbol.get(symbol);
    if (!state) {
      state = { side: 0, lots: [], lastPrice: 0 };
      bySymbol.set(symbol, state);
    }
    state.lastPrice = price;
    const dir = fill.side === "sell" ? -1 : 1;

    if (state.lots.length === 0) {
      state.side = dir;
      pushLot(state, price, amount, fee, fill.timestamp, fill.orderId);
      continue;
    }
    if (dir === state.side) {
      pushLot(state, price, amount, fee, fill.timestamp, fill.orderId);
      continue;
    }

    let left = amount;
    while (left > EPS && state.lots.length > 0) {
      const lot = state.lots[0];
      const closeQty = Math.min(lot.qty, left);
      const entryFee = lot.qty > 0 ? (lot.fee * closeQty) / lot.qty : 0;
      const exitFee = (fee * closeQty) / amount;
      const pnl = (price - lot.price) * closeQty * state.side - entryFee - exitFee;
      const plan = protection(engineId, symbol, lot.orderId, lot.timeMs);
      const stopPrice = plan?.stopPrice ?? null;
      const reason = exitReason(engineId, symbol, fill.orderId, fill.timestamp);
      trades.push({
        symbol,
        side: state.side > 0 ? "long" : "short",
        direction: state.side > 0 ? "buy→sell" : "sell→buy",
        qty: closeQty,
        entry_price: lot.price,
        exit_price: price,
        pnl,
        r: tradeR(pnl, closeQty, lot.price, stopPrice, riskUsdt),
        entry_time_ms: lot.timeMs,
        exit_time_ms: fill.timestamp,
        entry_fee: entryFee,
        exit_fee: exitFee,
        fee: entryFee + exitFee,
        entry_order_id: lot.orderId,
        exit_order_id: fill.orderId,
        engine_id: engineId,
        stop_price: stopPrice,
        take_price: plan?.takePrice ?? null,
        exit_reason: reason === "stop" || reason === "take" ? reason : null,
      });
      lot.qty -= closeQty;
      lot.fee -= entryFee;
      left -= closeQty;
      if (lot.qty <= EPS) state.lots.shift();
    }

    if (left > EPS) {
      // Overshoot: flip and keep the remainder on the other side.
      state.side = dir;
      pushLot(state, price, left, (fee * left) / amount, fill.timestamp, fill.orderId);
    } else if (state.lots.length === 0) {
      state.side = 0;
    }
  }

  for (const [symbol, state] of bySymbol) {
    if (state.lots.length === 0 || state.side === 0) continue;
    const qty = state.lots.reduce((sum, lot) => sum + lot.qty, 0);
    const notional = state.lots.reduce((sum, lot) => sum + lot.qty * lot.price, 0);
    const openFee = state.lots.reduce((sum, lot) => sum + lot.fee, 0);
    const entryPrice = qty > EPS ? notional / qty : 0;
    const mark = markPrices.get(symbol);
    const markPrice = mark !== undefined && mark > 0
      ? mark
      : state.lastPrice > 0
        ? state.lastPrice
        : entryPrice;
    positions.push({
      symbol,
      side: state.side > 0 ? "long" : "short",
      qty,
      entry_price: entryPrice,
      entry_time_ms: state.lots[0]?.timeMs ?? 0,
      mark_price: markPrice,
      unrealized: (markPrice - entryPrice) * qty * state.side - openFee,
    });
  }

  trades.sort((a, b) =>
    a.exit_time_ms - b.exit_time_ms || a.entry_time_ms - b.entry_time_ms);
  positions.sort((a, b) => a.symbol.localeCompare(b.symbol));
  return { trades, positions };
}

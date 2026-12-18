// Own-diary data without a network round trip.
//
// `GET /api/trader/:nick` exists for OTHER people's online sessions, but the
// browser already owns everything about its own trader: every fill it produced
// is persisted together with the planned stop/take and the exit verdict, and
// the account/range/drawings are in the store. Re-asking the server made
// opening "Мои сделки" reload the page, wait for an HTTP answer and only then
// show data that was already on disk. This module rebuilds the same diary
// shape locally, with the same FIFO rules as `src/server/src/diary.rs`.

import type {
  DiaryData,
  DiaryPosition,
  DiaryStats,
  DiaryTrade,
  FillLine,
} from "../types/protocol";
import { getState, loadLiveMarks } from "../state/store";
import type { TradeProtection } from "../state/store";
import {
  currentEngineId,
  legacyHistoryEngine,
  localDiaryMetadata,
} from "../replay/localEngine";
import { reconstructTrades } from "./reconstruct";
import type { ExitReasonLookup, ProtectionLookup } from "./reconstruct";

/** Exact-key lookup: engine ids disambiguate order ids that restart at 1. */
function protectionLookup(
  protections: Record<string, TradeProtection>,
): ProtectionLookup {
  return (engine, symbol, orderId, timeMs) => {
    const exact = protections[`${engine}|${symbol}|${orderId}|${timeMs}`];
    if (exact) return exact;
    // Legacy protections had no engine prefix; tolerate the suffix form.
    const suffix = `|${symbol}|${orderId}|${timeMs}`;
    for (const [key, value] of Object.entries(protections)) {
      if (key.endsWith(suffix)) return value;
    }
    return undefined;
  };
}

function exitReasonLookup(reasons: Record<string, string>): ExitReasonLookup {
  return (engine, symbol, orderId, timeMs) => {
    const exact = reasons[`${engine}|${symbol}|${orderId}|${timeMs}`];
    if (exact !== undefined) return exact;
    const suffix = `|${symbol}|${orderId}|${timeMs}`;
    for (const [key, value] of Object.entries(reasons)) {
      if (key.endsWith(suffix)) return value;
    }
    return undefined;
  };
}

function statsOf(trades: readonly DiaryTrade[], realized: number): DiaryStats {
  let wins = 0;
  let losses = 0;
  let winSum = 0;
  let lossSum = 0;
  let totalPnl = 0;
  let totalR = 0;
  let fees = 0;
  let best = 0;
  let worst = 0;
  for (const trade of trades) {
    totalPnl += trade.pnl;
    totalR += trade.r;
    fees += trade.fee;
    best = Math.max(best, trade.pnl);
    worst = Math.min(worst, trade.pnl);
    if (trade.pnl > 0) {
      wins += 1;
      winSum += trade.pnl;
    } else if (trade.pnl < 0) {
      losses += 1;
      lossSum += trade.pnl;
    }
  }
  return {
    total_trades: trades.length,
    win_rate: trades.length > 0 ? wins / trades.length : 0,
    wins,
    losses,
    realized_pnl: realized,
    total_pnl: totalPnl,
    total_r: totalR,
    avg_r: trades.length > 0 ? totalR / trades.length : 0,
    avg_win: wins > 0 ? winSum / wins : 0,
    avg_loss: losses > 0 ? lossSum / losses : 0,
    best,
    worst,
    fees,
  };
}

/** Published drawings of every coin, tagged with its symbol (diary shape). */
function allDrawings(): Array<Record<string, unknown>> {
  const state = getState();
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const add = (list: readonly unknown[], coin: string): void => {
    for (const item of list) {
      const drawing = item as { id?: unknown };
      const key = `${coin}|${String(drawing?.id ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...(item as Record<string, unknown>), symbol: coin });
    }
  };
  for (const [coin, list] of Object.entries(state.drawingsBySymbol)) add(list, coin);
  add(state.drawings, state.symbol);
  return out;
}

/**
 * The current browser's diary, built from its own persisted ledger.
 *
 * Returns null when this page has no identity yet (direct deep link before the
 * first login), in which case the caller falls back to the HTTP API.
 */
export function buildLocalDiary(nick: string): DiaryData | null {
  const state = getState();
  if (!state.nick || state.nick !== nick) return null;
  const protections = protectionLookup(state.entryProtections);
  const reasons = exitReasonLookup(localDiaryMetadata().exitReasons);
  // A diary opened in a second tab has no live account/clock of its own;
  // the terminal keeps the last seen marks/clock in localStorage for it.
  const persisted = loadLiveMarks();
  const nowMs =
    state.replay.now_ms > 0
      ? state.replay.now_ms
      : state.account && Number.isFinite(state.account.time) && state.account.time > 0
        ? state.account.time
        : persisted.time;
  const markPrices = new Map<string, number>();
  for (const position of state.account?.positions ?? []) {
    if (position.markPrice > 0) markPrices.set(position.symbol, position.markPrice);
  }
  for (const [symbol, price] of Object.entries(persisted.prices)) {
    if (!((markPrices.get(symbol) ?? 0) > 0) && price > 0) {
      markPrices.set(symbol, price);
    }
  }

  // One group per engine instance: order ids restart at 1 on every page load,
  // so pairing across groups would invent trades that never happened.
  const byEngine = new Map<string, FillLine[]>();
  const legacy = legacyHistoryEngine();
  for (const fill of state.fills) {
    const id = fill.engine_id && fill.engine_id.length > 0 ? fill.engine_id : legacy;
    const group = byEngine.get(id);
    if (group) group.push(fill);
    else byEngine.set(id, [fill]);
  }

  const liveEngine = currentEngineId();
  const engineIds = [...byEngine.keys()];
  // The first group is the most recently produced one (fills are newest-first).
  const positionsEngine = liveEngine || engineIds[0] || "";
  const trades: DiaryTrade[] = [];
  let positions: DiaryPosition[] = [];
  for (const [engine, fills] of byEngine) {
    const result = reconstructTrades(fills, {
      engineId: engine,
      riskUsdt: state.fixedRiskUsdt,
      markPrices,
      protection: protections,
      exitReason: reasons,
    });
    trades.push(...result.trades);
    if (engine === positionsEngine) positions = result.positions;
  }
  trades.sort((a, b) =>
    a.exit_time_ms - b.exit_time_ms || a.entry_time_ms - b.entry_time_ms);
  if (nowMs > 0) {
    positions = positions.map((position) => ({
      ...position,
      mark_time_ms: nowMs,
    }));
  }

  const unrealized = positions.reduce((sum, position) => sum + position.unrealized, 0);
  const totalPnl = trades.reduce((sum, trade) => sum + trade.pnl, 0);
  const realized = totalPnl;
  const drawings = allDrawings();

  let diarySymbol = state.symbol;
  const hasSymbol = (symbol: string): boolean =>
    drawings.some((drawing) => drawing["symbol"] === symbol);
  if (!hasSymbol(diarySymbol)) {
    const withDrawings = drawings.find((drawing) => typeof drawing["symbol"] === "string");
    if (withDrawings) diarySymbol = String(withDrawings["symbol"]);
  }

  return {
    type: "diary",
    nick,
    trades,
    positions,
    stats: statsOf(trades, realized),
    risk_usdt: state.fixedRiskUsdt,
    capital_usdt: state.initialCapitalUsdt,
    equity: state.initialCapitalUsdt + realized + unrealized,
    in_challenge: state.inChallenge,
    symbol: diarySymbol,
    timeframe: state.timeframe,
    exchange: state.exchange,
    range: state.replayWindow,
    ...(nowMs > 0 ? { now_ms: nowMs } : {}),
    drawings,
    criteria: state.chartCriteria,
  };
}

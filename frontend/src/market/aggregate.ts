import type { CandleRow } from "../types/protocol.ts";
import { BASE_TIMEFRAME, TIMEFRAME_MS, type Timeframe, factorOf } from "./timeframes.ts";

/**
 * Aggregate base (5m) bars into `timeframe` buckets.
 *
 * This is the ONE aggregation the terminal uses: the replay engine and every
 * chart go through here, so a 1h bar on the main chart is byte-identical to
 * the 1h bar on a mini chart.
 *
 * Buckets align to absolute multiples of the target step (UTC days for 1d),
 * exactly like exchange klines: the bucket's time is its OPEN time.
 *
 * Called on empty input it returns [] — never the input itself. (Folding an
 * empty array used to hand back the source rows, which would stamp 5m bars with
 * 288-base-bar scaling on a 1d chart.)
 */
export function aggregateCandles(base: readonly CandleRow[], timeframe: Timeframe): CandleRow[] {
  const step = TIMEFRAME_MS[timeframe];
  if (base.length === 0) return [];
  if (timeframe === BASE_TIMEFRAME) return base.slice();

  const out: CandleRow[] = [];
  let bucketStart = -1;
  let open = 0;
  let high = 0;
  let low = 0;
  let close = 0;
  let volume = 0;
  for (const row of base) {
    const bucket = Math.floor(row[0] / step) * step;
    if (bucket !== bucketStart) {
      if (bucketStart >= 0) out.push([bucketStart, open, high, low, close, volume]);
      bucketStart = bucket;
      open = row[1];
      high = row[2];
      low = row[3];
      close = row[4];
      volume = row[5];
    } else {
      if (row[2] > high) high = row[2];
      if (row[3] < low) low = row[3];
      close = row[4];
      volume += row[5];
    }
  }
  if (bucketStart >= 0) out.push([bucketStart, open, high, low, close, volume]);
  return out;
}

/** Slice base bars to exactly where the replay clock is: `fed` bars visible. */
export function visibleBase(base: readonly CandleRow[], fed: number): readonly CandleRow[] {
  if (fed <= 0) return [];
  if (fed >= base.length) return base;
  return base.slice(0, fed);
}

/**
 * Is `source` the previous series with only its tail changed/extended?
 *
 * The replay only ever replaces the forming last 5m bar or appends new ones.
 * Checking the first/middle timestamps (and the middle close) rejects a coin
 * switch or a replay reset — those routinely share the same UTC bar grid on
 * every symbol, so comparing the window alone is not enough.
 */
export function sameSeriesTail(
  previous: readonly CandleRow[],
  source: readonly CandleRow[],
): boolean {
  if (previous.length === 0 || source.length < previous.length) return false;
  if (source[0]?.[0] !== previous[0][0]) return false;
  const last = previous.length - 1;
  if (source[last]?.[0] !== previous[last][0]) return false;
  const middle = previous.length >> 1;
  return source[middle]?.[0] === previous[middle][0]
    && source[middle]?.[4] === previous[middle][4];
}

/**
 * Refresh an aggregated series in place after `sameSeriesTail` passed.
 *
 * Only the bucket of the previously-last visible bar can still change, plus
 * any buckets opened by appended bars. Re-aggregating that suffix is O(one
 * bucket + delta) instead of O(history) — ~290 bars for 1d, not tens of
 * thousands on every replay tick.
 *
 * Returns the first row index that was replaced, or -1 when the cached rows
 * do not line up with the new source (caller must aggregate from scratch).
 */
export function refreshAggregate(
  rows: CandleRow[],
  previous: readonly CandleRow[],
  source: readonly CandleRow[],
  timeframe: Timeframe,
): number {
  if (timeframe === BASE_TIMEFRAME || rows.length === 0 || previous.length === 0) {
    return -1;
  }
  const step = TIMEFRAME_MS[timeframe];
  const baseStep = TIMEFRAME_MS[BASE_TIMEFRAME];
  const lastOldTs = previous[previous.length - 1][0];
  const bucket = Math.floor(lastOldTs / step) * step;
  // A bucket holds at most `step / baseStep` base bars; scanning further back
  // would only be possible across a data gap, where it stops at the boundary.
  const maxBack = Math.ceil(step / baseStep) + 1;
  let start = previous.length - 1;
  const floor = Math.max(0, start - maxBack);
  while (
    start > floor
    && Math.floor(source[start - 1][0] / step) * step === bucket
  ) {
    start -= 1;
  }
  let rowStart = rows.length;
  while (rowStart > 0 && rows[rowStart - 1][0] >= bucket) rowStart -= 1;
  if (rowStart === rows.length) return -1;
  const suffix = aggregateCandles(source.slice(start), timeframe);
  rows.length = rowStart;
  for (const row of suffix) rows.push(row);
  return rowStart;
}

/**
 * The bars a chart of `timeframe` shows when the replay has revealed `fed` of
 * `total` base bars.
 *
 * Both bar counts are derived from the SAME `fed` count, so the main chart and
 * every pane always agree on how far the replay has gone.
 */
export function barsFor(
  base: readonly CandleRow[],
  timeframe: Timeframe,
  fed: number,
): CandleRow[] {
  return aggregateCandles(visibleBase(base, fed), timeframe);
}

/** How many base bars one chart bar covers (for labels: "1 bar = 12 × 5m"). */
export function baseBarsPerChartBar(timeframe: Timeframe): number {
  return factorOf(timeframe);
}

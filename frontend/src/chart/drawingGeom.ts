/**
 * Drawing geometry shared by every chart that mirrors the trader's levels.
 *
 * The main chart owns the editable primitives; the mini panes and the
 * read-only diary reuse these pure helpers to decide what a drawing covers and
 * how far the price axis must stretch to keep it visible.
 */
import type { AutoscaleInfo, IChartApi } from "lightweight-charts";
import type { Drawing } from "../state/store";
import { drawingPadding, nearestCandleTime } from "./overlays.ts";

/** Absolute time span a drawing occupies (a ray covers all time to the right). */
export function drawingTimeBounds(drawing: Drawing): [number, number] {
  switch (drawing.kind) {
    case "ray": return [drawing.t0, drawing.t0];
    case "vline": return [drawing.t, drawing.t];
    case "zone":
    case "position": return [drawing.t1, drawing.t2];
    case "note": return [drawing.t0, drawing.t0];
    case "arrow": return [drawing.t0, drawing.t1];
    case "brush": return drawing.points.length ? [drawing.points[0].t, drawing.points[drawing.points.length - 1].t] : [0, 0];
  }
}

/** Every price a drawing paints (used to keep it inside the price axis). */
export function drawingPrices(drawing: Drawing): number[] {
  switch (drawing.kind) {
    case "ray": return [drawing.price];
    case "vline": return [];
    case "zone": return [drawing.p1, drawing.p2];
    case "position": return [drawing.entry, drawing.sl, drawing.tp];
    case "note": return [drawing.price];
    case "arrow": return [drawing.price, drawing.price1];
    case "brush": return drawing.points.map((pt) => pt.p);
  }
}

/**
 * Prices of the LEVEL-like drawings only. Freehand brush strokes are noise for
 * "is there a level near this trade?" — a stray dot is not a level.
 */
export function levelPrices(drawing: Drawing): number[] {
  switch (drawing.kind) {
    case "ray": return [drawing.price];
    case "zone": return [drawing.p1, drawing.p2];
    case "position": return [drawing.entry, drawing.sl, drawing.tp];
    case "note": return [drawing.price];
    case "arrow": return [drawing.price, drawing.price1];
    case "vline":
    case "brush": return [];
  }
}

export interface NearbyLevel {
  drawing: Drawing;
  price: number;
}

/**
 * Levels whose price sits within `[lo - tolerance, hi + tolerance]`. Used by
 * the diary: clicking a trade asks "which levels were close enough to matter?"
 * and the chart stretches its price axis to keep exactly those in view.
 */
export function levelsNear(
  drawings: readonly Drawing[],
  lo: number,
  hi: number,
  tolerance: number,
): NearbyLevel[] {
  const out: NearbyLevel[] = [];
  for (const drawing of drawings) {
    for (const price of levelPrices(drawing)) {
      if (!Number.isFinite(price)) continue;
      if (price >= lo - tolerance && price <= hi + tolerance) out.push({ drawing, price });
    }
  }
  return out.sort((a, b) => a.price - b.price);
}

/**
 * Drop levels that are absurdly far from the candles on screen. The chart
 * still draws them (the trader did place them), but the price axis must not
 * stretch to 0.5 for a 0.02 coin just because one stale level survives — that
 * would collapse every candle into a single line. `factor` is measured in
 * candle-range spans, so the band is relative, never an absolute price unit.
 */
export function clampToCandleBand(
  prices: readonly number[],
  low: number,
  high: number,
  factor = 4,
): number[] {
  const finite = prices.filter((price) => Number.isFinite(price));
  if (!Number.isFinite(low) || !Number.isFinite(high) || !(high >= low)) return finite;
  const span = Math.max(high - low, Math.abs(high) * 1e-6, 1e-12);
  const min = low - span * factor;
  const max = high + span * factor;
  return finite.filter((price) => price >= min && price <= max);
}

/**
 * Auto-scale the price axis to the visible bars AND the drawings that overlap
 * the visible time range. The padding is relative (see `drawingPadding`) so a
 * cheap coin is not pushed into a [-1, 1] window by a level at 0.02.
 */
export function autoscaleForDrawings(
  chart: IChartApi,
  base: AutoscaleInfo | null,
  drawings: readonly Drawing[],
  candleTimes: number[],
): AutoscaleInfo | null {
  const visible = chart.timeScale().getVisibleRange();
  if (
    !visible ||
    typeof visible.from !== "number" ||
    typeof visible.to !== "number" ||
    candleTimes.length === 0
  ) return base;
  const from = visible.from * 1000;
  const to = visible.to * 1000;
  const extraPrices: number[] = [];
  for (const drawing of drawings) {
    const [start, end] = drawingTimeBounds(drawing);
    const projectedStart = nearestCandleTime(candleTimes, start);
    const projectedEnd = nearestCandleTime(candleTimes, end);
    if (projectedStart === null || projectedEnd === null) continue;
    if (Math.max(projectedStart, projectedEnd) < from || Math.min(projectedStart, projectedEnd) > to) continue;
    extraPrices.push(...drawingPrices(drawing));
  }
  if (extraPrices.length === 0) return base;
  const minValue = Math.min(base?.priceRange?.minValue ?? Infinity, ...extraPrices);
  const maxValue = Math.max(base?.priceRange?.maxValue ?? -Infinity, ...extraPrices);
  const padding = drawingPadding(minValue, maxValue);
  return {
    priceRange: { minValue: minValue - padding, maxValue: maxValue + padding },
    margins: base?.margins,
  };
}

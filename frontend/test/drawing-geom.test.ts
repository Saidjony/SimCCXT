// Pure drawing-geometry tests: which prices a drawing paints, which levels sit
// near a trade, and how the diary filters the trader's published drawings.
// Run with `npm test` (node --test).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clampToCandleBand,
  drawingPrices,
  drawingTimeBounds,
  levelPrices,
  levelsNear,
} from "../src/chart/drawingGeom.ts";
import type { Drawing } from "../src/state/store.ts";

function ray(price: number, t0 = 1_000): Drawing {
  return { id: `ray-${price}`, kind: "ray", t0, price, color: "#4a9ec4", title: "уровень" };
}

function zone(p1: number, p2: number): Drawing {
  return { id: `zone-${p1}-${p2}`, kind: "zone", t1: 1_000, p1, t2: 2_000, p2, color: "#4a9ec4", title: "зона" };
}

describe("drawingTimeBounds", () => {
  it("a ray spans only its anchor time", () => {
    assert.deepEqual(drawingTimeBounds(ray(10, 5_000)), [5_000, 5_000]);
  });

  it("a zone spans both edges", () => {
    assert.deepEqual(drawingTimeBounds(zone(1, 2)), [1_000, 2_000]);
  });
});

describe("drawingPrices / levelPrices", () => {
  it("a ray paints one price", () => {
    assert.deepEqual(drawingPrices(ray(42)), [42]);
    assert.deepEqual(levelPrices(ray(42)), [42]);
  });

  it("a zone paints both edges", () => {
    assert.deepEqual(levelPrices(zone(1, 2)), [1, 2]);
  });

  it("a brush is drawn but is not a level", () => {
    const brush: Drawing = {
      id: "b",
      kind: "brush",
      points: [{ t: 1, p: 9 }, { t: 2, p: 11 }],
      color: "#fff",
      title: "ручка",
    };
    assert.deepEqual(drawingPrices(brush), [9, 11]);
    assert.deepEqual(levelPrices(brush), []);
  });

  it("a vertical line has no price of its own", () => {
    const vline: Drawing = { id: "v", kind: "vline", t: 3, color: "#fff", title: "барьер" };
    assert.deepEqual(drawingPrices(vline), []);
    assert.deepEqual(levelPrices(vline), []);
  });
});

describe("levelsNear", () => {
  const drawings = [ray(100), ray(101), ray(140), zone(103, 104)];

  it("keeps levels inside the band plus tolerance", () => {
    const near = levelsNear(drawings, 100, 102, 1);
    // The zone's lower edge (103) is inside the tolerance, its upper (104) is not.
    assert.deepEqual(near.map((l) => l.price), [100, 101, 103]);
  });

  it("drops levels far from the trade", () => {
    const near = levelsNear(drawings, 100, 101, 0);
    assert.deepEqual(near.map((l) => l.price), [100, 101]);
  });

  it("returns levels sorted by price", () => {
    const near = levelsNear(drawings, 0, 1_000, 0);
    assert.deepEqual(near.map((l) => l.price), [100, 101, 103, 104, 140]);
  });

  it("ignores NaN prices instead of poisoning the axis", () => {
    const broken: Drawing = { ...ray(Number.NaN) };
    const near = levelsNear([...drawings, broken], 0, 1_000, 0);
    assert.equal(near.length, 5);
  });
});

describe("clampToCandleBand", () => {
  it("keeps levels inside the candle range plus 4 spans", () => {
    // Candles 0.019..0.027 (span 0.008): band 0.019-0.032 .. 0.027+0.032.
    const kept = clampToCandleBand([0.0124, 0.0215, 0.0313, 0.5], 0.019, 0.027);
    assert.deepEqual(kept, [0.0124, 0.0215, 0.0313]);
  });

  it("never drops everything just because the span is tiny", () => {
    const kept = clampToCandleBand([0.0215001, 0.0215002], 0.0215, 0.0215003);
    assert.equal(kept.length, 2);
  });

  it("passes finite prices through when the range is unknown", () => {
    assert.deepEqual(clampToCandleBand([1, Number.NaN, 2], Infinity, -Infinity), [1, 2]);
  });
});

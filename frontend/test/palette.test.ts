// Palette used by the drawing toolbar: pure constants, no DOM.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DRAW_COLOR,
  DRAW_COLORS,
  normalizeDrawColor,
} from "../src/chart/palette.ts";

describe("draw colour palette", () => {
  it("offers a distinct local and global level colour", () => {
    const ids = DRAW_COLORS.map((entry) => entry.id);
    assert.ok(ids.includes("local"), "the toolbar needs a local-level colour");
    assert.ok(ids.includes("global"), "the toolbar needs a global-level colour");
    const local = DRAW_COLORS.find((entry) => entry.id === "local")!;
    const global = DRAW_COLORS.find((entry) => entry.id === "global")!;
    assert.notEqual(local.color, global.color, "local and global must differ");
  });

  it("holds unique, valid hex colours", () => {
    const colours = DRAW_COLORS.map((entry) => entry.color);
    assert.equal(new Set(colours).size, colours.length, "no duplicate colours");
    for (const colour of colours) {
      assert.match(colour, /^#[0-9a-f]{6}$/);
    }
    assert.ok(colours.includes(DEFAULT_DRAW_COLOR));
  });

  it("falls back to the default for unknown or corrupt values", () => {
    assert.equal(normalizeDrawColor("global"), DEFAULT_DRAW_COLOR);
    assert.equal(normalizeDrawColor("#ABCDEF"), DEFAULT_DRAW_COLOR);
    assert.equal(normalizeDrawColor(null), DEFAULT_DRAW_COLOR);
    // A stored palette colour is kept, case-insensitively.
    assert.equal(normalizeDrawColor("#E0AF68"), "#e0af68");
  });
});

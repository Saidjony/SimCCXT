// Pure diary view-model tests: URL param, markers, chart window, stats.
// Run with `npm test` (node --test).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chartRange,
  chartWindows,
  defaultDiarySymbol,
  diaryChartTimeframe,
  diaryMarkers,
  diarySymbols,
  drawingSymbols,
  executionForTrade,
  fmtChartTime,
  fmtDuration,
  fmtMoney,
  fmtPnl,
  fmtPrice,
  fmtSpan,
  markersOutsideCandles,
  overallR,
  parseDiaryDrawings,
  safeStats,
  timeStats,
  tradeRef,
  traderFromSearch,
} from "../src/trade/diary.ts";
import type { CandleRow, DiaryData, DiaryPosition, DiaryTrade } from "../src/types/protocol.ts";
import { findProtection, apiBaseFrom } from "../src/types/protocol.ts";
import { pairTradeFills } from "../src/chart/overlays.ts";

describe("traderFromSearch", () => {
  it("reads and percent-decodes the nick", () => {
    assert.equal(traderFromSearch("?trader=%D0%91%D1%8B%D0%BA-7"), "Бык-7");
    assert.equal(traderFromSearch("?trader=abc&x=1"), "abc");
    assert.equal(traderFromSearch("?x=1&trader=abc"), "abc");
  });

  it("returns null for missing/blank nick (terminal, not diary)", () => {
    assert.equal(traderFromSearch(""), null);
    assert.equal(traderFromSearch("?x=1"), null);
    assert.equal(traderFromSearch("?trader="), null);
    assert.equal(traderFromSearch("?trader=%20%20"), null);
  });
});

describe("apiBaseFrom (HTTP = ws port + 1)", () => {
  it("bumps the port and swaps the scheme", () => {
    assert.equal(apiBaseFrom("ws://127.0.0.1:19003"), "http://127.0.0.1:19004");
    assert.equal(apiBaseFrom("ws://127.0.0.1:9001"), "http://127.0.0.1:9002");
    assert.equal(apiBaseFrom("wss://example.com/sim"), "https://example.com");
  });

  it("falls back on garbage input", () => {
    assert.equal(apiBaseFrom("not a url"), "http://127.0.0.1:9002");
  });
});

function trade(over: Partial<DiaryTrade> = {}): DiaryTrade {
  return {
    symbol: "BTC/USDT",
    side: "long",
    direction: "buy→sell",
    qty: 1,
    entry_price: 100,
    exit_price: 110,
    pnl: 10,
    r: 1,
    entry_time_ms: 1_000,
    exit_time_ms: 2_000,
    entry_fee: 0.1,
    exit_fee: 0.1,
    fee: 0.2,
    entry_order_id: "e1",
    exit_order_id: "x1",
    ...over,
  };
}

function pos(over: Partial<DiaryPosition> = {}): DiaryPosition {
  return {
    symbol: "BTC/USDT",
    side: "long",
    qty: 1,
    entry_price: 100,
    entry_time_ms: 500,
    mark_price: 105,
    unrealized: 5,
    ...over,
  };
}

function data(over: Partial<DiaryData> = {}): DiaryData {
  return { type: "diary", nick: "Тест", ...over };
}

describe("diaryMarkers", () => {
  it("emits entry+exit per trade, ordered by time", () => {
    const m = diaryMarkers([trade()], [], "BTC/USDT");
    assert.equal(m.length, 2);
    assert.equal(m[0].kind, "entry");
    assert.equal(m[1].kind, "exit");
    assert.ok(m[0].time_ms <= m[1].time_ms);
    assert.match(m[0].text, /ВХОД LONG/);
    assert.match(m[1].text, /ВЫХОД 110\.00/);
    assert.match(m[1].text, /\+10/, "the exit label carries the PnL");
  });

  it("labels a short correctly", () => {
    const m = diaryMarkers([trade({ side: "short", direction: "sell→buy" })], [], "BTC/USDT");
    assert.match(m[0].text, /ВХОД SHORT/);
    assert.equal(m[0].side, "short");
  });

  it("labels every marker with its UTC time, so entry and exit are told apart", () => {
    // The chart time axis is UTC, so the label must match it.
    const m = diaryMarkers(
      [trade({ entry_time_ms: Date.UTC(2026, 8, 5, 12, 5), exit_time_ms: Date.UTC(2026, 8, 7, 1, 55) })],
      [],
      "BTC/USDT",
    );
    assert.match(m[0].text, /09-05 12:05/, `entry label: ${m[0].text}`);
    assert.match(m[1].text, /09-07 01:55/, `exit label: ${m[1].text}`);
    assert.match(m[0].text, /100\.00/, "entry shows its price");
    assert.match(m[1].text, /110\.00/, "exit shows its price");
  });

  it("adds an entry marker for an open position", () => {
    const m = diaryMarkers([], [pos()], "BTC/USDT");
    assert.equal(m.length, 1);
    assert.equal(m[0].kind, "entry");
    assert.equal(m[0].time_ms, 500);
  });

  it("adds a live mark marker for an open position at the replay clock", () => {
    const m = diaryMarkers([], [pos({ mark_time_ms: 5_000, mark_price: 107.5, unrealized: 7.5 })], "BTC/USDT", 6_000);
    assert.equal(m.length, 2);
    assert.equal(m[0].kind, "entry");
    assert.equal(m[1].kind, "mark");
    assert.equal(m[1].time_ms, 5_000);
    assert.equal(m[1].price, 107.5);
    assert.match(m[1].text, /МАРК 107\.50/);
    assert.match(m[1].text, /\+7\.5/);
  });

  it("falls back to the passed clock when mark_time_ms is absent", () => {
    const m = diaryMarkers([], [pos()], "BTC/USDT", 9_000);
    assert.equal(m.length, 2);
    assert.equal(m[1].kind, "mark");
    assert.equal(m[1].time_ms, 9_000);
    // An older clock than entry must not invent a mark in the past.
    assert.equal(diaryMarkers([], [pos()], "BTC/USDT", 400).length, 1);
  });

  it("only includes the requested symbol", () => {
    const m = diaryMarkers(
      [trade(), trade({ symbol: "ETH/USDT" })],
      [pos({ symbol: "ETH/USDT" })],
      "BTC/USDT",
    );
    assert.equal(m.length, 2);
    assert.ok(m.every((x) => x.text.length > 0));
  });
});

describe("diarySymbols", () => {
  it("lists symbols in first-seen order, deduped", () => {
    const s = diarySymbols(
      data({ trades: [trade(), trade({ symbol: "ETH/USDT" }), trade()], positions: [] }),
    );
    assert.deepEqual(s, ["BTC/USDT", "ETH/USDT"]);
  });

  it("is empty for an empty diary", () => {
    assert.deepEqual(diarySymbols(data()), []);
  });
});

describe("drawingSymbols", () => {
  it("lists the coins that carry tagged drawings", () => {
    const raw = [
      { id: "a", symbol: "IDOL/USDT" },
      { id: "b", symbol: "XRP/USDT" },
      { id: "c", symbol: "IDOL/USDT" },
      { id: "legacy" },
      { id: "bad", symbol: 42 },
    ];
    assert.deepEqual(drawingSymbols(raw), ["IDOL/USDT", "XRP/USDT"]);
  });

  it("returns nothing for a missing/garbage payload", () => {
    assert.deepEqual(drawingSymbols(undefined), []);
    assert.deepEqual(drawingSymbols({}), []);
  });
});

describe("defaultDiarySymbol", () => {
  const set = (...s: string[]): Set<string> => new Set(s);

  it("prefers a coin that has both trades and drawings", () => {
    assert.equal(
      defaultDiarySymbol(
        ["XRP/USDT", "IDOL/USDT"],
        set("IDOL/USDT"),
        set("XRP/USDT", "IDOL/USDT"),
        "XRP/USDT",
      ),
      "IDOL/USDT",
    );
  });

  it("opens on a coin that only has drawings rather than hiding the levels", () => {
    // The trader drew levels on IDOL but only traded XRP: opening on XRP
    // filtered every level out, which read as "the levels disappeared".
    assert.equal(
      defaultDiarySymbol(["XRP/USDT", "IDOL/USDT"], set("IDOL/USDT"), set("XRP/USDT"), "XRP/USDT"),
      "IDOL/USDT",
    );
  });

  it("falls back to a traded coin, then to the session symbol", () => {
    assert.equal(defaultDiarySymbol(["XRP/USDT"], set(), set("XRP/USDT")), "XRP/USDT");
    assert.equal(defaultDiarySymbol([], set(), set(), "SOL/USDT"), "SOL/USDT");
  });
});

describe("markersOutsideCandles", () => {
  const candles = (...ts: number[]): CandleRow[] =>
    ts.map((t) => [t, 1, 2, 0.5, 1.5, 10]);

  it("returns null when every marker falls inside the loaded candles", () => {
    assert.equal(
      markersOutsideCandles(
        [trade({ entry_time_ms: 2_000, exit_time_ms: 8_000 })],
        [],
        "BTC/USDT",
        candles(1_000, 3_000, 5_000, 7_000, 9_000),
      ),
      null,
    );
  });

  it("counts the markers the chart cannot draw", () => {
    // The server's cache holds only a recent tail: the early trade is off-chart.
    const got = markersOutsideCandles(
      [
        trade({ entry_time_ms: 1_000, exit_time_ms: 2_000 }),
        trade({ entry_time_ms: 70_000, exit_time_ms: 90_000, entry_order_id: "e2", exit_order_id: "x2" }),
      ],
      [pos({ entry_time_ms: 95_000 })],
      "BTC/USDT",
      candles(50_000, 60_000, 70_000),
    );
    assert.ok(got);
    // The first trade's entry AND exit (2), the second trade's exit only —
    // its entry sits exactly on the last bar (1) — plus the position (1).
    assert.equal(got.outside, 4);
    assert.equal(got.total, 5);
    assert.equal(got.from, 50_000);
    assert.equal(got.to, 70_000);
  });

  it("returns null without candles or without markers", () => {
    assert.equal(markersOutsideCandles([trade()], [], "BTC/USDT", []), null);
    assert.equal(markersOutsideCandles([], [], "BTC/USDT", candles(1, 2)), null);
  });

  it("ignores trades of another symbol", () => {
    assert.equal(
      markersOutsideCandles(
        [trade({ symbol: "ETH/USDT", entry_time_ms: 1, exit_time_ms: 2 })],
        [],
        "BTC/USDT",
        candles(50_000, 60_000),
      ),
      null,
    );
  });

  it("does not treat the open position's live mark as an off-chart mistake", () => {
    assert.equal(
      markersOutsideCandles(
        [],
        [pos({ entry_time_ms: 50_000, mark_time_ms: 90_000, mark_price: 110 })],
        "BTC/USDT",
        candles(50_000, 60_000),
        90_000,
      ),
      null,
    );
  });
});

describe("diaryChartTimeframe", () => {
  it("shows trades on 5m even when the session replayed a higher timeframe", () => {
    assert.equal(diaryChartTimeframe("1h", false), "5m");
    assert.equal(diaryChartTimeframe("1d", false), "5m");
    assert.equal(diaryChartTimeframe(undefined, false), "5m");
  });

  it("keeps the session timeframe for the whole-session overview", () => {
    assert.equal(diaryChartTimeframe("1h", true), "1h");
    assert.equal(diaryChartTimeframe("1d", true), "1d");
    assert.equal(diaryChartTimeframe("bogus", true), "5m");
  });
});

describe("chartWindows", () => {
  const HOUR = 3_600_000;

  it("returns nothing without trades of that symbol", () => {
    assert.deepEqual(chartWindows([], [], "BTC/USDT"), []);
    assert.deepEqual(chartWindows([trade({ symbol: "ETH/USDT" })], [], "BTC/USDT"), []);
  });

  it("covers each trade with context, not the whole session", () => {
    const w = chartWindows(
      [trade({ entry_time_ms: 10 * HOUR, exit_time_ms: 10 * HOUR + 60_000 })],
      [],
      "BTC/USDT",
      HOUR,
    );
    assert.equal(w.length, 1);
    assert.equal(w[0].start_ms, 9 * HOUR);
    assert.equal(w[0].end_ms, 11 * HOUR + 60_000);
  });

  it("merges nearby trades and keeps far ones apart", () => {
    const w = chartWindows(
      [
        trade({ entry_time_ms: 10 * HOUR, exit_time_ms: 10 * HOUR + 60_000 }),
        trade({ entry_time_ms: 12 * HOUR, exit_time_ms: 12 * HOUR + 60_000 }),
        trade({ entry_time_ms: 100 * HOUR, exit_time_ms: 100 * HOUR + 60_000 }),
      ],
      [],
      "BTC/USDT",
      HOUR,
    );
    assert.equal(w.length, 2, "the two morning trades share one window");
    assert.equal(w[1].start_ms, 99 * HOUR);
  });

  it("includes an open position's entry", () => {
    const w = chartWindows([], [pos({ entry_time_ms: 5 * HOUR })], "BTC/USDT", HOUR);
    assert.equal(w.length, 1);
    assert.equal(w[0].start_ms, 4 * HOUR);
    assert.equal(w[0].end_ms, 6 * HOUR);
  });

  it("extends an open position's window through the live mark time", () => {
    const w = chartWindows(
      [],
      [pos({ entry_time_ms: 5 * HOUR, mark_time_ms: 9 * HOUR })],
      "BTC/USDT",
      HOUR,
    );
    assert.equal(w.length, 1);
    assert.equal(w[0].start_ms, 4 * HOUR);
    assert.equal(w[0].end_ms, 10 * HOUR);
  });

  it("lets the caller's clock extend the open window without waiting for mark_time_ms", () => {
    const w = chartWindows(
      [],
      [pos({ entry_time_ms: 5 * HOUR, mark_time_ms: 6 * HOUR })],
      "BTC/USDT",
      HOUR,
      8,
      9 * HOUR,
    );
    assert.equal(w.length, 1);
    assert.equal(w[0].end_ms, 10 * HOUR);
  });

  it("caps the request count by joining the closest windows", () => {
    const trades = Array.from({ length: 12 }, (_, i) =>
      trade({ entry_time_ms: i * 100 * HOUR, exit_time_ms: i * 100 * HOUR + 60_000 }),
    );
    const w = chartWindows(trades, [], "BTC/USDT", HOUR, 3);
    assert.equal(w.length, 3, "never more than maxWindows downloads");
  });
});

describe("chartRange", () => {
  it("spans entries..exits with at least 1h padding", () => {
    const r = chartRange([trade()], [], "BTC/USDT");
    assert.ok(r, "range computed");
    assert.equal(r!.start_ms, 1_000 - 3_600_000); // span is 1s → min pad 1h
    assert.equal(r!.end_ms, 2_000 + 3_600_000);
  });

  it("pads 10% for a wide window", () => {
    const r = chartRange(
      [trade({ entry_time_ms: 0 + 3_600_000, exit_time_ms: 10_000_000 })],
      [],
      "BTC/USDT",
    );
    assert.ok(r);
    assert.ok(r!.start_ms < 3_600_000);
    assert.ok(r!.end_ms > 10_000_000);
  });

  it("returns null when the symbol has no events", () => {
    assert.equal(chartRange([], [], "BTC/USDT"), null);
    assert.equal(chartRange([trade({ symbol: "ETH/USDT" })], [], "BTC/USDT"), null);
  });

  it("ignores zero timestamps (unset times must not stretch the chart)", () => {
    assert.equal(chartRange([trade({ entry_time_ms: 0, exit_time_ms: 0 })], [], "BTC/USDT"), null);
  });

  it("uses the replay session window when provided (more context)", () => {
    const r = chartRange([trade()], [], "BTC/USDT", { start_ms: 500, end_ms: 9000 });
    assert.deepEqual(r, { start_ms: 500, end_ms: 9000 });
  });

  it("still covers trades that happen outside the replay window", () => {
    const r = chartRange(
      [trade({ entry_time_ms: 100, exit_time_ms: 200 })],
      [],
      "BTC/USDT",
      { start_ms: 5000, end_ms: 9000 },
    );
    assert.equal(r?.start_ms, 100);
    assert.equal(r?.end_ms, 9000);
  });

  it("extends the range of an open position to its live mark time", () => {
    const r = chartRange(
      [],
      [pos({ entry_time_ms: 1_000_000, mark_time_ms: 4_000_000 })],
      "BTC/USDT",
    );
    assert.ok(r);
    assert.ok(r!.start_ms < 1_000_000);
    assert.ok(r!.end_ms > 4_000_000);
    const withClock = chartRange(
      [],
      [pos({ entry_time_ms: 1_000_000 })],
      "BTC/USDT",
      null,
      4_000_000,
    );
    assert.ok(withClock);
    assert.ok(withClock!.end_ms > 4_000_000);
  });
});

describe("stats guards", () => {
  it("safeStats fills defaults when the server omitted stats", () => {
    const s = safeStats(data());
    assert.equal(s.total_trades, 0);
    assert.equal(s.win_rate, 0);
    assert.equal(Number.isFinite(s.avg_loss), true);
  });

  it("overallR divides by risk, and never by zero", () => {
    assert.equal(overallR(data({ stats: safeStats({ ...data(), stats: undefined }), risk_usdt: 10 })), 0);
    const d = data({ risk_usdt: 10, stats: { ...safeStats(data()), total_pnl: 25 } });
    assert.equal(overallR(d), 2.5);
    assert.equal(overallR(data({ risk_usdt: 0, stats: { ...safeStats(data()), total_pnl: 25 } })), 0);
  });

  it("overallR sums the trades' own R, so a +6R trade is not diluted", () => {
    // Planned risk 10 but the fill really risked 6.73: the trade is +6R.
    const d = data({
      risk_usdt: 10,
      trades: [trade({ r: -1 }), trade({ r: 6.16, pnl: 41.45, entry_time_ms: 3000, exit_time_ms: 4000 })],
      stats: { ...safeStats(data()), total_pnl: 31.45, avg_r: 2.58 },
    });
    assert.equal(overallR(d), 5.16);
    // And the server's own sum wins when it is there.
    assert.equal(overallR(data({ ...d, stats: { ...d.stats!, total_r: 5.16 } })), 5.16);
  });
});

describe("formatters", () => {
  it("fmtChartTime stamps in UTC, matching the chart's time axis", () => {
    assert.equal(fmtChartTime(Date.UTC(2026, 8, 5, 12, 5)), "09-05 12:05");
    assert.equal(fmtChartTime(Date.UTC(2026, 0, 1, 0, 0)), "01-01 00:00");
    assert.equal(fmtChartTime(0), "", "unset times get no label");
    assert.equal(fmtChartTime(NaN), "");
  });

  it("fmtDuration shows how long the trade was open, in two units at most", () => {
    const t0 = Date.UTC(2026, 8, 5, 12, 0, 0);
    assert.equal(fmtDuration(t0, t0 + 45_000), "45с");
    assert.equal(fmtDuration(t0, t0 + 90_000), "1м 30с");
    assert.equal(fmtDuration(t0, t0 + 5 * 60_000), "5м");
    assert.equal(fmtDuration(t0, t0 + (2 * 60 + 5) * 60_000), "2ч 5м");
    assert.equal(fmtDuration(t0, t0 + 3 * 3_600_000), "3ч");
    assert.equal(fmtDuration(t0, t0 + (2 * 24 + 4) * 3_600_000), "2д 4ч");
    assert.equal(fmtDuration(t0, t0 + 3 * 24 * 3_600_000), "3д");
    // Sub-second and rounded-up durations must not read "0с"/"59с".
    assert.equal(fmtDuration(t0, t0), "<1с");
    assert.equal(fmtDuration(t0, t0 + 59_700), "1м");
    // Missing or reversed stamps get no invented duration.
    assert.equal(fmtDuration(0, t0 + 60_000), "—");
    assert.equal(fmtDuration(t0 + 60_000, t0), "—");
    assert.equal(fmtDuration(Number.NaN, t0), "—");
  });

  it("fmtPrice keeps 2 decimals for normal prices", () => {
    assert.equal(fmtPrice(64120.5), "64120.50");
    assert.equal(fmtPrice(Number.NaN), "—");
  });

  it("fmtPnl signs positives and tolerates NaN", () => {
    assert.equal(fmtPnl(1234.5), "+1,234.5");
    assert.equal(fmtPnl(-12), "-12");
    assert.equal(fmtPnl(Number.NaN), "—");
    // A fee-free session passes `-Math.abs(0)`; it must not read "-0".
    assert.equal(fmtPnl(-Math.abs(0)), "0");
  });

  it("fmtMoney shows the trade size in money, always two decimals", () => {
    // IDOL: 19230.769 coins x 0.02152 = ~413.85 USDT.
    assert.equal(fmtMoney(19230.769230769245 * 0.02152), "413.85");
    assert.equal(fmtMoney(1234.5), "1,234.50");
    assert.equal(fmtMoney(0), "0.00");
    assert.equal(fmtMoney(Number.NaN), "—");
  });

  it("tradeRef keeps symbols and page loads apart", () => {
    // Two different trades, same symbol, same order ids (a reloaded tab
    // replays from the same bar). The engine instance must distinguish them,
    // otherwise the diary gives both the same review row and one "Итог".
    const first = { symbol: "BTC/USDT", engine_id: "page-1", entry_order_id: "1", exit_order_id: "2" };
    const second = { symbol: "BTC/USDT", engine_id: "page-2", entry_order_id: "1", exit_order_id: "2" };
    assert.notEqual(tradeRef(first), tradeRef(second));
    // And so must the symbol: the local engine restarts order ids at 1 for
    // EVERY symbol, so SOL's first trade and XRP's first trade shared a ref and
    // a click on one zoomed the chart to the other.
    const btc = { symbol: "BTC/USDT", engine_id: "e1", entry_order_id: "1", exit_order_id: "2" };
    const eth = { symbol: "ETH/USDT", engine_id: "e1", entry_order_id: "1", exit_order_id: "2" };
    assert.notEqual(tradeRef(btc), tradeRef(eth));
    // Legacy payloads without an engine id still get a unique key.
    assert.equal(
      tradeRef({ symbol: "BTC/USDT", entry_order_id: "1", exit_order_id: "2" }),
      "BTC/USDT|1-2",
    );
  });
});

describe("parseDiaryDrawings", () => {
  it("parses symbol-tagged drawings for the charted coin only", () => {
    const raw = [
      { kind: "ray", t0: 10, price: 100, color: "#e0af68", title: "global", symbol: "IDOL/USDT" },
      { kind: "ray", t0: 11, price: 200, color: "#4a9ec4", title: "other", symbol: "BTC/USDT" },
    ];
    const out = parseDiaryDrawings(raw, "IDOL/USDT", "BTC/USDT");
    assert.equal(out.length, 1);
    assert.equal((out[0] as { price: number }).price, 100);
    assert.equal(out[0].color, "#e0af68");
  });

  it("shows legacy untagged records only for the session coin", () => {
    const raw = [{ kind: "ray", t0: 10, price: 100, color: "#4a9ec4", title: "old" }];
    assert.equal(parseDiaryDrawings(raw, "IDOL/USDT", "IDOL/USDT").length, 1);
    assert.equal(parseDiaryDrawings(raw, "BTC/USDT", "IDOL/USDT").length, 0);
  });

  it("drops malformed records instead of guessing", () => {
    const raw = [
      { kind: "ray", t0: 10, price: Number.NaN, color: "#fff", title: "nan" },
      { kind: "zone", t1: 1, p1: 2, t2: 3, p2: "x", color: "#fff", title: "bad" },
      { kind: "brush", points: [{ t: 1, p: 2 }], color: "#fff", title: "short" },
      { kind: "nope", color: "#fff" },
      null,
      7,
    ];
    assert.deepEqual(parseDiaryDrawings(raw, "IDOL/USDT", "IDOL/USDT"), []);
  });

  it("defaults colour/title and de-duplicates ids", () => {
    const raw = [
      { kind: "ray", id: "same", t0: 1, price: 1 },
      { kind: "ray", id: "same", t0: 2, price: 2 },
    ];
    const out = parseDiaryDrawings(raw, "IDOL/USDT");
    assert.equal(out.length, 2);
    assert.notEqual(out[0].id, out[1].id);
    assert.equal(out[0].color, "#4a9ec4");
    assert.equal(out[0].title, "ray");
  });
});

describe("executionForTrade", () => {
  const trade = {
    symbol: "IDOL/USDT",
    side: "long",
    direction: "buy→sell",
    qty: 100,
    entry_price: 0.02,
    exit_price: 0.022,
    pnl: 0.2,
    r: 2,
    entry_time_ms: 1_000_000,
    exit_time_ms: 1_600_000,
    entry_fee: 0.01,
    exit_fee: 0.01,
    fee: 0.02,
    stop_price: 0.019,
    take_price: 0.024,
    exit_reason: "take",
    engine_id: "e1",
    entry_order_id: "1",
    exit_order_id: "2",
  } as const;

  it("long: buy entry, sell exit, one paired box", () => {
    const exec = executionForTrade(trade);
    assert.deepEqual(exec.fills.map((f) => f.side), ["buy", "sell"]);
    const links = pairTradeFills(exec.fills, "IDOL/USDT");
    assert.equal(links.length, 1);
    assert.equal(links[0].direction, "long");
    assert.equal(links[0].entryPrice, 0.02);
    assert.equal(links[0].exitPrice, 0.022);
  });

  it("keeps the planned stop/target under the key the primitive looks up", () => {
    const exec = executionForTrade(trade);
    const plan = findProtection(exec.protections, "IDOL/USDT", "1", 1_000_000);
    assert.equal(plan?.stopPrice, 0.019);
    assert.equal(plan?.takePrice, 0.024);
  });

  it("short: sell entry, buy exit", () => {
    const exec = executionForTrade({ ...trade, side: "short", direction: "sell→buy" });
    assert.deepEqual(exec.fills.map((f) => f.side), ["sell", "buy"]);
    const links = pairTradeFills(exec.fills, "IDOL/USDT");
    assert.equal(links[0].direction, "short");
  });

  it("no protections map when the trade had no plan", () => {
    const exec = executionForTrade({ ...trade, stop_price: null, take_price: null });
    assert.deepEqual(exec.protections, {});
    assert.deepEqual(exec.positions, []);
    assert.deepEqual(exec.orders, []);
  });
});

describe("timeStats", () => {
  it("summarizes average, longest, shortest and total holding time", () => {
    const s = timeStats([
      trade({ entry_time_ms: 1_000, exit_time_ms: 61_000 }), // 60s
      trade({ entry_time_ms: 1_000, exit_time_ms: 121_000 }), // 120s
      trade({ entry_time_ms: 1_000, exit_time_ms: 1_000 }), // 0s
    ]);
    assert.equal(s.count, 3);
    assert.equal(s.total_ms, 180_000);
    assert.equal(s.avg_ms, 60_000);
    assert.equal(s.max_ms, 120_000);
    assert.equal(s.min_ms, 0);
  });

  it("ignores reversed/non-finite spans and is empty-safe", () => {
    const s = timeStats([trade({ entry_time_ms: 10_000, exit_time_ms: 5_000 })]);
    assert.equal(s.count, 0);
    assert.equal(s.total_ms, 0);
    assert.equal(s.avg_ms, 0);
    assert.equal(s.max_ms, 0);
    assert.equal(s.min_ms, 0);
    assert.equal(timeStats([]).count, 0);
  });

  it("fmtSpan formats a bare duration", () => {
    assert.equal(fmtSpan(90_000), "1м 30с");
    assert.equal(fmtSpan(0), "<1с");
    assert.equal(fmtSpan(-1), "—");
    assert.equal(fmtSpan(Number.NaN), "—");
  });
});

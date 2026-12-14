import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reconstructTrades } from "../src/trade/reconstruct.ts";
import type { FillLine } from "../src/types/protocol.ts";

let seq = 0;

/** Newest-first fill row, like the persisted browser history. */
function fill(
  side: "buy" | "sell",
  price: number,
  amount: number,
  fee: number,
  timestamp: number,
  symbol = "BTC/USDT",
  orderId = `ord-${++seq}`,
): FillLine {
  return {
    id: `${orderId}_0`,
    symbol,
    side,
    type: "limit",
    price,
    amount,
    cost: price * amount,
    fee,
    orderId,
    timestamp,
    datetime: new Date(timestamp).toISOString(),
    maker: false,
    engine_id: "e1",
  };
}

/** Chronological input -> the newest-first shape the store persists. */
function rows(chrono: FillLine[]): FillLine[] {
  return [...chrono].reverse();
}

function run(chrono: FillLine[], risk = 100, markPrices?: Map<string, number>) {
  return reconstructTrades(rows(chrono), { engineId: "e1", riskUsdt: risk, markPrices });
}

describe("local diary reconstruction", () => {
  it("closes a long round trip with both fees", () => {
    const { trades, positions } = run([
      fill("buy", 100, 1, 1, 1_000, "BTC/USDT", "1"),
      fill("sell", 110, 1, 1, 2_000, "BTC/USDT", "2"),
    ]);
    assert.equal(trades.length, 1);
    assert.equal(positions.length, 0);
    const trade = trades[0];
    assert.equal(trade.side, "long");
    assert.equal(trade.direction, "buy→sell");
    assert.equal(trade.qty, 1);
    assert.equal(trade.pnl, 8);
    assert.equal(trade.r, 0.08);
    assert.equal(trade.entry_order_id, "1");
    assert.equal(trade.exit_order_id, "2");
  });

  it("splits fees pro-rata on partial closes", () => {
    const { trades, positions } = run([
      fill("buy", 100, 2, 2, 1_000),
      fill("sell", 110, 1, 1, 2_000),
      fill("sell", 120, 1, 1, 3_000),
    ]);
    assert.equal(trades.length, 2);
    assert.equal(positions.length, 0);
    assert.equal(trades[0].entry_fee, 1);
    assert.equal(trades[1].entry_fee, 1);
    assert.equal(trades[0].qty, 1);
    assert.equal(trades[1].qty, 1);
  });

  it("closes the oldest lot first (FIFO) and keeps the total right", () => {
    const { trades } = run([
      fill("buy", 100, 1, 0, 1_000),
      fill("buy", 105, 1, 0, 1_500),
      fill("sell", 110, 2, 0, 2_000),
    ]);
    assert.equal(trades.length, 2);
    assert.equal(trades[0].entry_price, 100);
    assert.equal(trades[1].entry_price, 105);
    assert.equal(trades[0].pnl + trades[1].pnl, 15);
  });

  it("supports shorts and flips the leftover into the other side", () => {
    const short = run([
      fill("sell", 110, 1, 1, 1_000),
      fill("buy", 100, 1, 1, 2_000),
    ]);
    assert.equal(short.trades[0].side, "short");
    assert.equal(short.trades[0].direction, "sell→buy");
    assert.equal(short.trades[0].pnl, 8);

    const flip = run([
      fill("buy", 100, 1, 0, 1_000),
      fill("sell", 110, 3, 0, 2_000),
    ]);
    assert.equal(flip.trades.length, 1);
    assert.equal(flip.trades[0].side, "long");
    assert.equal(flip.positions.length, 1);
    assert.equal(flip.positions[0].side, "short");
    assert.equal(flip.positions[0].qty, 2);
    assert.equal(flip.positions[0].entry_price, 110);
  });

  it("marks an open position, falling back to the last fill price", () => {
    const marked = run(
      [
        fill("buy", 100, 1, 1, 1_000),
        fill("buy", 110, 1, 1, 1_500),
      ],
      100,
      new Map([["BTC/USDT", 120]]),
    );
    assert.equal(marked.trades.length, 0);
    assert.equal(marked.positions.length, 1);
    assert.equal(marked.positions[0].entry_price, 105);
    assert.equal(marked.positions[0].mark_price, 120);
    assert.equal(marked.positions[0].unrealized, 28);

    const unmarked = run([
      fill("buy", 100, 1, 0, 1_000),
      fill("buy", 105, 1, 0, 1_500),
    ]);
    assert.equal(unmarked.positions[0].mark_price, 105);
    assert.equal(unmarked.positions[0].unrealized, 5);
  });

  it("attaches the planned stop/take and the exit verdict", () => {
    const protections = new Map([
      ["e1|BTC/USDT|1|1000", { stopPrice: 95, takePrice: 120 }],
    ]);
    const reasons = new Map([["e1|BTC/USDT|2|2000", "take"]]);
    const { trades } = reconstructTrades(rows([
      fill("buy", 100, 1, 0, 1_000, "BTC/USDT", "1"),
      fill("sell", 110, 1, 0, 2_000, "BTC/USDT", "2"),
    ]), {
      engineId: "e1",
      riskUsdt: 100,
      protection: (engine, symbol, orderId, time) =>
        protections.get(`${engine}|${symbol}|${orderId}|${time}`),
      exitReason: (engine, symbol, orderId, time) =>
        reasons.get(`${engine}|${symbol}|${orderId}|${time}`),
    });
    assert.equal(trades[0].stop_price, 95);
    assert.equal(trades[0].take_price, 120);
    assert.equal(trades[0].exit_reason, "take");
    // R is measured against qty x the real stop, not the configured risk.
    assert.equal(trades[0].r, (110 - 100) / (1 * 5));
  });

  it("keeps entry before exit when both fills share one millisecond", () => {
    const { trades, positions } = run([
      fill("buy", 100, 1, 0, 1_000, "BTC/USDT", "1"),
      fill("sell", 110, 1, 0, 1_000, "BTC/USDT", "2"),
    ]);
    assert.equal(trades.length, 1);
    assert.equal(trades[0].side, "long");
    assert.equal(trades[0].pnl, 10);
    assert.equal(positions.length, 0);
  });

  it("keeps symbols independent and ignores malformed fills", () => {
    const bad = fill("buy", Number.NaN, 1, 0, 500);
    const { trades, positions } = run([
      fill("buy", 100, 1, 0, 1_000, "BTC/USDT"),
      fill("buy", 50, 2, 0, 1_100, "ETH/USDT"),
      bad,
    ]);
    assert.equal(trades.length, 0);
    assert.equal(positions.length, 2);
    assert.deepEqual(positions.map((p) => p.symbol), ["BTC/USDT", "ETH/USDT"]);
  });
});

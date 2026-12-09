// What people type vs. what the terminal stores. A listed coin must not look
// unavailable just because the spelling was `pepe`, `PEPEUSDT` or `PEPE-USDT`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeSymbol, parseSymbolInput } from "../src/market/symbols.ts";

describe("normalizeSymbol", () => {
  it("keeps canonical pairs and trims whitespace", () => {
    assert.equal(normalizeSymbol("BTC/USDT"), "BTC/USDT");
    assert.equal(normalizeSymbol("  btc/usdt "), "BTC/USDT");
    assert.equal(normalizeSymbol("1000PEPE/USDT"), "1000PEPE/USDT");
  });

  it("rejects anything that is not BASE/QUOTE", () => {
    for (const raw of ["", "BTC", "BTCUSDT", "BTC-USDT", "/USDT", "BTC/", "B/USDT", "BTC/USDT/EUR"]) {
      assert.equal(normalizeSymbol(raw), null, `must reject ${JSON.stringify(raw)}`);
    }
  });
});

describe("parseSymbolInput", () => {
  it("accepts the exchange spellings people copy", () => {
    assert.equal(parseSymbolInput("BTCUSDT"), "BTC/USDT");
    assert.equal(parseSymbolInput("btc-usdt"), "BTC/USDT");
    assert.equal(parseSymbolInput("btc_usdt"), "BTC/USDT");
    assert.equal(parseSymbolInput("doge / usdt"), "DOGE/USDT");
    assert.equal(parseSymbolInput("1000pepeusdt"), "1000PEPE/USDT");
  });

  it("guesses USDT for a bare base", () => {
    assert.equal(parseSymbolInput("pepe"), "PEPE/USDT");
    assert.equal(parseSymbolInput(" DOGE "), "DOGE/USDT");
    assert.equal(parseSymbolInput("1000shib"), "1000SHIB/USDT");
  });

  it("recognises another quote instead of folding it into the base", () => {
    assert.equal(parseSymbolInput("ethbtc"), "ETH/BTC");
    assert.equal(parseSymbolInput("ETH-BTC"), "ETH/BTC");
    // A base that merely ends with a quote's letters is not split when the
    // remaining base would be too short (W + BTC): it is a USDT pair.
    assert.equal(parseSymbolInput("wbtc"), "WBTC/USDT");
  });

  it("rejects text that cannot be a pair", () => {
    for (const raw of ["", "   ", "a", "/", "BTC/USDT/EUR", "BTC$USDT", "ПЕПЕ"]) {
      assert.equal(parseSymbolInput(raw), null, `must reject ${JSON.stringify(raw)}`);
    }
  });
});

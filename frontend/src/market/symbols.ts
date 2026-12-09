// Unified symbol handling.
//
// Internally a symbol is always `BASE/QUOTE` (BTC/USDT, 1000PEPE/USDT). The
// exchange APIs want different spellings (`BTCUSDT`, `BTC-USDT`), and people
// type yet another set (`btc`, `BTCUSDT`, `btc-usdt`). Keeping the normalizer
// here — a pure module with no DOM — lets the store, the coin box and the
// diary agree on exactly one canonical form, and lets tests cover it cheaply.

/** Canonical form: `BASE/QUOTE`, uppercase alphanumerics. */
export const SYMBOL_RE = /^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}$/;

/** Quote assets worth guessing when the user omits the slash. */
const KNOWN_QUOTES = [
  "USDT",
  "USDC",
  "FDUSD",
  "TUSD",
  "BUSD",
  "DAI",
  "BTC",
  "ETH",
  "EUR",
  "TRY",
  "BRL",
];

/** Strict normalizer for already-canonical input (`BTC/USDT`). */
export function normalizeSymbol(raw: string): string | null {
  const s = raw.trim().toUpperCase().replace(/\s+/g, "");
  return SYMBOL_RE.test(s) ? s : null;
}

/**
 * Accept what a person actually types and return the canonical symbol:
 *
 *   BTC            -> BTC/USDT   (the terminal quotes in USDT by default)
 *   btcusdt        -> BTC/USDT   (exchange spelling)
 *   btc-usdt       -> BTC/USDT   (BingX spelling)
 *   btc_usdt       -> BTC/USDT
 *   ethbtc         -> ETH/BTC    (known quote suffix)
 *   1000pepeusdt   -> 1000PEPE/USDT
 *   doge / usdt    -> DOGE/USDT  (spaces are ignored)
 *
 * Null means the text cannot be a pair. Kept deliberately generous: rejecting
 * "PEPE" instead of guessing PEPE/USDT was one of the ways a listed coin
 * looked unavailable in the terminal.
 */
export function parseSymbolInput(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, "").replace(/[-_]/g, "/");
  if (!cleaned) return null;

  if (cleaned.includes("/")) {
    const parts = cleaned.split("/").filter((part) => part.length > 0);
    if (parts.length !== 2) return null;
    return normalizeSymbol(`${parts[0]}/${parts[1]}`);
  }

  if (!/^[A-Z0-9]{2,24}$/.test(cleaned)) return null;

  // Longest quote first so `BTCUSDT` is not read as base `BTCUSDT` + default
  // quote, and `1000PEPEUSDT` keeps its `1000` contract multiplier in the base.
  for (const quote of [...KNOWN_QUOTES].sort((a, b) => b.length - a.length)) {
    if (cleaned.length <= quote.length || !cleaned.endsWith(quote)) continue;
    const base = cleaned.slice(0, -quote.length);
    if (base === quote) continue;
    const symbol = normalizeSymbol(`${base}/${quote}`);
    if (symbol) return symbol;
  }

  return normalizeSymbol(`${cleaned}/USDT`);
}

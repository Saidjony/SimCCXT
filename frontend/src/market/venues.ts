// Remember which venue actually lists a symbol.
//
// The same pair can be on Binance, Bybit, OKX and BingX, but a venue can be
// geo-blocked, delisted or temporarily unreachable. The terminal probes the
// venues on demand and stores the answer here, so a coin that was resolved
// once (added to the watchlist, opened in the diary) does not cost four ticker
// requests on every reload.

import type { ExchangeId } from "../types/protocol.ts";
import { EXCHANGE_IDS } from "../types/protocol.ts";

const VENUE_BY_SYMBOL_KEY = "simccxt.venue-by-symbol.v1";

export function rememberedVenues(): Record<string, ExchangeId> {
  try {
    const raw = window.localStorage.getItem(VENUE_BY_SYMBOL_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, ExchangeId> = {};
    for (const [symbol, venue] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof venue === "string" && EXCHANGE_IDS.includes(venue as ExchangeId)) {
        out[symbol] = venue as ExchangeId;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** The venue that last served bars/quotes for `symbol`, or null. */
export function rememberedVenue(symbol: string): ExchangeId | null {
  return rememberedVenues()[symbol] ?? null;
}

export function rememberVenue(symbol: string, venue: ExchangeId): void {
  if (!EXCHANGE_IDS.includes(venue)) return;
  try {
    const map = rememberedVenues();
    if (map[symbol] === venue) return;
    map[symbol] = venue;
    window.localStorage.setItem(VENUE_BY_SYMBOL_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: the in-memory series cache still helps this load.
  }
}

/** The remembered venue stopped serving this symbol: forget the hint so a
 *  later probe asks every venue instead of retrying a dead one first. */
export function forgetVenue(symbol: string): void {
  try {
    const map = rememberedVenues();
    if (!(symbol in map)) return;
    delete map[symbol];
    window.localStorage.setItem(VENUE_BY_SYMBOL_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: nothing to forget.
  }
}

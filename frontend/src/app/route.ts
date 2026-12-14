// Client-side route for the one query param the app cares about.
//
// `?trader=<nick>` used to be a plain link, so opening your own diary unloaded
// the terminal: the document came off the network, the wasm replay engine was
// rebuilt and every candle had to be read from the browser cache again. The
// data was already in the tab, so the trip is pointless. Navigation between
// the terminal and a diary now happens in place: `pushState` (history keeps
// working), one custom event, and `App` re-renders the other view while the
// page-level WebSocket and the replay worker stay alive.
//
// Deep links (someone else's diary opened in a new tab) still work: the route
// is read from `location.search` on the first render.

import { useEffect, useState } from "react";
import { traderFromSearch } from "../trade/diary";

/** Fired on in-app navigation; `popstate` covers the browser buttons. */
const ROUTE_EVENT = "simccxt:route";

function currentTrader(): string | null {
  return traderFromSearch(window.location.search);
}

function notifyRouteChanged(): void {
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

/** Open a diary in place; a no-op when that diary is already open. */
export function navigateToDiary(nick: string): void {
  const url = `?trader=${encodeURIComponent(nick)}`;
  if (window.location.search === url) return;
  window.history.pushState({ simccxtDiary: true }, "", url);
  notifyRouteChanged();
}

/** True when this diary entry was pushed by `navigateToDiary`. */
export function isInAppDiary(): boolean {
  const state = window.history.state as { simccxtDiary?: unknown } | null;
  return state?.simccxtDiary === true;
}

/** `?trader` of the current history entry, kept in sync with navigation. */
export function useTraderRoute(): string | null {
  const [trader, setTrader] = useState<string | null>(currentTrader);
  useEffect(() => {
    const update = (): void => setTrader(currentTrader());
    window.addEventListener("popstate", update);
    window.addEventListener(ROUTE_EVENT, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(ROUTE_EVENT, update);
    };
  }, []);
  return trader;
}

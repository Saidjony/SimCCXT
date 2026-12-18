// Client-side route for the one query param the app cares about.
//
// `?trader=<nick>` opens the read-only diary. The terminal link opens it in a
// new tab (`target="_blank"`), so the trading tab keeps its page-level socket
// and replay worker alive while the diary tab opens no WebSocket at all.
// Deep links are read from `location.search` on the first render.

import { useEffect, useState } from "react";
import { traderFromSearch } from "../trade/diary";

function currentTrader(): string | null {
  return traderFromSearch(window.location.search);
}

/** `?trader` of the current history entry, kept in sync with back/forward. */
export function useTraderRoute(): string | null {
  const [trader, setTrader] = useState<string | null>(currentTrader);
  useEffect(() => {
    const update = (): void => setTrader(currentTrader());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  return trader;
}

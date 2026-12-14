import { useEffect } from "react";
import { TradingTerminal } from "./TradingTerminal";
import { TraderDiary } from "../components/TraderDiary";
import { lookupMarketsSim, warmMarketData } from "../websocket/connection";
import { getState, quoteKey, useSim } from "../state/store";
import { useGlobalReplayHotkeys } from "./useGlobalReplayHotkeys";
import { useTraderRoute } from "./route";

/**
 * Background market-data loader.
 *
 * Downloads the 5m history of every watchlist coin into THIS browser's cache
 * (OPFS + IndexedDB manifest), one coin at a time, so switching coins later
 * resolves locally instead of waiting for the venue. It is deliberately not a
 * burst of `subscribe`s: a subscribe rebuilds the replay engine and its clock,
 * so a burst would fight the chart the user is actually looking at.
 *
 * Re-runs (debounced) when the watchlist or the replay date window changes.
 * The venue is NOT a dependency: switching venue must not re-download the
 * previous venue's history for coins the user is not looking at.
 */
export function useBackgroundPreload(): void {
  const status = useSim((s) => s.status);
  // Include each coin's venue: switching the picker changes the active venue,
  // not the series every row already owns.
  const targets = useSim((s) => s.watchlist.map((coin) => `${coin.exchange}|${coin.symbol}`).join("|"));
  const startMs = useSim((s) => s.replayWindow.start_ms);
  const endMs = useSim((s) => s.replayWindow.end_ms);

  useEffect(() => {
    if (status !== "open" || targets.length === 0) return;
    // Debounced: adding coins in a row must not queue one download per keystroke.
    const timer = window.setTimeout(() => {
      warmMarketData(getState().watchlist.map((coin) => ({
        symbol: coin.symbol,
        exchange: coin.exchange,
      })));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [status, targets, startMs, endMs]);

  // Fill the watchlist price ONCE per coin and venue. A periodic refresh made
  // every unselected coin's price move while one chart was replaying, which
  // looked like the replay was running for the whole watchlist. From then on
  // only the selected coin updates: its row shows the replay price.
  useEffect(() => {
    if (status !== "open" || targets.length === 0) return;
    const state = getState();
    const missing = state.watchlist
      .filter((coin) => {
        const quote = state.marketQuotes[quoteKey(coin.exchange, coin.symbol)];
        return !quote || quote.exchange !== coin.exchange;
      })
      .map((coin) => ({ symbol: coin.symbol, exchange: coin.exchange }));
    if (missing.length > 0) lookupMarketsSim(missing);
  }, [status, targets]);
}

/**
 * App = router on ONE query param: `?trader=<nick>` opens the read-only diary
 * of an online trader (pure HTTP, no WebSocket — the session belongs to the
 * original tab), anything else is the terminal. The preload hook lives in
 * `Terminal` so hooks are never called conditionally here.
 *
 * Own diary navigation is in place (see `app/route.ts`): the terminal unmounts
 * but the page-level socket and the replay worker survive, so going back does
 * not reload the document or re-read the candle cache.
 */
export function App(): JSX.Element {
  // Replay hotkeys belong to the page, not to the chart component: they keep
  // working when the terminal is scrolled, when a sidebar button has focus and
  // when a read-only page is open. They are disabled while a diary is shown:
  // the worker may still exist (in-place navigation) and must not be stepped
  // behind the review page.
  const trader = useTraderRoute();
  useGlobalReplayHotkeys(trader === null);
  if (trader) return <TraderDiary nick={trader} />;
  return <Terminal />;
}

function Terminal(): JSX.Element {
  useBackgroundPreload();
  return <TradingTerminal />;
}

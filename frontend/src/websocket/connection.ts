import type { ClientMessage, ExchangeId, ReplayWindow, ServerMessage } from "../types/protocol";
import { parseServerMessage } from "../types/protocol";
import { getState, store } from "../state/store";
import { handleLocalCommand, initializeLocalEngine, pauseLocalEngine } from "../replay/localEngine";
import { prefetchSeries } from "../market/provider";
import { downloadTicker } from "../market/exchanges";
import { BASE_TIMEFRAME, TIMEFRAMES, type Timeframe } from "../market/timeframes";
import { apiUrl, wsUrl } from "./origins";

export { apiUrl, wsUrl };

export type Route = (m: ServerMessage) => void;

/**
 * Switch this tab's series. The bars are downloaded by THIS browser and
 * aggregated locally; the Rust/WASM engine in the Web Worker owns the clock,
 * orders and PnL from that point on. Nothing about the selection is sent to
 * our server: it only receives the account/fill mirror for the challenge board
 * and the diary.
 */
export function subscribeSim(
  symbol: string,
  timeframe: string,
  exchange: ExchangeId,
): void {
  void initializeLocalEngine(symbol, timeframe, exchange, (message) => {
    getConnection().sendToServer(message);
  });
}

/**
 * Background download of the whole watchlist into THIS browser's cache.
 *
 * The point is that a coin is ready BEFORE the user clicks it: coins whose
 * data is already cached cost one disk read (cached series never refresh while
 * the coin stays in the watchlist), and a newly added coin is downloaded once,
 * one at a time so the venue's per-IP rate limit is never spent in a burst.
 *
 * Re-runs are safe by design: the provider serves anything already cached for
 * the same date window from disk, so re-entering the page the same day does not
 * re-download a coin that was fetched once.
 */
let warming = false;
let warmAgain = false;
/**
 * Set while a non-terminal view (the diary) is open. The warm-up loop keeps
 * downloading the watchlist coin by coin; without a gate, opening your own
 * diary in place would show a page that is supposed to be local while klines
 * of unrelated coins kept arriving in the background.
 */
let warmSuspended = false;
export interface MarketTarget {
  symbol: string;
  exchange: ExchangeId;
}

/** One target per coin+venue (the watchlist itself already dedupes symbols). */
function uniqueTargets(targets: readonly MarketTarget[]): MarketTarget[] {
  const seen = new Set<string>();
  const out: MarketTarget[] = [];
  for (const target of targets) {
    const key = `${target.exchange}|${target.symbol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

export function setMarketWarmPaused(paused: boolean): void {
  warmSuspended = paused;
}

export function warmMarketData(targets: readonly MarketTarget[]): void {
  const unique = uniqueTargets(targets);
  if (unique.length === 0) return;
  // The coin on screen is the one the user may click next (or reload into):
  // warm it first so the rest of the list cannot delay its cache read.
  const active = getState().symbol;
  const at = unique.findIndex((target) => target.symbol === active);
  if (at > 0) unique.unshift(...unique.splice(at, 1));
  if (warming) {
    warmAgain = true; // a coin was added while the loop ran
    return;
  }
  // Pin the date window: the default one is derived from `Date.now()` and is
  // re-created on every page load, so an unpinned warm-up could ask for a
  // window a few bars wider than the one on disk — and "a few bars wider" is a
  // different window, i.e. a full re-download. Persisting it also makes the
  // "Даты истории" controls show exactly what was downloaded.
  const stored = store.replayWindowFromStorage();
  if (stored) {
    store.setReplayWindow(stored);
  } else {
    const range: ReplayWindow = { ...getState().replayWindow };
    store.setReplayWindow(range);
  }
  const range = getState().replayWindow;
  warming = true;
  store.startPreload(unique.length);
  void (async () => {
    let done = 0;
    let failed = 0;
    try {
      await prefetchSeries(unique, range.start_ms, range.end_ms, {
        onStart: (symbol) => {
          const target = unique.find((item) => item.symbol === symbol);
          store.advancePreload(
            done,
            unique.length,
            failed,
            `${symbol} · ${BASE_TIMEFRAME}${target ? ` · ${target.exchange}` : ""}`,
          );
        },
        onDone: (_symbol, didFail) => {
          done += 1;
          if (didFail) failed += 1;
        },
        shouldStop: () => {
          if (warmSuspended) return true;
          const current = getState();
          // A new date window makes the rest moot; the effect that re-ran the
          // warm-up starts the right batch. The selected venue is NOT a
          // dependency: each coin keeps its own venue.
          return current.replayWindow.start_ms !== range.start_ms
            || current.replayWindow.end_ms !== range.end_ms;
        },
      });
    } finally {
      store.finishPreload(done, unique.length, failed);
      warming = false;
    }
    if (warmAgain) {
      warmAgain = false;
      const state = getState();
      warmMarketData(state.watchlist.map((coin) => ({
        symbol: coin.symbol,
        exchange: coin.exchange,
      })));
    }
  })();
}

/** Intervals that exist in this terminal (5m downloaded, 1h/1d aggregated). */
export function availableTimeframes(): readonly Timeframe[] {
  return TIMEFRAMES;
}

/** Ticker lookups currently on the wire, keyed `exchange|symbol`. */
const quoteLookups = new Set<string>();

/**
 * Fetch a watchlist quote ONCE per added coin and persist it in the store.
 * Coins that already have a stored quote (success or failure) are skipped, so
 * page reloads and watchlist re-renders never repeat the request.
 */
export function lookupMarketsSim(targets: readonly MarketTarget[]): void {
  const unique = uniqueTargets(targets);
  if (unique.length === 0) return;
  const state = getState();
  const pending = unique.filter(({ symbol, exchange }) => {
    const key = `${exchange}|${symbol}`;
    if (state.marketQuotes[key] || quoteLookups.has(key)) return false;
    quoteLookups.add(key);
    return true;
  });
  if (pending.length === 0) return;
  void (async () => {
    const quotes: Array<{ symbol: string; exchange: ExchangeId; last: number }> = [];
    const failures: Array<{ symbol: string; exchange: ExchangeId; error: string }> = [];
    try {
      await Promise.all(pending.map(async ({ symbol, exchange }) => {
        try {
          const last = await downloadTicker(exchange, symbol);
          if (last !== null && last > 0) quotes.push({ symbol, exchange, last });
          else failures.push({ symbol, exchange, error: "нет цены" });
        } catch (error) {
          failures.push({
            symbol,
            exchange,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }));
      store.applyMarketLookup(quotes, failures);
    } finally {
      for (const { symbol, exchange } of pending) quoteLookups.delete(`${exchange}|${symbol}`);
    }
  })();
}

/** Silence longer than this (with a live socket) means the link is dead.
 *  The server sends a connection-level keepalive every 15 s, independent of
 *  the engine thread, so a long CCXT load no longer looks like a dead link. */
const WATCHDOG_MS = 45000;
/** A subscribe can park on the background series loader for a long time:
 *  keep the watchdog quiet that long so a cold cache looks "loading", not dead. */
const SNAPSHOT_TIMEOUT_MS = 180000;

/**
 * Stable per-browser session token. It lives in `localStorage`, so a reload
 * keeps it AND every tab of the browser shares it: the server parks the
 * session on reload and moves it when a second tab opens, instead of listing
 * the same nick twice. The tab that loses the takeover is paused.
 */
const TOKEN_KEY = "simccxt.session-token.v1";

export function sessionToken(): string {
  try {
    const saved = window.localStorage.getItem(TOKEN_KEY);
    if (saved) return saved;
    // Migrate a token created by an older build (sessionStorage was per-tab).
    const legacy = window.sessionStorage.getItem(TOKEN_KEY);
    if (legacy) {
      window.localStorage.setItem(TOKEN_KEY, legacy);
      return legacy;
    }
  } catch {
    // private mode / storage disabled: fall through to an in-memory token
  }
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  try {
    window.localStorage.setItem(TOKEN_KEY, random);
  } catch {
    // ignore
  }
  return random;
}

let seq = 0;
export function nextRequestId(): string {
  seq += 1;
  return "r" + Date.now().toString(36) + "-" + seq;
}

/**
 * One WebSocket per page, shared across React mounts.
 *
 * React StrictMode (dev) mounts effects twice: a naive hook would open two
 * sockets per tab and the server log would fill with connect/disconnect
 * pairs. Here the socket belongs to the page, not to the mount: attach()
 * reuses a live socket and only swaps the message handler, detach() never
 * closes. TCP closes naturally with the tab.
 */
class Connection {
  private ws: WebSocket | null = null;
  private route: Route | null = null;
  private retryMs = 1000;
  private retryTimer = 0;
  private watchdogTimer = 0;
  private lastMsg = 0;
  private snapshotDeadline = 0;
  /** Another tab owns the browser session; stay silent until resumed. */
  private superseded = false;

  expectSnapshot(): void {
    this.snapshotDeadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  }

  attach(route: Route): void {
    this.route = route;
    if (this.superseded) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.connect();
    } else if (this.ws.readyState === WebSocket.OPEN) {
      // Reused live socket (StrictMode remount): re-confirm the session. The
      // server answers with `session_state`; the router decides whether a
      // snapshot is needed. Never resets the replay clock.
      this.send({ type: "attach", token: sessionToken() });
    }
    this.startWatchdog();
  }

  /**
   * Another tab took the one browser session over. Close the socket without
   * reconnecting and pause the replay, so this tab cannot keep trading (or
   * mirror fills) in the background. `resume()` takes the session back.
   */
  suspend(): void {
    if (this.superseded) return;
    this.superseded = true;
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.watchdogTimer);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closing */
    }
    pauseLocalEngine();
    store.setStatus("closed");
    store.setSessionTakenOver(true);
  }

  /** Take the browser session back after another tab superseded this one. */
  resume(): void {
    if (!this.superseded) return;
    this.superseded = false;
    store.setSessionTakenOver(false);
    this.lastMsg = 0;
    this.startWatchdog();
    if (this.route) this.connect();
  }

  detach(): void {
    this.route = null;
    window.clearInterval(this.watchdogTimer);
  }

  send(msg: ClientMessage): void {
    if (handleLocalCommand(msg)) return;
    this.sendToServer(msg);
  }

  sendToServer(msg: ClientMessage): void {
    if (this.superseded) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private connect(): void {
    if (this.superseded) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      this.schedule();
      return;
    }
    this.ws = ws;
    store.setStatus("connecting");
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retryMs = 1000;
      // Fresh liveness window: a reconnect after a long offline stint must
      // not be judged by the age of the previous session's last message.
      this.lastMsg = Date.now();
      store.setStatus("open");
      store.clearError();
      // First frame on every (re)connect: bind this socket to the tab's
      // session token. A reload therefore resumes the same account instead
      // of starting a fresh one.
      this.send({ type: "attach", token: sessionToken() });
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      const m = parseServerMessage(String(ev.data));
      if (!m) return;
      this.lastMsg = Date.now();
      if (m.type === "snapshot" || m.type === "error") this.snapshotDeadline = 0;
      store.noteMessage(this.lastMsg);
      this.route?.(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // stale socket from an older generation
      this.ws = null;
      store.setStatus("closed");
      this.schedule();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* onclose drives the reconnect */
      }
    };
  }

  private schedule(): void {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => {
      if (!this.route) return; // unmounted: stay idle until the next attach
      store.noteReconnect();
      this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 10000);
  }

  private startWatchdog(): void {
    window.clearInterval(this.watchdogTimer);
    this.watchdogTimer = window.setInterval(() => {
      if (!this.route || this.lastMsg === 0) return;
      if (this.snapshotDeadline > Date.now()) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastMsg > WATCHDOG_MS) {
        // Looks connected but silent well past the server heartbeat: recycle.
        try {
          this.ws.close();
        } catch {
          /* onclose drives the reconnect */
        }
      }
    }, 5000);
  }
}

let conn: Connection | null = null;

export function getConnection(): Connection {
  if (!conn) conn = new Connection();
  return conn;
}

export function sendSim(msg: ClientMessage): void {
  getConnection().send(msg);
}

/**
 * Send a message that is NOT a replay/trading command (local_sync, diary_meta,
 * login...).
 *
 * It deliberately bypasses `send()`: that one routes replay/trading commands to
 * the local engine, but a `local_sync` sent THROUGH it was silently swallowed by
 * `handleLocalCommand` — the server then never learned the selected series and
 * (in the window where its own subscribe reply was not yet applied) echoed back
 * `session_state` for the DEFAULT series. That echo reset the replay window and
 * re-triggered a download of the wrong date range, which is what made the
 * "Даты истории" window look broken and made every coin switch re-download.
 */
export function sendServer(msg: ClientMessage): void {
  getConnection().sendToServer(msg);
}

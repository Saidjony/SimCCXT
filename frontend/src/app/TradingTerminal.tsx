import { useEffect, useRef, useState } from "react";
import { useSimSocket } from "../websocket/useSimSocket";
import { getState, useSim } from "../state/store";
import { ChartWorkspace } from "../chart/ChartWorkspace";
import { ReplayControls } from "../components/ReplayControls";
import { TopbarTools } from "./TopbarTools";
import { CoinList } from "../components/CoinList";
import { ChallengeCard } from "../components/ChallengeCard";
import { OrderPanel } from "../components/OrderPanel";
import type { ExchangeId } from "../types/protocol";
import { EXCHANGE_IDS, formatMoney } from "../types/protocol";
import { subscribeSim, sendSim, warmMarketData, getConnection } from "../websocket/connection";
import { store } from "../state/store";
import { pauseLocalEngine } from "../replay/localEngine";
import { navigateToDiary } from "./route";

/** Connection + data-age badge: "connected · data 2s ago" vs "connecting…". */
function ConnBadge(): JSX.Element {
  const status = useSim((s) => s.status);
  const lastMsgAt = useSim((s) => s.lastMsgAt);
  const reconnects = useSim((s) => s.reconnects);
  const [, tick] = useState(0);
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 5000);
    const up = (): void => setOnline(true);
    const down = (): void => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  const age = lastMsgAt > 0 ? Math.max(0, Math.round((Date.now() - lastMsgAt) / 1000)) : -1;
  return (
    <>
      <span className={status === "open" ? "dot on" : "dot"} />
      <span className="lbl">
        {status === "open" ? "connected" : online ? status + "…" : "офлайн (кэш)"}
        {status === "open" && age >= 0 ? " · data " + age + "s ago" : ""}
        {reconnects > 0 ? " · retries " + reconnects : ""}
      </span>
    </>
  );
}

/** Total account balance, kept in the topbar for when the side rail is hidden. */
function BalanceBadge(): JSX.Element {
  const account = useSim((s) => s.account);
  const serverNick = useSim((s) => s.serverNick);
  const board = useSim((s) => s.board);
  const [fromServer, setFromServer] = useState<number | null>(null);

  // Every page load starts a FRESH local engine: its account knows the initial
  // capital plus only the trades made since. The server reconstructs realized
  // PnL from the mirrored fill history, so the board row (and the HTTP trader
  // card) already includes the whole track record. Prefer that number or the
  // topbar would keep claiming the untouched starting capital.
  const mine = board.find((entry) => entry.nick === serverNick);
  const boardEquity =
    mine && Number.isFinite(mine.equity) ? mine.equity : undefined;

  useEffect(() => {
    if (boardEquity !== undefined) {
      setFromServer(null);
      return;
    }
    if (!serverNick) return;
    let alive = true;
    const load = async (): Promise<void> => {
      try {
        const res = await fetch(`/api/trader/${encodeURIComponent(serverNick)}`, { cache: "no-store" });
        if (!res.ok) return;
        const body: unknown = await res.json();
        const value = (body as { equity?: unknown }).equity;
        if (alive && typeof value === "number" && Number.isFinite(value)) setFromServer(value);
      } catch {
        // Keep the last known value; the board push will replace it.
      }
    };
    void load();
    // The board carries the same number and refreshes on every fill; this is
    // only the bridge between a fresh page and the first board push, so an
    // idle tab need not poll the API every 5 seconds.
    const timer = window.setInterval(load, 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [serverNick, boardEquity]);

  const localEquity =
    account?.equity !== undefined && Number.isFinite(account.equity) ? account.equity : undefined;
  const shown = boardEquity ?? fromServer ?? localEquity;
  return (
    <span
      className="topbar-balance"
      title="Общий баланс счёта в USDT: капитал плюс реализованный и нереализованный PnL по всем сделкам"
    >
      <span className="lbl">Баланс</span>
      <strong>{shown != null && Number.isFinite(shown) ? formatMoney(shown) : "—"}</strong>
    </span>
  );
}

/** Small components, one job each. No business logic: Rust decides. */
export function TradingTerminal(): JSX.Element {
  useSimSocket();
  // Publish this session's visual context (drawings + enabled criteria) so
  // the read-only diary API can surface them later. Previously a 4 s timer
  // re-sent an unchanged payload forever; now a drawing drag or a checklist
  // click debounces to one message and idle tabs stay silent.
  const diaryDrawings = useSim((s) => s.drawings);
  const diaryDrawingsBySymbol = useSim((s) => s.drawingsBySymbol);
  const diaryCriteria = useSim((s) => s.chartCriteria);
  const diarySymbol = useSim((s) => s.symbol);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const s = getState();
      // Publish every coin's drawings, tagged with its symbol. Otherwise the
      // diary could only ever show the levels of whichever coin happened to
      // be active when the periodic push ran.
      const drawings: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();
      const add = (list: readonly unknown[], coin: string): void => {
        for (const item of list) {
          const drawing = item as { id?: unknown };
          const key = `${coin}|${String(drawing?.id ?? "")}`;
          if (seen.has(key)) continue;
          seen.add(key);
          drawings.push({ ...(item as Record<string, unknown>), symbol: coin });
        }
      };
      for (const [coin, list] of Object.entries(s.drawingsBySymbol)) add(list, coin);
      add(s.drawings, s.symbol);
      sendSim({
        type: "diary_meta",
        drawings,
        criteria: s.chartCriteria,
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [diaryDrawings, diaryDrawingsBySymbol, diaryCriteria, diarySymbol]);
  const error = useSim((s) => s.error);
  const sessionTakenOver = useSim((s) => s.sessionTakenOver);
  const serverNick = useSim((s) => s.serverNick);
  const localNick = useSim((s) => s.nick);
  // Offline there is no `login_ok` echo, but the browser still knows whose
  // diary is its own: the persisted display nick (server-assigned or custom).
  const diaryNick = serverNick || localNick.trim();
  const symbol = useSim((s) => s.symbol);
  const timeframe = useSim((s) => s.timeframe);
  const exchange = useSim((s) => s.exchange);

  // Resizable side rail width (px), persisted across reloads.
  const [sideHidden, setSideHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem("simccxt.side-hidden") === "1";
    } catch {
      return false;
    }
  });
  const toggleSide = (): void => {
    setSideHidden((h) => {
      try {
        localStorage.setItem("simccxt.side-hidden", h ? "0" : "1");
      } catch {
        /* ignore */
      }
      return !h;
    });
  };
  const [sideWidth, setSideWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("simccxt.side-width"));
      if (Number.isFinite(saved) && saved >= 280 && saved <= 720) return saved;
    } catch {
      /* storage unavailable */
    }
    return 336;
  });
  const sideRef = useRef<HTMLElement | null>(null);
  const startSideResize = (e: React.MouseEvent): void => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sideRef.current?.getBoundingClientRect().width ?? sideWidth;
    const onMove = (ev: MouseEvent): void => {
      const next = Math.min(Math.max(startW + (startX - ev.clientX), 280), 720);
      setSideWidth(Math.round(next));
    };
    const onUp = (): void => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setSideWidth((w) => {
        try {
          localStorage.setItem("simccxt.side-width", String(w));
        } catch {
          /* ignore */
        }
        return w;
      });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Warm this browser's cache for every watchlist coin in the background (5m
  // only; 1h/1d are aggregated locally). No per-coin `subscribe` burst: the
  // active chart is already loading, and each extra subscribe would rebuild
  // the replay engine and fight the chart on screen.
  useEffect(() => {
    const state = getState();
    warmMarketData(state.watchlist.map((coin) => ({
      symbol: coin.symbol,
      exchange: coin.exchange,
    })));
  }, []);

  return (
    <div className="app">
      {sessionTakenOver && (
        <div className="takeover" role="dialog" aria-modal="true">
          <div className="takeover-card">
            <h2>Сессия открыта в другой вкладке</h2>
            <p>
              Один браузер — одна торговая сессия: так сделки и баланс не
              дублируются. Эта вкладка поставлена на паузу и не отправляет
              команды.
            </p>
            <button
              className="btn b-acc"
              onClick={() => getConnection().resume()}
            >
              Продолжить здесь
            </button>
            <span className="lbl">
              Продолжив здесь, вы заберёте сессию: другая вкладка встанет на
              паузу.
            </span>
          </div>
        </div>
      )}
      <header className="topbar">
        <span className="logo">simccxt</span>
        <label className="exchange-picker">
          <span>Биржа</span>
          <select
            aria-label="Биржа данных"
            value={exchange}
            onChange={(event) => {
              const next = event.target.value as ExchangeId;
              store.setExchange(next);
              subscribeSim(symbol, timeframe, next);
            }}
          >
            {EXCHANGE_IDS.map((id) => (
              <option key={id} value={id}>
                {id === "okx" ? "OKX" : id === "bingx" ? "BingX" : id[0].toUpperCase() + id.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <ConnBadge />
        {diaryNick && (
          <>
            <span className="nick-badge">вы: {diaryNick}</span>
            {/* In place: the page-level socket, the replay worker and the
                candle cache survive, so the diary opens without a document
                load. Modified clicks still open a normal new tab. */}
            <a
              className="btn b-dim"
              href={`?trader=${encodeURIComponent(diaryNick)}`}
              title="Открыть свой дневник сделок"
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
                  return;
                }
                event.preventDefault();
                // Freeze the ledger before the diary snapshot is built: a
                // worker tick between the click and the effect would add a
                // fill the review page never shows.
                pauseLocalEngine();
                navigateToDiary(diaryNick);
              }}
            >
              Мои сделки
            </a>
          </>
        )}
        <TopbarTools />
        <ReplayControls />
        {/* Balance + toggle share the bar's free space (see .topbar-account),
            so both stay pinned to the right edge. */}
        {error && <span className="err">{error}</span>}
        <div className="topbar-account">
          <BalanceBadge />
          <button
            className="btn b-dim side-toggle"
            onClick={toggleSide}
            title={sideHidden ? "Показать боковую панель" : "Скрыть боковую панель"}
            aria-label="Скрыть/показать боковую панель"
          >
            ☰
          </button>
        </div>
      </header>
      <div className="toprow">
        <main className="main">
          <ChartWorkspace />
        </main>
        {/* Draggable width handle between the chart workspace and the side rail */}
        {!sideHidden && (
          <div className="side-resizer" onMouseDown={startSideResize} />
        )}
        {!sideHidden && (
        <aside
          className="side"
          ref={sideRef as React.MutableRefObject<HTMLElement | null>}
          style={{ width: sideWidth, flex: `0 0 ${sideWidth}px` }}
        >
          <OrderPanel />
          <CoinList />
          <ChallengeCard />
        </aside>
        )}
      </div>
    </div>
  );
}

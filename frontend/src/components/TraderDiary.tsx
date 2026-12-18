import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import {
  BarSeries,
  ColorType,
  CrosshairMode,
  createChart,
  createSeriesMarkers,
} from "lightweight-charts";
import type {
  AutoscaleInfo,
  IChartApi,
  ISeriesApi,
  ISeriesMarkersPluginApi,
  SeriesMarker,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import type {
  CandleRow,
  DiaryAnnotation,
  DiaryData,
  DiaryPosition,
  DiaryTrade,
} from "../types/protocol";
import type { ExchangeId } from "../types/protocol";
import { EXCHANGE_IDS } from "../types/protocol";
import { apiUrl, setMarketWarmPaused } from "../websocket/connection";
import {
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
} from "../trade/diary";
import { drawingPadding, invertTime, priceAxisFormat, snapTime } from "../chart/overlays";
import { levelPrices, levelsNear, clampToCandleBand } from "../chart/drawingGeom";
import { DrawingEngine } from "../chart/primitives/engine";
import { getState, type Drawing } from "../state/store";
import {
  ANNOTATION_MAX_LABEL,
  ANNOTATION_MAX_TEXT,
  annotationDrawings,
  annotationFromDrawingId,
  annotationsForTrade,
  browserStorage,
  groupAnnotations,
  loadCachedAnnotations,
  mergeAnnotations,
  moveAnnotationLocally,
  parseAnnotationsResponse,
  saveCachedAnnotations,
} from "../trade/diaryNotes";
import { buildReview } from "../trade/review";
import { drainSseEvents } from "../trade/sse";
import { buildLocalDiary } from "../trade/localDiary";
import { aggregateCandles } from "../market/aggregate";
import { loadBaseBars } from "../market/provider";
import { resolveExchange } from "../market/exchanges";
import { rememberedVenue, rememberVenue } from "../market/venues";
import { TIMEFRAME_MS } from "../market/timeframes";
import type { ExitKind, ReviewRow } from "../trade/review";

/** How a trade ended, in the trader's terms. */
const KIND_LABEL: Record<ExitKind, string> = {
  stop: "по стопу",
  target: "по TP",
  manual: "вручную",
  open: "открыта",
};

/**
 * How far the price went, in the unit the trade actually has: R when the entry
 * carried a stop (so the risk is known), percent when it did not. Blank only
 * when the bars for this symbol are not loaded.
 */
function fmtExcursion(r: number | null, pct: number | null, sign: "+" | "−"): string {
  if (r !== null && Number.isFinite(r)) return `${sign}${r.toFixed(1)}R`;
  if (pct !== null && Number.isFinite(pct)) return `${sign}${pct.toFixed(2)}%`;
  return "—";
}

interface SortState {
  by: "time" | "duration" | "r" | "pnl";
  dir: "asc" | "desc";
}

/**
 * Return to the terminal without ever creating a second live socket for the
 * same session token.
 *
 * - Opened in its own tab ("Мои сделки", challenge board): go back or close
 *   it, so the terminal in the original tab keeps its session.
 * - Standalone deep link: fall back to the plain "/" navigation.
 */
function backToTerminal(event: MouseEvent<HTMLAnchorElement>): void {
  if (window.history.length > 1) {
    event.preventDefault();
    window.history.back();
    return;
  }
  event.preventDefault();
  window.close();
  // Browsers only allow closing script-opened tabs. If this one was not, the
  // location still has to move; a standalone deep link has no socket to steal.
  window.setTimeout(() => {
    if (!window.closed) window.location.assign("/");
  }, 50);
}

/**
 * Read-only diary of one trader, addressed by `?trader=<nick>`.
 *
 * Own nick: rebuilt directly from this browser's persisted fills/protections/
 * drawings — no HTTP, no spinner. Someone else's nick: isolated from the
 * terminal, opens no WebSocket (the session belongs to the original tab), and
 * fetches the read-only HTTP API (see `apiUrl`).
 */
export function TraderDiary({ nick }: { nick: string }): JSX.Element {
  // Own diary: the browser already holds every fill, protection and drawing it
  // produced. Build it synchronously and never ask the server — opening "Мои
  // сделки" used to reload the page and fetch a JSON the browser could answer
  // itself. Other people's diaries still use the read-only HTTP API.
  const [initialLocal] = useState(() => buildLocalDiary(nick));
  const [diary, setDiary] = useState<DiaryData | null>(initialLocal);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(initialLocal === null);
  const [candles, setCandles] = useState<CandleRow[]>([]);
  const [candleError, setCandleError] = useState<string>("");
  const [symbol, setSymbol] = useState<string>("");
  const [sort, setSort] = useState<SortState>({ by: "time", dir: "asc" });
  const [selectedRef, setSelectedRef] = useState<string>("");
  /** Whole-coin view: full session window, every trade and every level. */
  const [overview, setOverview] = useState(false);
  /** Candles are being (re)loaded: the chart should say so, not "no bars". */
  const [chartLoading, setChartLoading] = useState(false);

  // Shared notes/levels on completed trades. Shown immediately from the local
  // cache, then reconciled with the server copy (which every visitor shares).
  const storage = useMemo(browserStorage, []);
  const [annotations, setAnnotations] = useState<DiaryAnnotation[]>(() =>
    loadCachedAnnotations(storage, nick),
  );
  const annotationsRef = useRef<DiaryAnnotation[]>(annotations);
  const nickRef = useRef(nick);
  nickRef.current = nick;
  const fallbackAnchorRef = useRef(Date.now());
  const tempSeqRef = useRef(0);
  const moveSeqRef = useRef(new Map<string, number>());
  const [annotOpen, setAnnotOpen] = useState(false);
  const [annotTool, setAnnotTool] = useState<"none" | "note" | "level">("none");
  const [noteDraft, setNoteDraft] = useState("");
  const [levelLabelDraft, setLevelLabelDraft] = useState("");
  const [annotBusy, setAnnotBusy] = useState(false);
  const [annotError, setAnnotError] = useState("");

  const commitAnnotations = (next: DiaryAnnotation[]): void => {
    annotationsRef.current = next;
    saveCachedAnnotations(storage, nickRef.current, next);
    setAnnotations(next);
  };

  const nextTempId = (): string => {
    tempSeqRef.current += 1;
    return `pending-${Date.now()}-${tempSeqRef.current}`;
  };

  const currentAuthor = (): string => {
    const state = getState();
    const name = state.nick.trim() || state.serverNick.trim();
    return name || "гость";
  };

  const postAnnotation = async (
    body: Record<string, unknown>,
  ): Promise<
    | { ok: true; items: DiaryAnnotation[] }
    | { ok: false; error: string; status: number }
  > => {
    try {
      const res = await fetch(
        `${apiUrl()}/api/diary/${encodeURIComponent(nickRef.current)}/annotations`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        const parsed: unknown = await res.json().catch(() => null);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          typeof (parsed as { error?: unknown }).error === "string"
        ) {
          detail = (parsed as { error: string }).error;
        }
        return { ok: false, error: detail, status: res.status };
      }
      const payload: unknown = await res.json().catch(() => null);
      return { ok: true, items: parseAnnotationsResponse(payload) };
    } catch (e: unknown) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : "нет связи с сервером",
        status: 0,
      };
    }
  };

  // Load the shared annotations of this diary. Opening the diary never waits
  // for this request: the local cache is already on screen; if the server is
  // unreachable (offline own diary) the cached notes stay usable.
  useEffect(() => {
    let alive = true;
    const cached = loadCachedAnnotations(storage, nick);
    annotationsRef.current = cached;
    setAnnotations(cached);
    setAnnotOpen(false);
    setAnnotTool("none");
    setAnnotError("");
    const url = `${apiUrl()}/api/diary/${encodeURIComponent(nick)}/annotations`;
    const sync = async (): Promise<void> => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!alive || !res.ok) return;
        const serverItems = parseAnnotationsResponse(await res.json());
        if (!alive) return;
        const pendingNow = annotationsRef.current.filter((item) => item.pending);
        commitAnnotations(mergeAnnotations(serverItems, pendingNow));
        // Retry unsent positions first (the server must know the item before
        // moving it), then additions made while offline, oldest first. A
        // rejected item stays visible with its local marker.
        const pendingMoves = pendingNow.filter(
          (item) => item.pendingAction === "move" && serverItems.some((s) => s.id === item.id),
        );
        for (const item of pendingMoves) {
          if (!alive) return;
          const result = await postAnnotation({
            action: "move",
            id: item.id,
            price: item.price,
            ...(item.kind === "note" && item.time_ms !== undefined
              ? { time_ms: item.time_ms }
              : {}),
          });
          if (!alive) return;
          if (result.ok) {
            const rest = annotationsRef.current.filter(
              (entry) => entry.pending && entry.id !== item.id,
            );
            commitAnnotations(mergeAnnotations(result.items, rest));
          } else if (result.status >= 400 && result.status < 500) {
            const rest = annotationsRef.current.filter(
              (entry) => entry.id !== item.id,
            );
            commitAnnotations(mergeAnnotations(serverItems, rest));
          }
        }
        const pendingAdds = pendingNow.filter(
          (item) => item.pendingAction !== "move",
        );
        for (const item of pendingAdds) {
          if (!alive) return;
          if (item.kind === "note") {
            const result = await postAnnotation({
              action: "add_note",
              trade_key: item.trade_key,
              text: item.text,
              author: item.author,
              ...(item.price !== undefined ? { price: item.price } : {}),
              ...(item.time_ms !== undefined ? { time_ms: item.time_ms } : {}),
            });
            if (!alive) return;
            if (result.ok) {
              const rest = annotationsRef.current.filter(
                (entry) => entry.pending && entry.id !== item.id,
              );
              commitAnnotations(mergeAnnotations(result.items, rest));
            }
          } else {
            const result = await postAnnotation({
              action: "add_level",
              trade_key: item.trade_key,
              price: item.price,
              label: item.label ?? "",
              author: item.author,
            });
            if (!alive) return;
            if (result.ok) {
              const rest = annotationsRef.current.filter(
                (entry) => entry.pending && entry.id !== item.id,
              );
              commitAnnotations(mergeAnnotations(result.items, rest));
            }
          }
        }
      } catch {
        // Offline: keep the local cache. Own diary stays fully usable.
      }
    };
    void sync();
    return () => {
      alive = false;
    };
    // `commitAnnotations` and `postAnnotation` only touch refs/state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nick, storage]);

  // A diary is a local view: do not keep warming watchlist coins in the
  // background. The terminal restarts the warm-up (debounced, cache-aware) on
  // the way back.
  useEffect(() => {
    setMarketWarmPaused(true);
    return () => setMarketWarmPaused(false);
  }, []);

  const trades: DiaryTrade[] = diary?.trades ?? [];
  const positions: DiaryPosition[] = diary?.positions ?? [];
  // Clock of the replay when open positions are marked. The local diary keeps
  // it in `now_ms`/`mark_time_ms`; a remote diary receives it in snapshots and
  // `diary_patch` frames.
  const nowMs = useMemo(() => {
    if (!diary) return undefined;
    if (typeof diary.now_ms === "number" && Number.isFinite(diary.now_ms) && diary.now_ms > 0) {
      return diary.now_ms;
    }
    let latest = 0;
    for (const p of positions) {
      if (
        typeof p.mark_time_ms === "number" &&
        Number.isFinite(p.mark_time_ms) &&
        p.mark_time_ms > latest
      ) {
        latest = p.mark_time_ms;
      }
    }
    return latest > 0 ? latest : undefined;
  }, [diary, positions]);
  const tradeSymbols = useMemo(() => (diary ? diarySymbols(diary) : []), [diary]);
  const drawnSymbols = useMemo(() => (diary ? drawingSymbols(diary.drawings) : []), [diary]);
  // Include coins that only carry drawings: a trader can mark levels before
  // trading a coin, and without a chip those levels were unreachable.
  const symbols = useMemo(() => {
    const out = [...tradeSymbols];
    for (const s of drawnSymbols) if (!out.includes(s)) out.push(s);
    return out;
  }, [tradeSymbols, drawnSymbols]);
  // Prefer a coin that actually has levels/trades. Opening on a traded coin
  // whose levels live on another coin made the drawings look lost.
  const defaultSymbol = useMemo(
    () => defaultDiarySymbol(
      symbols,
      new Set(drawnSymbols),
      new Set(tradeSymbols),
      diary?.symbol,
    ),
    [symbols, drawnSymbols, tradeSymbols, diary?.symbol],
  );
  const activeSymbol = symbol || defaultSymbol;

  // Levels the trader published for this coin. Legacy records (no symbol tag)
  // belong to the session's active coin, so they are only shown for it.
  const drawings = useMemo<Drawing[]>(
    () => (diary ? parseDiaryDrawings(diary.drawings, activeSymbol, diary.symbol) : []),
    [diary, activeSymbol],
  );

  const visibleTrades = useMemo(
    () => (activeSymbol ? trades.filter((t) => t.symbol === activeSymbol) : trades),
    [trades, activeSymbol],
  );

  const selectedTrade = useMemo(
    () => (selectedRef ? visibleTrades.find((t) => tradeRef(t) === selectedRef) : undefined),
    [selectedRef, visibleTrades],
  );

  const annotationsByTrade = useMemo(() => groupAnnotations(annotations), [annotations]);
  const selectedAnnotations = useMemo(
    () => (selectedTrade ? annotationsForTrade(annotations, selectedTrade) : []),
    [annotations, selectedTrade],
  );
  const annotationLevels = useMemo(
    () => (selectedTrade ? annotationDrawings(annotations, selectedTrade) : []),
    [annotations, selectedTrade],
  );
  // Selected trade's notes/levels join the trader's published levels on the
  // same chart. They are primitives, not new panels, so the layout is intact.
  const shownDrawings = useMemo(
    () => (overview ? drawings : [...drawings, ...annotationLevels]),
    [overview, drawings, annotationLevels],
  );
  // The annotation card belongs to one selected trade: moving the selection
  // (or the coin) closes it instead of silently retargeting the form.
  useEffect(() => {
    setAnnotOpen(false);
    setAnnotTool("none");
    setAnnotError("");
    setNoteDraft("");
    setLevelLabelDraft("");
  }, [selectedRef, activeSymbol]);

  // Escape cancels an armed drawing tool without touching the chart/notes.
  useEffect(() => {
    if (annotTool === "none") return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setAnnotTool("none");
      setAnnotError("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [annotTool]);

  /** Levels close enough to the clicked trade to explain it. */
  const nearbyLevels = useMemo(() => {
    if (!selectedTrade) return [];
    const lo = Math.min(selectedTrade.entry_price, selectedTrade.exit_price);
    const hi = Math.max(selectedTrade.entry_price, selectedTrade.exit_price);
    // At least 0.5% of the price so a tiny trade still shows its level.
    const tolerance = Math.max(hi - lo, Math.abs(selectedTrade.entry_price) * 0.005, 1e-12);
    return levelsNear(shownDrawings, lo, hi, tolerance);
  }, [selectedTrade, shownDrawings]);

  const axisPrices = useMemo(() => {
    if (overview) {
      // Whole coin: every level, except absurd outliers that would flatten the
      // candles. The band is relative to the loaded bars.
      let low = Infinity;
      let high = -Infinity;
      for (const candle of candles) {
        if (candle[3] < low) low = candle[3];
        if (candle[2] > high) high = candle[2];
      }
      const all = drawings.flatMap((drawing) => levelPrices(drawing));
      return candles.length > 0 ? clampToCandleBand(all, low, high) : all;
    }
    return nearbyLevels.map((level) => level.price);
  }, [overview, drawings, nearbyLevels, candles]);

  /**
   * The clicked trade's stop/target, so the red/green position box is fully on
   * screen instead of being clipped at the price axis.
   */
  const boxPrices = useMemo(() => {
    if (!selectedTrade) return [];
    const prices: number[] = [];
    if (Number.isFinite(selectedTrade.stop_price ?? Number.NaN)) {
      prices.push(selectedTrade.stop_price as number);
    }
    if (Number.isFinite(selectedTrade.take_price ?? Number.NaN)) {
      prices.push(selectedTrade.take_price as number);
    }
    return prices;
  }, [selectedTrade]);

  // An open position has no exit box, so include its live mark price in the
  // price scale; a sharp move must not push the mark outside the visible axis.
  const openMarks = useMemo(
    () =>
      positions
        .filter((p) => p.symbol === activeSymbol && Number.isFinite(p.mark_price) && p.mark_price > 0)
        .map((p) => p.mark_price),
    [positions, activeSymbol],
  );

  const chartPrices = useMemo(
    () =>
      overview
        ? [...axisPrices, ...openMarks]
        : [...axisPrices, ...boxPrices, ...openMarks],
    [overview, axisPrices, boxPrices, openMarks],
  );

  const sortedTrades = useMemo(() => {
    const rows = [...visibleTrades];
    const m = sort.dir === "asc" ? 1 : -1;
    if (sort.by === "r") rows.sort((a, b) => m * (a.r - b.r));
    else if (sort.by === "pnl") rows.sort((a, b) => m * (a.pnl - b.pnl));
    else if (sort.by === "duration") {
      rows.sort(
        (a, b) =>
          m * ((a.exit_time_ms - a.entry_time_ms) - (b.exit_time_ms - b.entry_time_ms)),
      );
    } else rows.sort((a, b) => m * (a.entry_time_ms - b.entry_time_ms));
    return rows;
  }, [visibleTrades, sort]);

  // Longest displayed trade: every duration bar is relative to it, so the
  // rectangle length immediately shows which trade ran longer.
  const maxDurationMs = useMemo(
    () =>
      sortedTrades.reduce(
        (max, t) => Math.max(max, Math.max(0, t.exit_time_ms - t.entry_time_ms)),
        0,
      ),
    [sortedTrades],
  );

  // Per-trade post-mortem for the charted symbol: how far price went the
  // trader's way before it hit them, and whether the exit followed their rule.
  // Reuses the same logic as the review panel so both agree. `riskUsdt` keeps
  // the excursion in the same R as the server's PnL/R columns.
  const reviewByRef = useMemo(() => {
    const map = new Map<string, ReviewRow>();
    for (const row of buildReview(visibleTrades, () => candles, {
      riskUsdt: diary?.risk_usdt,
    })) {
      map.set(row.ref, row);
    }
    return map;
  }, [visibleTrades, candles, diary?.risk_usdt]);

  // Diary load + realtime updates are ONE HTTP connection: the SSE response
  // starts with the current snapshot, so a remote diary no longer fetches the
  // same JSON twice. Reconnects retry after a short pause; a 404 (trader went
  // offline, or the API is online-only) stops immediately. The browser's own
  // diary is built locally and never opens the stream.
  useEffect(() => {
    const local = buildLocalDiary(nick);
    if (local) {
      setDiary(local);
      setError("");
      setLoading(false);
      return;
    }
    let alive = true;
    let gotSnapshot = false;
    let controller: AbortController | null = null;
    let retryTimer: number | undefined;
    setLoading(true);
    setError("");

    const applyFrame = (text: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const data = parsed as Record<string, unknown>;
      if (data.nick !== nick) return;
      if (data.type === "diary") {
        if (typeof data.error === "string" && data.error) {
          setError(data.error);
          setLoading(false);
          return;
        }
        gotSnapshot = true;
        setDiary(parsed as DiaryData);
        setError("");
        setLoading(false);
      } else if (data.type === "diary_patch") {
        const patch: Partial<DiaryData> = {};
        if (Array.isArray(data.positions)) {
          patch.positions = data.positions as DiaryData["positions"];
        }
        if (data.stats && typeof data.stats === "object") {
          patch.stats = data.stats as DiaryData["stats"];
        }
        if (typeof data.equity === "number") patch.equity = data.equity;
        if (
          typeof data.now_ms === "number" &&
          Number.isFinite(data.now_ms) &&
          data.now_ms > 0
        ) {
          patch.now_ms = data.now_ms;
        }
        setDiary((prev) => (prev && prev.nick === nick ? { ...prev, ...patch } : prev));
      }
    };

    const connect = async (): Promise<void> => {
      if (!alive) return;
      controller = new AbortController();
      try {
        const res = await fetch(
          `${apiUrl()}/api/trader/${encodeURIComponent(nick)}/stream`,
          {
            signal: controller.signal,
            headers: { Accept: "text/event-stream" },
            cache: "no-store",
          },
        );
        if (!alive) return;
        if (res.status === 404) {
          setError(`Трейдер «${nick}» не в сети — дневник отвечает только для онлайн-сессий.`);
          setLoading(false);
          return;
        }
        if (!res.ok || !res.body) {
          const body: unknown = await res.json().catch(() => null);
          const detail =
            body !== null &&
            typeof body === "object" &&
            typeof (body as { error?: unknown }).error === "string"
              ? (body as { error: string }).error
              : `HTTP ${res.status}`;
          if (alive) {
            setError(`Дневник недоступен: ${detail}`);
            setLoading(false);
          }
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (!alive) return;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const drained = drainSseEvents(buffer);
          buffer = drained.rest;
          for (const frame of drained.events) applyFrame(frame);
        }
      } catch (e: unknown) {
        if (!alive) return;
        if (e instanceof DOMException && e.name === "AbortError") return;
        if (!gotSnapshot) {
          setError(
            e instanceof Error
              ? `Дневник недоступен: ${e.message} (сервер оффлайн?)`
              : "Дневник недоступен",
          );
          setLoading(false);
        }
      }
      if (!alive) return;
      // The server closed the stream or the network dropped: reconnect and
      // receive a fresh full snapshot (which also heals any missed patch).
      retryTimer = window.setTimeout(() => {
        void connect();
      }, gotSnapshot ? 2500 : 1500);
    };

    void connect();
    return () => {
      alive = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [nick]);

  // Quantize the live clock to the chart timeframe before it reaches the
  // candle loader. Using raw `now_ms` would change the request URL every
  // second; the bucket changes only when a new bar can exist.
  const chartNowMs = useMemo(() => {
    if (!diary || nowMs === undefined) return undefined;
    const timeframe = diaryChartTimeframe(diary.timeframe, overview);
    const tfMs = TIMEFRAME_MS[timeframe] ?? 300_000;
    return Math.ceil(nowMs / tfMs) * tfMs;
  }, [diary, nowMs, overview]);

  // Candles around the trades of the active symbol — not the whole replay
  // window. The chart only has to explain what the trader did. The overview
  // button deliberately loads the whole session window instead.
  const windows = useMemo(() => {
    if (!diary) return [];
    if (overview && diary.range) {
      const start = diary.range.start_ms;
      const end = diary.range.end_ms;
      if (Number.isFinite(start) && Number.isFinite(end) && start < end) {
        return [{ start_ms: start, end_ms: end }];
      }
    }
    const timeframe = diaryChartTimeframe(diary.timeframe, overview);
    const tfMs = TIMEFRAME_MS[timeframe] ?? 300_000;
    // ~12 bars of context on each side, at least an hour, at most a week.
    const pad = Math.min(Math.max(3_600_000, tfMs * 12), 7 * 86_400_000);
    return chartWindows(trades, positions, activeSymbol, pad, 8, chartNowMs);
  }, [diary, trades, positions, activeSymbol, overview, chartNowMs]);

  // Stable identity of what the candle loader needs. A realtime diary update
  // replaces `diary`, `trades` and `positions` every second; keying the loader
  // on the bar windows (not on those object identities) keeps the chart from
  // clearing and re-requesting candles on every heartbeat.
  const candlePlan = useMemo(() => {
    if (!diary || !activeSymbol) return null;
    const timeframe = diaryChartTimeframe(diary.timeframe, overview);
    const venue = (diary.exchange ?? "binance") as ExchangeId;
    const sessionVenue = EXCHANGE_IDS.includes(venue) ? venue : "binance";
    // Prefer the venue already learned for this symbol (it may not be the
    // session's venue, e.g. a restored IDOL/USDT trade on BingX).
    const target = rememberedVenue(activeSymbol) ?? sessionVenue;
    // No trades on this symbol: one small window at the reveal point instead
    // of the session's whole history.
    const anchor =
      diary.range?.reveal_start_ms ??
      diary.range?.start_ms ??
      fallbackAnchorRef.current;
    const plan =
      windows.length > 0
        ? windows
        : [{ start_ms: anchor - 6 * 3_600_000, end_ms: anchor + 6 * 3_600_000 }];
    const key = [
      activeSymbol,
      timeframe,
      target,
      plan.map((window) => `${window.start_ms}:${window.end_ms}`).join(","),
    ].join("|");
    return { symbol: activeSymbol, timeframe, target, plan, key };
  }, [
    diary?.timeframe,
    diary?.exchange,
    diary?.range?.start_ms,
    diary?.range?.reveal_start_ms,
    diary?.range?.end_ms,
    activeSymbol,
    windows,
    overview,
  ]);

  // The server may serve a window shorter than asked (its cache holds a recent
  // tail). Markers outside it cannot be drawn — say which ones, rather than
  // leaving the trader looking at a chart that looks like they never traded.
  const offscreen = useMemo(
    () => markersOutsideCandles(trades, positions, activeSymbol, candles, nowMs),
    [trades, positions, activeSymbol, candles, nowMs],
  );
  const offscreenNote = offscreen
    ? `Часть входов и выходов (${offscreen.outside} из ${offscreen.total}) лежит вне загруженных свечей — ` +
      `график покрывает ${fmtChartTime(offscreen.from)} … ${fmtChartTime(offscreen.to)}`
    : "";
  // Candles are loaded from the browser cache first; the server's shared
  // kline cache is preferred so each page is fetched from the venue once for
  // all diary viewers. Keyed on `candlePlan.key`: realtime diary updates with
  // the same windows touch no network at all.
  const loadedSymbolRef = useRef("");
  useEffect(() => {
    const plan = candlePlan;
    if (!plan) return;
    let alive = true;
    setCandleError("");
    if (loadedSymbolRef.current !== plan.symbol) {
      loadedSymbolRef.current = plan.symbol;
      setCandles([]);
    }
    setChartLoading(true);
    const load = async (): Promise<CandleRow[]> => {
      const collectBase = async (venue: ExchangeId): Promise<CandleRow[]> => {
        const groups = await Promise.allSettled(
          plan.plan.map((w) =>
            loadBaseBars(venue, plan.symbol, w.start_ms, w.end_ms, {
              preferProxy: true,
            }),
          ),
        );
        const byTime = new Map<number, CandleRow>();
        for (const group of groups) {
          if (group.status !== "fulfilled") continue;
          for (const row of group.value) byTime.set(row[0], row);
        }
        return [...byTime.values()].sort((a, b) => a[0] - b[0]);
      };
      // The session's venue is only where the picker pointed. A restored
      // history can hold trades of another symbol that lives elsewhere (e.g.
      // IDOL/USDT only exists on BingX). When the session venue has no bars
      // for this symbol, find the venue that lists it and load from there.
      let base = await collectBase(plan.target);
      if (base.length === 0) {
        const resolved = await resolveExchange(plan.symbol, plan.target);
        if (resolved && resolved !== plan.target) {
          rememberVenue(plan.symbol, resolved);
          base = await collectBase(resolved);
        }
      }
      if (base.length === 0) {
        throw new Error(`нет свечей ${plan.symbol} за этот период`);
      }
      return aggregateCandles(base, plan.timeframe);
    };
    void load()
      .then((rows) => {
        if (!alive) return;
        if (rows.length === 0) setCandleError(`нет свечей ${plan.symbol} за этот период`);
        else setCandles(rows);
      })
      .catch((e: unknown) => {
        if (alive) setCandleError(e instanceof Error ? e.message : "нет свечей");
      })
      .finally(() => {
        if (alive) setChartLoading(false);
      });
    return () => {
      alive = false;
    };
    // `candlePlan.key` pins every input the loader reads from `plan`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candlePlan?.key]);

  /** Arm a chart tool; the next click places the note/level at that point. */
  const armAnnotationTool = (tool: "note" | "level"): void => {
    if (annotBusy) return;
    setAnnotError("");
    setAnnotTool(tool);
    setAnnotOpen(false);
  };

  const addNote = async (point: { time_ms: number; price: number }): Promise<void> => {
    const trade = selectedTrade;
    if (!trade || annotBusy) return;
    const text = noteDraft.trim();
    if (text === "") return;
    if (text.length > ANNOTATION_MAX_TEXT) {
      setAnnotError(`Текст длиннее ${ANNOTATION_MAX_TEXT} символов`);
      setAnnotOpen(true);
      return;
    }
    if (!Number.isFinite(point.price) || point.price <= 0 || point.price > 1e15) {
      setAnnotError("Не удалось определить цену точки на графике");
      setAnnotOpen(true);
      return;
    }
    const time_ms =
      Number.isFinite(point.time_ms) && point.time_ms > 0
        ? Math.round(point.time_ms)
        : undefined;
    const author = currentAuthor();
    const temp: DiaryAnnotation = {
      id: nextTempId(),
      kind: "note",
      trade_key: tradeRef(trade),
      text,
      price: point.price,
      ...(time_ms !== undefined ? { time_ms } : {}),
      author,
      created_ms: Date.now(),
      pending: true,
      pendingAction: "add",
    };
    commitAnnotations([...annotationsRef.current, temp]);
    setNoteDraft("");
    setAnnotError("");
    setAnnotBusy(true);
    const result = await postAnnotation({
      action: "add_note",
      trade_key: temp.trade_key,
      text,
      author,
      price: point.price,
      ...(time_ms !== undefined ? { time_ms } : {}),
    });
    if (result.ok) {
      const rest = annotationsRef.current.filter(
        (item) => item.pending && item.id !== temp.id,
      );
      commitAnnotations(mergeAnnotations(result.items, rest));
    } else if (result.status >= 400 && result.status < 500) {
      commitAnnotations(annotationsRef.current.filter((item) => item.id !== temp.id));
      setAnnotError(result.error);
      setAnnotOpen(true);
    } else {
      setAnnotError("Сервер недоступен — текст сохранён локально");
      setAnnotOpen(true);
    }
    setAnnotBusy(false);
  };

  const addLevel = async (point: { time_ms: number; price: number }): Promise<void> => {
    const trade = selectedTrade;
    if (!trade || annotBusy) return;
    const label = levelLabelDraft.trim();
    if (label.length > ANNOTATION_MAX_LABEL) {
      setAnnotError(`Подпись длиннее ${ANNOTATION_MAX_LABEL} символов`);
      setAnnotOpen(true);
      return;
    }
    if (!Number.isFinite(point.price) || point.price <= 0 || point.price > 1e15) {
      setAnnotError("Не удалось определить цену точки на графике");
      setAnnotOpen(true);
      return;
    }
    const price = point.price;
    const author = currentAuthor();
    const temp: DiaryAnnotation = {
      id: nextTempId(),
      kind: "level",
      trade_key: tradeRef(trade),
      price,
      label,
      author,
      created_ms: Date.now(),
      pending: true,
      pendingAction: "add",
    };
    commitAnnotations([...annotationsRef.current, temp]);
    setLevelLabelDraft("");
    setAnnotError("");
    setAnnotBusy(true);
    const result = await postAnnotation({
      action: "add_level",
      trade_key: temp.trade_key,
      price,
      label,
      author,
    });
    if (result.ok) {
      const rest = annotationsRef.current.filter(
        (item) => item.pending && item.id !== temp.id,
      );
      commitAnnotations(mergeAnnotations(result.items, rest));
    } else if (result.status >= 400 && result.status < 500) {
      commitAnnotations(annotationsRef.current.filter((item) => item.id !== temp.id));
      setAnnotError(result.error);
      setAnnotOpen(true);
    } else {
      setAnnotError("Сервер недоступен — уровень сохранён локально");
      setAnnotOpen(true);
    }
    setAnnotBusy(false);
  };

  /** A chart click while a tool is armed: create the annotation at that spot. */
  const placeAnnotation = (point: { time_ms: number; price: number }): void => {
    const tool = annotTool;
    setAnnotTool("none");
    if (tool === "note") void addNote(point);
    else if (tool === "level") void addLevel(point);
  };

  /**
   * Chart drag finished. Update the local copy immediately (so an offline own
   * diary keeps the new position), then push the move to the shared journal.
   */
  const moveAnnotation = (
    drawingId: string,
    position: { price: number; time_ms?: number },
  ): void => {
    const ref = annotationFromDrawingId(drawingId);
    if (!ref) return;
    if (!Number.isFinite(position.price) || position.price <= 0 || position.price > 1e15) {
      return;
    }
    const time_ms =
      ref.kind === "note" &&
      position.time_ms !== undefined &&
      Number.isFinite(position.time_ms) &&
      position.time_ms > 0
        ? Math.round(position.time_ms)
        : undefined;
    const seq = (moveSeqRef.current.get(ref.id) ?? 0) + 1;
    moveSeqRef.current.set(ref.id, seq);
    commitAnnotations(
      moveAnnotationLocally(annotationsRef.current, ref.id, {
        price: position.price,
        ...(time_ms !== undefined ? { time_ms } : {}),
      }),
    );
    const moved = annotationsRef.current.find((item) => item.id === ref.id);
    // Still an unsent new annotation: the add request will carry this position.
    if (moved?.pending && moved.pendingAction === "add") return;
    setAnnotError("");
    void (async () => {
      const result = await postAnnotation({
        action: "move",
        id: ref.id,
        price: position.price,
        ...(time_ms !== undefined ? { time_ms } : {}),
      });
      if (moveSeqRef.current.get(ref.id) !== seq) return; // a newer drag won
      if (result.ok) {
        const rest = annotationsRef.current.filter(
          (entry) => entry.pending && entry.id !== ref.id,
        );
        commitAnnotations(mergeAnnotations(result.items, rest));
      } else if (result.status >= 400 && result.status < 500) {
        const rest = annotationsRef.current.map((entry) =>
          entry.id === ref.id
            ? { ...entry, pending: undefined, pendingAction: undefined }
            : entry,
        );
        commitAnnotations(rest);
        setAnnotError(result.error);
        setAnnotOpen(true);
      } else {
        setAnnotError("Сервер недоступен — положение сохранено локально");
        setAnnotOpen(true);
      }
    })();
  };

  const removeAnnotation = async (item: DiaryAnnotation): Promise<void> => {
    if (annotBusy) return;
    setAnnotError("");
    moveSeqRef.current.set(item.id, (moveSeqRef.current.get(item.id) ?? 0) + 1);
    if (item.pending) {
      commitAnnotations(annotationsRef.current.filter((entry) => entry.id !== item.id));
      return;
    }
    setAnnotBusy(true);
    const result = await postAnnotation({ action: "delete", id: item.id });
    if (result.ok) {
      const rest = annotationsRef.current.filter((entry) => entry.pending);
      commitAnnotations(mergeAnnotations(result.items, rest));
    } else {
      setAnnotError(result.error);
    }
    setAnnotBusy(false);
  };

  if (loading) {
    return (
      <div className="diary-page">
        <div className="diary-note">Загрузка дневника «{nick}»…</div>
      </div>
    );
  }
  if (error || !diary) {
    return (
      <div className="diary-page">
        <a className="diary-back" href="/" onClick={backToTerminal}>
          ← к терминалу
        </a>
        <div className="diary-note err">{error || "Трейдер не найден"}</div>
      </div>
    );
  }

  const stats = safeStats(diary);
  const r = overallR(diary);
  const time = timeStats(diary.trades ?? []);

  return (
    <div className="diary-page">
      <div className="diary-head">
        <a className="diary-back" href="/" onClick={backToTerminal}>
          ← к терминалу
        </a>
        <span className="diary-nick">{diary.nick}</span>
        {diary.in_challenge && <span className="chip">в челлендже</span>}
        <span className="lbl">риск {diary.risk_usdt ?? "—"} USDT</span>
        <span className="lbl">капитал {diary.capital_usdt ?? "—"}</span>
        <span className="lbl">equity {fmtPrice(diary.equity ?? Number.NaN)}</span>
      </div>

      <div className="diary-stats">
        <Stat label="Сделок" value={String(stats.total_trades)} />
        <Stat label="Винрейт" value={`${(stats.win_rate * 100).toFixed(0)}%`} />
        <Stat label="PnL" value={fmtPnl(stats.total_pnl)} tone={stats.total_pnl} />
        <Stat label="R" value={(r > 0 ? "+" : "") + r.toFixed(2)} tone={r} />
        <Stat label="Ср. win" value={fmtPnl(stats.avg_win)} tone={stats.avg_win} />
        <Stat label="Ср. loss" value={fmtPnl(stats.avg_loss)} tone={stats.avg_loss} />
        <Stat label="Лучшая" value={fmtPnl(stats.best)} tone={stats.best} />
        <Stat label="Худшая" value={fmtPnl(stats.worst)} tone={stats.worst} />
        <Stat label="Ср. R" value={(stats.avg_r > 0 ? "+" : "") + stats.avg_r.toFixed(2)} tone={stats.avg_r} />
        <Stat
          label="Ср. время"
          title="Среднее время сделки от входа до выхода"
          value={time.count > 0 ? fmtSpan(time.avg_ms) : "—"}
        />
        <Stat
          label="Макс. время"
          title="Самая долгая сделка"
          value={time.count > 0 ? fmtSpan(time.max_ms) : "—"}
        />
        <Stat
          label="Мин. время"
          title="Самая короткая сделка"
          value={time.count > 0 ? fmtSpan(time.min_ms) : "—"}
        />
        <Stat
          label="Всего"
          title="Суммарное время, проведённое в закрытых сделках"
          value={time.count > 0 ? fmtSpan(time.total_ms) : "—"}
        />
      </div>

      <div className="diary-main">
        <div className="diary-chart-col">
          <div className="diary-toolbar">
            <button
              type="button"
              className={"chip" + (overview ? " more" : "")}
              title={overview
                ? "Вернуться к просмотру выбранной сделки"
                : "Показать всю монету: все свечи, сделки и уровни"}
              onClick={() => {
                setOverview((value) => !value);
                setSelectedRef("");
              }}
            >
              {overview ? "К сделкам" : "Общая картина"}
            </button>
            {symbols.length > 1 && (
              <div className="diary-symbols">
                {symbols.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={"chip" + (s === activeSymbol ? " more" : "")}
                    onClick={() => {
                      setSymbol(s);
                      setSelectedRef("");
                      setOverview(false);
                    }}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            {drawings.length > 0 && (
              <span className="lbl">уровней: {drawings.length}</span>
            )}
          </div>

          <DiaryChart
            trades={trades}
            positions={positions}
            symbol={activeSymbol}
            nowMs={nowMs}
            candles={candles}
            drawings={shownDrawings}
            nearPrices={chartPrices}
            overview={overview}
            note={
              chartLoading
                ? `Загрузка свечей ${activeSymbol}…`
                : candleError || offscreenNote
            }
            selectedRef={selectedRef}
            annotationTool={annotTool}
            toolHint={
              annotTool === "note"
                ? "Кликните по графику — текст появится здесь, потом его можно перетащить"
                : annotTool === "level"
                  ? "Кликните по графику — уровень появится здесь, потом тяните его вверх/вниз"
                  : ""
            }
            onPlaceAnnotation={placeAnnotation}
            onMoveAnnotation={moveAnnotation}
            overlay={
              selectedTrade ? (
                <div className="diary-annot">
                  <button
                    type="button"
                    className="diary-annot-btn"
                    aria-expanded={annotOpen}
                    title="Заметка или уровень к выбранной сделке"
                    onClick={() => {
                      setAnnotTool("none");
                      setAnnotOpen((value) => !value);
                      setAnnotError("");
                    }}
                  >
                    ✎ {selectedAnnotations.length > 0 ? selectedAnnotations.length : "Заметка"}
                  </button>
                  {annotOpen && (
                    <div className="diary-annot-pop">
                      <div className="diary-annot-head">
                        <strong>
                          {selectedTrade.symbol} · {fmtPrice(selectedTrade.entry_price)} →{" "}
                          {fmtPrice(selectedTrade.exit_price)}
                        </strong>
                        <button
                          type="button"
                          className="diary-annot-x"
                          aria-label="Закрыть заметки"
                          onClick={() => setAnnotOpen(false)}
                        >
                          ×
                        </button>
                      </div>
                      <div className="diary-annot-list">
                        {selectedAnnotations.length === 0 ? (
                          <span className="diary-annot-empty">Пока пусто</span>
                        ) : (
                          selectedAnnotations.map((item) => (
                            <div className="diary-annot-item" key={item.id}>
                              <span className={"diary-annot-tag " + item.kind}>
                                {item.kind === "note" ? "Текст" : "Уровень"}
                              </span>
                              <span className="diary-annot-body">
                                {item.kind === "note" ? (
                                  item.text
                                ) : (
                                  <>
                                    <b>{fmtPrice(item.price ?? Number.NaN)}</b>
                                    {item.label ? ` · ${item.label}` : ""}
                                  </>
                                )}
                                <span className="diary-annot-meta">
                                  {item.author}
                                  {item.pending ? " · не отправлено" : ""}
                                </span>
                              </span>
                              <button
                                type="button"
                                className="diary-annot-del"
                                title="Удалить"
                                aria-label="Удалить"
                                disabled={annotBusy}
                                onClick={() => void removeAnnotation(item)}
                              >
                                ×
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                      <form
                        className="diary-annot-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          armAnnotationTool("note");
                        }}
                      >
                        <textarea
                          className="diary-annot-text"
                          rows={2}
                          maxLength={ANNOTATION_MAX_TEXT}
                          placeholder="Текст заметки…"
                          value={noteDraft}
                          onChange={(event) => setNoteDraft(event.target.value)}
                        />
                        <button
                          type="submit"
                          className="btn btn-sm b-acc"
                          title="Закрыть карточку и кликнуть по графику в нужном месте"
                          disabled={annotBusy || noteDraft.trim() === ""}
                        >
                          Поставить текст на графике
                        </button>
                      </form>
                      <form
                        className="diary-annot-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          armAnnotationTool("level");
                        }}
                      >
                        <div className="diary-annot-row">
                          <input
                            type="text"
                            maxLength={ANNOTATION_MAX_LABEL}
                            placeholder="подпись уровня (необязательно)"
                            value={levelLabelDraft}
                            onChange={(event) => setLevelLabelDraft(event.target.value)}
                          />
                        </div>
                        <button
                          type="submit"
                          className="btn btn-sm b-dim"
                          title="Закрыть карточку и кликнуть по графику — потом тяните линию вверх/вниз"
                          disabled={annotBusy}
                        >
                          Нарисовать уровень
                        </button>
                      </form>
                      {annotError && <div className="diary-annot-err">{annotError}</div>}
                    </div>
                  )}
                </div>
              ) : null
            }
          />

        </div>

        <aside className="diary-side">
          {positions.length > 0 && (
          <table className="grid-table diary-table">
            <thead>
              <tr>
                <th>Открытая позиция</th>
                <th>Сторона</th>
                <th className="num" title="Размер позиции в деньгах: количество × цена марка">
                  Сумма
                </th>
                <th className="num">Вход</th>
                <th className="num">Марк</th>
                <th className="num">Unrealized</th>
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => (
                <tr key={p.symbol + p.entry_time_ms}>
                  <td>{p.symbol}</td>
                  <td className={p.side === "long" ? "pos" : "neg"}>
                    {p.side === "long" ? "LONG" : "SHORT"}
                  </td>
                  <td
                    className="num"
                    title={`${fmtPrice(p.qty)} ${p.symbol.split("/")[0]} по марку`}
                  >
                    {fmtMoney(p.qty * p.mark_price)}
                  </td>
                  <td className="num">{fmtPrice(p.entry_price)}</td>
                  <td className="num">{fmtPrice(p.mark_price)}</td>
                  <td className={"num" + (p.unrealized > 0 ? " pos" : p.unrealized < 0 ? " neg" : "")}>
                    {fmtPnl(p.unrealized)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {sortedTrades.length === 0 ? (
          <div className="diary-note">Закрытых сделок пока нет.</div>
        ) : (
          <div className="diary-table-scroll">
            <table className="grid-table diary-table">
              <thead>
                <tr>
                  <th
                    className="sortable"
                    title="Сколько времени сделка была открыта (от входа до выхода)"
                    onClick={() => setSort(toggleSort(sort, "duration"))}
                  >
                    В сделке {sortLabel(sort, "duration")}
                  </th>
                  <th>Сторона</th>
                  <th
                    className="num"
                    title="Размер сделки в деньгах: количество × цена входа"
                  >
                    Сумма
                  </th>
                  <th
                    className="num sortable"
                    onClick={() => setSort(toggleSort(sort, "r"))}
                  >
                    R {sortLabel(sort, "r")}
                  </th>
                  <th
                    className="num"
                    title="Максимальный ход цены в вашу пользу, пока сделка была открыта, в R от вашего риска"
                  >
                    Было в +
                  </th>
                  <th
                    className="num"
                    title="Максимальный ход цены против вас до выхода, в R от вашего риска"
                  >
                    Было в −
                  </th>
                  <th title="Как закрылась сделка: по своему стопу, по TP или вручную">Итог</th>
                </tr>
              </thead>
              <tbody>
                {sortedTrades.map((t) => {
                  const ref = tradeRef(t);
                  const sel = ref === selectedRef;
                  const noteCount = annotationsByTrade.get(ref)?.length ?? 0;
                  // Only the charted symbol has bars loaded, so other symbols show
                  // "—" rather than a made-up excursion.
                  const review = reviewByRef.get(ref);
                  const notional = t.qty * t.entry_price;
                  const duration = Math.max(0, t.exit_time_ms - t.entry_time_ms);
                  // Square-root scale: the diary often mixes 10-minute trades
                  // with multi-hour ones. A linear bar would collapse every short
                  // trade to one pixel, hiding which of them ran longer; the
                  // square root keeps the order and still makes the longest fill
                  // the track.
                  const durationPct =
                    maxDurationMs > 0
                      ? Math.max(Math.sqrt(duration / maxDurationMs) * 100, 4)
                      : 0;
                  return (
                    <tr
                      key={ref}
                      title={`${t.symbol} · PnL ${fmtPnl(t.pnl)} · вход ${fmtPrice(t.entry_price)} → выход ${fmtPrice(t.exit_price)}`}
                      className={
                        (sel ? "sel " : "") +
                        (t.pnl > 0 ? "row-pos" : t.pnl < 0 ? "row-neg" : "")
                      }
                      onClick={() => {
                        setOverview(false);
                        setSelectedRef(sel ? "" : ref);
                      }}
                    >
                      <td>
                        <span className="duration-cell">
                          <span>{fmtDuration(t.entry_time_ms, t.exit_time_ms)}</span>
                          <span className="duration-track" aria-hidden="true">
                            <span className="duration-fill" style={{ width: `${durationPct}%` }} />
                          </span>
                        </span>
                      </td>
                      <td className={t.side === "long" ? "pos" : "neg"}>
                        {t.side === "long" ? "LONG" : "SHORT"}
                      </td>
                      <td
                        className="num"
                        title={`${fmtPrice(t.qty)} ${t.symbol.split("/")[0]} по входу`}
                      >
                        {fmtMoney(notional)}
                      </td>
                      <td className={"num" + (t.r > 0 ? " pos" : t.r < 0 ? " neg" : "")}>
                        {(t.r > 0 ? "+" : "") + t.r.toFixed(2)}
                      </td>
                      {/* What the price actually did while the trade was open —
                          in R when the entry had a stop (a defined risk), in
                          percent otherwise; only the charted symbol has bars. */}
                      <td className={"num" + ((review?.mfeR ?? 0) > 1 ? " pos" : "")}>
                        {fmtExcursion(review?.mfeR ?? null, review?.mfePct ?? null, "+")}
                      </td>
                      <td className={"num" + ((review?.maeR ?? 0) > 1 ? " neg" : "")}>
                        {fmtExcursion(review?.maeR ?? null, review?.maePct ?? null, "−")}
                      </td>
                      <td
                        className={
                          "exit-kind " + (review?.kind ?? "manual") +
                          (noteCount > 0 ? " annotated" : "")
                        }
                        title={noteCount > 0 ? `Заметок и уровней: ${noteCount}` : undefined}
                      >
                        {review ? KIND_LABEL[review.kind] : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        </aside>
      </div>
    </div>
  );
}

function toggleSort(sort: SortState, by: SortState["by"]): SortState {
  if (sort.by !== by) return { by, dir: "desc" };
  return { by, dir: sort.dir === "desc" ? "asc" : "desc" };
}
function sortLabel(sort: SortState, by: SortState["by"]): string {
  if (sort.by !== by) return "";
  return sort.dir === "desc" ? "▼" : "▲";
}

function Stat({ label, value, tone, title }: { label: string; value: string; tone?: number; title?: string }): JSX.Element {
  const cls = tone === undefined || tone === 0 ? "" : tone > 0 ? " pos" : " neg";
  return (
    <div className="diary-stat" title={title}>
      <span className="lbl">{label}</span>
      <strong className={cls.trim()}>{value}</strong>
    </div>
  );
}

/**
 * Bars + entry/exit arrows + the trader's levels, plus the terminal's
 * red/green position box for the selected trade. Own chart instance, no
 * crosshair sync — a self-contained read-only view. The drawing primitives are the SAME ones the terminal uses, so a ray
 * or a zone looks exactly as the trader drew it.
 */
function DiaryChart({
  trades,
  positions,
  symbol,
  nowMs,
  candles,
  drawings,
  nearPrices,
  overview,
  note,
  selectedRef,
  annotationTool,
  toolHint,
  onPlaceAnnotation,
  onMoveAnnotation,
  overlay,
}: {
  trades: DiaryTrade[];
  positions: DiaryPosition[];
  symbol: string;
  /** Replay clock for the open-position mark marker/window. */
  nowMs?: number;
  candles: CandleRow[];
  drawings: Drawing[];
  /** Level prices the clicked trade needs on screen (empty = none). */
  nearPrices: number[];
  overview: boolean;
  note: string;
  selectedRef: string;
  annotationTool: "none" | "note" | "level";
  toolHint: string;
  onPlaceAnnotation: (point: { time_ms: number; price: number }) => void;
  onMoveAnnotation: (
    drawingId: string,
    position: { price: number; time_ms?: number },
  ) => void;
  /** Annotation card of the selected trade (absolute, never layout-affecting). */
  overlay?: ReactNode;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Bar"> | null>(null);
  const engineRef = useRef<DrawingEngine | null>(null);
  const candleTimesRef = useRef<number[]>([]);
  const nearPricesRef = useRef<number[]>([]);
  const nearPricesKeyRef = useRef("");
  const lastFitKeyRef = useRef("");
  /** Markers are a plugin in v5: created once, fed on every diary change. */
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const drawingsRef = useRef<Drawing[]>(drawings);
  drawingsRef.current = drawings;
  const toolRef = useRef(annotationTool);
  toolRef.current = annotationTool;
  const placeRef = useRef(onPlaceAnnotation);
  placeRef.current = onPlaceAnnotation;
  const moveRef = useRef(onMoveAnnotation);
  moveRef.current = onMoveAnnotation;
  const downRef = useRef<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{
    id: string;
    orig: Drawing;
    offT: number;
    offP: number;
    moved: boolean;
    preview: Drawing;
  } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight,
      layout: {
        background: { type: ColorType.Solid, color: "#0b0e13" },
        textColor: "#c9d1d9",
        fontSize: 11,
      },
      grid: { vertLines: { color: "#1b2330" }, horzLines: { color: "#1b2330" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#222c3b" },
      timeScale: { borderColor: "#222c3b", timeVisible: true, secondsVisible: false },
    });
    const series = chart.addSeries(BarSeries, {
      upColor: "#3d9a50",
      downColor: "#d46666",
      thinBars: false,
      // Keep the clicked trade's nearby levels on screen without letting a
      // far-away level squash the candles (see drawingPadding).
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base();
        const extra = nearPricesRef.current;
        if (!info || !info.priceRange || extra.length === 0) return info;
        const minValue = Math.min(info.priceRange.minValue, ...extra);
        const maxValue = Math.max(info.priceRange.maxValue, ...extra);
        const padding = drawingPadding(minValue, maxValue);
        return {
          priceRange: { minValue: minValue - padding, maxValue: maxValue + padding },
          margins: info.margins,
        };
      },
    });
    series.applyOptions({ priceFormat: { type: "price", ...priceAxisFormat(1) } });
    chartRef.current = chart;
    seriesRef.current = series;
    markersPluginRef.current = createSeriesMarkers(series, []);
    engineRef.current = new DrawingEngine({
      chart,
      series,
      times: () => candleTimesRef.current,
      positionSizeUsdt: 0,
      symbol,
      trackHover: true,
    });
    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      engineRef.current?.destroy();
      engineRef.current = null;
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      markersPluginRef.current = null;
      candleTimesRef.current = [];
    };
  }, []);

  // While a tool is armed, placement wins over selecting/dragging drawings.
  useEffect(() => {
    engineRef.current?.setArmed(annotationTool !== "none");
    if (annotationTool === "none") downRef.current = null;
  }, [annotationTool]);

  // Keep the selected trade's levels and the open position's mark in the
  // autoscale band without re-feeding the bars (which would reset pan/zoom on
  // every note drag).
  useEffect(() => {
    nearPricesRef.current = nearPrices;
    const key = nearPrices.join(",");
    if (key === nearPricesKeyRef.current) return;
    nearPricesKeyRef.current = key;
    chartRef.current?.priceScale("right").applyOptions({ autoScale: true });
  }, [nearPrices]);

  // Bars only. Live diary patches arrive every second while a position is
  // open; re-feeding `setData` on each one would reset the visible time range
  // and throw away the trader's pan/zoom. Markers/executions update in the
  // separate effect below.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const times = candles.map((c) => c[0]);
    candleTimesRef.current = times;
    series.setData(
      candles.map((c) => ({
        time: Math.floor(c[0] / 1000) as UTCTimestamp,
        open: c[1],
        high: c[2],
        low: c[3],
        close: c[4],
      })),
    );
    engineRef.current?.setContext({ positionSizeUsdt: 0, symbol });
    // Tick size follows the price magnitude, so a 0.09 pair is not rounded to
    // whole cents on the review chart either.
    const lastCandle = candles[candles.length - 1];
    if (lastCandle) {
      series.applyOptions({ priceFormat: { type: "price", ...priceAxisFormat(lastCandle[4]) } });
    }
  }, [candles, symbol]);

  // Markers + the selected trade's box follow every diary update, but the
  // bars are not re-fed here. Fitting happens only when the view target
  // changes (coin, selection, overview, first bars, open-position identity),
  // not on each live mark tick.
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    const times = candleTimesRef.current;
    const selected = selectedRef
      ? trades.find((t) => tradeRef(t) === selectedRef)
      : undefined;

    // Selected trade → the terminal's red/green position box (entry→exit with
    // the risk/reward legs). Only the selected one: one box per trade would
    // cover the whole-coin view and hide the candles.
    engineRef.current?.setExecution(
      !overview && selected && times.length > 0 ? executionForTrade(selected) : null,
    );

    const markers: SeriesMarker<Time>[] = [];
    for (const m of diaryMarkers(trades, positions, symbol, nowMs)) {
      if (times.length === 0) break;
      if (m.kind === "mark") {
        // The live mark can sit on the current, not-yet-closed bar; snap it
        // onto the nearest loaded candle instead of dropping it.
        if (m.time_ms < times[0]) continue;
      } else if (m.time_ms < times[0] || m.time_ms > times[times.length - 1]) {
        continue;
      }
      const isSel = selectedRef === m.ref;
      const color = selectedRef && !isSel
        ? "#6d7686"
        : m.kind === "entry"
          ? m.side === "long" ? "#3d9a50" : "#d46666"
          : "#e0af68";
      markers.push({
        time: Math.floor(snap(times, m.time_ms) / 1000) as UTCTimestamp,
        position:
          m.kind === "entry"
            ? m.side === "long" ? "belowBar" : "aboveBar"
            : m.kind === "mark"
              ? m.side === "long" ? "aboveBar" : "belowBar"
              : m.side === "long" ? "aboveBar" : "belowBar",
        color,
        shape:
          m.kind === "mark"
            ? "circle"
            : (m.kind === "entry") === (m.side === "long")
              ? "arrowUp"
              : "arrowDown",
        // Unselected markers stay short so a busy chart is still readable; the
        // selected one spells out what happened.
        text: isSel || !selectedRef ? m.text : "",
      });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    try {
      markersPluginRef.current?.setMarkers(markers);
    } catch {
      /* timestamp outside the loaded series: skip silently */
    }

    if (times.length === 0) {
      // New symbol/timeframe clears candles first: forget the old fit so the
      // incoming bars fit to their own range.
      lastFitKeyRef.current = "";
      return;
    }
    const openKey = positions
      .filter((p) => p.symbol === symbol)
      .map((p) => `${p.side}:${p.entry_time_ms}`)
      .join(",");
    const fitKey = [
      symbol,
      overview ? "overview" : "trades",
      selectedRef,
      openKey,
      trades.length,
      "bars",
    ].join("|");
    if (fitKey === lastFitKeyRef.current) return;
    lastFitKeyRef.current = fitKey;

    const fitTo = (lo: number, hi: number) => {
      const pad = Math.max((hi - lo) * 0.15, 1_800_000);
      try {
        chart.timeScale().setVisibleRange({
          from: Math.floor((lo - pad) / 1000) as UTCTimestamp,
          to: Math.floor((hi + pad) / 1000) as UTCTimestamp,
        });
      } catch {
        chart.timeScale().fitContent();
      }
    };

    if (overview) {
      // Whole coin: every loaded bar and every level.
      chart.timeScale().fitContent();
    } else if (selected) {
      fitTo(selected.entry_time_ms, selected.exit_time_ms);
    } else {
      // Open on the trader's actions, not on the whole replay window. An open
      // position spans entry → live mark, so its chart shows where price went
      // since entry instead of collapsing onto a single bar.
      const marks = diaryMarkers(trades, positions, symbol, nowMs).map((m) => m.time_ms);
      if (marks.length > 0) fitTo(Math.min(...marks), Math.max(...marks));
      else chart.timeScale().fitContent();
    }
  }, [candles, trades, positions, symbol, selectedRef, overview, nowMs]);

  // Drawing primitives (published levels + annotations) follow their own
  // effect: a drag must not re-run the bar/range effect above.
  useEffect(() => {
    engineRef.current?.sync(
      candleTimesRef.current.length > 0 ? drawings : [],
      null,
    );
  }, [drawings, candles]);

  /** Client pixels -> bar time + price, using the chart's own mapping. */
  function pointFromClient(
    clientX: number,
    clientY: number,
  ): { t: number; p: number } | null {
    const host = hostRef.current;
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!host || !chart || !series) return null;
    const rect = host.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (y < 0 || y >= chart.paneSize(0).height) return null;
    const times = candleTimesRef.current;
    if (times.length === 0) return null;
    const scale = chart.timeScale();
    const t = invertTime(x, times, (ms) => {
      const coord = scale.timeToCoordinate(
        Math.floor(ms / 1000) as UTCTimestamp,
      );
      return typeof coord === "number" ? coord : null;
    });
    const p = series.coordinateToPrice(y);
    if (t === null || typeof p !== "number" || !Number.isFinite(p) || p <= 0) {
      return null;
    }
    return { t, p };
  }

  function startAnnotationDrag(
    drawing: Drawing,
    clientX: number,
    clientY: number,
  ): void {
    const chart = chartRef.current;
    const start = pointFromClient(clientX, clientY);
    if (!chart || !start) return;
    if (drawing.kind !== "ray" && drawing.kind !== "note") return;
    chart.applyOptions({ handleScroll: false, handleScale: false });
    engineRef.current?.sync(drawingsRef.current, drawing.id);
    dragRef.current = {
      id: drawing.id,
      orig: drawing,
      offT: drawing.t0 - start.t,
      offP: drawing.price - start.p,
      moved: false,
      preview: drawing,
    };
    const onMove = (event: PointerEvent): void => {
      if (event.buttons === 0) {
        endAnnotationDrag();
        return;
      }
      moveAnnotationDrag(event.clientX, event.clientY);
    };
    const onUp = (): void => endAnnotationDrag();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
    window.addEventListener("blur", onUp);
    dragCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
    };
  }

  function moveAnnotationDrag(clientX: number, clientY: number): void {
    const drag = dragRef.current;
    if (!drag) return;
    const point = pointFromClient(clientX, clientY);
    if (!point) return;
    const orig = drag.orig;
    let preview: Drawing;
    if (orig.kind === "ray") {
      // A level only moves up/down: its anchor bar stays where it was drawn.
      const price = point.p + drag.offP;
      if (!Number.isFinite(price) || price <= 0) return;
      preview = { ...orig, price };
    } else if (orig.kind === "note") {
      // Text floats freely: both the bar and the price follow the cursor.
      const price = point.p + drag.offP;
      if (!Number.isFinite(price) || price <= 0) return;
      preview = {
        ...orig,
        t0: snapTime(candleTimesRef.current, point.t + drag.offT),
        price,
      };
    } else {
      return;
    }
    drag.moved = true;
    drag.preview = preview;
    const next = drawingsRef.current.map((item) =>
      item.id === orig.id ? preview : item,
    );
    engineRef.current?.sync(next, orig.id);
  }

  function endAnnotationDrag(): void {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
    downRef.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (!drag.moved) {
      engineRef.current?.sync(drawingsRef.current, drag.id);
      return;
    }
    const preview = drag.preview;
    if (preview.kind === "ray") {
      moveRef.current(drag.id, { price: preview.price });
    } else if (preview.kind === "note") {
      moveRef.current(drag.id, {
        price: preview.price,
        time_ms: preview.t0,
      });
    }
  }

  return (
    <div
      className={
        "diary-chart-wrap" +
        (overview ? " overview" : "") +
        (annotationTool !== "none" ? " placing" : "")
      }
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        if ((event.target as HTMLElement).closest(".diary-annot")) {
          downRef.current = null;
          return;
        }
        downRef.current = { x: event.clientX, y: event.clientY };
        if (toolRef.current !== "none") return;
        const id = engineRef.current?.hoveredId() ?? null;
        if (!id || !annotationFromDrawingId(id)) return;
        const drawing = drawingsRef.current.find((item) => item.id === id);
        if (!drawing) return;
        event.preventDefault();
        startAnnotationDrag(drawing, event.clientX, event.clientY);
      }}
      onMouseMove={(event) => {
        if (dragRef.current && (event.buttons & 1) === 0) endAnnotationDrag();
      }}
      onMouseUp={(event) => {
        const down = downRef.current;
        downRef.current = null;
        if ((event.target as HTMLElement).closest(".diary-annot")) return;
        if (toolRef.current === "none" || !down) return;
        if (event.button !== 0) return;
        if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) {
          return; // a pan/drag, not a placement click
        }
        const point = pointFromClient(event.clientX, event.clientY);
        if (!point) return;
        placeRef.current({
          time_ms: snapTime(candleTimesRef.current, point.t),
          price: point.p,
        });
      }}
    >
      <div
        className={"diary-chart" + (overview ? " diary-chart-overview" : "")}
        ref={hostRef}
      />
      {candles.length === 0 ? (
        <div className="diary-note">{note || `Нет свечей для ${symbol || "символа"}.`}</div>
      ) : note ? (
        <div className="diary-note warn">{note}</div>
      ) : null}
      {toolHint && <div className="diary-annot-hint">{toolHint}</div>}
      {overlay}
    </div>
  );
}

/** Nearest bar time (markers must land on an existing candle). */
function snap(times: number[], ms: number): number {
  let best = times[0];
  let bd = Math.abs(ms - best);
  for (const t of times) {
    const d = Math.abs(ms - t);
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

import { useEffect, useMemo, useState } from "react";
import { getState, quoteKey, store, useSim } from "../state/store";
import type { CoinEntry, MarketQuote } from "../state/store";
import { subscribeSim, warmMarketData } from "../websocket/connection";
import { evictSeries } from "../market/provider";
import { scanVenues } from "../market/exchanges";
import { loadCatalog, readCatalogCache, searchCatalog } from "../market/catalog";
import type { CatalogEntry } from "../market/catalog";
import { parseSymbolInput } from "../market/symbols";
import { rememberedVenue, rememberVenue } from "../market/venues";
import { clearLocalSymbol } from "../replay/localEngine";
import type { ExchangeId } from "../types/protocol";

/** Outline/filled flag: the "pinned" marker for a watchlist coin. */
function FlagIcon({ filled }: { filled: boolean }): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M3.5 1.5v13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" />
      <path
        d="M3.5 2.5h9.5l-2.2 2.8 2.2 2.8H3.5z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CoinRow(props: {
  coin: CoinEntry;
  active: boolean;
  quote?: MarketQuote;
  onSwitch: (sym: string) => void;
  onFlag: (sym: string) => void;
  onRemove: (sym: string) => void;
}): JSX.Element {
  const { coin, active, quote } = props;
  return (
    <div
      className={
        "coin-row" + (active ? " active" : "") + (coin.flagged ? " flagged" : "")
      }
      onClick={() => props.onSwitch(coin.symbol)}
      title={"показать " + coin.symbol}
    >
      <span
        className={"coin-flag" + (coin.flagged ? " on" : "")}
        role="button"
        title={coin.flagged ? "снять флаг" : "поставить флаг"}
        onClick={(e) => {
          e.stopPropagation();
          props.onFlag(coin.symbol);
        }}
      >
        <FlagIcon filled={coin.flagged} />
      </span>
      <span className="coin-name">{coin.symbol}</span>
      <span
        className="coin-px"
        title={
          active
            ? "цена реплея на графике"
            : quote?.error ?? "цена на момент загрузки"
        }
      >
        {quote && !quote.error && quote.last > 0
          ? <>
              {quote.last.toLocaleString("en-US", { maximumSignificantDigits: 8 })}
              <span className="coin-venue">{quote.exchange?.toUpperCase()}</span>
            </>
          : quote?.error
            ? "нет котировки"
            : "поиск…"}
      </span>
      <span
        className="coin-x"
        role="button"
        title="убрать из списка"
        onClick={(e) => {
          e.stopPropagation();
          props.onRemove(coin.symbol);
        }}
      >
        ×
      </span>
    </div>
  );
}

/**
 * Market card: the right-panel coin list (add / remove / flag) plus the
 * timeframe picker. Clicking a row switches the session's series in Rust.
 */
export function CoinList(): JSX.Element {
  const watchlist = useSim((s) => s.watchlist);
  const symbol = useSim((s) => s.symbol);
  const timeframe = useSim((s) => s.timeframe);
  const exchange = useSim((s) => s.exchange);
  const lastPrice = useSim((s) => s.lastPrice);
  const marketQuotes = useSim((s) => s.marketQuotes);
  const status = useSim((s) => s.status);
  const collapsed = useSim((s) => s.collapsedMarket);
  const [input, setInput] = useState("");
  const [formErr, setFormErr] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [catalog, setCatalog] = useState<CatalogEntry[]>(() => readCatalogCache() ?? []);
  const [catalogRequested, setCatalogRequested] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(0);

  // The catalog is a nicety: an empty/failed load must never block the box,
  // which still resolves a symbol by probing the venues directly. A cached
  // list is shown immediately; the network refresh starts on first focus so a
  // terminal that is only watched never downloads four all-tickers lists.
  useEffect(() => {
    if (!catalogRequested) return;
    let alive = true;
    void loadCatalog()
      .then((entries) => {
        if (alive) setCatalog(entries);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [catalogRequested]);

  const requestCatalog = (): void => {
    setCatalogRequested(true);
  };

  const suggestions = useMemo(
    () => (suggestOpen ? searchCatalog(catalog, input, 8) : []),
    [catalog, input, suggestOpen],
  );

  const switchTo = (sym: string): void => {
    if (sym === symbol) return;
    const coin = getState().watchlist.find((entry) => entry.symbol === sym);
    if (!coin) return;
    // Each row remembers the venue its bars came from: clicking it must read
    // that same cache/file, not whatever the picker happens to say now.
    store.setExchange(coin.exchange);
    subscribeSim(sym, timeframe, coin.exchange);
  };

  const remove = (sym: string): void => {
    const wasActive = sym === symbol;
    const coin = getState().watchlist.find((entry) => entry.symbol === sym);
    // Removing a coin from the list forgets EVERYTHING about it: its cached
    // series (in-memory, OPFS file and manifest entry, so it cannot come
    // back from a stale cache later and doesn't keep holding browser quota —
    // on the venue its data was fetched from), its drawings, results
    // checklist, trades/statistics and quote, plus the engine's and the
    // server mirror's copies of those trades. Re-adding the coin later
    // starts from a clean slate.
    if (coin) void evictSeries(coin.exchange, sym);
    store.purgeSymbolData(sym);
    clearLocalSymbol(sym);
    store.removeCoin(sym);
    // Removing the coin on screen: jump to the first remaining one.
    if (wasActive) {
      const next = getState().watchlist[0];
      if (next) {
        store.setExchange(next.exchange);
        subscribeSim(next.symbol, getState().timeframe, next.exchange);
      }
    }
  };

  /** Which venue to use for a catalog hit: a remembered one first, then the
   *  picker's venue, then whatever the catalog saw. */
  const venueFor = (entry: CatalogEntry): ExchangeId => {
    const remembered = rememberedVenue(entry.symbol);
    if (remembered && entry.venues.includes(remembered)) return remembered;
    if (entry.venues.includes(exchange)) return exchange;
    return entry.venues[0];
  };

  const commit = (norm: string, venue: ExchangeId, last?: number | null): boolean => {
    if (store.addCoin(norm, venue) === null) {
      setFormErr("такая монета уже в списке");
      return false;
    }
    // The catalog / venue probe already returned a price: store it as the
    // coin's one quote instead of asking the venue a second time.
    if (typeof last === "number" && Number.isFinite(last) && last > 0) {
      store.applyMarketLookup([{ symbol: norm, exchange: venue, last }], []);
    }
    rememberVenue(norm, venue);
    setInput("");
    setSuggestOpen(false);
    setFormErr(null);
    // Warm the new coin in the background (5m only; 1h/1d are aggregated
    // locally). The chart on screen keeps playing: switching the engine away
    // and back to "preload" a coin would reset the replay clock for nothing.
    warmMarketData([{ symbol: norm, exchange: venue }]);
    return true;
  };

  const add = async (): Promise<void> => {
    // Accept `PEPE`, `PEPEUSDT`, `PEPE-USDT`, `PEPE/USDT`, `1000PEPE` — a
    // listed coin must not be rejected over its spelling.
    const norm = parseSymbolInput(input);
    if (!norm) {
      setFormErr("не понял символ — например DOGE или DOGE/USDT");
      return;
    }
    if (getState().watchlist.some((entry) => entry.symbol === norm)) {
      setFormErr("такая монета уже в списке");
      return;
    }
    setFormErr(null);
    // A catalog hit was verified by its venue minutes/hours ago: commit it
    // immediately instead of probing four exchanges again.
    const known = catalog.find((entry) => entry.symbol === norm);
    if (known) {
      commit(norm, venueFor(known), known.last);
      return;
    }
    setResolving(true);
    try {
      // Resolve ONLY the new symbol. Existing rows keep their venue and their
      // downloaded files, even when the picker is on a venue that lacks it.
      const scan = await scanVenues(norm, exchange);
      if (!scan.exchange) {
        setFormErr(
          scan.reachable.length === 0
            ? "нет связи ни с одной биржей — проверьте интернет или VPN и повторите"
            : `${norm} нет ни на одной бирже`,
        );
        return;
      }
      commit(norm, scan.exchange, scan.last);
    } finally {
      setResolving(false);
    }
  };

  const pickSuggestion = (entry: CatalogEntry): void => {
    setFormErr(null);
    commit(entry.symbol, venueFor(entry), entry.last);
  };

  const flagged = watchlist.filter((c) => c.flagged);
  const rest = watchlist.filter((c) => !c.flagged);
  const row = (c: CoinEntry): JSX.Element => {
    const active = c.symbol === symbol;
    // The active row follows the replay clock. Every other row keeps the one
    // quote it received when it joined the watchlist, so unselected coins
    // stand still instead of looking like they are replaying too.
    const quote = active && lastPrice > 0
      ? { exchange, last: lastPrice }
      : marketQuotes[quoteKey(c.exchange, c.symbol)];
    return (
      <CoinRow
        key={c.symbol}
        coin={c}
        active={active}
        quote={quote}
        onSwitch={switchTo}
        onFlag={store.toggleFlag}
        onRemove={remove}
      />
    );
  };

  return (
    <div className="card">
      <div
        className="card-head collapsible"
        onClick={() => store.setCollapsedMarket(!collapsed)}
        title={collapsed ? "развернуть" : "свернуть"}
      >
        <h4><span className="chev">{collapsed ? "▸" : "▾"}</span> Рынок</h4>
      </div>
      {!collapsed && (
      <>
      <div className="coin-list">
        {flagged.length > 0 && (
          <>
            <div className="coin-group">флаг · {flagged.length}</div>
            {flagged.map(row)}
          </>
        )}
        {rest.length > 0 && flagged.length > 0 && (
          <div className="coin-group">все · {rest.length}</div>
        )}
        {rest.map(row)}
        {watchlist.length === 0 && (
          <div className="lbl" style={{ padding: "6px 8px" }}>
            список пуст — добавь монету ниже
          </div>
        )}
      </div>
      <div className="coin-add-wrap">
        <div className="coin-add">
          <input
            value={input}
            placeholder="DOGE или DOGE/USDT"
            aria-label="добавить монету"
            onChange={(e) => {
              requestCatalog();
              setInput(e.target.value);
              setFormErr(null);
              setSuggestOpen(true);
              setActiveSuggestion(0);
            }}
            onFocus={() => {
              requestCatalog();
              setSuggestOpen(true);
            }}
            onBlur={() => setSuggestOpen(false)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && suggestions.length > 0) {
                e.preventDefault();
                setActiveSuggestion((index) => Math.min(index + 1, suggestions.length - 1));
                return;
              }
              if (e.key === "ArrowUp" && suggestions.length > 0) {
                e.preventDefault();
                setActiveSuggestion((index) => Math.max(index - 1, 0));
                return;
              }
              if (e.key === "Escape") {
                setSuggestOpen(false);
                return;
              }
              if (e.key !== "Enter") return;
              const pick = suggestions[activeSuggestion];
              if (pick) {
                e.preventDefault();
                pickSuggestion(pick);
              } else {
                void add();
              }
            }}
            disabled={resolving}
          />
          <button
            className="btn b-acc"
            onClick={() => void add()}
            title="добавить монету"
            disabled={resolving}
          >
            {resolving ? "…" : "+"}
          </button>
        </div>
        {suggestions.length > 0 && (
          <div className="coin-suggest" role="listbox">
            {suggestions.map((entry, index) => (
              <button
                key={entry.symbol}
                type="button"
                role="option"
                aria-selected={index === activeSuggestion}
                className={"coin-suggest-row" + (index === activeSuggestion ? " on" : "")}
                // Keep focus in the input: blur would close the list before
                // the click lands.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveSuggestion(index)}
                onClick={() => pickSuggestion(entry)}
              >
                <span className="coin-suggest-name">{entry.symbol}</span>
                <span className="coin-suggest-venues">
                  {entry.venues.map((venue) => venue.toUpperCase()).join(" · ")}
                </span>
                <span className="coin-suggest-px">
                  {entry.last > 0
                    ? entry.last.toLocaleString("en-US", { maximumSignificantDigits: 8 })
                    : "—"}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {resolving && <div className="status">ищу биржу для {input.trim().toUpperCase()}…</div>}
      {formErr && <div className="err">{formErr}</div>}
      <div className="status">
        {symbol} · last{" "}
        {Number.isFinite(lastPrice) ? lastPrice.toLocaleString("en-US") : "—"}
        {" · "}
        {status === "open" ? "● live" : status}
      </div>
      </>
      )}
    </div>
  );
}

import { useState } from "react";
import { getState, normalizeSymbol, quoteKey, store, useSim } from "../state/store";
import type { CoinEntry, MarketQuote } from "../state/store";
import { subscribeSim, warmMarketData } from "../websocket/connection";
import { evictSeries } from "../market/provider";
import { resolveExchange } from "../market/exchanges";
import { clearLocalSymbol } from "../replay/localEngine";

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

  const add = async (): Promise<void> => {
    const norm = normalizeSymbol(input);
    if (!norm) {
      setFormErr("формат: BASE/QUOTE, напр. DOGE/USDT");
      return;
    }
    if (getState().watchlist.some((entry) => entry.symbol === norm)) {
      setFormErr("такая монета уже в списке");
      return;
    }
    setFormErr(null);
    setResolving(true);
    try {
      // Resolve ONLY the new symbol. Existing rows keep their venue and their
      // downloaded files, even when the picker is on a venue that lacks it.
      const target = await resolveExchange(norm, exchange);
      if (!target) {
        setFormErr(`${norm} не найдена ни на одной бирже`);
        return;
      }
      if (store.addCoin(norm, target) === null) {
        setFormErr("такая монета уже в списке");
        return;
      }
      setInput("");
      // Warm the new coin in the background (5m only; 1h/1d are aggregated
      // locally). The chart on screen keeps playing: switching the engine away
      // and back to "preload" a coin would reset the replay clock for nothing.
      warmMarketData([{ symbol: norm, exchange: target }]);
    } finally {
      setResolving(false);
    }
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
      <div className="coin-add">
        <input
          value={input}
          placeholder="DOGE/USDT"
          aria-label="добавить монету"
          onChange={(e) => {
            setInput(e.target.value);
            setFormErr(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void add();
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

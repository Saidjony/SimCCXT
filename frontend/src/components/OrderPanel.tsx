import { useState } from "react";
import { nextRequestId, sendSim } from "../websocket/useSimSocket";
import { store, useSim } from "../state/store";
import type { ClientMessage, OrderLine } from "../types/protocol";
import { calcQty, riskAtStop } from "../chart/overlays";

function num(v: string): number | null {
  const n = Number(v);
  return v.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
}

function fmtOrderPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return Math.abs(v) >= 1 ? v.toFixed(2) : v.toPrecision(6);
}

function fmtOrderQty(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toPrecision(6).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$|\.$/, "");
}

type EntryKind = "market" | "limit" | "stop";

const KIND_LABEL: Record<EntryKind, string> = {
  market: "Рынок",
  limit: "Лимит",
  stop: "Стоп",
};

const ORDER_TYPE_LABEL: Record<string, string> = {
  limit: "Лимит",
  stop: "Стоп",
  stop_limit: "Стоп-лимит",
  take_profit: "Тейк-профит",
  take_profit_limit: "Тейк-профит лимит",
  trailing_stop: "Трейлинг-стоп",
  post_only: "Лимит",
  ioc: "IOC",
  fok: "FOK",
};

/**
 * Deal ticket: capital + fixed risk, one entry form with a type dropdown.
 * Sizing is risk-based: qty = fixedRiskUsdt / |entry - stop|.
 * Without a stop price entry is blocked (no defined risk).
 */
export function OrderPanel(): JSX.Element {
  const symbol = useSim((s) => s.symbol);
  const lastPrice = useSim((s) => s.lastPrice);
  const initialCapitalUsdt = useSim((s) => s.initialCapitalUsdt);
  const fixedRiskUsdt = useSim((s) => s.fixedRiskUsdt);
  const feeRates = useSim((s) => s.feeRates);
  // Stop-loss and market executions both use the venue taker rate.
  const taker = feeRates?.taker ?? 0;
  const inChallenge = useSim((s) => s.inChallenge);
  const base = symbol.split("/")[0] ?? "";
  const positions = useSim((s) => s.account?.positions ?? []);
  const allOpenOrders = useSim((s) => s.account?.open ?? []);
  const openOrders = allOpenOrders.filter(
    (order) => order.symbol === symbol && order.status === "open",
  );
  const openPos = positions.find((p) => p.symbol === symbol && p.qty > 0);
  const openQty = openPos ? openPos.qty : 0;
  const openSide = openPos && openPos.side === "short" ? "SHORT" : openPos ? "LONG" : "";
  const closeMarket = (): void => {
    if (!openPos) return;
    sendSim({ type: "close_position", symbol, quantity: null, request_id: nextRequestId() });
  };
  const cancelOrder = (order: OrderLine): void => {
    sendSim({
      type: "cancel_order",
      order_id: order.id,
      symbol: order.symbol,
      request_id: nextRequestId(),
    });
  };

  const [kind, setKind] = useState<EntryKind>("market");
  const [price, setPrice] = useState("");
  const [stop, setStop] = useState("");
  const [tp, setTp] = useState("");
  const [tif, setTif] = useState("GTC");
  const [postOnly, setPostOnly] = useState(false);
  const error = useSim((s) => s.error);

  const send = (side: "buy" | "sell"): void => {
    const sl = num(stop);
    const reference = kind === "market" ? lastPrice : num(price);
    if (sl === null || reference === null || (side === "buy" ? sl >= reference : sl <= reference)) return;
    let orderType = kind;
    let entry: number | null = null;
    const msg: ClientMessage = {
      type: "place_order", symbol, side, order_type: orderType,
      quantity: 0, time_in_force: tif, post_only: postOnly,
      request_id: nextRequestId(),
    };
    if (kind === "market") {
      entry = lastPrice > 0 ? lastPrice : null;
      // Pin the fill to the price shown in the ticket: no slippage at entry.
      if (entry !== null) msg.price = entry;
    } else if (kind === "limit") {
      const p = num(price);
      if (p === null) return;
      entry = p;
      msg.price = p;
    } else {
      const t = num(price);
      if (t === null) return;
      entry = t;
      orderType = "stop";
      msg.order_type = "stop";
      msg.stop_price = t;
    }
    if (entry === null) return;
    const qty = calcQty(fixedRiskUsdt, entry, sl, taker);
    if (qty === null) return;
    msg.quantity = qty;
    // The engine may execute at a later price than this preview (the replay
    // advanced between render and command). It re-sizes from the actual fill
    // and this budget, so a stop-out stays at -1R instead of -1.5R.
    msg.risk_usdt = fixedRiskUsdt;
    msg.stop_loss_price = sl;
    const tpVal = num(tp);
    if (tpVal !== null) msg.tp_price = tpVal;
    sendSim(msg);
  };

  const entryPreview = (): number | null => {
    if (kind === "market") return lastPrice > 0 ? lastPrice : null;
    return num(price);
  };
  const entry = entryPreview();
  const sl = num(stop);
  const qty = entry !== null && sl !== null ? calcQty(fixedRiskUsdt, entry, sl, taker) : null;
  const ready = qty !== null;
  // What the trade actually costs if the stop is hit, fees included. Equals the
  // risk budget by construction — the panel shows it so the trader can see that
  // "риск $10" really means ~$10, not $15 after the commission.
  const worst = entry !== null && sl !== null && qty !== null
    ? riskAtStop(qty, entry, sl, taker)
    : null;
  const validLongStop = kind === "market"
    ? lastPrice > 0 && sl !== null && sl < lastPrice
    : entry !== null && sl !== null && sl < entry;
  const validShortStop = kind === "market"
    ? lastPrice > 0 && sl !== null && sl > lastPrice
    : entry !== null && sl !== null && sl > entry;
  // Worst case if the stop is hit: the trader's whole budget. With no
  // commission configured (the default) that is just the price distance.
  const preview =
    qty !== null && worst !== null
      ? `≈ ${qty.toPrecision(4)} ${base} · по стопу −$${worst.toFixed(2)}` +
        (taker > 0 ? ` (${(taker * 100).toFixed(2)}% комиссия × 2 уже учтены)` : "")
      : qty !== null
        ? `≈ ${qty.toPrecision(4)} ${base} · риск $${fixedRiskUsdt}`
        : "укажи стоп — без него вход запрещён";

  return (
    <div className="card">
      <h4>Сделка</h4>
      <div className="row">
        <span className="lbl">Капитал</span>
        <input
          value={String(initialCapitalUsdt)}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v) && v > 0) store.setInitialCapitalUsdt(v);
          }}
          style={{ width: 90 }}
          aria-label="капитал, USDT"
          disabled={inChallenge}
        />
        <span className="lbl">Риск</span>
        <input
          value={String(fixedRiskUsdt)}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v) && v > 0) store.setFixedRiskUsdt(v);
          }}
          style={{ width: 70 }}
          aria-label="риск, USDT"
          disabled={inChallenge}
        />
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as EntryKind)}
          style={{ width: 100 }}
          aria-label="тип входа"
        >
          {(Object.keys(KIND_LABEL) as EntryKind[]).map((k) => (
            <option key={k} value={k}>{KIND_LABEL[k]}</option>
          ))}
        </select>
        <select
          value={tif}
          onChange={(e) => setTif(e.target.value)}
          style={{ width: 76 }}
          aria-label="time in force"
        >
          {["GTC", "IOC", "FOK"].map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
          {" post-only"}
        </label>
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        {kind !== "market" && (
          <>
            <span className="lbl">{kind === "limit" ? "Цена" : "Триггер"}</span>
            <input
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder={kind === "limit" ? "цена" : "триггер → рынок"}
              style={{ width: 100 }}
            />
          </>
        )}
        <span className="lbl">Стоп-лосс</span>
        <input
          value={stop}
          onChange={(e) => setStop(e.target.value)}
          placeholder="цена стопа"
          style={{ width: 100 }}
        />
        <span className="lbl">TP</span>
        <input
          value={tp}
          onChange={(e) => setTp(e.target.value)}
          placeholder="цена TP (опц.)"
          style={{ width: 100 }}
        />
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <button className="btn b-green" disabled={!ready || !validLongStop} onClick={() => send("buy")}>BUY</button>
        <button className="btn b-red" disabled={!ready || !validShortStop} onClick={() => send("sell")}>SELL</button>
      </div>
      {openPos && (
        <button
          className="btn b-red close-market-btn"
          title={`Закрыть ${openQty} ${base} по рынку`}
          onClick={closeMarket}
        >
          ✕ закрыть {openSide} {openQty} {base} по рынку
        </button>
      )}
      {openOrders.length > 0 && (
        <div className="open-orders">
          <div className="lbl open-orders-title">Открытые заявки ({openOrders.length})</div>
          {openOrders.map((order) => {
            const price = order.triggerPrice ?? order.price;
            const qty = order.remaining > 0 ? order.remaining : order.amount;
            const kind = ORDER_TYPE_LABEL[order.type] ?? order.type;
            return (
              <div className="open-order" key={order.id}>
                <span className={"open-order-side " + (order.side === "buy" ? "pos" : "neg")}>
                  {order.side === "buy" ? "BUY" : "SELL"}
                </span>
                <span className="open-order-kind">
                  {kind}
                  {order.reduceOnly ? " · reduce-only" : ""}
                </span>
                <span className="open-order-price" title="Цена или триггер заявки">
                  {fmtOrderPrice(price)}
                </span>
                <span className="open-order-qty" title="Остаток объёма заявки">
                  {fmtOrderQty(qty)} {base}
                </span>
                <button
                  type="button"
                  className="btn btn-sm b-dim open-order-cancel"
                  title={`Отменить заявку ${order.id}`}
                  aria-label={`Отменить заявку ${kind} ${order.side} ${fmtOrderPrice(price)}`}
                  onClick={() => cancelOrder(order)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div className="status">{inChallenge ? `${preview} · риск за раунд зафиксирован` : preview}</div>
      {error && <div className="err">{error}</div>}
    </div>
  );
}

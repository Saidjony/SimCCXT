import { Chart } from "./Chart";
import { ChartCriteriaPicker } from "./ChartCriteriaPicker";
import { CHART_TIMEFRAMES } from "./MiniChart";
import { store, useSim } from "../state/store";
import { subscribeSim } from "../websocket/connection";
import { timeframeOr } from "../market/timeframes";

/** One chart owns the whole workspace; the old hour/day mini panes are gone. */
export function ChartWorkspace(): JSX.Element {
  const symbol = useSim((s) => s.symbol);
  const exchange = useSim((s) => s.exchange);
  const timeframe = useSim((s) => s.timeframe);

  const setMainTimeframe = (next: string): void => {
    const value = timeframeOr(next, "5m");
    store.setTimeframe(value);
    subscribeSim(symbol, value, exchange);
  };

  return (
    <div className="chart-workspace">
      <section className="chart-pane chart-pane-top">
        <header className="chart-pane-head">
          <strong>Основной график</strong>
          <span className="chart-pane-symbol">{symbol}</span>
          <select
            className="tf-select"
            aria-label="Таймфрейм графика"
            value={timeframe}
            onChange={(event) => setMainTimeframe(event.target.value)}
          >
            {CHART_TIMEFRAMES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <ChartCriteriaPicker timeframe={timeframe} />
        </header>
        <div className="chart-pane-body chart-pane-main">
          <Chart />
        </div>
      </section>
    </div>
  );
}

import type { IChartApi, ISeriesApi } from "lightweight-charts";
import { createCoalescedTask } from "@tradingview/lwc-toolkit/scheduling/coalesced-task";
import { priceAxisFormat } from "./overlays";

export function watchAdaptivePriceAxis(
  chart: IChartApi,
  series: ISeriesApi<"Bar">,
  element: HTMLElement,
  getPrice: () => number,
): { refresh: () => void; dispose: () => void } {
  let lastFormat = "";

  const update = createCoalescedTask(
    () => {
      const format = priceAxisFormat(getPrice(), series.priceScale().getVisibleRange());
      const key = `${format.precision}:${format.minMove}`;
      if (key === lastFormat) return;
      lastFormat = key;
      series.applyOptions({ priceFormat: { type: "price", ...format } });
    },
    (callback) => window.requestAnimationFrame(callback),
  );
  const refresh = (): void => update.schedule();
  const onWheel = (): void => refresh();

  element.addEventListener("pointermove", refresh, { passive: true });
  element.addEventListener("wheel", onWheel, { passive: true });
  chart.timeScale().subscribeVisibleLogicalRangeChange(refresh);
  refresh();

  return {
    refresh,
    dispose: () => {
      element.removeEventListener("pointermove", refresh);
      element.removeEventListener("wheel", onWheel);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(refresh);
      update.cancel();
    },
  };
}

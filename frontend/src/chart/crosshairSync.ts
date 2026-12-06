import { createCoalescedTask } from "@tradingview/lwc-toolkit/scheduling/coalesced-task";

export interface SharedCrosshair {
  timestamp: number;
  price?: number;
}

interface CrosshairEvent {
  position: SharedCrosshair | null;
  source: string;
}

type Listener = (event: CrosshairEvent) => void;

const listeners = new Set<Listener>();
let current: CrosshairEvent = { position: null, source: "" };

/** One broadcast per animation frame, however many panels publish into it. */
const flush = createCoalescedTask(
  () => {
    for (const listener of listeners) listener(current);
  },
  (callback) => window.requestAnimationFrame(callback),
);

export function publishCrosshair(position: SharedCrosshair | null, source: string): void {
  current = { position, source };
  flush.schedule();
}

export function subscribeCrosshair(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

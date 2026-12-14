import { useEffect } from "react";
import { getState, store } from "../state/store";
import { sendSim } from "../websocket/connection";
import { isLocalEngineActive } from "../replay/localEngine";
import { SPEED_DOWN_CODES, SPEED_UP_CODES, nextSpeed } from "../replay/speed";

/** True when the key event belongs to a text field: those keep their keys. */
function isTextEntry(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  if (element.isContentEditable) return true;
  return Boolean(element.closest("input, textarea, select, [contenteditable='true']"));
}

/**
 * Page-level replay hotkeys.
 *
 * They used to live inside `Chart`, so they stopped working as soon as another
 * panel took focus, and a diary page had none at all. The handler is installed
 * once by `App` and deliberately ignores only text-entry controls: a focused
 * toolbar button must not swallow Space/arrows.
 *
 * The terminal runs its replay in a Web Worker (`isLocalEngineActive`); on a
 * read-only page there is no engine, so every key is left to the browser.
 * `enabled` is false while the diary is open: in-place navigation keeps the
 * worker alive, but stepping or pausing the replay from behind the review page
 * would change the ledger the page is showing.
 */
export function useGlobalReplayHotkeys(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const stepSpeed = (dir: 1 | -1): void => {
      const speed = nextSpeed(getState().replay.speed, dir);
      store.setReplaySpeed(speed); // optimistic: chained presses read this back
      sendSim({ type: "replay", action: "set_speed", speed });
    };

    const onKey = (event: KeyboardEvent): void => {
      if (!isLocalEngineActive()) return;
      if (isTextEntry(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === " ") {
        event.preventDefault();
        if (!event.repeat) {
          sendSim({ type: "replay", action: getState().replay.paused ? "play" : "pause" });
        }
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        if (!event.repeat) sendSim({ type: "replay", action: "step", steps: 1 });
      } else if (event.key === "Home") {
        event.preventDefault();
        if (!event.repeat) sendSim({ type: "replay", action: "reset" });
      } else if (!event.repeat && SPEED_UP_CODES.has(event.code)) {
        event.preventDefault();
        stepSpeed(1);
      } else if (!event.repeat && SPEED_DOWN_CODES.has(event.code)) {
        event.preventDefault();
        stepSpeed(-1);
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

// Shared notes and price levels attached to completed diary trades.
//
// Pure data helpers (validation, grouping, chart drawings, browser cache) so
// they can be exercised by `node --test`. Network syncing lives in TraderDiary:
// the server owns the shared copy under the diary owner's nick; the browser
// keeps a local cache so an offline own diary still shows and accepts notes.

import type { DiaryAnnotation, DiaryTrade } from "../types/protocol.ts";
import type { Drawing } from "../state/store.ts";
import { tradeRef } from "./diary.ts";

export const ANNOTATION_MAX_TEXT = 500;
export const ANNOTATION_MAX_LABEL = 80;
export const ANNOTATION_MAX_ITEMS = 2000;

/** Minimal localStorage shape, injected so tests need no DOM. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const CACHE_KEY = "simccxt.diary-annotations.v1";

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Coerce one raw annotation object into the safe client shape. Mirrors the
 * server's limits so a malformed/hand-crafted reply cannot poison the chart.
 */
function parseOne(raw: unknown, allowPending: boolean): DiaryAnnotation | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.id !== "string" || source.id === "") return null;
  if (source.kind !== "note" && source.kind !== "level") return null;
  if (typeof source.trade_key !== "string" || source.trade_key.trim() === "") {
    return null;
  }
  const key = source.trade_key;
  const author =
    typeof source.author === "string" && source.author.trim() !== ""
      ? source.author.trim().slice(0, 40)
      : "гость";
  const created =
    typeof source.created_ms === "number" && Number.isFinite(source.created_ms)
      ? source.created_ms
      : 0;
  const pending =
    allowPending && source.pending === true ? { pending: true as const } : {};
  if (source.kind === "note") {
    if (typeof source.text !== "string") return null;
    const text = source.text.trim();
    if (text === "" || text.length > ANNOTATION_MAX_TEXT) return null;
    return {
      id: source.id,
      kind: "note",
      trade_key: key,
      text,
      author,
      created_ms: created,
      ...pending,
    };
  }
  if (!finitePositive(source.price)) return null;
  const label =
    typeof source.label === "string" ? source.label.trim().slice(0, ANNOTATION_MAX_LABEL) : "";
  return {
    id: source.id,
    kind: "level",
    trade_key: key,
    price: source.price,
    label,
    author,
    created_ms: created,
    ...pending,
  };
}

/** Validate a list of raw annotations (already in owner scope). */
export function normalizeAnnotations(raw: unknown, allowPending = false): DiaryAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const out: DiaryAnnotation[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, ANNOTATION_MAX_ITEMS)) {
    const parsed = parseOne(item, allowPending);
    if (!parsed || ids.has(parsed.id)) continue;
    ids.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

/** Parse `GET|POST /api/diary/:nick/annotations`. */
export function parseAnnotationsResponse(raw: unknown): DiaryAnnotation[] {
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as { items?: unknown }).items;
  return normalizeAnnotations(items);
}

/** Group annotations by the trade key they belong to. */
export function groupAnnotations(
  items: readonly DiaryAnnotation[],
): Map<string, DiaryAnnotation[]> {
  const out = new Map<string, DiaryAnnotation[]>();
  for (const item of items) {
    const list = out.get(item.trade_key);
    if (list) list.push(item);
    else out.set(item.trade_key, [item]);
  }
  return out;
}

/** Annotations of one trade, oldest first. */
export function annotationsForTrade(
  items: readonly DiaryAnnotation[],
  trade: Pick<DiaryTrade, "symbol" | "engine_id" | "entry_order_id" | "exit_order_id">,
): DiaryAnnotation[] {
  const key = tradeRef(trade);
  return items
    .filter((item) => item.trade_key === key)
    .sort((a, b) => a.created_ms - b.created_ms || a.id.localeCompare(b.id));
}

/**
 * Reconcile a server list with local state. Server items are authoritative;
 * only still-pending local additions survive a successful sync, so a note
 * deleted by another viewer does not come back from this browser's cache.
 */
export function mergeAnnotations(
  server: readonly DiaryAnnotation[],
  local: readonly DiaryAnnotation[],
): DiaryAnnotation[] {
  const seen = new Set(server.map((item) => item.id));
  const out = [...server];
  for (const item of local) {
    if (item.pending && !seen.has(item.id)) out.push(item);
  }
  return out.sort((a, b) => a.created_ms - b.created_ms || a.id.localeCompare(b.id));
}

/**
 * Turn annotations of ONE selected trade into the chart's drawing primitives:
 * each level becomes a horizontal ray from the entry bar, and the text notes
 * become one compact note chip at the exit. Same primitives as the terminal,
 * so nothing about the chart's layout changes.
 */
export function annotationDrawings(
  annotations: readonly DiaryAnnotation[],
  trade: DiaryTrade,
): Drawing[] {
  const key = tradeRef(trade);
  const relevant = annotations
    .filter((item) => item.trade_key === key)
    .sort((a, b) => a.created_ms - b.created_ms || a.id.localeCompare(b.id));
  const out: Drawing[] = [];
  for (const item of relevant) {
    if (item.kind !== "level" || !finitePositive(item.price)) continue;
    const label = item.label?.trim() ?? "";
    out.push({
      id: `annot-level-${item.id}`,
      kind: "ray",
      t0: trade.entry_time_ms,
      price: item.price,
      color: "#e0af68",
      title: label || `уровень ${item.price}`,
    });
  }
  const notes = relevant
    .filter((item): item is DiaryAnnotation & { text: string } =>
      item.kind === "note" && typeof item.text === "string" && item.text.trim() !== "",
    )
    .map((item) => item.text.trim());
  if (notes.length > 0) {
    const joined = notes.join(" · ");
    const title = joined.length > 90 ? joined.slice(0, 89) + "…" : joined;
    out.push({
      id: `annot-note-${key}`,
      kind: "note",
      t0: trade.exit_time_ms,
      price: trade.exit_price,
      color: "#e0af68",
      title,
    });
  }
  return out;
}

/** Read this browser's cached annotations for one diary owner. */
export function loadCachedAnnotations(
  storage: StorageLike | undefined,
  nick: string,
): DiaryAnnotation[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(CACHE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const list = (parsed as Record<string, unknown>)[nick];
    return normalizeAnnotations(list, true);
  } catch {
    return [];
  }
}

/** Persist one diary owner's annotations in this browser. */
export function saveCachedAnnotations(
  storage: StorageLike | undefined,
  nick: string,
  items: readonly DiaryAnnotation[],
): void {
  if (!storage) return;
  try {
    const raw = storage.getItem(CACHE_KEY);
    let map: Record<string, unknown> = {};
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        map = parsed as Record<string, unknown>;
      }
    }
    map[nick] = items.slice(-ANNOTATION_MAX_ITEMS);
    storage.setItem(CACHE_KEY, JSON.stringify(map));
  } catch {
    // Storage full/unavailable: annotations still work for this page load.
  }
}

/** Browser storage, or undefined in non-DOM/test environments. */
export function browserStorage(): StorageLike | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

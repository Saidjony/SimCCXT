/**
 * Palette for new drawings. The first two are the level presets the toolbar
 * exposes explicitly: a LOCAL level (blue) and a GLOBAL level (amber), so a
 * trader can tell the two apart on the chart at a glance. The rest are extra
 * hues for support/resistance and freehand marks.
 *
 * Pure constants + validation only: imported by the store and the toolbar.
 */
export interface DrawColor {
  id: string;
  /** CSS hex color stored on every drawing. */
  color: string;
  title: string;
}

export const DRAW_COLORS: readonly DrawColor[] = [
  { id: "local", color: "#4a9ec4", title: "Локальный уровень — синий" },
  { id: "global", color: "#e0af68", title: "Глобальный уровень — янтарный" },
  { id: "support", color: "#5eb37a", title: "Поддержка — зелёный" },
  { id: "resistance", color: "#e06c75", title: "Сопротивление — красный" },
  { id: "violet", color: "#c678dd", title: "Фиолетовый" },
  { id: "white", color: "#d8dee9", title: "Белый" },
];

export const DEFAULT_DRAW_COLOR = DRAW_COLORS[0].color;

/** A palette color, or the default when storage holds something unknown. */
export function normalizeDrawColor(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim().toLowerCase() : "";
  return DRAW_COLORS.some((entry) => entry.color === candidate)
    ? candidate
    : DEFAULT_DRAW_COLOR;
}

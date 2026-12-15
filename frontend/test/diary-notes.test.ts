// Diary annotations: validation, grouping, chart drawings and browser cache.
// Run with `npm test` (node --test).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  annotationDrawings,
  annotationFromDrawingId,
  annotationsForTrade,
  groupAnnotations,
  loadCachedAnnotations,
  mergeAnnotations,
  moveAnnotationLocally,
  normalizeAnnotations,
  parseAnnotationsResponse,
  saveCachedAnnotations,
} from "../src/trade/diaryNotes.ts";
import type { StorageLike } from "../src/trade/diaryNotes.ts";
import type { DiaryAnnotation, DiaryTrade } from "../src/types/protocol.ts";

function trade(over: Partial<DiaryTrade> = {}): DiaryTrade {
  return {
    symbol: "BTC/USDT",
    side: "long",
    direction: "buy→sell",
    qty: 1,
    entry_price: 100,
    exit_price: 110,
    pnl: 10,
    r: 1,
    entry_time_ms: 1_000,
    exit_time_ms: 5_000,
    entry_fee: 0.1,
    exit_fee: 0.1,
    fee: 0.2,
    entry_order_id: "e1",
    exit_order_id: "x1",
    engine_id: "eng",
    ...over,
  };
}

const KEY = "BTC/USDT|eng-e1-x1";

function note(over: Partial<DiaryAnnotation> = {}): DiaryAnnotation {
  return {
    id: "n1",
    kind: "note",
    trade_key: KEY,
    text: "хороший вход",
    author: "Аня",
    created_ms: 10,
    ...over,
  };
}

function level(over: Partial<DiaryAnnotation> = {}): DiaryAnnotation {
  return {
    id: "l1",
    kind: "level",
    trade_key: KEY,
    price: 105,
    label: "сопротивление",
    author: "Аня",
    created_ms: 20,
    ...over,
  };
}

function memoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("diary annotations parsing", () => {
  it("accepts notes and levels and drops malformed records", () => {
    const items = parseAnnotationsResponse({
      type: "diary_annotations",
      nick: "Бык",
      items: [
        note(),
        level(),
        { id: "bad-kind", kind: "zone", trade_key: KEY },
        { id: "empty-note", kind: "note", trade_key: KEY, text: "  " },
        { id: "bad-price", kind: "level", trade_key: KEY, price: 0 },
        { id: "no-key", kind: "note", text: "x" },
        note({ id: "n1", text: "дубликат id" }),
      ],
    });
    assert.equal(items.length, 2);
    assert.deepEqual(items.map((item) => item.id), ["n1", "l1"]);
    assert.equal(items[0].text, "хороший вход");
    assert.equal(items[1].price, 105);
    assert.equal(items[1].label, "сопротивление");
  });

  it("falls back to a guest author and rejects a wrong shape", () => {
    const [item] = normalizeAnnotations([
      { id: "a", kind: "note", trade_key: KEY, text: "привет", author: "  " },
    ]);
    assert.equal(item.author, "гость");
    assert.deepEqual(parseAnnotationsResponse(null), []);
    assert.deepEqual(parseAnnotationsResponse({ items: "nope" }), []);
  });

  it("preserves the client-only pending flag from cache, not from server", () => {
    const raw = [note({ pending: true })];
    assert.equal(normalizeAnnotations(raw, true)[0].pending, true);
    assert.equal(normalizeAnnotations(raw, true)[0].pendingAction, "add");
    assert.equal(normalizeAnnotations(raw, false)[0].pending, undefined);
    assert.equal(parseAnnotationsResponse({ items: raw })[0].pending, undefined);
  });

  it("keeps the floating note position and a pending move", () => {
    const raw = [
      note({
        price: 101.5,
        time_ms: 1_700_000_000_000,
        pending: true,
        pendingAction: "move",
      }),
    ];
    const [cached] = normalizeAnnotations(raw, true);
    assert.equal(cached.price, 101.5);
    assert.equal(cached.time_ms, 1_700_000_000_000);
    assert.equal(cached.pendingAction, "move");

    const [fromServer] = parseAnnotationsResponse({ items: raw });
    assert.equal(fromServer.price, 101.5);
    assert.equal(fromServer.time_ms, 1_700_000_000_000);
    assert.equal(fromServer.pending, undefined);
    assert.equal(fromServer.pendingAction, undefined);
  });
});

describe("diary annotations grouping and sync", () => {
  it("groups by trade key and sorts one trade's annotations", () => {
    const a = note({ id: "late", created_ms: 30 });
    const b = level({ created_ms: 20 });
    const c = note({ id: "other", trade_key: "ETH/USDT|eng-1-2", created_ms: 5 });
    const grouped = groupAnnotations([a, b, c]);
    assert.equal(grouped.size, 2);
    assert.equal(grouped.get(KEY)?.length, 2);
    const mine = annotationsForTrade([a, b, c], trade());
    assert.deepEqual(mine.map((item) => item.id), ["l1", "late"]);
  });

  it("keeps still-pending local additions when the server list arrives", () => {
    const server = [note()];
    const local = [
      note({ id: "old-server", text: "удалено другим" }),
      note({ id: "pending-1", pending: true, text: "офлайн" }),
    ];
    const merged = mergeAnnotations(server, local);
    assert.deepEqual(merged.map((item) => item.id), ["n1", "pending-1"]);
  });

  it("keeps an offline drag's position over the server's older one", () => {
    const server = [note({ price: 100, time_ms: 1_000 })];
    const local = [
      note({
        price: 105,
        time_ms: 2_000,
        text: "старый текст",
        pending: true,
        pendingAction: "move",
      }),
    ];
    const [merged] = mergeAnnotations(server, local);
    assert.equal(merged.price, 105);
    assert.equal(merged.time_ms, 2_000);
    assert.equal(merged.text, "хороший вход"); // server text wins
    assert.equal(merged.pending, true);
    assert.equal(merged.pendingAction, "move");
  });

  it("drops a pending add when the same id is already on the server", () => {
    const server = [note({ price: 100, time_ms: 1_000 })];
    const local = [
      note({ price: 101, time_ms: 2_000, pending: true, pendingAction: "add" }),
    ];
    const merged = mergeAnnotations(server, local);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].pending, undefined);
    assert.equal(merged[0].price, 100);
  });

  it("round-trips the browser cache per diary owner", () => {
    const storage = memoryStorage();
    saveCachedAnnotations(storage, "Бык", [note(), level()]);
    saveCachedAnnotations(storage, "Медведь", [note({ id: "m1", trade_key: "X" })]);
    assert.equal(loadCachedAnnotations(storage, "Бык").length, 2);
    assert.equal(loadCachedAnnotations(storage, "Медведь")[0].id, "m1");
    assert.deepEqual(loadCachedAnnotations(storage, "Кто-то"), []);
    assert.deepEqual(loadCachedAnnotations(undefined, "Бык"), []);
    storage.map.set("simccxt.diary-annotations.v1", "{broken");
    assert.deepEqual(loadCachedAnnotations(storage, "Бык"), []);
  });
});

describe("annotationDrawings", () => {
  it("draws each level as a ray and each note as its own floating chip", () => {
    const drawings = annotationDrawings(
      [
        level({ id: "l1", price: 105 }),
        level({ id: "l2", price: 98, label: "" }),
        note({
          id: "n1",
          text: "первая",
          price: 104,
          time_ms: 3_000,
        }),
        note({ id: "n2", text: "вторая", created_ms: 15 }),
        note({ id: "other", trade_key: "ETH/USDT|eng-1-2", text: "чужая" }),
      ],
      trade(),
    );
    const rays = drawings.filter((drawing) => drawing.kind === "ray");
    const chips = drawings.filter((drawing) => drawing.kind === "note");
    assert.equal(rays.length, 2);
    // Same creation time: id breaks the tie, so l1 (105) comes first.
    assert.equal(rays[0].kind === "ray" ? rays[0].price : 0, 105);
    assert.equal(rays[0].kind === "ray" ? rays[0].t0 : 0, 1_000);
    assert.equal(rays[1].kind === "ray" ? rays[1].price : 0, 98);
    assert.deepEqual(
      rays.map((drawing) => drawing.id),
      ["annot-level-l1", "annot-level-l2"],
    );
    assert.equal(chips.length, 2);
    assert.equal(chips[0].kind, "note");
    assert.equal(chips[0].id, "annot-note-n1");
    if (chips[0].kind === "note") {
      assert.equal(chips[0].title, "первая");
      assert.equal(chips[0].t0, 3_000);
      assert.equal(chips[0].price, 104);
    }
    // Old notes without a saved position keep showing at the exit.
    assert.equal(chips[1].id, "annot-note-n2");
    if (chips[1].kind === "note") {
      assert.equal(chips[1].title, "вторая");
      assert.equal(chips[1].t0, 5_000);
      assert.equal(chips[1].price, 110);
    }
  });

  it("flattens long note text into a readable one-line chip", () => {
    const [chip] = annotationDrawings(
      [note({ text: "x".repeat(200), price: 101, time_ms: 2_000 })],
      trade(),
    );
    assert.equal(chip.kind, "note");
    if (chip.kind === "note") {
      assert.equal(chip.title.length, 140);
      assert.equal(chip.title.endsWith("…"), true);
    }
  });

  it("maps chart drawing ids back to annotations", () => {
    assert.deepEqual(annotationFromDrawingId("annot-note-abc-1"), {
      id: "abc-1",
      kind: "note",
    });
    assert.deepEqual(annotationFromDrawingId("annot-level-1797-2"), {
      id: "1797-2",
      kind: "level",
    });
    assert.equal(annotationFromDrawingId("trade-level-1"), null);
  });

  it("ignores annotations of other trades", () => {
    assert.deepEqual(
      annotationDrawings([note({ trade_key: "ETH/USDT|eng-1-2" })], trade()),
      [],
    );
  });
});

describe("moveAnnotationLocally", () => {
  it("marks a saved note as a pending move and keeps its text", () => {
    const [moved] = moveAnnotationLocally(
      [note({ price: 100, time_ms: 1_000 })],
      "n1",
      { price: 105.5, time_ms: 2_000 },
    );
    assert.equal(moved.price, 105.5);
    assert.equal(moved.time_ms, 2_000);
    assert.equal(moved.text, "хороший вход");
    assert.equal(moved.pending, true);
    assert.equal(moved.pendingAction, "move");
  });

  it("keeps an unsent addition an add, so the server receives it once", () => {
    const [moved] = moveAnnotationLocally(
      [note({ price: 100, time_ms: 1_000, pending: true, pendingAction: "add" })],
      "n1",
      { price: 105.5, time_ms: 2_000 },
    );
    assert.equal(moved.pendingAction, "add");
    assert.equal(moved.price, 105.5);
  });

  it("levels move vertically only", () => {
    const [moved] = moveAnnotationLocally(
      [level({ price: 105 })],
      "l1",
      { price: 101, time_ms: 9_999 },
    );
    assert.equal(moved.price, 101);
    assert.equal(moved.kind, "level");
    assert.equal(moved.time_ms, undefined);
    assert.equal(moved.pendingAction, "move");
  });
});

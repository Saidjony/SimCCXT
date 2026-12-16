import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { drainSseEvents } from "../src/trade/sse.ts";

describe("drainSseEvents", () => {
  it("drains complete frames and keeps a partial tail", () => {
    const first = drainSseEvents('data: {"a":1}\n\ndata: {"b"');
    assert.deepEqual(first.events, ['{"a":1}']);
    assert.equal(first.rest, 'data: {"b"');

    const second = drainSseEvents(`${first.rest}:2}\n\n`);
    assert.deepEqual(second.events, ['{"b":2}']);
    assert.equal(second.rest, "");
  });

  it("handles CRLF, comments and multi-line data", () => {
    const drained = drainSseEvents(
      ": ping\r\n\r\ndata: one\r\ndata: two\r\n\r\ndata: {\"ok\":true}\r\n\r\n",
    );
    assert.deepEqual(drained.events, ["one\ntwo", '{"ok":true}']);
    assert.equal(drained.rest, "");
  });

  it("returns nothing for a pong/comment-only buffer and leaves it intact until a blank line", () => {
    assert.deepEqual(drainSseEvents(": ping\n\n"), { events: [], rest: "" });
    const partial = drainSseEvents("data: x\n");
    assert.deepEqual(partial.events, []);
    assert.equal(partial.rest, "data: x\n");
  });
});

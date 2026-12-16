// Minimal Server-Sent Events parser.
//
// The diary page reads the stream with `fetch()` instead of `EventSource` so
// the initial snapshot is the HTTP response itself: no separate GET, no
// reconnecting forever against a 404, and a plain status code for errors.
// Frames may arrive split across arbitrary chunks, so the caller keeps `rest`
// and feeds it back with the next chunk.

export interface SseDrain {
  /** Complete `data:` payloads, in order (multi-line data joined by `\n`). */
  events: string[];
  /** Incomplete tail to prepend to the next network chunk. */
  rest: string;
}

export function drainSseEvents(buffer: string): SseDrain {
  const events: string[] = [];
  let rest = buffer;
  for (;;) {
    const match = /\r?\n\r?\n/.exec(rest);
    if (!match || match.index === undefined) break;
    const frame = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length > 0) events.push(data.join("\n"));
  }
  return { events, rest };
}

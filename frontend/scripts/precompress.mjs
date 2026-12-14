// Pre-compress the built terminal next to the originals.
//
// The server is a hand-rolled HTTP/1.1 responder with no compression layer, so
// it serves `file.gz` / `file.br` when the browser advertises support. Doing
// this at build time keeps the request path free of a codec dependency and
// removes ~70% of the bytes on a cold load (the wasm alone is ~490 KiB raw).
//
// Only text-like artifacts are compressed. The `.gz`/`.br` files live in
// `dist/` (gitignored) and are served with `Content-Encoding`, never as a
// separate URL, so they do not pollute the bundle.
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(frontendDir, "dist");
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt", ".wasm"]);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** Keep the smaller of the two variants; a failed brotli pass must not fail the build. */
function compress(file) {
  const raw = readFileSync(file);
  if (raw.length < 512) return { gz: 0, br: 0 };
  const gz = gzipSync(raw, { level: zlibConstants.Z_BEST_COMPRESSION });
  let br = null;
  try {
    br = brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
  } catch {
    // no brotli support: gzip still helps
  }
  if (gz.length < raw.length) writeFileSync(`${file}.gz`, gz);
  if (br && br.length < raw.length) writeFileSync(`${file}.br`, br);
  return { gz: gz.length, br: br ? br.length : 0 };
}

let files = 0;
let original = 0;
let best = 0;
for (const file of walk(distDir)) {
  const ext = extname(file).toLowerCase();
  if (!COMPRESSIBLE.has(ext)) continue;
  const before = statSync(file).size;
  const { gz, br } = compress(file);
  if (!gz && !br) continue;
  const smallest = Math.min(gz || before, br || before);
  files += 1;
  original += before;
  best += smallest;
}

if (!files) {
  console.log("[precompress] nothing to compress");
} else {
  const pct = Math.round((1 - best / original) * 100);
  console.log(
    `[precompress] ${files} files: ${(original / 1024).toFixed(0)} KiB -> ` +
      `${(best / 1024).toFixed(0)} KiB on the wire (-${pct}%)`,
  );
}

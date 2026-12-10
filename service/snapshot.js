// Periodic server-side render of the whole wall into a single PNG buffer --
// lets a page load fetch one compact image instead of every painted pixel
// as JSON, with only the pixels painted since the snapshot ("the delta")
// fetched/applied separately (see getPixelsSince in database.js).
const { PNG } = require('pngjs');
const database = require('./database');
const pixelBuffer = require('./pixelBuffer');
const { paletteIndexToRgb } = require('./gameLogic');

const CANVAS_WIDTH = 1280;
const CANVAS_HEIGHT = 720;
const REFRESH_INTERVAL_MS = 30 * 1000;

// Palette already uses the full 0-255 range, so there's no spare byte value
// left to mean "nothing painted here" -- needs 2 bytes/pixel so an explicit
// out-of-range sentinel fits.
const UNPAINTED = 0xffff;

// Two buffers, held for the server's whole lifetime and painted into
// directly as pixels arrive -- never rebuilt from the full wall on every
// refresh (that repeated full-wall materialization, streaming hundreds of
// thousands of individual Mongo documents on every refresh and again at
// every boot, was the actual cause of the production OOM crash loop).
//
// - pixelData: RGBA, what gets PNG-encoded for GET /wall/snapshot.png.
// - paletteData: 2 bytes/pixel (palette index, or UNPAINTED), what gets
//   persisted to Mongo as a single packed document (see database.js's
//   canvas collection) -- a durability cache of current render state, not a
//   second source of truth. The pixel-by-pixel attribution collection
//   remains the real historical record; this is purely so a restart doesn't
//   have to rebuild from hundreds of thousands of tiny documents again.
let pixelData = null;
let paletteData = null;
let cachedPng = null;
let cachedSince = 0;

// Zeroed explicitly rather than trusting pngjs's default allocation --
// alpha 0 marks "unpainted" to the client's decoder. This can't double as
// white-on-opaque, since white is itself a paintable palette color; an
// unpainted cell has to be distinguishable from a painted white one.
function blankPixelData() {
  return Buffer.alloc(CANVAS_WIDTH * CANVAS_HEIGHT * 4);
}

function blankPaletteData() {
  return Buffer.alloc(CANVAS_WIDTH * CANVAS_HEIGHT * 2).fill(0xff); // every 2 bytes 0xff -> reads as UNPAINTED
}

// Takes a flat pixel index (y * CANVAS_WIDTH + x) rather than (x, y) so
// loadSnapshot can paint directly off the persisted buffer's own layout
// without re-deriving x/y it doesn't otherwise need.
function paintPixelAt(index, paletteIndex) {
  paletteData.writeUInt16LE(paletteIndex, index << 1);
  const { r, g, b } = paletteIndexToRgb(paletteIndex);
  const offset = index << 2;
  pixelData[offset] = r;
  pixelData[offset + 1] = g;
  pixelData[offset + 2] = b;
  pixelData[offset + 3] = 255;
}

function paintPixel(x, y, paletteIndex) {
  paintPixelAt(CANVAS_WIDTH * y + x, paletteIndex);
}

function applyPixels(pixels) {
  pixels.forEach((pixel) => {
    const [x, y] = pixel._id.split(',').map(Number);
    paintPixel(x, y, pixel.paletteIndex);
  });
}

// Re-encoding (zlib-compressing the raw buffer into actual PNG bytes) still
// has to happen on every refresh -- there's no way around that, the cached
// bytes are what GET /wall/snapshot.png actually serves -- but it now runs
// against the same persistent buffer instead of a freshly-reallocated one.
function encodePng() {
  const png = new PNG({ width: CANVAS_WIDTH, height: CANVAS_HEIGHT });
  png.data = pixelData;
  return PNG.sync.write(png);
}

/**
 * One-time full load, at startup only. Reads the single packed canvas
 * document instead of streaming the attribution collection's hundreds of
 * thousands of individual pixel documents -- that streaming was already an
 * improvement over the original full-array-and-Map version, but even just
 * iterating that many small Mongo documents turned out to cost several
 * hundred MB of driver-internal memory on its own, measured directly against
 * production. A single ~1.8MB document sidesteps that entirely.
 *
 * `blob` can be null on a brand-new install (or right after a manual/direct
 * DB clear, before anything has triggered clearSnapshot()) -- treated the
 * same as a freshly-blanked wall.
 *
 * `since` is captured *before* the read, not after -- a pixel painted while
 * it's in flight then has paintedAt > since either way, so it's safely
 * re-applied by a later incremental refresh even if it also landed in this
 * load (a redundant repaint, not a correctness problem). Capturing `since`
 * after would risk the opposite: a pixel landing in neither this load nor
 * any future refresh.
 */
async function loadSnapshot() {
  pixelData = blankPixelData();
  paletteData = blankPaletteData();
  const since = Date.now();
  const blob = await database.getCanvasBlob();
  if (blob) {
    for (let i = 0; i < CANVAS_WIDTH * CANVAS_HEIGHT; i++) {
      const paletteIndex = blob.readUInt16LE(i << 1);
      if (paletteIndex !== UNPAINTED) {
        paintPixelAt(i, paletteIndex);
      }
    }
  }
  cachedPng = encodePng();
  cachedSince = since;
}

/**
 * Incremental refresh -- paints in only what's changed since the last
 * refresh (pulled from pixelBuffer's in-memory history, same reasoning as
 * loadSnapshot's `since` ordering above), instead of touching Mongo to read
 * anything. Also persists the current buffer back to the canvas document on
 * every cycle (not just when something changed -- simpler than tracking a
 * dirty flag, and a ~1.8MB write every 30s is trivial), so a restart always
 * has a recent copy to load instead of starting blank.
 */
async function refreshSnapshot() {
  const since = Date.now();
  const pixels = pixelBuffer.recentSince(cachedSince);
  if (pixels === null) {
    // cachedSince has fallen out of pixelBuffer's retention window -- can't
    // happen at this 30s cadence against a 90s retention window in normal
    // operation, but falls back to a full reload rather than silently
    // missing pixels if it ever does (a long GC pause, a paused process, etc).
    return loadSnapshot();
  }
  applyPixels(pixels);
  cachedPng = encodePng();
  cachedSince = since;
  // Fire-and-forget: a failed persist just means the next cycle (30s later)
  // retries with the current, even-newer buffer -- no need to queue/retry
  // this specific attempt the way pixelBuffer's per-pixel flush does.
  database.saveCanvasBlob(paletteData).catch((err) => console.error('Canvas blob persist failed:', err));
}

/** @returns {{png: Buffer|null, since: number}} */
function getSnapshot() {
  return { png: cachedPng, since: cachedSince };
}

// Wall was wiped -- blank the persistent buffers immediately rather than
// waiting up to REFRESH_INTERVAL_MS for the next incremental refresh to
// (not) notice, and persist that blank state right away rather than
// relying on the next periodic persist.
async function clearSnapshot() {
  pixelData.fill(0);
  paletteData.fill(0xff);
  cachedPng = encodePng();
  cachedSince = Date.now();
  await database.saveCanvasBlob(paletteData);
}

function startAutoRefresh() {
  setInterval(() => {
    refreshSnapshot().catch((err) => console.error('Snapshot refresh failed:', err));
  }, REFRESH_INTERVAL_MS);
}

module.exports = { loadSnapshot, refreshSnapshot, getSnapshot, clearSnapshot, startAutoRefresh };

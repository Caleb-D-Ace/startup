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

// Raw RGBA pixel buffer, held for the server's whole lifetime and painted
// into directly as pixels arrive -- NOT rebuilt from the full wall on every
// refresh. The old version re-ran database.getCanvas() (every painted pixel,
// ever) and re-rendered the entire PNG from scratch every 30s regardless of
// how many pixels had actually changed -- fine on a small wall, but on a
// memory-constrained production box this repeated full-wall materialization
// was the dominant cause of an out-of-memory crash loop once the wall grew
// large. Now a refresh only touches whatever's new since the last one.
let pixelData = null;
let cachedPng = null;
let cachedSince = 0;

// Zeroed explicitly rather than trusting pngjs's default allocation --
// alpha 0 marks "unpainted" to the client's decoder. This can't double as
// white-on-opaque, since white is itself a paintable palette color; an
// unpainted cell has to be distinguishable from a painted white one.
function blankPixelData() {
  return Buffer.alloc(CANVAS_WIDTH * CANVAS_HEIGHT * 4);
}

function paintPixel(x, y, paletteIndex) {
  const { r, g, b } = paletteIndexToRgb(paletteIndex);
  const offset = (CANVAS_WIDTH * y + x) << 2;
  pixelData[offset] = r;
  pixelData[offset + 1] = g;
  pixelData[offset + 2] = b;
  pixelData[offset + 3] = 255;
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
 * One-time full load from Mongo, at startup only. Streamed from a cursor,
 * not materialized into one big array/Map first -- the whole wall can be
 * hundreds of thousands of documents, and loading all of them as JS objects
 * simultaneously (on top of the Map overlayRecent used to build) was enough
 * on its own to exhaust a memory-constrained production box, independent of
 * the periodic-refresh churn the rest of this module already fixed. No
 * overlay with pixelBuffer's in-memory writes is needed here (unlike the old
 * version) -- this runs before app.listen(), so nothing has had a chance to
 * paint anything into that buffer yet.
 *
 * `since` is captured *before* the query runs, not after -- a pixel painted
 * while the cursor is mid-scan then has paintedAt > since either way, so
 * it's safely re-applied by a later incremental refresh even if it also
 * landed in this load (a redundant repaint, not a correctness problem).
 * Capturing `since` after the query would risk the opposite: a pixel
 * landing in neither this load nor any future refresh.
 */
async function loadSnapshot() {
  pixelData = blankPixelData();
  const since = Date.now();
  for await (const pixel of database.getCanvasCursor()) {
    const [x, y] = pixel._id.split(',').map(Number);
    paintPixel(x, y, pixel.paletteIndex);
  }
  cachedPng = encodePng();
  cachedSince = since;
}

/**
 * Incremental refresh -- paints in only what's changed since the last
 * refresh (pulled from pixelBuffer's in-memory history, same reasoning as
 * loadSnapshot's `since` ordering above), instead of touching Mongo at all.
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
}

/** @returns {{png: Buffer|null, since: number}} */
function getSnapshot() {
  return { png: cachedPng, since: cachedSince };
}

// Wall was wiped -- blank the persistent buffer immediately rather than
// waiting up to REFRESH_INTERVAL_MS for the next incremental refresh to
// (not) notice. clearCanvas() is a DB-level wipe, so there's nothing for a
// pixelBuffer-driven incremental refresh to naturally pick up on its own.
function clearSnapshot() {
  pixelData.fill(0);
  cachedPng = encodePng();
  cachedSince = Date.now();
}

function startAutoRefresh() {
  setInterval(() => {
    refreshSnapshot().catch((err) => console.error('Snapshot refresh failed:', err));
  }, REFRESH_INTERVAL_MS);
}

module.exports = { loadSnapshot, refreshSnapshot, getSnapshot, clearSnapshot, startAutoRefresh };

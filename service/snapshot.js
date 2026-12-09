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

let cachedPng = null;
let cachedSince = 0;

function renderPng(pixels) {
  const png = new PNG({ width: CANVAS_WIDTH, height: CANVAS_HEIGHT });
  // Zeroed explicitly rather than trusting pngjs's default allocation --
  // alpha 0 marks "unpainted" to the client's decoder. This can't double as
  // white-on-opaque, since white is itself a paintable palette color; an
  // unpainted cell has to be distinguishable from a painted white one.
  png.data.fill(0);
  pixels.forEach((pixel) => {
    const [x, y] = pixel._id.split(',').map(Number);
    const { r, g, b } = paletteIndexToRgb(pixel.paletteIndex);
    const offset = (CANVAS_WIDTH * y + x) << 2;
    png.data[offset] = r;
    png.data[offset + 1] = g;
    png.data[offset + 2] = b;
    png.data[offset + 3] = 255;
  });
  return PNG.sync.write(png);
}

/**
 * Re-renders the cached snapshot from the current wall state. `since` is
 * captured *before* the query runs, not after -- a pixel painted while
 * getCanvas() is mid-scan then has paintedAt > since either way, so it's
 * safely re-delivered by getPixelsSince(since) even if it also landed in
 * this snapshot (a redundant redraw, not a correctness problem). Capturing
 * `since` after the query would risk the opposite: a pixel landing in
 * neither this snapshot nor any future delta.
 */
async function refreshSnapshot() {
  const since = Date.now();
  // Merged with the pixel write buffer, not just the DB read -- otherwise a
  // pixel still sitting unflushed in memory (see pixelBuffer.js) would be
  // briefly invisible in the next snapshot a reloading client loads.
  const pixels = pixelBuffer.overlayRecent(await database.getCanvas());
  cachedPng = renderPng(pixels);
  cachedSince = since;
}

/** @returns {{png: Buffer|null, since: number}} */
function getSnapshot() {
  return { png: cachedPng, since: cachedSince };
}

function startAutoRefresh() {
  setInterval(() => {
    refreshSnapshot().catch((err) => console.error('Snapshot refresh failed:', err));
  }, REFRESH_INTERVAL_MS);
}

module.exports = { refreshSnapshot, getSnapshot, startAutoRefresh };

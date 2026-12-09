// In-memory write-behind buffer for pixel writes -- absorbs the actual
// MongoDB round-trip (measured between 0.1s and 6s per write against this
// project's database, wildly variable) off the hot path of a stroke
// submission. A submission updates this buffer and the response goes out
// immediately; a periodic flush batches everything accumulated since the
// last tick into one addPixels() call instead of one round-trip per chunk.
//
// `recent` also lets most reads (the wall's initial-load delta, the pixel
// inspector) skip Mongo entirely, not just writes -- a plain read was
// measured just as slow as a write here, so the same "serve from memory,
// sync in the background" idea applies both ways. Entries stay in `recent`
// for a while after they've actually been flushed (see RETENTION_MS) --
// `pendingWrite` alone tracks what the next flush tick still owes Mongo.
//
// Tradeoff: an ungraceful server crash between flushes loses whatever's
// still sitting in `pendingWrite` (at most FLUSH_INTERVAL_MS old).
// Acceptable for this project; not a pattern for a system that can't lose
// recent writes.
const database = require('./database');

const FLUSH_INTERVAL_MS = 1500;
// Comfortably longer than snapshot.js's own refresh interval (30s) -- a
// normal page load always asks "since the latest snapshot," so keeping
// `recent` around for several multiples of that keeps recentSince() able to
// answer entirely from memory in the common case.
const RETENTION_MS = 90 * 1000;
const processStartTime = Date.now();

let pendingWrite = new Map(); // "x,y" -> pixel, not yet durably written to Mongo
let recent = new Map(); // "x,y" -> pixel, painted within RETENTION_MS (flushed or not)

/** @param {{x:number, y:number, paletteIndex:number, userID:string, paintedAt:number}[]} pixels */
function addPixels(pixels) {
  pixels.forEach((pixel) => {
    const key = `${pixel.x},${pixel.y}`;
    pendingWrite.set(key, pixel);
    recent.set(key, pixel);
  });
}

/** @returns {{paletteIndex:number, userID:string, paintedAt:number}|null} */
function get(x, y) {
  return recent.get(`${x},${y}`) ?? null;
}

/** Wipes everything buffered -- paired with database.clearCanvas() so a
 * clear can't be silently un-done by flushing or re-serving stale pixels afterward. */
function clear() {
  pendingWrite = new Map();
  recent = new Map();
}

function pruneRecent() {
  const cutoff = Date.now() - RETENTION_MS;
  recent.forEach((pixel, key) => {
    if (pixel.paintedAt < cutoff) {
      recent.delete(key);
    }
  });
}

async function flush() {
  if (pendingWrite.size > 0) {
    const toFlush = pendingWrite;
    pendingWrite = new Map();
    try {
      await database.addPixels(Array.from(toFlush.values()));
    } catch (err) {
      // Restore whatever didn't already get superseded by something newer
      // that arrived in the fresh pendingWrite map while this flush was in
      // flight, so the next tick retries instead of silently losing it.
      toFlush.forEach((pixel, key) => {
        if (!pendingWrite.has(key)) {
          pendingWrite.set(key, pixel);
        }
      });
      console.error('Pixel buffer flush failed, will retry next tick:', err);
    }
  }
  pruneRecent();
}

function startAutoFlush() {
  setInterval(() => {
    flush().catch((err) => console.error('Unexpected pixel flush error:', err));
  }, FLUSH_INTERVAL_MS);
}

/** Overlays everything in `recent` onto a {_id, paletteIndex}[] query
 * result -- used both for the full canvas (snapshot render) and for a
 * since-query's Mongo fallback (see recentSince). Safe to overlay
 * already-flushed entries too: they're identical to what Mongo now holds. */
function overlayRecent(dbPixels) {
  const merged = new Map(dbPixels.map((pixel) => [pixel._id, pixel]));
  recent.forEach((pixel, key) => {
    merged.set(key, { _id: key, paletteIndex: pixel.paletteIndex });
  });
  return Array.from(merged.values());
}

/**
 * Pixels painted after `since`, served entirely from memory when possible
 * -- avoids a live Mongo query (itself measured at multiple seconds in this
 * environment) on the hot initial-load path. Returns null if `since`
 * predates this process's own start time; this process's memory can't
 * vouch for anything that happened before it existed (e.g. right after a
 * restart, for a client still holding an older snapshot), so the caller
 * must fall back to a real query (and overlayRecent()) in that case.
 */
function recentSince(since) {
  if (since < processStartTime) {
    return null;
  }
  const results = [];
  recent.forEach((pixel, key) => {
    if (pixel.paintedAt > since) {
      results.push({ _id: key, paletteIndex: pixel.paletteIndex });
    }
  });
  return results;
}

module.exports = { addPixels, get, clear, flush, startAutoFlush, overlayRecent, recentSince };

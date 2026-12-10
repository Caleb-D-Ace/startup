// Canvas API: wall data, avatars, and the leaderboard all hit the real,
// MongoDB-backed Express service now. Quick-swatches below are the one
// piece still a client-only localStorage mock -- deliberately so, it's
// per-device preference, not shared data.

export const CANVAS_WIDTH = 1280;
export const CANVAS_HEIGHT = 720;

// ---- The 256-color palette (true "8-bit color") -------------------------
// 3 bits red, 3 bits green, 2 bits blue -- 8x8x4 = 256 values (RGB332,
// same idea as old VGA 8-bit color). Keeps pixel data small over the wire.
function clampChannel(value) {
  return Math.min(255, Math.max(0, value));
}

/** RGB (0-255 each) -> the nearest of the 256 palette indices.
 * This method converts a standard rgb color to our 8-bit color scheme.
 */
export function rgbToPaletteIndex(r, g, b) {
  const r3 = Math.round((clampChannel(r) / 255) * 7); // 3 bits: 0-7
  const g3 = Math.round((clampChannel(g) / 255) * 7); // 3 bits: 0-7
  const b2 = Math.round((clampChannel(b) / 255) * 3); // 2 bits: 0-3
  return (r3 << 5) | (g3 << 2) | b2;
}

/** "#rrggbb" (any arbitrary color, e.g. a TheColorAPI suggestion) -> the nearest palette index. */
export function hexToPaletteIndex(hex) {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.substring(0, 2), 16);
  const g = parseInt(clean.substring(2, 4), 16);
  const b = parseInt(clean.substring(4, 6), 16);
  return rgbToPaletteIndex(r, g, b);
}

/** A palette index (0-255) -> its "#rrggbb" color, for rendering a pixel/swatch. */
export function paletteIndexToHex(index) {
  const r3 = (index >> 5) & 0b111;
  const g3 = (index >> 2) & 0b111;
  const b2 = index & 0b11;
  const r = Math.round((r3 / 7) * 255);
  const g = Math.round((g3 / 7) * 255);
  const b = Math.round((b2 / 3) * 255);
  return "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
}

// The full addressable 256-color space, generated rather than hand-listed.
export const PALETTE = Array.from({ length: 256 }, (_, index) => paletteIndexToHex(index));

// A curated shortcut grid (PICO-8's palette), snapped onto the real
// 256-space via hexToPaletteIndex so a quick-pick and a suggestion are
// the same kind of value -- deduped in case two land on the same index.
const QUICK_SWATCH_SOURCE_COLORS = [
  "#000000", "#1D2B53", "#7E2553", "#008751",
  "#AB5236", "#5F574F", "#C2C3C7", "#FFF1E8",
  "#FF004D", "#FFA300", "#FFEC27", "#00E436",
  "#29ADFF", "#83769C", "#FF77A8", "#FFCCAA",
  "#291814", "#111D35", "#422136", "#125359",
  "#742F29", "#49333B", "#A28879", "#F3EF7D",
  "#BE1250", "#FF6C24", "#A8E72E", "#00B543",
  "#065AB5", "#754665", "#FF6E59", "#FF9D81",
];

export const QUICK_SWATCHES = [...new Set(QUICK_SWATCH_SOURCE_COLORS.map(hexToPaletteIndex))];

const subscribers = new Set();

function notify(event) {
  subscribers.forEach((callback) => callback(event));
}

// Live push from the server (see service/liveUpdates.js) -- reconnects with
// exponential backoff (capped) instead of giving up after a dropped
// connection or a server restart. wss:// over https, matching whatever
// scheme the page itself was loaded with instead of hardcoding one.
const WS_RECONNECT_BASE_DELAY_MS = 1000;
const WS_RECONNECT_MAX_DELAY_MS = 30000;
let wsReconnectAttempt = 0;

function connectLiveUpdates() {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${protocol}://${location.host}`);

  socket.onopen = () => {
    wsReconnectAttempt = 0;
  };

  // The server's broadcast payloads (see service/liveUpdates.js) are already
  // shaped as { type, ... } events -- the same shape notify()/subscribe()
  // use locally -- so this can hand them off as-is, no translation needed.
  socket.onmessage = (event) => {
    notify(JSON.parse(event.data));
  };

  // A connection error is always followed by a close event, so reconnecting
  // here alone covers both a clean close and an errored-out one.
  socket.onclose = () => {
    const delay = Math.min(WS_RECONNECT_BASE_DELAY_MS * 2 ** wsReconnectAttempt, WS_RECONNECT_MAX_DELAY_MS);
    wsReconnectAttempt++;
    setTimeout(connectLiveUpdates, delay);
  };
}

connectLiveUpdates();

// Used to hold a stale-while-revalidate copy of the whole wall state, so the
// wall could paint instantly on mount instead of waiting on a fetch. Dropped:
// that copy only ever grows (every pixel ever painted, never pruned -- it's
// 3MB+ already), and wall.jsx now wipes it on every load anyway rather than
// show possibly-stale content, so keeping it written was pure waste.
const CANVAS_CACHE_KEY = "paintwall-canvas-cache";

/** Wipes any leftover copy from before that cache was removed. */
export function clearCanvasStateCache() {
  try {
    localStorage.removeItem(CANVAS_CACHE_KEY);
  } catch {
    // fine -- nothing to clean up if storage isn't available
  }
}

/**
 * The wall's current state as of the server's last periodic snapshot (see
 * service/snapshot.js) -- a PNG instead of per-pixel JSON, decoded back into
 * the usual {x,y,paletteIndex}[] shape here so the rest of the app (PaintCanvas,
 * handleSaveWall, etc.) never has to know the wire format changed. Alpha 0
 * marks "unpainted" (see snapshot.js) -- not white, since white is itself a
 * paintable palette color and would otherwise be indistinguishable from blank.
 * @returns {Promise<{pixels: {x:number,y:number,paletteIndex:number}[], since: number}>}
 */
export async function fetchWallSnapshot() {
  const response = await fetch("/api/wall/snapshot.png");
  const since = Number(response.headers.get("X-Snapshot-Since"));
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  const canvas = document.createElement("canvas");
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  const pixels = [];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) {
      continue; // unpainted
    }
    const pixelIndex = i / 4;
    pixels.push({
      x: pixelIndex % CANVAS_WIDTH,
      y: Math.floor(pixelIndex / CANVAS_WIDTH),
      paletteIndex: rgbToPaletteIndex(data[i], data[i + 1], data[i + 2]),
    });
  }
  return { pixels, since };
}

/** Pixels painted after `since` -- the delta to layer on top of a loaded
 * snapshot (see fetchWallSnapshot). */
export async function fetchPixelsSince(since) {
  const response = await fetch(`/api/wall/since/${since}`);
  return fromParallelArrays(await response.json());
}

/**
 * Wipes every painted pixel (testing/demo only). Leaves xp alone -- it's
 * lifetime, not tied to current contents. No local notify() here -- the
 * server broadcasts { type: "clear" } to every connected client, including
 * this one, once it's actually done (see service/liveUpdates.js); notifying
 * here too would double it up for the client that clicked the button.
 */
export async function clearCanvas() {
  await fetch("/api/wall", { method: "DELETE" });
}

/**
 * Submits a stroke or one chunk of a longer one: { points, shape, size,
 * density, paletteIndex }. No username -- the server derives the painter
 * from the auth cookie. Returns { pixels, username, xp, level }.
 */
// Serializes submissions so overlapping requests from a fast drag can't
// resolve out of order and let an earlier stroke overwrite a later one.
let pendingSubmission = Promise.resolve();

// A chunk that fails outright (dropped request, server hiccup) gets retried
// a few times before giving up -- but the retries (backoff delays included)
// have to happen *inside* this chunk's own pendingSubmission slot, not after
// a fresh call from outside it. Retrying via a brand-new submitStroke() call
// would requeue behind whatever's joined the chain in the meantime, letting
// this chunk's (possibly-successful-on-retry) pixels land after a later
// chunk's and overwrite them -- the exact out-of-order overwrite this chain
// exists to prevent.
const STROKE_RETRY_ATTEMPTS = 3;
const STROKE_RETRY_DELAY_MS = 500; // doubles each retry

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function submitStrokeWithRetry(stroke) {
  for (let attempt = 0; attempt <= STROKE_RETRY_ATTEMPTS; attempt++) {
    try {
      return await submitStrokeNow(stroke);
    } catch (err) {
      if (attempt === STROKE_RETRY_ATTEMPTS) {
        throw err;
      }
      await delay(STROKE_RETRY_DELAY_MS * 2 ** attempt);
    }
  }
}

// Count of strokes handed to submitStroke that haven't settled yet (still
// waiting their turn in the chain above, or actually in flight) -- exposed
// so a beforeunload handler (see wall.jsx) can warn before the backlog this
// serialization can build up gets silently abandoned by a reload, and
// broadcast via the same notify() other events use so wall.jsx can show a
// live "Saving... (n)" indicator instead of just a one-shot unload dialog.
let pendingStrokeCount = 0;

export function getPendingStrokeCount() {
  return pendingStrokeCount;
}

function setPendingStrokeCount(count) {
  pendingStrokeCount = count;
  notify({ type: "pending-count", count });
}

export function submitStroke(stroke) {
  setPendingStrokeCount(pendingStrokeCount + 1);
  const result = pendingSubmission.then(() => submitStrokeWithRetry(stroke));
  // Swallowed here so one failed submission doesn't break the chain for
  // whatever's queued after it -- the caller still sees the real rejection.
  pendingSubmission = result.catch(() => {});
  result.finally(() => {
    setPendingStrokeCount(pendingStrokeCount - 1);
  });
  return result;
}

async function submitStrokeNow(stroke) {
  const response = await fetch("/api/wall/strokes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stroke),
    // Lets an already-dispatched request actually finish server-side even if
    // the page unloads mid-request, instead of the browser just cancelling
    // it -- doesn't help a chunk still waiting its turn in pendingSubmission,
    // only one that's already past that point (see getPendingStrokeCount).
    keepalive: true,
  });
  if (!response.ok) {
    throw new Error(`Stroke submission failed: ${response.status} ${response.statusText}`);
  }
  const result = await response.json();

  // No local notify() here, deliberately -- the server broadcasts this same
  // stroke back to every connected client, including the one that just
  // submitted it (see service/liveUpdates.js). wall.jsx's subscription
  // already treats "what I just painted" and "what a peer just painted"
  // identically; notifying here too would just double-apply our own stroke.
  return result;
}

/** { paletteIndex, username, paintedAt } for one pixel, or null if unpainted. */
export async function getPixelOwner(x, y) {
  const response = await fetch(`/api/wall/pixel/${x}/${y}`);
  return response.json();
}

/** Subscribes to live updates. Returns an unsubscribe function for a useEffect cleanup. */
export function subscribe(callback) {
  subscribers.add(callback);
  return () => subscribers.delete(callback);
}

// Parallel arrays instead of an array of {x,y,paletteIndex} objects --
// avoids repeating those three key names per pixel, which is most of the
// weight in a full avatar sent as one request (unlike wall strokes, which
// arrive in small chunks). ~70% smaller on the wire for a densely-painted
// avatar; the array-of-objects shape stays the in-memory/storage format
// everywhere else, this conversion only happens at the fetch boundary.
function toParallelArrays(pixels) {
  return {
    xs: pixels.map((p) => p.x),
    ys: pixels.map((p) => p.y),
    palette: pixels.map((p) => p.paletteIndex),
  };
}

/** Parallel-arrays {xs, ys, palette} -> [{x, y, paletteIndex}, ...]. Shared
 * by avatars and the bulk wall fetch -- same wire shape either way. */
export function fromParallelArrays({ xs, ys, palette }) {
  return xs.map((x, i) => ({ x, y: ys[i], paletteIndex: palette[i] }));
}

export async function saveAvatar(pixels) {
  await fetch("/api/avatar", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toParallelArrays(pixels)),
  });
}

/** @returns {{x:number,y:number,paletteIndex:number}[]|null} this user's saved avatar, or null if none saved yet. */
export async function loadAvatar(username) {
  const response = await fetch(`/api/avatar/${username}`);
  const data = await response.json();
  return data ? fromParallelArrays(data) : null;
}

// Generic FIFO-capped-per-username localStorage store, so an unbounded
// stream of new usernames (anyone can "log in" as a new one) can't balloon
// storage -- oldest-tracked username gets evicted first once maxUsers is
// hit, regardless of recent use.
function createPerUserStore(storageKeyPrefix, usersListKey, maxUsers) {
  function loadTrackedUsers() {
    try {
      const raw = localStorage.getItem(usersListKey);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function save(username, value) {
    try {
      localStorage.setItem(storageKeyPrefix + username, JSON.stringify(value));
    } catch {
      return; // storage full/unavailable -- fine for a mock
    }

    const trackedUsers = loadTrackedUsers();
    if (trackedUsers.includes(username)) {
      return; // already tracked -- FIFO position doesn't change on re-save
    }

    trackedUsers.push(username);
    if (trackedUsers.length > maxUsers) {
      const evicted = trackedUsers.shift(); // oldest-tracked username, evicted first
      try {
        localStorage.removeItem(storageKeyPrefix + evicted);
      } catch {
        // fine
      }
    }

    try {
      localStorage.setItem(usersListKey, JSON.stringify(trackedUsers));
    } catch {
      // fine -- the value itself already saved above either way
    }
  }

  function load(username) {
    try {
      const raw = localStorage.getItem(storageKeyPrefix + username);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  return { save, load, listUsers: loadTrackedUsers };
}

const quickSwatchStore = createPerUserStore("paintwall-quickswatches-", "paintwall-quickswatches-users", 10);

/** @param {string} username  @param {number[]} paletteIndices */
export function saveQuickSwatches(username, paletteIndices) {
  quickSwatchStore.save(username, paletteIndices);
}

/** @param {string} username  @returns {number[] | null} */
export function loadQuickSwatches(username) {
  return quickSwatchStore.load(username);
}

/**
 * Every painter's XP standing, sorted highest first -- "Top Artists" reads
 * straight from this. Only users who've actually painted show up; the
 * server excludes anyone with 0 xp.
 */
export async function getLeaderboard() {
  const response = await fetch("/api/leaderboard");
  return response.json();
}

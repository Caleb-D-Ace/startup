// In-memory session + xp cache. verifyAuth runs on every protected request,
// and a plain database.getUserByToken() read was itself measured at
// 0.7-1.8s against this project's database -- not just the pixel write
// path. Resolving an already-seen token from here instead skips that read
// entirely; xp gains are applied here immediately too and flushed to Mongo
// on the same kind of periodic batch as pixelBuffer.js, instead of an
// awaited updateUser() per stroke.
//
// Tradeoff: same as pixelBuffer.js -- an ungraceful crash between flushes
// loses up to FLUSH_INTERVAL_MS of xp gains (the pixels themselves are
// still durable or not entirely independently, per pixelBuffer.js).
const database = require('./database');

const FLUSH_INTERVAL_MS = 1500;

const usernameByToken = new Map(); // token -> username
const liveState = new Map(); // username -> { xp, lastActive }
const dirtyUsernames = new Set(); // usernames with xp/lastActive not yet flushed to Mongo

/** Called right after a login/create mints a token, and as a fresh-process
 * cache-miss fallback in resolveUser -- either way, `user` is a document
 * just read from (or written to) Mongo, so it's known-fresh. */
function cacheSession(token, user) {
  usernameByToken.set(token, user.username);
  // Guard, not an overwrite: a second login for a username already cached
  // (another device, or a cache-miss fallback after xp has since accrued
  // in memory) must not clobber fresher in-memory state with this read's
  // possibly-stale snapshot.
  if (!liveState.has(user.username)) {
    liveState.set(user.username, { xp: user.xp ?? 0, lastActive: user.lastActive ?? Date.now() });
  }
}

/** Called on logout -- without this, a revoked token would keep resolving
 * successfully from this cache for the rest of the process's lifetime
 * instead of correctly failing verifyAuth on its next use. */
function dropToken(token) {
  usernameByToken.delete(token);
}

/** @returns {Promise<{username:string, xp:number, lastActive:number}|null>}
 * a lightweight req.user-shaped view. Falls back to a real DB read (and
 * seeds the cache from it) for a token this process hasn't seen yet, e.g.
 * right after a restart. */
async function resolveUser(token) {
  const cachedUsername = usernameByToken.get(token);
  if (cachedUsername) {
    return { username: cachedUsername, ...liveState.get(cachedUsername) };
  }
  const user = await database.getUserByToken(token);
  if (!user) {
    return null;
  }
  cacheSession(token, user);
  return { username: user.username, ...liveState.get(user.username) };
}

/** Applies an xp gain in memory immediately and marks it for the next
 * flush. @returns {number} the user's new total xp. */
function addXp(username, amount, lastActive) {
  const current = liveState.get(username) ?? { xp: 0, lastActive };
  const xp = current.xp + amount;
  liveState.set(username, { xp, lastActive });
  dirtyUsernames.add(username);
  return xp;
}

async function flush() {
  if (dirtyUsernames.size === 0) {
    return;
  }
  const usernames = Array.from(dirtyUsernames);
  dirtyUsernames.clear();
  await Promise.all(
    usernames.map((username) => {
      const state = liveState.get(username);
      return database.updateUser(username, { xp: state.xp, lastActive: state.lastActive }).catch((err) => {
        dirtyUsernames.add(username); // retry next tick
        console.error(`Failed to flush xp for ${username}:`, err);
      });
    })
  );
}

function startAutoFlush() {
  setInterval(() => {
    flush().catch((err) => console.error('Unexpected xp flush error:', err));
  }, FLUSH_INTERVAL_MS);
}

module.exports = { cacheSession, dropToken, resolveUser, addXp, flush, startAutoFlush };

const { MongoClient, ServerApiVersion } = require('mongodb');
const config = require('./dbConfig.json');
const url = `mongodb+srv://${config.userName}:${config.password}@${config.hostname}`;

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(url, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});
const db = client.db('paintwall');
// User collection: { username, password, tokens, xp, lastActive, profile }
const userCollection = db.collection('users');
// Pixel collection: { _id: "x,y", paletteIndex, userID, paintedAt } -- the
// permanent attribution record (who painted this cell, and when). Only ever
// read one document at a time (the per-pixel inspector), never in bulk, so
// this was never the thing that crashed the server.
const pixelCollection = db.collection('pixels')
// Canvas collection: a single document { _id: 'wall', data: Binary } holding
// the *whole* wall as one packed buffer -- a cache of current render state,
// not a second source of truth (the pixel collection above remains the real
// historical record). This is what startup loads instead of streaming
// hundreds of thousands of individual pixel documents.
const canvasCollection = db.collection('canvas');
const CANVAS_DOC_ID = 'wall';

// getPixelsSince() below filters on paintedAt -- without this index it'd be
// a full collection scan same as getCanvas(). createIndex is a no-op if the
// index already exists, so calling it unconditionally at startup is safe.
pixelCollection.createIndex({ paintedAt: 1 }).catch((err) => {
  console.error('Failed to create paintedAt index:', err);
});

// --- Users ---

/** @returns {object|null} the user document for this username, or null if none exists */
async function getUserByUsername(username) {
  return userCollection.findOne({username: username});
}

/**
 * @returns {object|null} the user document whose tokens array contains this
 * token, or null. Mongo matches an array-field query like this against any
 * element of the array automatically -- no special operator needed.
 */
async function getUserByToken(token) {
  return userCollection.findOne({tokens: token});
}

/** Inserts a brand-new user document. */
async function addUser(user) {
  await userCollection.insertOne(user);
}

/**
 * Writes changes to an existing user document back to the database.
 * Known inefficiency, accepted for now: this is a whole-document
 * write, not a targeted $push/$pull/$inc -- fine for this project's scale,
 * worth revisiting (a race on concurrent updates to the same user) later.
 */
// Changes: { xp: newXP, lastActive: now }
async function updateUser(username, changes) {
  await userCollection.updateOne({ username: username }, { $set: changes });
}

// --- Avatars ---

/** @returns {{x:number,y:number,paletteIndex:number}[]|null} this user's saved avatar pixels, or null if none saved yet */
async function getUserAvatar(username) {
  const user = await userCollection.findOne({ username: username }, { projection: { profile: 1, _id: 0 } });
  return user?.profile ?? null; // this is a cool bit of syntax. '?' handles null user, '??' handles nonexistent avatars.
}

/** Saves/overwrites this user's avatar pixel data. */
async function saveUserAvatar(username, pixels) {
  await userCollection.updateOne({ username: username }, { $set: { profile: pixels } });
}

// --- Wall / pixels ---

/** @returns {object|null} the pixel document at (x, y), or null if unpainted */
async function getPixel(x, y) {
  return pixelCollection.findOne({ _id: `${x},${y}` });
}

/**
 * @returns {Buffer|null} the persisted packed canvas buffer, or null if none
 * has been saved yet (a brand-new install, or right after clearCanvas()).
 * Binary fields round-trip through this driver as a BSON `Binary` wrapper,
 * not a raw Buffer -- `.buffer` is where the actual bytes live.
 */
async function getCanvasBlob() {
  const doc = await canvasCollection.findOne({ _id: CANVAS_DOC_ID });
  return doc ? Buffer.from(doc.data.buffer) : null;
}

/**
 * Overwrites the persisted canvas buffer wholesale, not a diff -- the
 * caller (snapshot.js) already holds the full, authoritative current state
 * in memory, so this is purely a durability snapshot for surviving a
 * restart, not something this module needs to merge or interpret.
 */
async function saveCanvasBlob(buffer) {
  await canvasCollection.updateOne({ _id: CANVAS_DOC_ID }, { $set: { data: buffer } }, { upsert: true });
}

/**
 * @param {number} timestamp
 * @returns {object[]} every pixel painted after `timestamp` -- the delta a
 * client needs after loading a snapshot rendered at that time, instead of
 * the whole collection. Needs the paintedAt index above to stay cheap as the
 * collection grows.
 */
async function getPixelsSince(timestamp) {
  return pixelCollection.find({ paintedAt: { $gt: timestamp } }, { projection: { paletteIndex: 1 } }).toArray();
}

/**
 * Upserts a batch of pixels in one round trip (one bulkWrite, not one
 * network call per cell) -- insert-or-overwrite per cell, since repainting
 * an already-painted cell is normal, expected behavior here.
 * @param {{x:number, y:number, paletteIndex:number, userID:string, paintedAt:number}[]} pixels
 */
async function addPixels(pixels) {
  if (pixels.length === 0) {
    return;
  }
  const operations = pixels.map((pixel) => ({
    updateOne: {
      filter: { _id: `${pixel.x},${pixel.y}` },
      update: { $set: { paletteIndex: pixel.paletteIndex, userID: pixel.userID, paintedAt: pixel.paintedAt } },
      upsert: true,
    },
  }));
  await pixelCollection.bulkWrite(operations);
}

/** Deletes every pixel document -- wipes the wall. */
async function clearCanvas() {
  await pixelCollection.deleteMany({});
}

// --- Leaderboard ---

/** @returns {object[]} users with xp > 0, sorted descending by xp */
async function getLeaderboard() {
  return userCollection
    .find({ xp: { $gt: 0 } }, { projection: { username: 1, xp: 1, lastActive: 1, _id: 0 } })
    .sort({ xp: -1 })
    .toArray();
}

module.exports = {
  getUserByUsername,
  getUserByToken,
  addUser,
  updateUser,
  getUserAvatar,
  saveUserAvatar,
  getPixel,
  getCanvasBlob,
  saveCanvasBlob,
  getPixelsSince,
  addPixels,
  clearCanvas,
  getLeaderboard,
};


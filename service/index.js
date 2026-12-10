const express = require ('express');
const bcrypt = require ('bcryptjs');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');
const { rasterizeStroke, getLevel } = require('./gameLogic');
const database = require ('./database');
const snapshot = require('./snapshot');
const pixelBuffer = require('./pixelBuffer');
const userCache = require('./userCache');
const liveUpdates = require('./liveUpdates');
const { WebSocketServer } = require('ws');

const app = express();
const port = process.argv.length > 2 ? process.argv[2] : 4000;
app.use(express.static('public'));
// Default 100kb is too small for an avatar save -- it sends its whole
// pixel list in one request, unlike wall strokes which arrive in small
// chunks. 5mb comfortably covers even a densely-painted 400x400 avatar.
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());

const authCookieName = 'token';

// Duplicated from canvasApi.js rather than imported -- that module touches
// window/localStorage and would crash under Node. These two numbers are
// simple enough that copying them carries far less drift risk than
// reimplementing the actual rasterization algorithm would.
const CANVAS_WIDTH = 1280;
const CANVAS_HEIGHT = 720;

// Caps how often one username's painting broadcasts an activity
// notification -- a fast drag submits a chunk every ~28px/250ms, which
// would otherwise flood every connected viewer's feed with repeats. Lives
// here (not per-client) because the notification itself is now broadcast to
// everyone -- a per-client throttle would let every viewer decide
// differently whether a given stroke was "new" activity.
const ACTIVITY_THROTTLE_MS = 5000;
const lastActivityAt = new Map(); // username -> timestamp of its last broadcast activity notification

// Mints a fresh token for this login, remembers it on the user (so several
// browsers/devices can be logged in as the same user at once), and sets it
// as an httpOnly cookie so client JS never has direct access to it.
async function createSession(res, user) {
  const token = uuidv4();
  user.tokens.push(token);
  await database.updateUser(user.username, { tokens: user.tokens });
  userCache.cacheSession(token, user);
  res.cookie(authCookieName, token, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    secure: true,
    httpOnly: true,
    sameSite: 'strict',
  });
}

// Shared by every "who is this user" response (create, login, user/me) so
// the header's xp/level is never stale -- without this, a returning user
// would see 0 xp right after logging in, until their next stroke response
// happened to carry the real value.
function userSummary(user) {
  const xp = user.xp ?? 0;
  return { username: user.username, xp, level: getLevel(xp) };
}

const apiRouter = express.Router();
app.use('/api', apiRouter);

// Register/log in a new user
apiRouter.post('/auth/create', async (req, res) => {
  const { username, password } = req.body;
  if (!username) {
    return res.status(400).send({ msg: 'Username (and password, if username has one) required' });
  }
  if (await database.getUserByUsername(username)) {
    return res.status(409).send({ msg: 'Existing user' });
  }

  const user = {
    username,
    password: await bcrypt.hash(password ?? '', 10),
    // One token per login, so the same user can be logged in from several browsers
    tokens: [],
  };
  await database.addUser(user);

  await createSession(res, user);
  res.send(userSummary(user));
});

// Log in an existing user
apiRouter.post('/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const user = await database.getUserByUsername(username);
  if (user && (await bcrypt.compare(password ?? '', user.password))) {
    await createSession(res, user);
    return res.send(userSummary(user));
  }
  res.status(401).send({ msg: 'Unauthorized' });
});

// Log out the current user
apiRouter.delete('/auth/logout', async (req, res) => {
  const token = req.cookies[authCookieName];
  const user = await database.getUserByToken(token);
  if (user) {
    const tokens = user.tokens.filter((t) => t !== token);
    await database.updateUser(user.username, { tokens });
  }
  // Without this, a revoked token would keep resolving successfully out of
  // userCache for the rest of the process's lifetime instead of correctly
  // failing verifyAuth on its very next use.
  userCache.dropToken(token);
  res.clearCookie(authCookieName);
  res.status(204).end();
});

// Middleware that rejects requests without a valid auth cookie. Resolves
// through userCache rather than a direct database.getUserByToken() read --
// that read alone was measured at 0.7-1.8s against this project's database,
// paid on every single protected request; userCache avoids it for any token
// this process has already seen (see userCache.js).
const verifyAuth = async (req, res, next) => {
  const token = req.cookies[authCookieName];
  const user = token ? await userCache.resolveUser(token) : null;
  if (user) {
    req.user = user;
    next();
  } else {
    res.status(401).send({ msg: 'Unauthorized' });
  }
};

// Returns who is logged in, so the frontend can restore state on reload
apiRouter.get('/user/me', verifyAuth, (req, res) => {
  res.send(userSummary(req.user));
});

// Parallel arrays on the wire instead of an array of {x,y,paletteIndex}
// objects -- ~70% smaller for a full avatar sent in one request. Database
// storage stays array-of-objects; this conversion only happens here, at
// the HTTP boundary.
function pixelsToParallelArrays(pixels) {
  return {
    xs: pixels.map((p) => p.x),
    ys: pixels.map((p) => p.y),
    palette: pixels.map((p) => p.paletteIndex),
  };
}

function parallelArraysToPixels({ xs, ys, palette }) {
  return xs.map((x, i) => ({ x, y: ys[i], paletteIndex: palette[i] }));
}

// Save a user's custom avatar into the database. Protected by authToken.
apiRouter.put('/avatar', verifyAuth, async (req, res) => {
  const { xs, ys, palette } = req.body;
  if (!Array.isArray(xs) || !Array.isArray(ys) || !Array.isArray(palette)) {
    return res.status(400).send({ msg: 'xs, ys, palette required' });
  }
  await database.saveUserAvatar(req.user.username, parallelArraysToPixels({ xs, ys, palette }));
  res.status(204).end();
});

// Gets a user's avatar out of the database
apiRouter.get('/avatar/:username', async (req, res) => {
  const avatar = await database.getUserAvatar(req.params.username);
  res.json(avatar ? pixelsToParallelArrays(avatar) : null);
});

// Reshapes the database's pixel documents into parallel arrays for the wire
// -- same idea as pixelsToParallelArrays, but starting from stored {_id,
// paletteIndex, userID, paintedAt} docs (x/y only live inside _id, "x,y")
// instead of {x,y,paletteIndex} objects. Drops userID/paintedAt entirely:
// the initial wall load never used them (gridToPixels on the client threw
// them straight away) -- the per-pixel inspector hits /wall/pixel/:x/:y for
// that instead -- so sending them for every one of tens of thousands of
// pixels on every load was pure waste.
function canvasToWallArrays(pixels) {
  const xs = [];
  const ys = [];
  const palette = [];
  pixels.forEach((pixel) => {
    const [x, y] = pixel._id.split(',').map(Number);
    xs.push(x);
    ys.push(y);
    palette.push(pixel.paletteIndex);
  });
  return { xs, ys, palette };
}

// Reshapes the database's returned pixel document into the frontend's expected shape
// {paletteIndex, username, paintedAt} or null
function formatPixel(pixel) {
  if (!pixel) {
    return null;
  }
  return {
    paletteIndex: pixel.paletteIndex,
    username: pixel.userID,
    paintedAt: pixel.paintedAt,
  };
}

// Current wall state, for initial page load, as a periodically-refreshed
// PNG snapshot (see snapshot.js) instead of every painted pixel as JSON --
// cheap to serve regardless of how large the wall gets, since this is
// always just the one cached buffer. The timestamp it was rendered at rides
// along as a header rather than a separate request, so the client can fetch
// /wall/since/:timestamp next for whatever's painted since. Public -- anyone
// can view the wall, logged in or not.
apiRouter.get('/wall/snapshot.png', (req, res) => {
  const { png, since } = snapshot.getSnapshot();
  res.set('X-Snapshot-Since', String(since));
  res.type('png').send(png);
});

// Pixels painted after `timestamp` -- the delta a client applies on top of
// the snapshot it just loaded, instead of refetching the whole wall. Served
// straight out of pixelBuffer's in-memory history when possible, so the
// normal page-load path (since = the latest snapshot's timestamp, at most
// snapshot.js's refresh interval old) never has to wait on a live Mongo
// query -- only a `since` older than this process's own uptime falls back
// to one. Public, same as the snapshot itself.
apiRouter.get('/wall/since/:timestamp', async (req, res) => {
  const since = Number(req.params.timestamp);
  const fromMemory = pixelBuffer.recentSince(since);
  const pixels = fromMemory ?? pixelBuffer.overlayRecent(await database.getPixelsSince(since));
  res.send(canvasToWallArrays(pixels));
});

// Get the currently selected pixel. Checked against the pending write buffer
// first (cheap, in-memory) -- a pixel painted in roughly the last
// FLUSH_INTERVAL_MS isn't durable in Mongo yet (see pixelBuffer.js).
apiRouter.get('/wall/pixel/:x/:y', async (req, res) => {
  const { x, y } = req.params;
  const pixel = pixelBuffer.get(Number(x), Number(y)) ?? (await database.getPixel(x, y));
  res.json(formatPixel(pixel));
});

// Submit a stroke. Protected -- painting requires a logged-in identity,
// which the server derives from the auth token instead of trusting a
// client-supplied username. Rasterizes, buffers the resulting pixels and
// xp gain (see pixelBuffer.js/userCache.js) instead of writing them to
// Mongo on the hot path, and responds with { pixels, username, xp, level }
// -- username is included at the top level (not just per-pixel) so the
// response is still meaningful when a stroke rasterizes to zero pixels.
apiRouter.post('/wall/strokes', verifyAuth, async (req, res) => {
  const { points, shape, size, density, paletteIndex } = req.body;
  if (!Array.isArray(points)) {
    return res.status(400).send({ msg: 'points required' });
  }

  const cells = rasterizeStroke({ points, shape, size, density }, CANVAS_WIDTH, CANVAS_HEIGHT);
  const paintedAt = Date.now();

  const pixels = cells.map(({ x, y }) => ({ x, y, paletteIndex, username: req.user.username }));
  const dbPixels = pixels.map((pixel) => ({ ...pixel, userID: pixel.username, paintedAt }));

  pixelBuffer.addPixels(dbPixels);
  const xp = userCache.addXp(req.user.username, pixels.length, paintedAt);

  liveUpdates.broadcast({ type: 'stroke', pixels, username: req.user.username });

  // One activity broadcast per submission, throttled per username.
  if (pixels.length > 0) {
    const lastNotifiedAt = lastActivityAt.get(req.user.username) ?? 0;
    if (paintedAt - lastNotifiedAt >= ACTIVITY_THROTTLE_MS) {
      lastActivityAt.set(req.user.username, paintedAt);
      const { x, y } = pixels[0];
      liveUpdates.broadcast({
        type: 'activity',
        username: req.user.username,
        message: `${req.user.username} painted near (${x}, ${y})`,
      });
    }
  }

  res.send({ pixels, username: req.user.username, xp, level: getLevel(xp) });
});

// Clears the wall. Protected -- powers the existing "Clear Canvas" testing
// button.
apiRouter.delete('/wall', verifyAuth, async (req, res) => {
  await database.clearCanvas();
  pixelBuffer.clear(); // otherwise a flush shortly after would resurrect whatever was still buffered
  await snapshot.clearSnapshot();
  liveUpdates.broadcast({ type: 'clear' });
  res.status(204).end();
});

// Leaderboard. Public -- database.getLeaderboard() already filters to xp > 0
// and sorts descending, matching the old in-memory behavior.
apiRouter.get('/leaderboard', async (req, res) => {
  const leaderboard = await database.getLeaderboard();
  res.send(leaderboard);
});

// Snapshot has to exist before the first request can be served, so this
// awaits one render up front rather than leaving the cache empty until the
// first periodic refresh fires.
async function start() {
  await snapshot.loadSnapshot();
  snapshot.startAutoRefresh();
  pixelBuffer.startAutoFlush();
  userCache.startAutoFlush();
  // Capture the underlying http.Server so the WebSocketServer below can
  // share this same port instead of opening a second listener.
  const httpServer = app.listen(port, () => {
    console.log(`Listening on port ${port}`);
  });

  // Attaches via the `server` option -- this makes it share httpServer's
  // existing port rather than listening on a new one of its own.
  const wss = new WebSocketServer({ server: httpServer });
  wss.on('connection', (socket) => {
    console.log('WebSocket client connected');
    liveUpdates.addClient(socket);
    socket.on('close', () => {
      console.log('WebSocket client disconnected');
    });
  });
}

start();
// Server-local copies of the pure stroke-rasterization and XP/leveling math
// from src/canvas/brush.js and src/canvas/xp.js. Not imported from there --
// deployService.sh only ships service/'s own files (plus the built
// frontend) to the production host, so a cross-directory `../src/canvas/...`
// import that works in local dev throws ERR_MODULE_NOT_FOUND the moment
// this runs from its real deployed location. These are small, pure, stable
// functions; keeping service/ self-contained is worth the duplication risk
// here. If brush.js's shape/physics or xp.js's leveling curve ever change,
// mirror the change here too.

// Deterministic spread generation using (dx, dy, size). Always
// hashes to the same value, in [0, 1). Mirrored from brush.js.
function hashToUnitInterval(a, b, c) {
  let h = (a * 374761393 + b * 668265263 + c * 2246822519) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  h = (h * 2654435761) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return h / 4294967296;
}

function getBrushCells(shape, size, cx, cy, density = 1) {
  const cells = [];
  const radiusSquared = size * size;
  const threshold = shape === 'airbrush' ? density : 1;
  for (let dy = -size; dy <= size; dy++) {
    for (let dx = -size; dx <= size; dx++) {
      if (dx * dx + dy * dy <= radiusSquared && hashToUnitInterval(dx, dy, size) < threshold) {
        cells.push({ x: cx + dx, y: cy + dy });
      }
    }
  }
  return cells;
}

function interpolatePoints(from, to, size) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.sqrt(dx * dx + dy * dy);
  const step = Math.max(1, Math.floor(size / 2));

  if (distance <= step) {
    return [{ x: Math.round(to.x), y: Math.round(to.y) }];
  }

  const steps = Math.ceil(distance / step);
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    points.push({
      x: Math.round(from.x + dx * t),
      y: Math.round(from.y + dy * t),
    });
  }
  return points;
}

function rasterizeStroke(stroke, canvasWidth, canvasHeight) {
  const { points, shape, size, density } = stroke;
  const seen = new Set();
  const cells = [];

  function addCell(x, y) {
    if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) {
      return;
    }
    const key = `${x},${y}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    cells.push({ x, y });
  }

  if (points.length === 0) {
    return cells;
  }

  getBrushCells(shape, size, points[0].x, points[0].y, density).forEach(({ x, y }) => addCell(x, y));

  for (let i = 1; i < points.length; i++) {
    interpolatePoints(points[i - 1], points[i], size).forEach((point) => {
      getBrushCells(shape, size, point.x, point.y, density).forEach(({ x, y }) => addCell(x, y));
    });
  }

  return cells;
}

const XP_LEVEL_BASE = 10000;
const XP_LEVEL_EXPONENT = 2.5;

function xpForLevel(level) {
  return Math.round(XP_LEVEL_BASE * Math.pow(level, XP_LEVEL_EXPONENT));
}

function getLevel(xp) {
  let level = 1;
  while (xpForLevel(level) <= xp) {
    level += 1;
  }
  return level;
}

// Mirrored from canvasApi.js's paletteIndexToHex, producing {r,g,b} directly
// instead of a hex string -- what the snapshot PNG renderer (snapshot.js)
// needs to write raw pixel bytes.
function paletteIndexToRgb(index) {
  const r3 = (index >> 5) & 0b111;
  const g3 = (index >> 2) & 0b111;
  const b2 = index & 0b11;
  return {
    r: Math.round((r3 / 7) * 255),
    g: Math.round((g3 / 7) * 255),
    b: Math.round((b2 / 3) * 255),
  };
}

module.exports = { rasterizeStroke, getLevel, paletteIndexToRgb };

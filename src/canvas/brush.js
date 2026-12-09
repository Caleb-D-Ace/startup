// Pure brush-shape + stroke-rasterization helpers. Shared by PaintCanvas
// (live optimistic drawing while dragging) and canvasApi.submitStroke
// (canonical persistence) so the two can never disagree about which pixels
// a given stroke actually touches.

// Submissions are serialized one-at-a-time app-wide (see canvasApi.js's
// pendingSubmission), so a chunk cadence much faster than round-trip latency
// to the server just builds an ever-growing backlog during a long drag --
// everything in it is in-memory only and vanishes if the page unloads before
// its turn comes up. Coarser than the original 28px/250ms trades a little
// responsiveness (how fresh xp/other-viewer updates are) for meaningfully
// fewer round trips per second of drawing.
export const CHUNK_DISTANCE_PX = 60; // "n" -- flush a chunk after the path travels this far
export const CHUNK_TIME_MS = 600; // ...or after this much time, whichever comes first

// Brush radius bounds, in pixels. MIN keeps a dab from shrinking to
// single-pixel precision (so painting over one specific pixel of someone
// else's work takes a deliberate zoomed-in effort, not an easy accident);
// MAX caps a single dab at 100px across so one stroke can't blot out a
// large area of the shared wall in an instant.
export const MIN_BRUSH_SIZE = 2;
export const MAX_BRUSH_SIZE = 40;

// Airbrush density slider bounds -- user-controlled coverage fraction, not
// derived from size.
export const MIN_AIRBRUSH_DENSITY = 0.05;
export const MAX_AIRBRUSH_DENSITY = 1;
export const DEFAULT_AIRBRUSH_DENSITY = 0.5;

// Deterministic stand-in for Math.random() -- same (dx, dy, size) always
// hashes to the same value, in [0, 1).
function hashToUnitInterval(a, b, c) {
  let h = (a * 374761393 + b * 668265263 + c * 2246822519) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  h = (h * 2654435761) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return h / 4294967296;
}

/**
 * The set of {x, y} canvas-pixel cells one brush dab covers, centered at
 * (cx, cy). 'round' fills the disc solid; 'airbrush' thins it out per
 * `density` (0-1, ignored for 'round'), for a spray-can texture.
 * @param {'round'|'airbrush'} shape
 * @param {number} size - brush radius in pixels
 * @param {number} cx
 * @param {number} cy
 * @param {number} [density] - defaults to 1 (solid)
 * @returns {{x: number, y: number}[]}
 */
export function getBrushCells(shape, size, cx, cy, density = 1) {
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

/**
 * Fills the gap between two points with intermediate points, spaced closely
 * enough that brush dabs from consecutive points overlap -- otherwise a
 * fast drag (sparse mousemove samples) leaves holes in the stroke.
 * @param {{x:number,y:number}} from
 * @param {{x:number,y:number}} to
 * @param {number} size - brush radius, used to pick a safe step spacing
 * @returns {{x:number,y:number}[]} intermediate points, NOT including `from`, including `to`
 */
export function interpolatePoints(from, to, size) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.sqrt(dx * dx + dy * dy);

  // Half the radius -- consecutive dabs' circles overlap comfortably rather
  // than just barely touching, with a floor of 1px so size:0 (single-pixel
  // dabs) still steps forward instead of stalling.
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

/**
 * Expands a stroke (or stroke chunk -- same shape either way) into the
 * full set of canvas-pixel cells it paints: interpolates gaps between
 * consecutive points, unions each point's brush dab, dedupes, and clips to
 * the canvas bounds.
 * @param {{points: {x:number,y:number}[], shape: string, size: number, density?: number}} stroke
 * @param {number} canvasWidth
 * @param {number} canvasHeight
 * @returns {{x:number,y:number}[]}
 */
export function rasterizeStroke(stroke, canvasWidth, canvasHeight) {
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

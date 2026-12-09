import React, { useState, useEffect, useRef } from 'react';
import { BrushColorControl, useQuickSwatches } from '../canvas/BrushColorControl';
import { PaintCanvas, drawPixels } from '../canvas/PaintCanvas';
import {
  clearCanvasStateCache,
  fetchWallSnapshot,
  fetchPixelsSince,
  getPendingStrokeCount,
  getPixelOwner,
  subscribe,
  submitStroke,
  paletteIndexToHex,
  hexToPaletteIndex,
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
} from '../canvas/canvasApi';
import {
  MIN_BRUSH_SIZE,
  MAX_BRUSH_SIZE,
  MIN_AIRBRUSH_DENSITY,
  MAX_AIRBRUSH_DENSITY,
  DEFAULT_AIRBRUSH_DENSITY,
} from '../canvas/brush';
import { getColorSuggestions, jitterHex } from '../canvas/colorApi';
import { useAuth } from '../AuthContext';

const DEFAULT_BRUSH_SIZE = 5;
const DEFAULT_BRUSH_SHAPE = 'round';
const SUGGESTION_DEBOUNCE_MS = 400; // avoids firing a request per intermediate color while clicking around
const ACTIVITY_FEED_LIMIT = 15; // most-recent-first, capped so a long session doesn't grow this list unboundedly

export function Wall() {
  const { username, updateXp } = useAuth();
  const [quickColors, selectColor] = useQuickSwatches(username);
  const brushColor = quickColors[0];
  const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH_SIZE);
  const [brushShape, setBrushShape] = useState(DEFAULT_BRUSH_SHAPE);
  const [brushDensity, setBrushDensity] = useState(DEFAULT_AIRBRUSH_DENSITY);
  const [tool, setTool] = useState('brush'); // 'brush' | 'selection'

  // Painting requires an identity to attribute it to -- logged-out visitors
  // get the selection tool only (pan/inspect, no drawing), regardless of
  // whatever `tool` itself holds.
  const effectiveTool = username ? tool : 'selection';

  // `tool` itself resets to 'brush' at the moment of login -- so painting
  // is always immediately available right after logging in, not left
  // wherever the selection tool happened to be from an earlier session.
  // From there it behaves normally (switchable, preserved for the rest of
  // the session) until the next login.
  useEffect(() => {
    if (username) {
      setTool('brush');
    }
  }, [username]);

  // { hex, name }[] -- fetched from TheColorAPI, built around the current
  // brush color. null while loading (first load / mid-debounce), 'error'
  // sentinel string on failure so the UI can tell "still loading" from
  // "the request actually failed" apart from a plain empty array.
  const [colorSuggestions, setColorSuggestions] = useState(null);
  const suggestionsRequestRef = useRef(0); // guards against a slow/older request overwriting a newer one

  // Shared by the auto-fetch effect below and the refresh button -- fires
  // one request for `hex` and applies the result only if nothing newer has
  // started since (the request-id guard), so a slow/stale response can't
  // clobber whatever's actually current.
  function fetchSuggestions(hex) {
    const requestId = ++suggestionsRequestRef.current;
    setColorSuggestions(null);

    getColorSuggestions(hex)
      .then((colors) => {
        if (requestId !== suggestionsRequestRef.current) {
          return;
        }
        // TheColorAPI's colors are arbitrary RGB; our palette only has 256
        // slots, so two visually-distinct suggestions can quantize to the
        // exact same paintable color. Showing both would be a confusing
        // duplicate once you can only ever pick one or the other.
        const seenPaletteIndices = new Set();
        const deduped = colors.filter((color) => {
          const paletteIndex = hexToPaletteIndex(color.hex);
          if (seenPaletteIndices.has(paletteIndex)) {
            return false;
          }
          seenPaletteIndices.add(paletteIndex);
          return true;
        });
        setColorSuggestions(deduped);
      })
      .catch(() => {
        if (requestId === suggestionsRequestRef.current) {
          setColorSuggestions('error');
        }
      });
  }

  // Debounced and re-triggered on every brushColor change -- matches the
  // toolbar copy's "based on the currently selected color." The debounce
  // keeps clicking through several swatches quickly from firing a network
  // request per intermediate color.
  useEffect(() => {
    const timer = setTimeout(() => fetchSuggestions(paletteIndexToHex(brushColor)), SUGGESTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [brushColor]);

  // A scheme request is deterministic for a fixed hex -- re-asking for the
  // same color's complement returns the identical result. jitterHex gives
  // the refresh button something new to look at each click without
  // actually changing the selected brush color.
  function handleRefreshSuggestions() {
    fetchSuggestions(jitterHex(paletteIndexToHex(brushColor)));
  }

  // { x, y, clientX, clientY, owner } | null -- owner is whatever
  // getPixelOwner returned (null if that cell has never been painted).
  // clientX/clientY position the popover; see PaintCanvas's onInspectPixel.
  const [inspectedPixel, setInspectedPixel] = useState(null);

  // Held in a ref, mutated in place via push(), rather than React state --
  // a chunk commits every ~28px/250ms while dragging, and rebuilding this
  // from scratch on every one scales with the whole session's history
  // instead of just what's new. Starts empty; the effect below fills it in
  // once the real fetch resolves (see isLoading).
  const pixelsRef = useRef([]);

  // True until the initial snapshot+delta load below resolves -- shown as a
  // loading overlay over the canvas instead of painting from a stale cached
  // copy (see clearCanvasStateCache in the effect below).
  const [isLoading, setIsLoading] = useState(true);

  // pixelsRef.current is always the same array object (mutated, not
  // replaced), so PaintCanvas can't tell "something changed" from its
  // reference the way it normally would with React data -- this version
  // counter is the actual change signal instead.
  const [pixelsVersion, setPixelsVersion] = useState(0);

  // Bumped alongside pixelsVersion on a full replacement (not an append) --
  // PaintCanvas's resetToken, so it redraws fully even when the
  // replacement isn't shorter than what's already drawn.
  const [wallResetToken, setWallResetToken] = useState(0);

  // True until the initial snapshot+delta load below resolves. While it's
  // in flight, the subscribe effect also replays stroke/clear events into
  // fetchBufferRef so the fetch's eventual merge doesn't drop them.
  const fetchPendingRef = useRef(true);
  const fetchBufferRef = useRef([]);

  // Wipes any leftover stale-while-revalidate copy from before every load
  // started clearing it out, then loads the real wall and swaps it in: the
  // server's periodic PNG snapshot first (see snapshot.js), then whatever's
  // been painted since that snapshot was rendered, laid on top -- a snapshot
  // pixel repainted since may appear twice, once from each fetch, but the
  // delta's copy is concatenated after, so it wins on redraw regardless (see
  // drawPixels). Merged with fetchBufferRef rather than assigned outright,
  // since a stroke (including the user's own) can commit and get appended to
  // pixelsRef while this load is still in flight; a plain overwrite here
  // would silently erase it.
  useEffect(() => {
    let cancelled = false;
    clearCanvasStateCache();
    fetchWallSnapshot()
      .then(({ pixels: basePixels, since }) => fetchPixelsSince(since).then((deltaPixels) => basePixels.concat(deltaPixels)))
      .then((merged) => {
        if (cancelled) {
          return;
        }
        fetchBufferRef.current.forEach((event) => {
          merged = event.type === 'clear' ? [] : merged.concat(event.pixels);
        });
        fetchPendingRef.current = false;
        fetchBufferRef.current = [];
        pixelsRef.current = merged;
        setPixelsVersion((v) => v + 1);
        setWallResetToken((t) => t + 1);
        setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Distinct usernames seen this session, including yourself -- there's no
  // real presence tracking yet (no join/leave, pending the WebSocket
  // deliverable), so this is deliberately simple: a monotonically-growing
  // count of "who's shown up," not real live join/leave dynamics.
  const viewerUsernamesRef = useRef(new Set());
  const [viewerCount, setViewerCount] = useState(0);
  const [activityFeed, setActivityFeed] = useState([]);

  // AuthContext resolves username asynchronously, so this can't just be a
  // useRef lazy initializer -- re-seed whenever it actually changes.
  useEffect(() => {
    if (username && !viewerUsernamesRef.current.has(username)) {
      viewerUsernamesRef.current.add(username);
      setViewerCount(viewerUsernamesRef.current.size);
    }
  }, [username]);

  // Our own strokes flow through this same subscription rather than being
  // applied locally on submit -- treating "what I just painted" and "what a
  // peer just painted" identically keeps there from being two separate
  // code paths that could drift apart.
  useEffect(() => {
    const unsubscribe = subscribe((event) => {
      if (event.type === 'stroke') {
        const pixels = event.pixels.map(({ x, y, paletteIndex }) => ({ x, y, paletteIndex }));
        pixels.forEach((pixel) => pixelsRef.current.push(pixel));
        if (fetchPendingRef.current) {
          fetchBufferRef.current.push({ type: 'stroke', pixels });
        }
        setPixelsVersion((v) => v + 1);
        return;
      }

      if (event.type === 'activity') {
        const newMessages = [];
        if (!viewerUsernamesRef.current.has(event.username)) {
          viewerUsernamesRef.current.add(event.username);
          setViewerCount(viewerUsernamesRef.current.size);
          newMessages.push(`${event.username} joined the wall`);
        }
        newMessages.push(event.message);
        // "joined" reads naturally above "painted" for the same instant --
        // not reversed, since newMessages is already built in that order.
        setActivityFeed((prev) => [...newMessages, ...prev].slice(0, ACTIVITY_FEED_LIMIT));
        return;
      }

      if (event.type === 'clear') {
        pixelsRef.current = [];
        if (fetchPendingRef.current) {
          fetchBufferRef.current.push({ type: 'clear' });
        }
        setPixelsVersion((v) => v + 1);
        setInspectedPixel(null);
        return;
      }

      if (event.type === 'pending-count') {
        setPendingStrokeCount(event.count);
      }
    });
    return unsubscribe;
  }, []);

  // Stroke chunks are submitted one at a time (see canvasApi.js's
  // pendingSubmission) -- a long enough drag, or slow enough server, can
  // build up a backlog of chunks still waiting their turn. That backlog only
  // lives in memory, so reloading mid-backlog would otherwise silently throw
  // it away. Warn before that happens rather than let it vanish unnoticed.
  useEffect(() => {
    function handleBeforeUnload(event) {
      if (getPendingStrokeCount() > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // True once a chunk has failed to save after all retries -- surfaced
  // below the canvas so a persistence failure isn't purely silent. Cleared
  // on the next successful chunk rather than timed out, so it stays visible
  // for as long as the problem (and the resulting browser/database drift)
  // actually persists.
  const [strokeSaveError, setStrokeSaveError] = useState(false);

  // How many stroke chunks are still queued/in-flight (see canvasApi.js's
  // pendingStrokeCount) -- drives the "Saving..." indicator below the
  // canvas, so the beforeunload warning isn't the only sign a backlog exists.
  const [pendingStrokeCount, setPendingStrokeCount] = useState(0);

  const brush = { shape: brushShape, size: brushSize, density: brushDensity, paletteIndex: brushColor };

  // Snaps the suggestion's arbitrary RGB onto the nearest real palette
  // slot -- same hexToPaletteIndex a custom-picker pick or a quick swatch
  // resolves through, so adopting a suggestion is the exact same kind of
  // selection as any other color pick.
  function handleSelectSuggestion(hex) {
    selectColor(hexToPaletteIndex(hex));
  }

  async function handleStrokeChunk(chunk) {
    try {
      // submitStroke already retries a failed chunk a few times internally
      // (see canvasApi.js) before giving up.
      const { xp, level } = await submitStroke(chunk);
      updateXp(xp, level);
      setStrokeSaveError(false);
    } catch (err) {
      console.error('A stroke chunk failed to save after retries -- it is visible locally but was not persisted:', err);
      setStrokeSaveError(true);
    }
  }

  async function handleInspectPixel({ x, y, clientX, clientY }) {
    setInspectedPixel({ x, y, clientX, clientY, owner: await getPixelOwner(x, y) });
  }

  function handleCloseInspector() {
    setInspectedPixel(null);
  }

  // Exports from pixelsRef.current directly, not PaintCanvas's live DOM
  // canvas -- keeps PaintCanvas's "I just render what I'm given" contract
  // intact (no reaching into it via a forwarded ref), and it's the same
  // authoritative data either way. Built on a detached canvas (never
  // attached to the DOM -- not required for drawing or export) rather than
  // the real one so this can't interfere with whatever's on screen.
  async function handleSaveWall() {
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = CANVAS_WIDTH;
    exportCanvas.height = CANVAS_HEIGHT;
    const ctx = exportCanvas.getContext('2d');

    // JPEG has no alpha channel -- without an opaque fill first, every
    // never-painted pixel would otherwise come out black instead of blank.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    drawPixels(ctx, pixelsRef.current);

    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Paintwall-${timestamp}.jpg`;

    exportCanvas.toBlob(async (blob) => {
      if (!blob) {
        return;
      }

      // Chromium-only: the actual "choose where to save" file picker.
      // Firefox/Safari don't implement it at all, so this falls back to a
      // plain download link there -- that always goes wherever the
      // browser's own download setting points, which a webpage can't
      // override.
      if (window.showSaveFilePicker) {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: filename,
            types: [{ description: 'JPEG image', accept: { 'image/jpeg': ['.jpg'] } }],
          });
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          return;
        } catch (err) {
          if (err.name === 'AbortError') {
            return; // user cancelled the save dialog -- not a failure
          }
          // fall through to the standard download below
        }
      }

      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }, 'image/jpeg', 0.92);
  }

  return (
    <>
      {/* Application data placeholder: the live shared canvas */}
      <section id="canvas-section" className="panel">
        <h2>The Wall</h2>
        <p>Click any painted pixel to see who painted it and when.</p>
        <p>
          The canvas automatically updates in real-time as you paint on the wall. Select your brush and start painting!
        </p>
        {/* Side by side on wide viewports (toolbar sidebar left of the
            canvas, see .wall-layout); stacked toolbar-below-canvas below
            that breakpoint. */}
        <div className="wall-layout">
          <div className="wall-tools-panel">
            {/* Shown only on wide/sidebar viewports -- see .toolbar-heading-wide
                in app.css. Below that breakpoint, #toolbar's own copy further
                down (.toolbar-heading-narrow) takes over instead, keeping the
                original below-canvas layout's heading tucked inside the
                toolbar's own bordered box rather than floating above both it
                and the separate .wall-colors row. */}
            <h3 className="toolbar-heading toolbar-heading-wide">Drawing Tools</h3>

            <div className="wall-tools-row">
              <div id="toolbar" className="toolbar">
                <h3 className="toolbar-heading toolbar-heading-narrow">Drawing Tools</h3>

                <div className="toolbar-controls">
                  {username ? (
                    <>
                      <div id="tool-select" role="group" aria-label="Tool">
                        <button type="button" id="brush-tool-btn" aria-pressed={tool === 'brush'} onClick={() => setTool('brush')}>
                          Brush
                        </button>
                        <button
                          type="button"
                          id="selection-tool-btn"
                          aria-pressed={tool === 'selection'}
                          onClick={() => setTool('selection')}
                        >
                          Selection
                        </button>
                      </div>

                      <div className="field toolbar-push">
                        <label htmlFor="brush-style">Brush style</label>
                        <select
                          id="brush-style"
                          name="brush-style"
                          value={brushShape}
                          onChange={(event) => setBrushShape(event.target.value)}
                        >
                          <option value="round">Round</option>
                          <option value="airbrush">Airbrush</option>
                          {/* Not implemented yet -- brush.js/PaintCanvas don't support these shapes.
                          <option value="square">Square</option>
                          <option value="calligraphy">Calligraphy</option>
                          */}
                        </select>
                      </div>

                      <div className="slider-pair">
                        <div className="field">
                          <label htmlFor="brush-size">Brush size</label>
                          <input
                            type="range"
                            id="brush-size"
                            name="brush-size"
                            min={MIN_BRUSH_SIZE}
                            max={MAX_BRUSH_SIZE}
                            value={brushSize}
                            onChange={(event) => setBrushSize(Number(event.target.value))}
                          />
                        </div>

                        <div className="field">
                          <label htmlFor="brush-density">Density</label>
                          <input
                            type="range"
                            id="brush-density"
                            name="brush-density"
                            min={MIN_AIRBRUSH_DENSITY}
                            max={MAX_AIRBRUSH_DENSITY}
                            step="0.05"
                            value={brushDensity}
                            disabled={brushShape !== 'airbrush'}
                            onChange={(event) => setBrushDensity(Number(event.target.value))}
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <p id="login-to-draw-prompt">Log in to begin drawing!</p>
                  )}
                </div>
              </div>

              {username && (
                <div className="wall-colors">
                  <label id="color-picker-label">Brush color</label>
                  <BrushColorControl colors={quickColors} onSelect={selectColor} />
                </div>
              )}
            </div>
          </div>

          <div className="wall-canvas-area">
            <div id="canvas-scroll" className="canvas-scroll">
              <PaintCanvas
                id="paintwall-canvas"
                width={CANVAS_WIDTH}
                height={CANVAS_HEIGHT}
                pixels={pixelsRef.current}
                pixelsVersion={pixelsVersion}
                resetToken={wallResetToken}
                brush={brush}
                tool={effectiveTool}
                onStrokeChunk={handleStrokeChunk}
                onInspectPixel={handleInspectPixel}
              >
                Your browser does not support the canvas element. This is where the shared pixel
                wall will be rendered.
              </PaintCanvas>
            </div>

            {isLoading && (
              <div className="canvas-loading-overlay">
                <span>Loading&hellip;</span>
              </div>
            )}

            {pendingStrokeCount > 0 && (
              <p className="stroke-pending-indicator">Saving&hellip; ({pendingStrokeCount} pending)</p>
            )}

            {strokeSaveError && <p className="stroke-save-error">Error: Stroke not saved</p>}

            {inspectedPixel && (
              <>
                <div className="bubble-backdrop" onClick={handleCloseInspector}></div>
                <div className="pixel-inspector" style={{ left: inspectedPixel.clientX + 12, top: inspectedPixel.clientY + 12 }}>
                  <button type="button" className="bubble-close-btn" aria-label="Close" onClick={handleCloseInspector}>
                    &times;
                  </button>
                  {inspectedPixel.owner ? (
                    <p>
                      Painted by <strong>{inspectedPixel.owner.username}</strong>
                      <br />
                      {new Date(inspectedPixel.owner.paintedAt).toLocaleString()}
                    </p>
                  ) : (
                    <p>This pixel hasn&apos;t been painted yet.</p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Stays below the canvas regardless of viewport width -- not part
            of the sidebar on wide screens. */}
        <div className="wall-footer">
          <fieldset id="palette-fieldset">
            {colorSuggestions === 'error' ? (
              <p className="palette-suggestions-status">Couldn&apos;t reach TheColorAPI -- try again in a moment.</p>
            ) : colorSuggestions === null ? (
              <p className="palette-suggestions-status">Loading suggestions&hellip;</p>
            ) : (
              <ul id="palette-suggestions">
                {colorSuggestions.map((color) => (
                  <li key={color.hex}>
                    <button
                      type="button"
                      className="swatch suggested-color-btn"
                      style={{ backgroundColor: color.hex }}
                      onClick={() => handleSelectSuggestion(color.hex)}
                      aria-label={`Use ${color.name}, ${color.hex}`}
                    />
                    <span className="suggestion-name">{color.name}</span>
                    <span className="suggestion-hex">({color.hex})</span>
                  </li>
                ))}
              </ul>
            )}

            <div className="palette-footer-row">
              <button
                type="button"
                id="refresh-suggestions-btn"
                onClick={handleRefreshSuggestions}
                disabled={colorSuggestions === null}
              >
                Color Palette Suggestions
              </button>

              <p className="palette-credit">
                Colors suggested by <a href="https://www.thecolorapi.com/" target="_blank" rel="noopener">TheColorAPI</a>
              </p>
            </div>
          </fieldset>

          <button type="button" id="save-wall-btn" onClick={handleSaveWall}>Save Wall</button>
        </div>

        {/* Mobile-only: reveal the palette/activity panels without scrolling the page */}
        <div className="mobile-panel-toggles">
          <input type="checkbox" id="palette-toggle" className="panel-toggle-input" />
          <label htmlFor="palette-toggle" className="panel-toggle-btn">Palette</label>
          <label htmlFor="palette-toggle" className="panel-backdrop"></label>

          <input type="checkbox" id="activity-toggle" className="panel-toggle-input" />
          <label htmlFor="activity-toggle" className="panel-toggle-btn">Activity</label>
          <label htmlFor="activity-toggle" className="panel-backdrop"></label>
        </div>
      </section>

      {/* WebSocket data placeholder */}
      <section id="activity-section" className="panel">
        <h2>Live Activity</h2>
        <p><span id="live-user-count">{viewerCount}</span> people are viewing the wall right now.</p>
        <ul id="activity-feed">
          {activityFeed.length === 0 ? (
            <li>No activity yet &mdash; start painting!</li>
          ) : (
            activityFeed.map((message, index) => <li key={index}>{message}</li>)
          )}
        </ul>
      </section>
    </>
  );
}
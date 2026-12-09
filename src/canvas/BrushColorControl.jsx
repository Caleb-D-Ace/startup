// The brush color control that sits in the toolbar, to the right of the
// brush-size slider. Normally: all 9 quick swatches + a "Custom color..."
// button, arrayed horizontally on one line. colors[0] IS the selected
// color -- not a separately-tracked value that's merely kept in sync with
// it -- so it can never end up duplicated elsewhere in the row the way a
// separate "selectedIndex" could drift out of sync with the list. It
// renders larger, with an outline, so it's clearly the active one.
// Clicking any swatch re-runs that same priority reshuffle via onSelect.
//
// Below the toolbar's narrow-viewport breakpoint, where a full row of 10
// buttons no longer reasonably fits, this instead collapses to a single
// swatch-styled button that opens the same swatches in a speech-bubble
// popup -- the same mechanism as the custom-color picker below -- instead
// of wrapping or overflowing the toolbar row. Driven by matchMedia + a
// resize listener rather than a CSS breakpoint, since this needs to pick
// between two different React render paths, not just hide/show CSS.

import React, { useState, useEffect } from 'react';
import { saveQuickSwatches, loadQuickSwatches, paletteIndexToHex } from './canvasApi';
import { ColorPalettePicker } from './ColorPalettePicker';

const QUICK_SWATCH_COUNT = 9; // + 1 fixed "Custom color..." slot = 10 shown
const NARROW_BREAKPOINT_PX = 640; // matches app.css's existing 40rem toolbar tier

// Black, White, then the rest of the originally-requested vibrant colors
// (RGB332 indices).
const NAMED_SWATCHES = {
  black: 0,
  white: 255,
  red: 224,
  green: 28,
  blue: 3,
  yellow: 252,
  orange: 240,
  purple: 131,
  brown: 204,
};

/** Moves `value` to the front of `list` (de-duping its old position) and caps the result at `count` entries. */
function withPromoted(list, value, count) {
  return [value, ...list.filter((item) => item !== value)].slice(0, count);
}

const DEFAULT_BRUSH_COLOR = NAMED_SWATCHES.black;

// Wall.jsx and Profile.jsx both seed useQuickSwatches with this rather than
// declaring their own copy, so the two toolbars can't drift out of sync
// with each other either.
export const DEFAULT_QUICK_SWATCHES = withPromoted(Object.values(NAMED_SWATCHES), DEFAULT_BRUSH_COLOR, QUICK_SWATCH_COUNT);

/**
 * Owns the single list of quick-swatch colors -- list[0] is always "the
 * selected brush color." Persisted per-username; call `selectColor`
 * for every kind of color pick (quick swatch, custom picker, suggestion
 * adoption) so none of them can bypass the list and go stale against it.
 * @param {string|null} username
 * @returns {[number[], (paletteIndex: number) => void]}
 */
export function useQuickSwatches(username) {
  const [colors, setColors] = useState(DEFAULT_QUICK_SWATCHES);

  // username resolves asynchronously (AuthContext reads localStorage in
  // its own effect), so a plain useState initializer would always miss an
  // already-logged-in user's persisted list -- this re-loads whenever
  // username actually changes (including null -> real username on first
  // resolve, and switching users without a page reload).
  useEffect(() => {
    if (username) {
      setColors(loadQuickSwatches(username) ?? DEFAULT_QUICK_SWATCHES);
    } else {
      setColors(DEFAULT_QUICK_SWATCHES);
    }
  }, [username]);

  function selectColor(paletteIndex) {
    setColors((prev) => {
      const next = withPromoted(prev, paletteIndex, QUICK_SWATCH_COUNT);
      if (username) {
        saveQuickSwatches(username, next);
      }
      return next;
    });
  }

  return [colors, selectColor];
}

function useIsNarrow(breakpointPx) {
  const [isNarrow, setIsNarrow] = useState(
    () => window.matchMedia(`(max-width: ${breakpointPx}px)`).matches
  );

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${breakpointPx}px)`);
    function handleChange(event) {
      setIsNarrow(event.matches);
    }
    mql.addEventListener('change', handleChange);
    return () => mql.removeEventListener('change', handleChange);
  }, [breakpointPx]);

  return isNarrow;
}

/**
 * @param {number[]} colors - from useQuickSwatches; colors[0] is selected.
 * @param {(paletteIndex: number) => void} onSelect - from useQuickSwatches'
 *   selectColor. Called only once a pick is actually committed (immediately
 *   for a quick-swatch click; on close for the custom picker).
 */
export function BrushColorControl({ colors, onSelect }) {
  const isNarrow = useIsNarrow(NARROW_BREAKPOINT_PX);

  const [customPickerOpen, setCustomPickerOpen] = useState(false);
  const [swatchesPopupOpen, setSwatchesPopupOpen] = useState(false);

  // Live preview while the custom picker is open -- intentionally NOT
  // written into `colors` (and not persisted) until the panel closes, so
  // browsing the 256-color grid can't evict a real quick-swatch slot just
  // from looking. null whenever the picker isn't open/hasn't been touched.
  const [previewIndex, setPreviewIndex] = useState(null);
  const selectedIndex = previewIndex ?? colors[0];

  function handleSwatchClick(paletteIndex) {
    setPreviewIndex(null);
    onSelect(paletteIndex);
  }

  function handleCustomPickerSelect(paletteIndex) {
    setPreviewIndex(paletteIndex);
  }

  // Shared by the panel's own X button and clicking outside it (the
  // backdrop) -- commits whatever color was last live-previewed, then closes.
  function handleCustomPickerClose() {
    if (previewIndex !== null) {
      onSelect(previewIndex);
    }
    setPreviewIndex(null);
    setCustomPickerOpen(false);
  }

  // The actual swatch buttons + the Custom-color trigger -- shared between
  // the normal inline row and the narrow-viewport popup so they can never
  // drift out of sync with each other.
  function renderSwatchRow() {
    return (
      <div className="quick-swatch-row color-swatches">
        {colors.map((paletteIndex, index) => {
          const displayIndex = index === 0 ? selectedIndex : paletteIndex;
          return (
            <button
              key={index === 0 ? 'selected-slot' : paletteIndex}
              type="button"
              className={index === 0 ? 'swatch swatch-selected' : 'swatch'}
              style={{ backgroundColor: paletteIndexToHex(displayIndex) }}
              aria-pressed={displayIndex === selectedIndex}
              aria-label={paletteIndexToHex(displayIndex)}
              onClick={() => handleSwatchClick(displayIndex)}
            />
          );
        })}

        <div className="bubble-trigger-wrap">
          <button type="button" className="custom-color-btn" onClick={() => setCustomPickerOpen(true)}>
            Custom<br />color&hellip;
          </button>

          {customPickerOpen && (
            <>
              <div className="bubble-backdrop" onClick={handleCustomPickerClose}></div>
              <ColorPalettePicker
                selectedIndex={selectedIndex}
                onSelect={handleCustomPickerSelect}
                onClose={handleCustomPickerClose}
              />
            </>
          )}
        </div>
      </div>
    );
  }

  if (!isNarrow) {
    return <div className="brush-color-control">{renderSwatchRow()}</div>;
  }

  return (
    <div className="brush-color-control bubble-trigger-wrap">
      <button
        type="button"
        className="swatch swatches-popup-btn"
        style={{ backgroundColor: paletteIndexToHex(selectedIndex) }}
        aria-label={`Brush color: ${paletteIndexToHex(selectedIndex)}. Click to choose a different color.`}
        aria-expanded={swatchesPopupOpen}
        onClick={() => setSwatchesPopupOpen((prev) => !prev)}
      />

      {swatchesPopupOpen && (
        <div className="swatches-popup speech-bubble">
          <button
            type="button"
            className="bubble-close-btn"
            aria-label="Close"
            onClick={() => setSwatchesPopupOpen(false)}
          >
            &times;
          </button>
          {renderSwatchRow()}
        </div>
      )}
    </div>
  );
}

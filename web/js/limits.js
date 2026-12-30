// Value ranges shared by the parsers (as sanity checks while scanning for
// structures) and by the editor UI (as input bounds). Writing a value outside
// its parser range would make the structure unlocatable on the next read, so
// the UI must never allow it.

import { RESOURCE_MAX } from './codec.js';

export const LIMITS = {
  unitLevel:      [0, 100],
  unitAptitude:   [0, 100],
  unitUsedAp:     [0, 100],
  unitUsedUpg:    [0, 100],
  unitXp:         [0, 10_000_000],
  upgradeValue:   [-1000, 1000],
  upgradeEntries: 19,          // st.Unit.upgrades length (count+1 must be ≤ 20)
  traitEntries:   29,          // st.Unit.traits length (count+1 must be ≤ 30)
  skillEntries:   29,          // st.Unit.learntSkills length (count+1 must be ≤ 30)
  traitLevel:     [-1, 100],
  traitXp:        [0, 10_000_000],
  jobLevel:       [0, 100],
  salary:         [0, 100_000],
  pathLevel:      [0, 100],
  pathXp:         [0, 10_000_000],
  talentEntries:  500,         // st.player.Progress.learntMeta length
  itemLevel:      [0, 0x7fffffff],
  quantity:       [0, RESOURCE_MAX],
  f32:            [-999_999_999, 999_999_999],   // |v| < 1e9 sanity check
};

// Gear qualities the game knows: 0–3 stars, and 10, the red star of arena
// gear. Any other value makes st.item.Quality.scaleValue and getBasePrice
// throw ("Unknown quality"), so nothing else may be written.
export const RED_QUALITY = 10;
export const ITEM_QUALITIES = [0, 1, 2, 3, RED_QUALITY];

export const f32Sane = v => Number.isFinite(v) && Math.abs(v) < 1e9;

// Integer range a varint field can take without changing its encoded width.
// In-place patches can't grow or shrink the byte stream, so a field that is
// currently one byte (0..127) must stay in 0..127, and a five-byte field must
// stay outside it. Returns { min, max, width } where `width` is the required
// encoding width; callers validate with `fitsRange`.
export function inPlaceIntRange(cur, [lo, hi]) {
  if (cur >= 0 && cur < 0x80) return { min: Math.max(lo, 0), max: Math.min(hi, 0x7f), width: 1 };
  return { min: lo >= 0 ? Math.max(lo, 0x80) : lo, max: hi, width: 5 };
}

// Range for an int field that is re-encoded (spliced), so any width is fine.
export const anyWidthRange = ([lo, hi]) => ({ min: lo, max: hi, width: null });

export function fitsRange(v, { min, max, width }) {
  if (!Number.isInteger(v) || v < min || v > max) return false;
  if (width === 1) return v >= 0 && v < 0x80;
  if (width === 5) return !(v >= 0 && v < 0x80);
  return true;
}

// Nearest allowed value (used to clamp user input).
export function clampToRange(v, r) {
  if (!Number.isFinite(v)) return null;
  let x = Math.round(v);
  x = Math.min(r.max, Math.max(r.min, x));
  if (r.width === 5 && x >= 0 && x < 0x80) {
    // Inside the one-byte gap of a negative-capable field: snap to the
    // closer allowed side.
    x = x < 64 ? -1 : 0x80;
  }
  return x;
}

export function describeRange({ min, max, width }) {
  const fmt = n => n.toLocaleString('en-US');
  if (width === 5 && min < 0) return `${fmt(min)} to −1, or 128 to ${fmt(max)}`;
  return `${fmt(min)} to ${fmt(max)}`;
}

// In-game caps from data.cdb (MaxLevelLock, MaxJobLevel,
// PathMaxLevel). Inputs use these, widened to include whatever value
// the save already holds so existing data is never flagged.
export const GAME = {
  unitLevel:   [1, 15],
  jobLevel:    [0, 5],
  pathLevel:   [0, 12],
  // The game only limits the gear it generates (level 15); a higher level
  // scales the stats along the same curve and still only requires a level-15
  // unit. Stats grow about 25% a level, so the editor stops at 40: there the
  // largest bonus of any item is about a million, some 2000 times below what
  // a 32-bit integer holds (one alone would overflow past level 70). Level 0
  // or less means "use the default level".
  itemLevel:   [1, 40],
};
export const capped = (cur, game, parser) =>
  [Math.max(parser[0], Math.min(game[0], cur)), Math.min(parser[1], Math.max(game[1], cur))];

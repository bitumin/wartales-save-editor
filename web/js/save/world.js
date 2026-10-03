// Single-instance global blocks: st.player.Wanted (suspicion) and
// st.player.Progress (path levels / xp).

import {
  clidBytes, findAll, skipPersist, tryReadString, tryReadVarint, varintWidth,
  setVarint, viewOf,
} from '../codec.js';
import { f32Sane, LIMITS } from '../limits.js';

const WANTED_CLID   = clidBytes('7f80');
const PROGRESS_CLID = clidBytes('35a3');

const inRange = (v, [lo, hi]) => v >= lo && v <= hi;

// =========================================================
//  WANTED
// =========================================================
// Every field is fixed width (F32 or Bool), so all edits are in place.
export const WANTED_FIELDS = [
  { key: 'current',         label: 'Suspicion',         kind: 'f32'  },
  { key: 'delay',           label: 'Delay',             kind: 'f32'  },
  { key: 'active',          label: 'Active',            kind: 'bool' },
  { key: 'maxReached',      label: 'Max reached',       kind: 'bool' },
  { key: 'currentHeretic',  label: 'Heretic',           kind: 'f32'  },
  { key: 'usedStolenItems', label: 'Used stolen items', kind: 'f32'  },
];

function tryParseWanted(body, clidOff) {
  const view = viewOf(body);
  let p = skipPersist(body, clidOff + 2, { allowZero: false }); if (p == null) return null;
  if (p + 4 > body.length) return null;
  const out = { clid_off: clidOff };
  const f32 = key => {
    if (p + 4 > body.length) return false;
    out[key] = view.getFloat32(p, true); out[`${key}_off`] = p; p += 4;
    return true;
  };
  const bool = key => {
    if (p >= body.length || body[p] > 1) return false;
    out[key] = !!body[p]; out[`${key}_off`] = p; p += 1;
    return true;
  };
  f32('delay');
  let rv = tryReadVarint(body, p); if (!rv) return null;
  const reasons_p1 = rv[0]; p = rv[1];
  if (!(reasons_p1 >= 0 && reasons_p1 <= 50)) return null;
  for (let i = 0; i < reasons_p1 - 1; i++) {
    rv = tryReadVarint(body, p); if (!rv) return null;
    const bm = rv[0] - 1; p = rv[1];
    if (bm !== 0 && bm !== 1) return null;
    for (let k = 0; k < 2; k++) {                                   // count, fine
      rv = tryReadVarint(body, p); if (!rv) return null; p = rv[1];
    }
    if (bm & 1) {
      const rs = tryReadString(body, p); if (!rs) return null;
      if (rs[0] != null && rs[0].length > 40) return null;
      p = rs[1];
    }
    if (p + 4 > body.length) return null;
    p += 4;                                                         // time
  }
  rv = tryReadVarint(body, p); if (!rv) return null;
  const places_p1 = rv[0]; p = rv[1];
  if (!(places_p1 >= 0 && places_p1 <= 100)) return null;
  out.recentlySeenPlaces = [];
  for (let i = 0; i < places_p1 - 1; i++) {
    const rs = tryReadString(body, p); if (!rs || !rs[0] || rs[0].length > 40) return null;
    out.recentlySeenPlaces.push(rs[0]); p = rs[1];
  }
  if (!f32('current') || !f32Sane(out.current)) return null;
  if (!bool('active') || !bool('maxReached')) return null;
  if (!f32('currentHeretic') || !f32Sane(out.currentHeretic)) return null;
  if (!f32('usedStolenItems') || !f32Sane(out.usedStolenItems)) return null;
  return out;
}

export function findWanted(body) {
  for (const o of findAll(body, WANTED_CLID)) {
    const info = tryParseWanted(body, o);
    if (info) return info;
  }
  return null;
}

export function patchWantedField(body, info, key, newVal) {
  const spec = WANTED_FIELDS.find(f => f.key === key);
  if (!spec) return { ok: false, reason: `unknown Wanted field ${key}` };
  const off = info[`${key}_off`];
  if (spec.kind === 'f32') {
    if (!f32Sane(newVal)) return { ok: false, reason: `Wanted.${key}: ${newVal} out of range` };
    viewOf(body).setFloat32(off, newVal, true);
  } else body[off] = newVal ? 1 : 0;
  return { ok: true };
}

// =========================================================
//  PROGRESS (paths)
// =========================================================
function skipStrings(body, p, withValue) {
  const rv = tryReadVarint(body, p); if (!rv) return null;
  let [n_p1, q] = rv;
  if (!(n_p1 >= 0 && n_p1 <= 5000)) return null;
  for (let i = 0; i < n_p1 - 1; i++) {
    const rs = tryReadString(body, q); if (!rs || rs[0] == null || rs[0].length > 80) return null;
    q = rs[1];
    if (withValue === 'int') { const r = tryReadVarint(body, q); if (!r) return null; q = r[1]; }
    else if (withValue === 'byte') { if (q >= body.length) return null; q += 1; }
  }
  return q;
}

function tryParseProgress(body, clidOff) {
  let p = skipPersist(body, clidOff + 2); if (p == null) return null;
  // Nine string arrays / maps precede pathInfo.
  for (const v of [null, null, null, 'int', 'byte', 'byte', null, null, null]) {
    p = skipStrings(body, p, v);
    if (p == null) return null;
  }
  let rv = tryReadVarint(body, p); if (!rv) return null;
  const pi_p1 = rv[0]; p = rv[1];
  if (!(pi_p1 >= 0 && pi_p1 <= 100)) return null;
  const pathInfo = [];
  for (let i = 0; i < pi_p1 - 1; i++) {
    rv = tryReadVarint(body, p); if (!rv) return null;
    const bm = rv[0] - 1; p = rv[1];
    if (bm !== 0 && bm !== 1) return null;
    if (p >= body.length) return null;
    const completed = body[p++]; if (completed > 1) return null;
    const level_off = p;
    rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.pathLevel)) return null;
    const level = rv[0]; p = rv[1];
    let path = null;
    if (bm & 1) {
      const rs = tryReadString(body, p); if (!rs || !rs[0] || rs[0].length > 60) return null;
      path = rs[0]; p = rs[1];
    }
    const xp_off = p;
    rv = tryReadVarint(body, p); if (!rv || !inRange(rv[0], LIMITS.pathXp)) return null;
    pathInfo.push({ path, completed: !!completed, level, level_off, xp: rv[0], xp_off });
    p = rv[1];
  }
  return { clid_off: clidOff, pathInfo };
}

export function findProgress(body) {
  for (const o of findAll(body, PROGRESS_CLID)) {
    const info = tryParseProgress(body, o);
    if (info) return info;
  }
  return null;
}

export function patchPathField(body, prog, pathName, field, newVal) {
  const entry = prog.pathInfo.find(p => p.path === pathName);
  if (!entry) return { ok: false, reason: `path ${pathName}: not found` };
  const range = field === 'level' ? LIMITS.pathLevel : LIMITS.pathXp;
  if (!Number.isInteger(newVal) || newVal < range[0] || newVal > range[1])
    return { ok: false, reason: `path ${pathName}.${field}: ${newVal} out of range` };
  return { ok: true, old: entry[field], body: setVarint(body, entry[`${field}_off`], entry[field], newVal) };
}

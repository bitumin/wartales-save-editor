// Single-instance global blocks read from the save model: st.player.Wanted
// (suspicion), st.player.Progress (path levels / xp) and the game options.

import { readVarint, setVarint, tryReadString, viewOf } from '../codec.js';
import { f32Sane, LIMITS } from '../limits.js';
import { fieldOff, fieldType, f32, int, objFields } from './model.js';

// Every Wanted field is fixed width (F32 or Bool), so edits are in place.
export const WANTED_FIELDS = [
  { key: 'current',         label: 'Suspicion',         kind: 'f32'  },
  { key: 'delay',           label: 'Delay',             kind: 'f32'  },
  { key: 'active',          label: 'Active',            kind: 'bool' },
  { key: 'maxReached',      label: 'Max reached',       kind: 'bool' },
  { key: 'currentHeretic',  label: 'Heretic',           kind: 'f32'  },
  { key: 'usedStolenItems', label: 'Used stolen items', kind: 'f32'  },
];

export function findWanted(m) {
  const o = (m.byClass.get('st.player.Wanted') || [])[0];
  if (!o) return null;
  const out = { obj: o };
  for (const { key, kind } of WANTED_FIELDS) {
    const off = fieldOff(o, key);
    out[`${key}_off`] = off;
    out[key] = kind === 'f32' ? f32(m, off) : m.body[off] === 1;
  }
  return out;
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

// pathInfo: Array<{completed:Bool, level:Int, path:String, xp:Int}> — an
// anonymous object per entry: null-bits (path is the only nullable field),
// then the fields in order.
export function findProgress(m) {
  const o = (m.byClass.get('st.player.Progress') || [])[0];
  if (!o) return null;
  const b = m.body;
  let [n, p] = readVarint(b, fieldOff(o, 'pathInfo'));
  const pathInfo = [];
  for (let i = 0; i < n - 1; i++) {
    let bits; [bits, p] = readVarint(b, p);
    if (bits === 0) continue;
    const completed = b[p++] === 1;
    const level_off = p; let level; [level, p] = readVarint(b, p);
    let path = null;
    if ((bits - 1) & 1) { const rs = tryReadString(b, p); path = rs[0]; p = rs[1]; }
    const xp_off = p; let xp; [xp, p] = readVarint(b, p);
    pathInfo.push({ path, completed, level, level_off, xp, xp_off });
  }
  return { obj: o, pathInfo };
}

export function patchPathField(body, prog, pathName, field, newVal) {
  const entry = prog.pathInfo.find(p => p.path === pathName);
  if (!entry) return { ok: false, reason: `path ${pathName}: not found` };
  const range = field === 'level' ? LIMITS.pathLevel : LIMITS.pathXp;
  if (!Number.isInteger(newVal) || newVal < range[0] || newVal > range[1])
    return { ok: false, reason: `path ${pathName}.${field}: ${newVal} out of range` };
  return { ok: true, old: entry[field], body: setVarint(body, entry[`${field}_off`], entry[field], newVal) };
}

// =========================================================
//  GAME OPTIONS (st.GameState.options)
// =========================================================
// noScaling = true is "Region-locked" (enemy levels fixed per region);
// false is "Adaptive" (enemies scale with the troop).
export function findGameOptions(m) {
  const t = fieldType(m, m.root, 'options');
  const off = fieldOff(m.root, 'options');
  if (!t || off == null) return null;
  const { fields } = objFields(m, off, t);
  if (!fields || fields.noScaling == null) return null;
  return {
    noScaling: m.body[fields.noScaling] === 1, noScaling_off: fields.noScaling,
    difficultyFight: fields.difficultyFight != null ? int(m, fields.difficultyFight) : null,
    difficultySim: fields.difficultySim != null ? int(m, fields.difficultySim) : null,
  };
}

// The save header (a Haxe-serialized object shown by the game's load menu)
// mirrors some options as `y<len>:<key>` followed by t / f. Flip in place.
export function patchHeaderBool(header, key, value) {
  const tag = `y${key.length}:${key}`;
  const text = new TextDecoder('latin1').decode(header);
  const i = text.indexOf(tag);
  if (i < 0) return null;
  const at = i + tag.length;
  if (header[at] !== 0x74 && header[at] !== 0x66) return null;      // 't' / 'f'
  const out = new Uint8Array(header);
  out[at] = value ? 0x74 : 0x66;
  return out;
}

export const headerBool = (header, key) => {
  const tag = `y${key.length}:${key}`;
  const text = new TextDecoder('latin1').decode(header);
  const i = text.indexOf(tag);
  return i < 0 ? null : text[i + tag.length] === 't';
};

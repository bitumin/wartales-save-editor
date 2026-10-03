// Exact view of a save body, built from the hxbit walk: every object by uid
// with its byte range and field offsets, every later reference to it, and
// helpers to read fields and to tell whether a byte range can be removed
// without leaving dangling references.

import { readString, readVarint, viewOf } from '../codec.js';
import { walkSave } from './hxbit.js';

export function buildModel(body) {
  const w = walkSave(body);
  if (w.end !== body.length) throw new Error(`save read to ${w.end} of ${body.length} bytes`);
  const defs = new Map(), byClass = new Map();
  for (const o of w.objects) {
    defs.set(o.uid, o);
    if (!byClass.has(o.cls)) byClass.set(o.cls, []);
    byClass.get(o.cls).push(o);
  }
  const m = { body, header: w.header, objects: w.objects, defs, refs: w.refs, byClass };
  m.root = w.objects[0];
  m.player = refAt(m, fieldOff(m.root, 'player')).obj;
  return m;
}

export const field = (o, name) => o.fields.find(f => f.name === name);
export const fieldOff = (o, name) => field(o, name)?.off;
export function fieldEnd(o, name) {
  const i = o.fields.findIndex(f => f.name === name);
  return i + 1 < o.fields.length ? o.fields[i + 1].off : o.end;
}
export const str = (m, off) => readString(m.body, off)[0];
export const int = (m, off) => readVarint(m.body, off)[0];
export const bool = (m, off) => m.body[off] === 1;
export const f32 = (m, off) => viewOf(m.body).getFloat32(off, true);
export const strField = (m, o, name) => str(m, fieldOff(o, name));
export const intField = (m, o, name) => int(m, fieldOff(o, name));

// Reference at `off`: { uid, obj (its definition, wherever it is), def (the
// definition if it starts right here), end }.
export function refAt(m, off) {
  if (m.body[off] === 0) return { uid: 0, obj: null, def: null, end: off + 1 };
  const [uid, p] = readVarint(m.body, off);
  const obj = m.defs.get(uid) || null;
  const def = obj && obj.start === off ? obj : null;
  return { uid, obj, def, end: def ? def.end : p };
}

// Array<Serializable> at `off`: { count, items: [{ start, uid, obj, def, end }], end }.
export function refArray(m, off) {
  const [n, p0] = readVarint(m.body, off);
  let p = p0;
  const items = [];
  for (let i = 0; i < n - 1; i++) {
    const r = refAt(m, p);
    items.push({ start: p, ...r });
    p = r.end;
  }
  return { count: Math.max(0, n - 1), items, end: p };
}

// Objects are recorded in definition order, so their starts are ascending.
function firstObjectAtOrAfter(m, pos) {
  let lo = 0, hi = m.objects.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (m.objects[mid].start < pos) lo = mid + 1; else hi = mid; }
  return lo;
}

// Why [start, end) can't be deleted, or null when it can: an object defined
// inside the range is referenced from outside it (hxbit writes an object in
// full only the first time; later occurrences are bare uids).
export function removalBlocker(m, start, end) {
  for (let i = firstObjectAtOrAfter(m, start); i < m.objects.length && m.objects[i].start < end; i++) {
    const o = m.objects[i];
    const outside = (m.refs.get(o.uid) || []).find(([a]) => a < start || a >= end);
    if (outside) return { obj: o, at: outside[0] };
  }
  return null;
}

// Objects defined inside [start, end).
export function objectsIn(m, start, end) {
  const out = [];
  for (let i = firstObjectAtOrAfter(m, start); i < m.objects.length && m.objects[i].start < end; i++) out.push(m.objects[i]);
  return out;
}

// Innermost object containing byte `pos`, and the field it falls in.
export function locate(m, pos) {
  let best = null;
  for (let i = firstObjectAtOrAfter(m, pos + 1) - 1; i >= 0; i--) {
    const o = m.objects[i];
    if (o.start <= pos && pos < o.end) { best = o; break; }
  }
  // the scan above stops at the nearest preceding start; walk up parents if it doesn't contain pos
  if (!best) return null;
  const f = [...best.fields].reverse().find(x => x.off <= pos);
  return { obj: best, field: f?.name };
}

// Objects of class `cls` held directly in obj.field (defined there, or
// referenced there by uid) — not ones nested deeper inside other objects.
export function directIn(m, obj, fieldName, cls) {
  const start = fieldOff(obj, fieldName), end = fieldEnd(obj, fieldName);
  const out = [];
  const innermost = pos => {
    let o = null;
    for (let i = firstObjectAtOrAfter(m, pos + 1) - 1; i >= 0; i--) {
      const c = m.objects[i];
      if (c.start <= pos && pos < c.end) { o = c; break; }
      if (c.start < obj.start) break;
    }
    return o;
  };
  for (const o of m.byClass.get(cls) || []) {
    if (o.start >= start && o.start < end && o.parent?.uid === obj.uid) out.push({ at: o.start, obj: o });
  }
  for (const [uid, ranges] of m.refs) {
    const o = m.defs.get(uid);
    if (o?.cls !== cls) continue;
    for (const [a] of ranges) if (a >= start && a < end && innermost(a) === obj) out.push({ at: a, obj: o });
  }
  return out.sort((x, y) => x.at - y.at);
}

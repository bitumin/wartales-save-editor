// Schema-driven reader for hxbit save bodies.
//
// A save body written by hxbit's Serializer.endSave is:
//   "HXS", version byte,
//   table of used classes / enums / structs: name, 2-byte id, int32 checksum, … , null
//   int length + block of serialized hxbit.Schema objects (one per table entry):
//     01, isFinal:Bool, fieldsNames:Array<String>, fieldsTypes:Array<PropTypeDesc>
//   the object graph (starting with the player).
//
// The embedded schemas describe exactly how this save was written, so the
// object graph can be walked from start to end without guessing. Every object
// read is reported with its byte range, which lets the editor know precisely
// where each unit, item and field lives — including units stored inside
// other units.

import { concatBytes, encodeString, encodeVarint, readString, readVarint, spliceBytes, viewOf } from '../codec.js';

// hxbit.PropTypeDesc constructor order.
const PT = ['PInt', 'PFloat', 'PBool', 'PString', 'PBytes', 'PSerializable', 'PEnum', 'PMap', 'PArray',
  'PObj', 'PAlias', 'PVector', 'PNull', 'PUnknown', 'PDynamic', 'PInt64', 'PFlags', 'PCustom',
  'PSerInterface', 'POldStruct', 'PAliasCDB', 'PNoSave', 'PStruct'];

export const clidOf = name => {
  let v = 1;
  for (let i = 0; i < name.length; i++) v = (Math.imul(v, 223) + name.charCodeAt(i)) | 0;
  return 1 + ((v & 0x3FFFFFFF) % 65423);
};

// ---------------------------------------------------------------- header
export function readHeader(body) {
  let p = 0;
  let s; [s, p] = readString(body, p);
  if (s !== 'HXS') throw new Error('not an hxbit save body');
  const version = body[p++];
  const table = [];
  for (;;) {
    const [name, q] = readString(body, p); p = q;
    if (name == null) break;
    table.push({ name, id: (body[p] << 8) | body[p + 1], checksum: viewOf(body).getInt32(p + 2, true) });
    p += 6;
  }
  let len; [len, p] = readVarint(body, p);
  const schemaStart = p, contentStart = p + len;
  const schemas = new Map();
  for (const entry of table) {
    const entryStart = p;
    if (body[p] !== 0x01) throw new Error(`schema for ${entry.name}: unexpected byte 0x${body[p].toString(16)} @${p}`);
    p++;
    const isFinal = body[p++] === 1;
    let n; [n, p] = readVarint(body, p);
    const names = [];
    for (let i = 0; i < n - 1; i++) { let str; [str, p] = readString(body, p); names.push(str); }
    [n, p] = readVarint(body, p);
    const types = [];
    for (let i = 0; i < n - 1; i++) { let t; [t, p] = readTypeDesc(body, p); types.push(t); }
    schemas.set(entry.name, { name: entry.name, isFinal, fields: names.map((f, i) => ({ name: f, type: types[i] })), start: entryStart });
  }
  if (p !== contentStart) throw new Error(`schema block ends at ${p}, expected ${contentStart}`);
  return { version, table, schemas, schemaStart, contentStart };
}

// A class that has never been written to this save is missing from its class
// table, and the game can't read an object of a class the table doesn't list.
// The editor can list two itself, right after the base class data:
// - the lycanthrope class data (st.unit.UnitClassDataWerewolf), with the
//   table id, checksum and schema it has in every save that holds one — used
//   only when the base class data entry is the one those values were read
//   next to (same id and checksum, i.e. the same class layout);
// - the plagued class data (st.unit.UnitClassDataPlagued), which declares no
//   field of its own, exactly like the lycanthrope one, so its schema — and
//   the checksum taken over it — are the lycanthrope's; its table id is the
//   one the game leaves free between the base class data and the lycanthrope.
export const PLAGUED_CLASS = 'st.unit.UnitClassDataPlagued', WEREWOLF_CLASS = 'st.unit.UnitClassDataWerewolf';
const CLASS_AFTER = 'st.unit.UnitClassDataBase';
const BASE_REF = { id: 476, checksum: 1796962856 };
const WEREWOLF_REF = {
  checksum: 390523822,
  schema: Uint8Array.from('01000305756e6974056b696e6403060873742e556e697404'.match(/../g), x => parseInt(x, 16)),
};
const REGISTRABLE = { [WEREWOLF_CLASS]: 2, [PLAGUED_CLASS]: 1 };     // id offset from the base class data

// Where and how a class would be registered, or null when this save doesn't
// allow it (already there, or its table isn't laid out as expected).
function classRegistration(body, name) {
  const h = readHeader(body);
  if (!REGISTRABLE[name] || h.schemas.has(name)) return null;
  const at = h.table.findIndex(e => e.name === CLASS_AFTER), model = h.table.findIndex(e => e.name === WEREWOLF_CLASS);
  if (at < 0) return null;
  const id = h.table[at].id + REGISTRABLE[name];
  if (h.table.some(e => e.id === id)) return null;
  const starts = h.table.map(e => h.schemas.get(e.name).start).concat(h.contentStart);
  let checksum, schema;
  if (model >= 0) {
    if (h.table[model].id !== h.table[at].id + REGISTRABLE[WEREWOLF_CLASS]) return null;
    checksum = h.table[model].checksum; schema = body.slice(starts[model], starts[model + 1]);
  } else {
    if (h.table[at].id !== BASE_REF.id || h.table[at].checksum !== BASE_REF.checksum) return null;
    ({ checksum, schema } = WEREWOLF_REF);
  }
  return { h, at, id, checksum, schema, schemaAt: starts[at + 1] };
}
export const canRegisterClass = (body, name) => { try { return !!classRegistration(body, name); } catch { return false; } };
export const canRegisterPlaguedClass = body => canRegisterClass(body, PLAGUED_CLASS);

// Add the class to the save's class table and schema block.
export function registerClass(body, name) {
  const r = classRegistration(body, name);
  if (!r) throw new Error(`this save's class table can't take ${name}`);
  // walk the table again for byte positions: name, id (2 bytes), checksum (4 bytes) per entry
  let p = readString(body, 0)[1] + 1;
  for (let i = 0; i <= r.at; i++) p = readString(body, p)[1] + 6;
  const entry = new Uint8Array(6);
  entry[0] = r.id >> 8; entry[1] = r.id & 0xFF;
  new DataView(entry.buffer).setInt32(2, r.checksum, true);
  const lenOff = r.h.schemaStart - encodeVarint(r.h.contentStart - r.h.schemaStart).length;
  if (readVarint(body, lenOff)[0] !== r.h.contentStart - r.h.schemaStart) throw new Error('schema block length not where expected');
  // back to front, so earlier offsets stay valid
  body = spliceBytes(body, r.schemaAt, r.schemaAt, r.schema);
  body = spliceBytes(body, lenOff, r.h.schemaStart, encodeVarint(r.h.contentStart - r.h.schemaStart + r.schema.length));
  body = spliceBytes(body, p, p, concatBytes([encodeString(name), entry]));
  readHeader(body);                                           // must still parse
  return { body };
}
export const registerPlaguedClass = body => registerClass(body, PLAGUED_CLASS);

function readTypeDesc(b, p) {
  let ix; [ix, p] = readVarint(b, p);
  if (ix === 0) return [null, p];                            // enum schemas: constructors without a type
  const t = PT[ix - 1];
  if (!t) throw new Error(`bad PropTypeDesc ${ix} @${p - 1}`);
  const str = () => { let s; [s, p] = readString(b, p); return s; };
  const sub = () => { let d; [d, p] = readTypeDesc(b, p); return d; };
  switch (t) {
    case 'PSerializable': case 'PEnum': case 'PSerInterface': case 'PStruct': return [{ t, name: str() }, p];
    case 'PMap': { const k = sub(); const v = sub(); return [{ t, k, v }, p]; }
    case 'PArray': case 'PAlias': case 'PVector': case 'PNull': case 'PFlags': case 'PAliasCDB': case 'PNoSave':
      return [{ t, of: sub() }, p];
    case 'PObj': {
      let n; [n, p] = readVarint(b, p);
      const fields = [];
      for (let i = 0; i < n - 1; i++) {
        // each field is an anonymous {name, opt, type} object: null-bits byte(s) first
        let bits; [bits, p] = readVarint(b, p);
        const name = str();
        const opt = b[p++] === 1;
        const type = sub();
        fields.push({ name, opt, type, bits });
      }
      return [{ t, fields }, p];
    }
    case 'POldStruct': { const name = str(); let n; [n, p] = readVarint(b, p); const fields = []; for (let i = 0; i < n - 1; i++) { let bits; [bits, p] = readVarint(b, p); fields.push({ name: str(), opt: b[p++] === 1, type: sub() }); } return [{ t, name, fields }, p]; }
    default: return [{ t }, p];
  }
}

// ---------------------------------------------------------------- walker
const FIXED = new Set(['PInt', 'PFloat', 'PBool', 'PFlags', 'PInt64']);
const nullable = (f) => f.opt || !FIXED.has(f.type?.t);

// Walk the whole object graph. Returns { header, objects, refs, end } where
// each object is { uid, cls, start, clidOff, dataStart, end, parent,
// fields: [{ name, off }] } in the order objects are first written (parent =
// { uid, field } of the object whose field defined it), and refs maps each uid
// to the [start, end) ranges of every later reference to it. sites lists every
// non-null reference or definition in file order, with the type its field
// declares (which decides how a definition's class id is written): { start,
// end (of the uid), uid, declared, anyRef }. Throws with a byte offset on any
// structure it can't follow.
export function walkSave(body) {
  const header = readHeader(body);
  const { schemas } = header;
  // Known-type refs carry the class-name hash; interface / dynamic refs carry
  // the class's index in this save's class table.
  const byHash = new Map(header.table.map(t => [clidOf(t.name), t.name]));
  const byIndex = new Map(header.table.filter(t => t.id).map(t => [t.id, t.name]));
  const view = viewOf(body);
  const seen = new Set();
  const objects = [];
  const refs = new Map();
  const sites = [];
  let context = null;                           // { uid, field } being read
  let p = header.contentStart;

  const fail = msg => { throw new Error(`${msg} @0x${p.toString(16)}`); };
  const varint = () => { let v; [v, p] = readVarint(body, p); return v; };
  const str = () => { let s; [s, p] = readString(body, p); return s; };

  function ref(declared, anyRef) {
    const start = p;
    const uid = varint();
    if (uid === 0) return null;
    sites.push({ start, end: p, uid, declared, anyRef });
    if (seen.has(uid)) {
      if (!refs.has(uid)) refs.set(uid, []);
      refs.get(uid).push([start, p]);
      return { uid };
    }
    seen.add(uid);
    let cls = declared, clidOff = null;
    const sch = schemas.get(declared);
    if (anyRef || !sch || !sch.isFinal) {
      clidOff = p;
      const clid = (body[p] << 8) | body[p + 1];
      p += 2;
      cls = anyRef ? (byIndex.get(clid) ?? byHash.get(clid)) : (byHash.get(clid) ?? byIndex.get(clid));
      if (!cls) fail(`unknown class id 0x${clid.toString(16)} (declared ${declared})`);
    }
    const s = schemas.get(cls);
    if (!s) fail(`no schema for ${cls}`);
    const obj = { uid, cls, start, clidOff, dataStart: p, fields: [], parent: context };
    objects.push(obj);
    const outer = context;
    for (const f of s.fields) {
      obj.fields.push({ name: f.name, off: p });
      context = { uid, field: f.name };
      value(f.type);
    }
    context = outer;
    obj.end = p;
    return obj;
  }

  function enumValue(name) {
    const idx = body[p++];
    if (idx === 0) return;
    const sch = schemas.get(name);
    const ctor = sch?.fields[idx - 1];
    if (!sch) fail(`no schema for enum ${name}`);
    if (!ctor) fail(`enum ${name}: bad constructor ${idx - 1}`);
    if (ctor.type?.t === 'PObj') for (const f of ctor.type.fields) value(f.type);
  }

  function dynamic() {
    const tag = body[p++];
    switch (tag) {
      case 0: case 1: case 2: return;
      case 3: varint(); return;
      case 4: p += 4; return;
      case 5: { const n = varint(); for (let i = 0; i < n; i++) { str(); dynamic(); } return; }
      case 6: str(); return;
      case 7: { const n = varint(); for (let i = 0; i < n; i++) dynamic(); return; }
      case 8: { const n = varint(); if (n > 0) p += n - 1; return; }
      case 9: ref(null, true); return;
      case 10: { const name = str(); enumValue(name); return; }
      default: fail(`unknown Dynamic tag ${tag}`);
    }
  }

  function value(t) {
    if (!t) fail('missing type');
    switch (t.t) {
      case 'PInt': case 'PFlags': varint(); return;
      case 'PFloat': p += 4; return;
      case 'PBool': p += 1; return;
      case 'PInt64': p += 8; return;
      case 'PString': str(); return;
      case 'PBytes': { const n = varint(); if (n > 0) p += n - 1; return; }
      case 'PSerializable': ref(t.name, false); return;
      case 'PSerInterface': ref(t.name, true); return;
      case 'PEnum': enumValue(t.name); return;
      case 'PDynamic': dynamic(); return;
      case 'PNull':
        if (FIXED.has(t.of.t)) { if (body[p++]) value(t.of); }
        else value(t.of);
        return;
      case 'PArray': case 'PVector': { const n = varint(); for (let i = 0; i < n - 1; i++) value(t.of); return; }
      case 'PMap': { const n = varint(); for (let i = 0; i < n - 1; i++) { value(t.k); value(t.v); } return; }
      case 'PObj': {
        const bits = varint();
        if (bits === 0) return;                       // null object
        let ni = 0;
        for (const f of t.fields) {
          if (nullable(f)) { const present = ((bits - 1) >> ni) & 1; ni++; if (!present) continue; }
          value(f.type);
        }
        return;
      }
      case 'PAlias': case 'PAliasCDB': value(t.of); return;
      case 'PNoSave': return;
      case 'PStruct': { const s = schemas.get(t.name); if (!s) fail(`no schema for struct ${t.name}`); if (!body[p++]) return; for (const f of s.fields) value(f.type); return; }
      default: fail(`unsupported type ${t.t}`);
    }
  }

  ref('st.GameState', true);
  return { header, objects, refs, sites, end: p };
}

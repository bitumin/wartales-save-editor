// Minimal HashLink bytecode (HLB v4–v7) reader: strings, types, globals,
// natives and functions with decoded opcodes. Enough to inspect the game's
// classes and the code hxbit generates for them.
//
// Format reference: HashLink src/code.c (hl_code_read) and src/opcodes.h.

import fs from 'node:fs';

export const K = {
  VOID: 0, UI8: 1, UI16: 2, I32: 3, I64: 4, F32: 5, F64: 6, BOOL: 7, BYTES: 8, DYN: 9,
  FUN: 10, OBJ: 11, ARRAY: 12, TYPE: 13, REF: 14, VIRTUAL: 15, DYNOBJ: 16, ABSTRACT: 17,
  ENUM: 18, NULL: 19, METHOD: 20, STRUCT: 21, PACKED: 22, GUID: 23,
};

// [name, nargs] in opcode order; -1 = variable layout.
export const OPS = [
  ['Mov', 2], ['Int', 2], ['Float', 2], ['Bool', 2], ['Bytes', 2], ['String', 2], ['Null', 1],
  ['Add', 3], ['Sub', 3], ['Mul', 3], ['SDiv', 3], ['UDiv', 3], ['SMod', 3], ['UMod', 3],
  ['Shl', 3], ['SShr', 3], ['UShr', 3], ['And', 3], ['Or', 3], ['Xor', 3],
  ['Neg', 2], ['Not', 2], ['Incr', 1], ['Decr', 1],
  ['Call0', 2], ['Call1', 3], ['Call2', 4], ['Call3', 5], ['Call4', 6],
  ['CallN', -1], ['CallMethod', -1], ['CallThis', -1], ['CallClosure', -1],
  ['StaticClosure', 2], ['InstanceClosure', 3], ['VirtualClosure', 3],
  ['GetGlobal', 2], ['SetGlobal', 2], ['Field', 3], ['SetField', 3], ['GetThis', 2], ['SetThis', 2],
  ['DynGet', 3], ['DynSet', 3],
  ['JTrue', 2], ['JFalse', 2], ['JNull', 2], ['JNotNull', 2],
  ['JSLt', 3], ['JSGte', 3], ['JSGt', 3], ['JSLte', 3], ['JULt', 3], ['JUGte', 3],
  ['JNotLt', 3], ['JNotGte', 3], ['JEq', 3], ['JNotEq', 3], ['JAlways', 1],
  ['ToDyn', 2], ['ToSFloat', 2], ['ToUFloat', 2], ['ToInt', 2], ['SafeCast', 2], ['UnsafeCast', 2], ['ToVirtual', 2],
  ['Label', 0], ['Ret', 1], ['Throw', 1], ['Rethrow', 1], ['Switch', -1], ['NullCheck', 1],
  ['Trap', 2], ['EndTrap', 1],
  ['GetI8', 3], ['GetI16', 3], ['GetMem', 3], ['GetArray', 3], ['SetI8', 3], ['SetI16', 3], ['SetMem', 3], ['SetArray', 3],
  ['New', 1], ['ArraySize', 2], ['Type', 2], ['GetType', 2], ['GetTID', 2],
  ['Ref', 2], ['Unref', 2], ['Setref', 2],
  ['MakeEnum', -1], ['EnumAlloc', 2], ['EnumIndex', 2], ['EnumField', 4], ['SetEnumField', 3],
  ['Assert', 0], ['RefData', 2], ['RefOffset', 3], ['Nop', 0], ['Prefetch', 3], ['Asm', 3], ['Catch', 1],
];

export function readHlb(path) {
  const buf = fs.readFileSync(path);
  let off = 0;
  const u8 = () => buf[off++];
  const i32 = () => { const v = buf.readInt32LE(off); off += 4; return v; };
  // HashLink's own varint (not hxbit's).
  const idx = () => {
    const c = buf[off++];
    if (!(c & 0x80)) return c;
    if (!(c & 0x40)) { const v = ((c & 0x1f) << 8) | buf[off++]; return c & 0x20 ? -v : v; }
    const v = ((c & 0x1f) << 24) | (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2];
    off += 3;
    return c & 0x20 ? -v : v;
  };

  if (buf.toString('latin1', 0, 3) !== 'HLB') throw new Error('not a HashLink bytecode file');
  const version = buf[3]; off = 4;
  if (version < 4 || version > 7) throw new Error(`unsupported HLB version ${version}`);
  // v7: int32 file size + 16-byte build id.
  if (version >= 7) {
    if (i32() !== buf.length) throw new Error('truncated bytecode');
    off += 16;
  }
  const flags = idx(), hasDebug = !!(flags & 1);
  const nints = idx(), nfloats = idx(), nstrings = idx(), nbytes = version >= 5 ? idx() : 0;
  const ntypes = idx(), nglobals = idx(), nnatives = idx(), nfunctions = idx(), nconstants = idx();
  const entrypoint = idx();

  const ints = []; for (let i = 0; i < nints; i++) ints.push(i32());
  const floats = []; for (let i = 0; i < nfloats; i++) { floats.push(buf.readDoubleLE(off)); off += 8; }

  const readStrings = n => {
    const size = i32(), start = off; off += size;
    const out = []; let cur = start;
    for (let i = 0; i < n; i++) { const len = idx(); out.push(buf.toString('utf8', cur, cur + len)); cur += len + 1; }
    return out;
  };
  const strings = readStrings(nstrings);
  if (version >= 5) { const size = i32(); off += size; for (let i = 0; i < nbytes; i++) idx(); }
  if (hasDebug) readStrings(idx());   // debug file names

  const types = [];
  for (let t = 0; t < ntypes; t++) {
    const kind = u8(), ty = { kind };
    if (kind === K.OBJ || kind === K.STRUCT) {
      ty.name = strings[idx()]; ty.super = idx(); ty.global = idx();
      const nf = idx(), np = idx(), nb = idx();
      ty.fields = []; for (let i = 0; i < nf; i++) ty.fields.push({ name: strings[idx()], type: idx() });
      ty.protos = []; for (let i = 0; i < np; i++) ty.protos.push({ name: strings[idx()], findex: idx(), pindex: idx() });
      ty.bindings = []; for (let i = 0; i < nb; i++) ty.bindings.push({ field: idx(), findex: idx() });
    } else if (kind === K.FUN || kind === K.METHOD) {
      const n = u8(); ty.args = []; for (let i = 0; i < n; i++) ty.args.push(idx()); ty.ret = idx();
    } else if (kind === K.VIRTUAL) {
      const nf = idx(); ty.fields = []; for (let i = 0; i < nf; i++) ty.fields.push({ name: strings[idx()], type: idx() });
    } else if (kind === K.REF || kind === K.NULL || kind === K.PACKED) {
      ty.inner = idx();
    } else if (kind === K.ABSTRACT) {
      ty.name = strings[idx()];
    } else if (kind === K.ENUM) {
      ty.name = strings[idx()]; ty.global = idx();
      const nc = idx(); ty.constructs = [];
      for (let i = 0; i < nc; i++) { const name = strings[idx()]; const np = idx(); const params = []; for (let j = 0; j < np; j++) params.push(idx());
        const pnames = [];                                    // v7: parameter names (index + 1, 0 = none)
        if (version >= 7) for (let j = 0; j < np; j++) { const k = idx(); pnames.push(k ? strings[k - 1] : null); }
        ty.constructs.push({ name, params, pnames });
      }
    }
    types.push(ty);
  }

  const globals = []; for (let i = 0; i < nglobals; i++) globals.push(idx());
  const natives = [];
  for (let i = 0; i < nnatives; i++) natives.push({ lib: strings[idx()], name: strings[idx()], type: idx(), findex: idx() });

  const functions = [];
  for (let i = 0; i < nfunctions; i++) {
    const f = { type: idx(), findex: idx() };
    const nregs = idx(), nops = idx();
    f.regs = []; for (let r = 0; r < nregs; r++) f.regs.push(idx());
    f.ops = [];
    for (let o = 0; o < nops; o++) {
      const code = u8(); const [name, nargs] = OPS[code] || [];
      if (!name) throw new Error(`bad opcode ${code} in function ${f.findex}`);
      const op = { op: name };
      if (nargs >= 1) op.p1 = idx();
      if (nargs >= 2) op.p2 = idx();
      if (nargs >= 3) op.p3 = idx();
      if (nargs === 4) op.extra = [idx()];
      if (nargs > 4) { op.extra = []; for (let e = 0; e < nargs - 3; e++) op.extra.push(idx()); }
      if (nargs === -1) {
        if (name === 'Switch') {
          op.p1 = idx(); const n = idx(); op.extra = []; for (let e = 0; e < n; e++) op.extra.push(idx()); op.p3 = idx();
        } else {
          op.p1 = idx(); op.p2 = idx(); op.p3 = u8();
          op.extra = []; for (let e = 0; e < op.p3; e++) op.extra.push(idx());
        }
      }
      f.ops.push(op);
    }
    if (version >= 7) { const k = idx(); if (k > 0) f.lname = strings[k - 1]; }   // local function name
    if (hasDebug) {
      // Debug line info (compressed, one entry per op) — skipped.
      let n = 0;
      while (n < nops) {
        const c = u8();
        if (c & 1) { u8(); }
        else if (c & 2) { n += (c >> 2) & 15; }
        else if (c & 4) { n++; }
        else { u8(); u8(); n++; }
      }
      if (version >= 3) { const na = idx(); for (let a = 0; a < na; a++) { idx(); idx(); if (version >= 6) idx(); } }
    }
    functions.push(f);
  }
  const constants = [];
  for (let i = 0; i < nconstants; i++) { const g = idx(); const nf = idx(); const fs_ = []; for (let j = 0; j < nf; j++) fs_.push(idx()); constants.push({ global: g, fields: fs_ }); }

  const byFindex = new Map();
  functions.forEach(f => byFindex.set(f.findex, f));
  natives.forEach(n => byFindex.set(n.findex, { native: n }));
  return { version, strings, ints, floats, types, globals, natives, functions, byFindex, constants, entrypoint, end: off, size: buf.length };
}

// Fully-qualified method name for each function index, from class protos and
// bindings (static methods are bound on the class's global object type).
export function functionNames(hlb) {
  const names = new Map();
  for (const t of hlb.types) {
    if (t.kind !== K.OBJ) continue;
    for (const p of t.protos) names.set(p.findex, `${t.name}.${p.name}`);
    for (const b of t.bindings) {
      const fld = allFields(hlb, t)[b.field];
      if (fld) names.set(b.findex, `${t.name.replace(/^\$/, '')}.${fld.name}`);
    }
  }
  return names;
}

export function allFields(hlb, t) {
  const sup = t.super >= 0 ? hlb.types[t.super] : null;
  return [...(sup && (sup.kind === K.OBJ || sup.kind === K.STRUCT) ? allFields(hlb, sup) : []), ...t.fields];
}

export function typeName(hlb, ti, depth = 0) {
  const t = hlb.types[ti];
  if (!t) return `?${ti}`;
  const kn = Object.keys(K).find(k => K[k] === t.kind).toLowerCase();
  if (t.name) return t.kind === K.ENUM ? `enum ${t.name}` : t.name;
  if ((t.kind === K.NULL || t.kind === K.REF) && depth < 4) return `${kn}<${typeName(hlb, t.inner, depth + 1)}>`;
  return kn;
}

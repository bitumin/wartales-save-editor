// Extract hxbit serialization schemas from the game's bytecode.
//
// hxbit generates, for every Serializable class, a getSerializeSchema(forSave)
// method that pushes each serialized field's name and PropTypeDesc onto a
// Schema, after calling the superclass's version. Interpreting that bytecode
// (with forSave = true, as when the game writes a save) yields the exact
// field list, types and order used on disk — no guessing from save bytes.
//
//   node tools/hxbit-schema.mjs <hlboot.dat> [ClassName …]     print schemas
//   node tools/hxbit-schema.mjs <hlboot.dat> --json <out.json>  dump all

import fs from 'node:fs';
import { readHlb, functionNames, allFields, K } from './hlboot.mjs';

export function extractSchemas(hlb) {
  const names = functionNames(hlb);
  const byName = new Map([...names].map(([f, n]) => [n, f]));
  const constByGlobal = new Map(hlb.constants.map(c => [c.global, c]));
  const enumGlobals = resolveEnumGlobals(hlb);
  const typeOf = (f, r) => hlb.types[f.regs[r]];

  const cache = new Map();
  function schemaOf(className, depth = 0) {
    if (cache.has(className)) return cache.get(className);
    const findex = byName.get(`${className}.getSerializeSchema`);
    if (findex == null || depth > 20) return null;
    const res = interpret(hlb.byFindex.get(findex), depth);
    cache.set(className, res);
    return res;
  }
  const converted = className => {
    const raw = schemaOf(className);
    return raw && { fieldsNames: raw.fieldsNames.map(v => v?.str ?? "?"), fieldsTypes: raw.fieldsTypes.map(desc) };
  };

  // Values: { str }, { enum, args }, { obj: {...} }, { arr: [] }, { schema }, { bool }.
  function interpret(f, depth) {
    const R = new Array(f.regs.length).fill(null);
    R[1] = { bool: true };                                   // forSave = true
    let pc = 0, steps = 0, ret = null;
    while (pc < f.ops.length && steps++ < 200000) {
      const o = f.ops[pc++];
      switch (o.op) {
        case 'Bool': R[o.p1] = { bool: !!o.p2 }; break;
        case 'Int': R[o.p1] = { int: hlb.ints[o.p2] }; break;
        case 'String': R[o.p1] = { str: hlb.strings[o.p2] }; break;
        case 'Mov': case 'SafeCast': case 'UnsafeCast': case 'ToDyn': case 'ToVirtual': R[o.p1] = R[o.p2]; break;
        case 'Null': R[o.p1] = null; break;
        case 'GetGlobal': {
          const c = constByGlobal.get(o.p2);
          const gt = hlb.types[hlb.globals[o.p2]];
          if (c && gt?.kind === K.OBJ && gt.name === 'String') R[o.p1] = { str: hlb.strings[c.fields[0]] };
          else if (enumGlobals.has(o.p2)) R[o.p1] = { enum: enumGlobals.get(o.p2), args: [] };
          else R[o.p1] = { global: o.p2 };
          break;
        }
        case 'MakeEnum': {
          const t = typeOf(f, o.p1);
          R[o.p1] = { enum: t.constructs[o.p2].name, args: o.extra.map(e => R[e]) };
          break;
        }
        case 'New': {
          const t = typeOf(f, o.p1);
          R[o.p1] = t?.name === 'hxbit.Schema' ? { schema: { fieldsNames: [], fieldsTypes: [] } } : { obj: {} };
          break;
        }
        case 'SetField': {
          const target = R[o.p1], t = typeOf(f, o.p1);
          const fname = (t?.kind === K.OBJ || t?.kind === K.STRUCT ? allFields(hlb, t) : t?.fields || [])[o.p2]?.name;
          if (target?.obj && fname) target.obj[fname] = R[o.p3];
          break;
        }
        case 'Field': {
          const src = R[o.p2], t = typeOf(f, o.p2);
          const fname = (t?.kind === K.OBJ || t?.kind === K.STRUCT ? allFields(hlb, t) : t?.fields || [])[o.p3]?.name;
          if (src?.schema && (fname === 'fieldsNames' || fname === 'fieldsTypes')) R[o.p1] = { list: src.schema[fname] };
          else if (src?.obj && fname) R[o.p1] = src.obj[fname] ?? null;
          else R[o.p1] = null;
          break;
        }
        case 'SetArray': { const a = R[o.p1]; if (a?.arr) a.arr[R[o.p2]?.int ?? a.arr.length] = R[o.p3]; break; }
        case 'Call1': case 'Call2': case 'Call3': case 'Call4': case 'CallN': {
          const args = o.op === 'Call1' ? [R[o.p3]] : o.op === 'CallN' ? o.extra.map(e => R[e]) : [R[o.p3], ...o.extra.map(e => R[e])];
          const fn = (names.get(o.p2) || hlb.byFindex.get(o.p2)?.native?.name || '').replace(/\$/g, '');
          if (/\.getSerializeSchema$/.test(fn)) {
            const parent = schemaOf(fn.replace(/\.getSerializeSchema$/, ''), depth + 1);
            R[o.p1] = { schema: parent ? { fieldsNames: [...parent.fieldsNames], fieldsTypes: [...parent.fieldsTypes] } : { fieldsNames: [], fieldsTypes: [] } };
          } else if (fn === 'hl.types.ArrayObj.push' && args[0]?.list) {
            args[0].list.push(args[1]);
          } else if (fn === 'alloc_array') {
            R[o.p1] = { arr: [] };
          } else if (fn === 'hl.types.ArrayObj.alloc') {
            R[o.p1] = args[0];
          } else if (/^hxbit\.\$?Schema\.(__constructor__|new)$/.test(fn)) {
            /* fields already initialised by New */
          } else if (args.length === 1 && args[0]?.arr) {
            R[o.p1] = args[0];                               // ArrayObj.alloc(nativeArray) and similar wrappers
          } else R[o.p1] = null;
          break;
        }
        case 'JTrue': if (R[o.p1]?.bool === true) pc += o.p2; break;
        case 'JFalse': if (R[o.p1]?.bool === false) pc += o.p2; break;
        case 'JNull': if (R[o.p1] == null) pc += o.p2; break;
        case 'JNotNull': if (R[o.p1] != null) pc += o.p2; break;
        case 'JAlways': pc += o.p1; break;
        case 'Ret': ret = R[o.p1]; pc = f.ops.length; break;
        default: if (o.p1 !== undefined && !/^(J|Set|NullCheck|Label|Throw|Incr|Decr)/.test(o.op)) R[o.p1] = null;
      }
    }
    const s = ret?.schema;
    if (!s) return null;
    return { fieldsNames: s.fieldsNames, fieldsTypes: s.fieldsTypes };
  }
  return { schemaOf: converted, classNames: [...names.values()].filter(n => n.endsWith('.getSerializeSchema')).map(n => n.replace(/\.getSerializeSchema$/, '')) };
}

// PropTypeDesc value → plain JSON type description.
function desc(v) {
  if (!v || !v.enum) return { t: 'unknown' };
  const a = v.args || [];
  switch (v.enum) {
    case 'PSerializable': case 'PEnum': case 'PSerInterface': case 'PStruct': return { t: v.enum, name: a[0]?.str };
    case 'PMap': return { t: 'PMap', k: desc(a[0]), v: desc(a[1]) };
    case 'PArray': case 'PVector': case 'PNull': case 'PFlags': case 'PAlias': case 'PAliasCDB': case 'PNoSave':
      return { t: v.enum, of: desc(a[0]) };
    case 'PObj': return { t: 'PObj', fields: (a[0]?.arr || []).map(fv => ({ name: fv?.obj?.name?.str, type: desc(fv?.obj?.type), opt: !!fv?.obj?.opt?.bool })) };
    case 'POldStruct': return { t: 'POldStruct', name: a[0]?.str };
    default: return { t: v.enum };
  }
}

// Parameterless enum values are globals filled at startup with
// `global = enumObject.values[ctorIndex]`; map each such global to its
// constructor name.
function resolveEnumGlobals(hlb) {
  const out = new Map();
  for (const f of hlb.functions) {
    const typeReg = new Map(), enumObj = new Map(), valuesOf = new Map(), intReg = new Map(), elem = new Map();
    for (const o of f.ops) {
      if (o.op === 'Type') typeReg.set(o.p1, o.p2);
      else if (o.op === 'Call2' || o.op === 'Call1') {
        const e = [o.p3, ...(o.extra || [])].map(r => typeReg.get(r)).find(t => hlb.types[t]?.kind === K.ENUM);
        if (e != null) enumObj.set(o.p1, e);
      }
      else if (o.op === 'SafeCast' || o.op === 'UnsafeCast') { if (enumObj.has(o.p2)) enumObj.set(o.p1, enumObj.get(o.p2)); if (elem.has(o.p2)) elem.set(o.p1, elem.get(o.p2)); }
      else if (o.op === 'Field' && enumObj.has(o.p2)) valuesOf.set(o.p1, enumObj.get(o.p2));
      else if (o.op === 'Int') intReg.set(o.p1, hlb.ints[o.p2]);
      else if (o.op === 'GetArray' && valuesOf.has(o.p2) && intReg.has(o.p3)) {
        const t = hlb.types[valuesOf.get(o.p2)];
        elem.set(o.p1, t.constructs[intReg.get(o.p3)]?.name);
      } else if (o.op === 'SetGlobal' && elem.has(o.p2)) out.set(o.p1, elem.get(o.p2));
    }
  }
  return out;
}

export function typeStr(d) {
  switch (d.t) {
    case 'PSerializable': case 'PEnum': case 'PSerInterface': case 'PStruct': case 'POldStruct': return `${d.t.slice(1)}<${d.name}>`;
    case 'PMap': return `Map<${typeStr(d.k)},${typeStr(d.v)}>`;
    case 'PObj': return `{${d.fields.map(f => `${f.opt ? '?' : ''}${f.name}:${typeStr(f.type)}`).join(', ')}}`;
    case 'PArray': case 'PVector': case 'PNull': case 'PFlags': case 'PAlias': case 'PAliasCDB': case 'PNoSave': return `${d.t.slice(1)}<${typeStr(d.of)}>`;
    default: return d.t.replace(/^P/, '');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [path, ...rest] = process.argv.slice(2);
  const hlb = readHlb(path);
  const { schemaOf, classNames } = extractSchemas(hlb);
  if (rest[0] === '--json') {
    const all = exportAll(hlb);
    fs.writeFileSync(rest[1], JSON.stringify(all));
    console.log(`${Object.keys(all.classes).length} classes, ${Object.keys(all.enums).length} enums → ${rest[1]}`);
  } else {
    for (const c of rest.length ? rest : classNames.slice(0, 20)) {
      const s = schemaOf(c);
      console.log(`\n${c}${s ? '' : ' (no schema)'}`);
      if (s) s.fieldsNames.forEach((n, i) => console.log(`  ${String(i).padStart(2)} ${n}: ${typeStr(s.fieldsTypes[i])}`));
    }
  }
}

// Everything a save walker needs: per class its fields and whether it's
// final (hxbit omits the class id for classes without subclasses), plus the
// HashLink signatures of enum constructors (their parameters are written
// positionally).
export function exportAll(hlb) {
  const { schemaOf, classNames } = extractSchemas(hlb);
  const classes = {};
  for (const c of classNames) {
    const s = schemaOf(c);
    if (s) classes[c] = { fields: s.fieldsNames.map((n, i) => [n, s.fieldsTypes[i]]) };
  }
  const objTypes = hlb.types.filter(t => t.kind === K.OBJ);
  const hasSub = new Set(objTypes.filter(t => t.super >= 0).map(t => hlb.types[t.super]?.name));
  for (const [name, c] of Object.entries(classes)) {
    const t = objTypes.find(x => x.name === name);
    c.final = !hasSub.has(name);
    c.super = t && t.super >= 0 ? hlb.types[t.super]?.name : null;
  }
  const kindName = k => Object.keys(K).find(n => K[n] === k);
  const hlType = ti => {
    const t = hlb.types[ti];
    if (!t) return { k: 'unknown' };
    if (t.kind === K.NULL) return { k: 'NULL', of: hlType(t.inner) };
    if (t.kind === K.OBJ || t.kind === K.ENUM || t.kind === K.ABSTRACT) return { k: kindName(t.kind), name: t.name };
    return { k: kindName(t.kind) };
  };
  const enums = {};
  for (const t of hlb.types)
    if (t.kind === K.ENUM && t.name) enums[t.name] = t.constructs.map(c => ({ name: c.name, params: c.params.map(hlType) }));
  return { classes, enums };
}

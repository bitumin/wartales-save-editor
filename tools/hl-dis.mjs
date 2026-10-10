// Disassemble one function from hlboot.dat with names resolved.
//   node tools/hl-dis.mjs <hlboot.dat> <Class.method | findex> [maxOps]
import { readHlb, functionNames, allFields, typeName, K } from './hlboot.mjs';
const [path, target, max = 4000] = process.argv.slice(2);
const h = readHlb(path);
const names = functionNames(h);
const findex = /^\d+$/.test(target) ? +target : [...names].find(([, n]) => n === target)?.[0];
const f = h.byFindex.get(findex);
if (!f?.ops) { console.error('function not found:', target); process.exit(1); }
const reg = r => `r${r}:${typeName(h, f.regs[r])}`;
// String literals stored as global constants: global index → text.
const constStr = new Map(h.constants.filter(c => typeName(h, h.globals[c.global]) === 'String').map(c => [c.global, h.strings[c.fields[0]]]));
const fnName = fi => names.get(fi) || (h.byFindex.get(fi)?.native ? `native ${h.byFindex.get(fi).native.name}` : `f${fi}`);
const fieldName = (r, i) => { const t = h.types[f.regs[r]]; const fl = t && (t.kind === K.OBJ || t.kind === K.STRUCT) ? allFields(h, t)[i] : t?.fields?.[i]; return fl ? fl.name : `#${i}`; };
console.log(`${names.get(findex)} (f${findex}) regs=${f.regs.length} ops=${f.ops.length}`);
f.ops.slice(0, +max).forEach((o, i) => {
  let s = `${String(i).padStart(4)} ${o.op}`;
  switch (o.op) {
    case 'String': s += ` r${o.p1} = "${h.strings[o.p2]}"`; break;
    case 'Int': s += ` r${o.p1} = ${h.ints[o.p2]}`; break;
    case 'Field': s += ` r${o.p1} = r${o.p2}.${fieldName(o.p2, o.p3)}`; break;
    case 'SetField': s += ` r${o.p1}.${fieldName(o.p1, o.p2)} = r${o.p3}`; break;
    case 'GetThis': s += ` r${o.p1} = this.${fieldName(0, o.p2)}`; break;
    case 'GetGlobal': s += constStr.has(o.p2) ? ` r${o.p1} = "${constStr.get(o.p2)}"` : ` r${o.p1} = global(${typeName(h, h.globals[o.p2])})`; break;
    case 'Call0': s += ` r${o.p1} = ${fnName(o.p2)}()`; break;
    case 'Call1': s += ` r${o.p1} = ${fnName(o.p2)}(r${o.p3})`; break;
    case 'Call2': case 'Call3': case 'Call4': s += ` r${o.p1} = ${fnName(o.p2)}(r${o.p3}, ${o.extra.map(e => 'r' + e).join(', ')})`; break;
    case 'CallN': s += ` r${o.p1} = ${fnName(o.p2)}(${o.extra.map(e => 'r' + e).join(', ')})`; break;
    case 'CallMethod': case 'CallThis': s += ` r${o.p1} = method#${o.p2}(${o.extra.map(e => 'r' + e).join(', ')})`; break;
    case 'MakeEnum': s += ` r${o.p1} = ${typeName(h, f.regs[o.p1])}.${h.types[f.regs[o.p1]]?.constructs?.[o.p2]?.name}(${o.extra.map(e => 'r' + e).join(', ')})`; break;
    case 'EnumAlloc': s += ` r${o.p1} = alloc ${typeName(h, f.regs[o.p1])}.${h.types[f.regs[o.p1]]?.constructs?.[o.p2]?.name}`; break;
    case 'SetEnumField': s += ` r${o.p1}.${o.p2} = r${o.p3}`; break;
    case 'Type': s += ` r${o.p1} = type(${typeName(h, o.p2)})`; break;
    default: s += ' ' + ['p1', 'p2', 'p3'].filter(k => o[k] !== undefined).map(k => o[k]).join(' ') + (o.extra ? ` [${o.extra.join(',')}]` : '');
  }
  console.log(s);
});

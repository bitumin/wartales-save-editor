#!/usr/bin/env python3
"""Minimal HashLink bytecode (HLB v4) reader — dumps class field schemas.

Wartales' game logic ships as `hlboot.dat`, a HashLink bytecode binary.
We only need a fraction of what `hl --dump` would produce: the names and
field-order of `HObj` (Haxe class) types. For hxbit-serialized saves the
field declaration order IS the on-disk serialization order, so a faithful
HObj field list tells us the binary layout.

Format reference: HashLink C source `src/code.c::hl_code_read`. The
header is documented inline in the comments below.

Usage:
    python3 inspect_hlboot.py                       # summary
    python3 inspect_hlboot.py <pattern>             # dump classes whose
                                                    # name matches regex
    python3 inspect_hlboot.py --field <pattern>     # find any class whose
                                                    # field name matches
"""
import argparse, re, struct, sys
from pathlib import Path

HLB_PATH = Path(__file__).parent / 'hlboot.dat'

# --- varint ---
def read_varint(buf, off):
    c = buf[off]
    if c & 0x80 == 0:
        return c, off + 1
    if c & 0x40 == 0:
        return ((c & 0x3F) << 8) | buf[off + 1], off + 2
    v = ((c & 0x1F) << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]
    return (-v if c & 0x20 else v), off + 4

def read_i32(buf, off):
    return struct.unpack_from('<i', buf, off)[0], off + 4

def read_u8(buf, off):
    return buf[off], off + 1

# --- type kinds ---
HVOID, HUI8, HUI16, HI32, HI64, HF32, HF64, HBOOL, HBYTES, HDYN, \
HFUN, HOBJ, HARRAY, HTYPE, HREF, HVIRTUAL, HDYNOBJ, HABSTRACT, \
HENUM, HNULL, HMETHOD, HSTRUCT, HPACKED = range(23)

KIND_NAMES = {
    HVOID:'void', HUI8:'u8', HUI16:'u16', HI32:'i32', HI64:'i64',
    HF32:'f32', HF64:'f64', HBOOL:'bool', HBYTES:'bytes', HDYN:'dyn',
    HFUN:'fun', HOBJ:'obj', HARRAY:'array', HTYPE:'type', HREF:'ref',
    HVIRTUAL:'virtual', HDYNOBJ:'dynobj', HABSTRACT:'abstract',
    HENUM:'enum', HNULL:'null', HMETHOD:'method', HSTRUCT:'struct', HPACKED:'packed',
}

class HLB:
    def __init__(self, path: Path):
        self.buf = path.read_bytes()
        self._parse_header()
        self._parse_ints()
        self._parse_floats()
        self._parse_strings()
        if self.has_debug:
            self._parse_debug_files()
        self._parse_types()

    def _parse_header(self):
        buf = self.buf
        assert buf[:3] == b'HLB', f"bad magic {buf[:4]!r}"
        self.version = buf[3]
        if self.version not in (4, 5):
            sys.exit(f"unsupported HLB version {self.version}")
        off = 4
        self.flags, off = read_varint(buf, off)
        self.has_debug = bool(self.flags & 1)
        self.nints, off    = read_varint(buf, off)
        self.nfloats, off  = read_varint(buf, off)
        self.nstrings, off = read_varint(buf, off)
        if self.version >= 5:
            self.nbytes, off = read_varint(buf, off)
        else:
            self.nbytes = 0
        self.ntypes, off    = read_varint(buf, off)
        self.nglobals, off  = read_varint(buf, off)
        self.nnatives, off  = read_varint(buf, off)
        self.nfunctions, off = read_varint(buf, off)
        self.nconstants, off = read_varint(buf, off)
        self.entrypoint, off = read_varint(buf, off)
        self._off = off

    def _parse_ints(self):
        n, buf = self.nints, self.buf
        self.ints = list(struct.unpack_from(f'<{n}i', buf, self._off))
        self._off += n * 4

    def _parse_floats(self):
        n, buf = self.nfloats, self.buf
        self.floats = list(struct.unpack_from(f'<{n}d', buf, self._off))
        self._off += n * 8

    def _parse_strings(self):
        buf = self.buf
        size, self._off = read_i32(buf, self._off)
        blob = buf[self._off:self._off + size]
        self._off += size
        # Then nstrings varint lengths.
        lens = []
        off = self._off
        for _ in range(self.nstrings):
            l, off = read_varint(buf, off)
            lens.append(l)
        self._off = off
        # Walk the blob: each entry occupies len+1 bytes (null-terminated).
        self.strings = []
        cur = 0
        for l in lens:
            self.strings.append(blob[cur:cur + l].decode('utf-8', errors='replace'))
            cur += l + 1

    def _parse_debug_files(self):
        # Debug files block: nfiles varint, then string-buffer the same way.
        # We only need to skip past it.
        buf = self.buf
        nfiles, off = read_varint(buf, self._off)
        size, off = read_i32(buf, off)
        off += size                                # debug file blob
        for _ in range(nfiles):
            _, off = read_varint(buf, off)         # one varint per filename length
        self._off = off

    def _read_typeref(self, off):
        """Read an inline type index varint."""
        return read_varint(self.buf, off)

    def _parse_types(self):
        """Parse ntypes type definitions. We extract just enough metadata for
        HOBJ/HSTRUCT/HVIRTUAL/HENUM/HABSTRACT — and skip past the rest."""
        buf = self.buf
        off = self._off
        self.types = []
        for ti in range(self.ntypes):
            try:
                kind, off = read_u8(buf, off)
            except Exception as e:
                sys.exit(f'header underflow @ type#{ti} off=0x{off:x}: {e}')
            t = {'kind': kind, 'kindName': KIND_NAMES.get(kind, f'k{kind}'),
                 '_off': off - 1}
            if kind in (HOBJ, HSTRUCT):
                t['name_idx'], off = read_varint(buf, off)
                t['super'], off    = read_varint(buf, off)    # -1 = none
                t['global'], off   = read_varint(buf, off)
                nfields, off       = read_varint(buf, off)
                nproto, off        = read_varint(buf, off)
                nbindings, off     = read_varint(buf, off)
                fields = []
                for _ in range(nfields):
                    name_idx, off = read_varint(buf, off)
                    tref, off     = read_varint(buf, off)
                    fields.append((name_idx, tref))
                t['fields'] = fields
                proto = []
                for _ in range(nproto):
                    name_idx, off = read_varint(buf, off)
                    findex, off   = read_varint(buf, off)
                    pindex, off   = read_varint(buf, off)
                    proto.append((name_idx, findex, pindex))
                t['proto'] = proto
                bindings = []
                for _ in range(nbindings):
                    a, off = read_varint(buf, off)
                    b, off = read_varint(buf, off)
                    bindings.append((a, b))
                t['bindings'] = bindings
            elif kind in (HFUN, HMETHOD):
                nargs, off = read_u8(buf, off)
                args = []
                for _ in range(nargs):
                    a, off = read_varint(buf, off); args.append(a)
                ret, off = read_varint(buf, off)
                t['args'] = args; t['ret'] = ret
            elif kind == HVIRTUAL:
                nfields, off = read_varint(buf, off)
                fields = []
                for _ in range(nfields):
                    name_idx, off = read_varint(buf, off)
                    tref, off     = read_varint(buf, off)
                    fields.append((name_idx, tref))
                t['fields'] = fields
            elif kind in (HREF, HNULL, HPACKED):
                t['inner'], off = read_varint(buf, off)
            elif kind == HABSTRACT:
                t['name_idx'], off = read_varint(buf, off)
            elif kind == HENUM:
                t['name_idx'], off  = read_varint(buf, off)
                t['global'], off    = read_varint(buf, off)
                nconstructs, off    = read_varint(buf, off)
                cons = []
                for _ in range(nconstructs):
                    cn, off       = read_varint(buf, off)
                    nparams, off  = read_varint(buf, off)
                    params = []
                    for _ in range(nparams):
                        p, off = read_varint(buf, off); params.append(p)
                    cons.append((cn, params))
                t['constructs'] = cons
            # other kinds have no body
            self.types.append(t)
            if off >= len(buf):
                sys.exit(f'ran off end @ type#{ti} (kind={t["kindName"]} @ 0x{t["_off"]:x})')
        self._off = off

    # --- convenience: resolve refs ---
    def s(self, idx):
        if 0 <= idx < len(self.strings):
            return self.strings[idx]
        return f'<str#{idx}>'

    def obj_name(self, type_idx):
        if not (0 <= type_idx < len(self.types)):
            return f'<t#{type_idx}>'
        t = self.types[type_idx]
        if t['kind'] in (HOBJ, HSTRUCT, HENUM, HABSTRACT):
            return self.s(t['name_idx'])
        return f'<{t["kindName"]}#{type_idx}>'

    def type_repr(self, type_idx):
        """Short human-readable description of a type."""
        if not (0 <= type_idx < len(self.types)):
            return f'<t#{type_idx}>'
        t = self.types[type_idx]
        k = t['kind']
        if k in (HOBJ, HSTRUCT):
            return f'{self.s(t["name_idx"])}'
        if k == HENUM:
            return f'enum<{self.s(t["name_idx"])}>'
        if k == HABSTRACT:
            return f'abs<{self.s(t["name_idx"])}>'
        if k in (HREF, HNULL, HPACKED):
            return f'{KIND_NAMES[k]}<{self.type_repr(t["inner"])}>'
        if k in (HFUN, HMETHOD):
            args = ', '.join(self.type_repr(a) for a in t['args'])
            return f'({args}) -> {self.type_repr(t["ret"])}'
        return KIND_NAMES.get(k, f'k{k}')

    def all_object_fields(self, type_idx, include_super=True):
        """Return [(field_name, type_idx)] in hxbit serialization order.
        Includes inherited fields from super classes (super first)."""
        if not (0 <= type_idx < len(self.types)):
            return []
        t = self.types[type_idx]
        if t['kind'] not in (HOBJ, HSTRUCT):
            return []
        out = []
        if include_super and t['super'] >= 0:
            out.extend(self.all_object_fields(t['super'], True))
        for fn_idx, ft_idx in t['fields']:
            out.append((self.s(fn_idx), ft_idx))
        return out

# --- CLI ---
def main():
    ap = argparse.ArgumentParser(description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('pattern', nargs='?', default=None,
        help='regex to match class names (case-insensitive)')
    ap.add_argument('--field', metavar='REGEX',
        help='find classes that have a field whose name matches this regex')
    ap.add_argument('--show-inherited', action='store_true',
        help='include inherited fields when listing')
    args = ap.parse_args()

    hlb = HLB(HLB_PATH)
    print(f'=== hlboot.dat (v{hlb.version}) ===', file=sys.stderr)
    print(f'  strings={hlb.nstrings:,}  types={hlb.ntypes:,}  '
          f'functions={hlb.nfunctions:,}  has_debug={hlb.has_debug}',
          file=sys.stderr)

    nobj = sum(1 for t in hlb.types if t['kind'] in (HOBJ, HSTRUCT))
    print(f'  HObj/HStruct types: {nobj:,}', file=sys.stderr)

    if args.field:
        rx = re.compile(args.field, re.I)
        hits = []
        for ti, t in enumerate(hlb.types):
            if t['kind'] not in (HOBJ, HSTRUCT): continue
            for fn_idx, ft_idx in t['fields']:
                fn = hlb.s(fn_idx)
                if rx.search(fn):
                    hits.append((hlb.s(t['name_idx']), fn, hlb.type_repr(ft_idx), ti))
        hits.sort()
        for cls, fn, tr, ti in hits:
            print(f'  {cls}.{fn} : {tr}    (t#{ti})')
        print(f'\n# {len(hits)} matches', file=sys.stderr)
        return

    if args.pattern is None:
        # Summary: list distinct top-level package roots.
        roots = {}
        for ti, t in enumerate(hlb.types):
            if t['kind'] not in (HOBJ, HSTRUCT): continue
            name = hlb.s(t['name_idx'])
            root = name.split('.', 1)[0] if '.' in name else '(no-package)'
            roots[root] = roots.get(root, 0) + 1
        print('\n# class counts by top-level package:')
        for r, n in sorted(roots.items(), key=lambda kv: -kv[1])[:30]:
            print(f'  {n:>5}  {r}')
        print('\nrun with a regex to dump matching classes, e.g.:')
        print('  python3 inspect_hlboot.py "^st\\.Unit$"')
        print('  python3 inspect_hlboot.py "Suspicion|Path|Profession"')
        return

    rx = re.compile(args.pattern, re.I)
    n = 0
    for ti, t in enumerate(hlb.types):
        if t['kind'] not in (HOBJ, HSTRUCT): continue
        name = hlb.s(t['name_idx'])
        if not rx.search(name): continue
        kind_label = 'class' if t['kind'] == HOBJ else 'struct'
        super_ref = ''
        if t['super'] >= 0:
            super_ref = f' extends {hlb.obj_name(t["super"])}'
        print(f'\n{kind_label} {name}{super_ref}  (t#{ti})')
        fields = hlb.all_object_fields(ti, include_super=args.show_inherited)
        if not fields:
            print('  (no fields)')
        else:
            for fn, ft in fields:
                print(f'  {fn:<28} : {hlb.type_repr(ft)}')
        n += 1
    print(f'\n# {n} classes matched', file=sys.stderr)

if __name__ == '__main__':
    main()

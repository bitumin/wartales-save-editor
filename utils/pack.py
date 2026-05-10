#!/usr/bin/env python3
"""Wartales save packer.

Usage:
    python3 pack.py <unpacked_dir> [output.dat]

Reads unpacked_dir/{header.txt, body.bin, meta.json} and produces a
game-loadable .dat. Default output: <unpacked_dir>/repacked.dat.

The signature is recomputed from body.bin — edits to the body are fine.
Edits to header.txt also work, but keep `yN:…` length prefixes consistent
(N must equal the byte length of the string that follows).

Reversed from hlboot.dat: src/st/GameState.hx::cypher@13750, makeSignature@13751.
"""
import hashlib, json, struct, sys, zlib
from pathlib import Path

CIPHER_MAGIC = 0xCAFECAFE

def cypher(buf: bytearray) -> bytearray:
    n = len(buf) // 4
    for i in range(n):
        p = i * 4
        word = struct.unpack_from('<I', buf, p)[0]
        struct.pack_into('<I', buf, p, (word ^ p ^ CIPHER_MAGIC) & 0xFFFFFFFF)
    return buf

def make_signature(data: bytes) -> bytes:
    """SHA-1(data) then 4 mixing rounds: c[k] ^= c[k+8] for k in {0,4,8,12}.
    The k=12 round reads at offset 20 (past SHA-1's end); haxe.io.Bytes returns
    0 there, so the last round is a no-op. Faithful replica."""
    h = bytearray(hashlib.sha1(data).digest())
    for k in (0, 4, 8, 12):
        a = struct.unpack_from('<I', h, k)[0]
        b = struct.unpack_from('<I', h, k + 8)[0] if k + 12 <= len(h) else 0
        struct.pack_into('<I', h, k, (a ^ b) & 0xFFFFFFFF)
    return bytes(h)

def main():
    if len(sys.argv) < 2 or sys.argv[1] in ('-h', '--help'):
        print(__doc__); sys.exit(0)
    in_dir = Path(sys.argv[1])
    if not in_dir.is_dir():
        sys.exit(f"not a directory: {in_dir}")
    out_path = Path(sys.argv[2]) if len(sys.argv) > 2 else in_dir / 'repacked.dat'

    meta = json.loads((in_dir / 'meta.json').read_text())
    header_text = (in_dir / 'header.txt').read_bytes()
    body = (in_dir / 'body.bin').read_bytes()
    magic = meta['magic'].encode('latin1')
    encrypt = meta.get('encrypted', True)
    compress = meta.get('compressed', True)

    sig = make_signature(body)
    body_out = zlib.compress(body) if compress else body
    chunks = [bytearray(header_text), bytearray(sig), bytearray(body_out)]
    if encrypt:
        for c in chunks: cypher(c)

    out = bytearray(magic)
    for c in chunks:
        out += struct.pack('<i', len(c))
        out += c
    out_path.write_bytes(out)

    print(f"Packed {in_dir}/ -> {out_path}")
    print(f"  magic: {magic.decode('latin1')}  encrypted: {encrypt}  compressed: {compress}")
    print(f"  header: {len(header_text):,}B  body: {len(body):,}B  signature: {sig.hex()}")
    print(f"  output: {out_path.stat().st_size:,} bytes")

if __name__ == '__main__':
    main()

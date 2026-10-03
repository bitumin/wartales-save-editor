// Low-level save codec: container (magic + header/sig/body chunks), XOR
// cipher, signature, deflate, and the hxbit primitive encodings (varint,
// length-prefixed string) plus byte search/splice helpers.

const CIPHER_MAGIC = 0xCAFECAFE;
const RESOURCE_KEY = 0x5b62db6d;
const RESOURCE_MUL = 0x1F;
export const RESOURCE_MAX = Math.floor(0xFFFFFFFF / RESOURCE_MUL);  // 138,547,332

export const textDecoder = new TextDecoder('utf-8', { fatal: false });
export const textDecoderStrict = new TextDecoder('utf-8', { fatal: true });
export const textEncoder = new TextEncoder();

export const viewOf = b => new DataView(b.buffer, b.byteOffset, b.byteLength);

// =========================================================
//  CIPHER / SIGNATURE
// =========================================================
function cypher(buf) {
  const view = viewOf(buf);
  const n = Math.floor(buf.length / 4);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    view.setUint32(p, (view.getUint32(p, true) ^ p ^ CIPHER_MAGIC) >>> 0, true);
  }
}

async function makeSignature(body) {
  // SHA-1 + 4 mixing rounds c[k] ^= c[k+8] for k in {0,4,8,12}. The k=12
  // round reads past the digest end, which the game treats as 0, so c[12]
  // stays unchanged.
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  const view = new DataView(h.buffer);
  for (const k of [0, 4, 8, 12]) {
    const a = view.getUint32(k, true);
    const b = (k + 12 <= h.length) ? view.getUint32(k + 8, true) : 0;
    view.setUint32(k, (a ^ b) >>> 0, true);
  }
  return h;
}

// XOR-obfuscated copy stored next to resource / item quantities.
export const encodeResource = v => ((v * RESOURCE_MUL) ^ RESOURCE_KEY) >>> 0;
export function decodeResource(enc) {
  const x = (enc ^ RESOURCE_KEY) >>> 0;
  return x % RESOURCE_MUL ? null : x / RESOURCE_MUL;
}

// =========================================================
//  HXBIT PRIMITIVES
// =========================================================
// addInt: 0..127 is one byte; anything else is 0x80 + int32 LE.
export const varintWidth = v => (v >= 0 && v < 0x80) ? 1 : 5;

export function encodeVarint(v) {
  if (v >= 0 && v < 0x80) return new Uint8Array([v]);
  const out = new Uint8Array(5);
  out[0] = 0x80;
  new DataView(out.buffer).setInt32(1, v | 0, true);
  return out;
}

export function readVarint(b, off) {
  if (off >= b.length) throw new Error(`varint past end @ 0x${off.toString(16)}`);
  const bv = b[off];
  if (bv < 0x80) return [bv, off + 1];
  if (bv === 0x80 && off + 5 <= b.length) {
    return [viewOf(b).getInt32(off + 1, true), off + 5];
  }
  throw new Error(`bad varint marker 0x${bv.toString(16)} @ 0x${off.toString(16)}`);
}

export function tryReadVarint(b, off) {
  try { return readVarint(b, off); } catch { return null; }
}

// Overwrite a varint in place. Caller guarantees the width is unchanged.
export function writeVarintInPlace(body, off, v) {
  body.set(encodeVarint(v), off);
}

// Replace the varint at `off` (currently `oldVal`) with `newVal`. Same
// width: written in place and the same body is returned. Otherwise the bytes
// are spliced and a new body is returned — offsets after `off` shift, so
// callers must re-locate anything they hold.
export function setVarint(body, off, oldVal, newVal) {
  if (varintWidth(oldVal) === varintWidth(newVal)) {
    writeVarintInPlace(body, off, newVal);
    return body;
  }
  return spliceBytes(body, off, off + varintWidth(oldVal), encodeVarint(newVal));
}

export function encodeString(s) {
  if (s == null) return new Uint8Array([0]);
  const enc = textEncoder.encode(s);
  const head = encodeVarint(enc.length + 1);
  const out = new Uint8Array(head.length + enc.length);
  out.set(head, 0); out.set(enc, head.length);
  return out;
}

export function readString(b, off) {
  const [plus1, off2] = readVarint(b, off);
  if (plus1 === 0) return [null, off2];
  if (plus1 === 1) return ['', off2];
  const n = plus1 - 1;
  if (n < 0 || off2 + n > b.length) throw new Error(`bad string length ${n} @ 0x${off.toString(16)}`);
  return [textDecoder.decode(b.subarray(off2, off2 + n)), off2 + n];
}

export function tryReadString(b, off) {
  try { return readString(b, off); } catch { return null; }
}

export const isPrintableAscii = s => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c >= 0x7f) return false;
  }
  return true;
};

// Skip the st.StatePersist enum tag that follows a class CLID, plus the
// extra addInt carried by tags 5 and 6. Returns the next offset or null.
export function skipPersist(body, p, { allowZero = true } = {}) {
  if (p >= body.length) return null;
  const persist = body[p++];
  if (persist > 6 || (!allowZero && persist === 0)) return null;
  if (persist === 5 || persist === 6) {
    if (p >= body.length) return null;
    p += body[p] >= 0x80 ? 5 : 1;
  }
  return p;
}

// =========================================================
//  BYTE SEARCH / SPLICE
// =========================================================
export function findAll(haystack, needle) {
  const results = [];
  if (!needle.length) return results;
  const lim = haystack.length - needle.length;
  let i = 0;
  while (i <= lim) {
    const idx = haystack.indexOf(needle[0], i);
    if (idx < 0 || idx > lim) break;
    let ok = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[idx + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) results.push(idx);
    i = idx + 1;
  }
  return results;
}

export function indexOfBytes(hay, needle, from, to) {
  outer: for (let i = from; i <= to - needle.length; i++) {
    for (let j = 0; j < needle.length; j++)
      if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export function spliceBytes(body, start, end, replacement) {
  const out = new Uint8Array(body.length - (end - start) + replacement.length);
  out.set(body.subarray(0, start), 0);
  out.set(replacement, start);
  out.set(body.subarray(end), start + replacement.length);
  return out;
}

export function concatBytes(arr) {
  let len = 0; for (const a of arr) len += a.length;
  const out = new Uint8Array(len);
  let pos = 0;
  for (const a of arr) { out.set(a, pos); pos += a.length; }
  return out;
}

export const clidHex = (b, off) => ((b[off] << 8) | b[off + 1]).toString(16).padStart(4, '0');
export const clidBytes = hex => new Uint8Array([parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16)]);

// =========================================================
//  SAVE CONTAINER
// =========================================================
async function inflate(data) {
  const ds = new DecompressionStream('deflate');
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer());
}
async function deflate(data) {
  const cs = new CompressionStream('deflate');
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(cs)).arrayBuffer());
}

export async function unpack(raw) {
  if (raw.length < 4 || raw[0] !== 0x57 || raw[1] !== 0x54 || raw[2] !== 0x41) {
    const magic = [...raw.slice(0, 4)].map(b => b.toString(16).padStart(2, '0')).join(' ');
    throw new Error(`not a Wartales save (magic=${magic || 'empty'})`);
  }
  const magic = raw.slice(0, 4);
  let pos = 4;
  const chunks = [];
  const view = viewOf(raw);
  while (pos + 4 <= raw.length) {
    const n = view.getInt32(pos, true); pos += 4;
    if (n < 0 || pos + n > raw.length) throw new Error(`corrupt chunk length ${n} @ ${pos - 4}`);
    chunks.push(raw.slice(pos, pos + n));
    pos += n;
  }
  if (chunks.length < 3) throw new Error(`expected 3 chunks (header/sig/body), got ${chunks.length}`);
  const encrypted = chunks[0][0] !== 0x6f;
  if (encrypted) chunks.forEach(cypher);
  const bodyRaw = chunks[2];
  const compressed = bodyRaw[0] === 0x78;
  const body = compressed ? await inflate(bodyRaw) : bodyRaw;
  return { magic, header: chunks[0], sig: chunks[1], body, encrypted, compressed };
}

export async function pack(magic, header, body, encrypt, compress) {
  const sig = await makeSignature(body);
  const bodyOut = compress ? await deflate(body) : body;
  const chunks = [new Uint8Array(header), new Uint8Array(sig), new Uint8Array(bodyOut)];
  if (encrypt) chunks.forEach(cypher);
  let total = magic.length;
  for (const c of chunks) total += 4 + c.length;
  const out = new Uint8Array(total);
  out.set(magic, 0);
  const view = new DataView(out.buffer);
  let pos = magic.length;
  for (const c of chunks) {
    view.setInt32(pos, c.length, true); pos += 4;
    out.set(c, pos); pos += c.length;
  }
  return out;
}

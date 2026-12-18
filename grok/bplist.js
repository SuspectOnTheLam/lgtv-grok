'use strict';
// Binary property lists (bplist00): what AirPlay's control and data channels carry, and what the
// Apple TV's text input (RTI) uses inside NSKeyedArchiver archives. Enough of the format for those:
// null, booleans, integers, reals, dates, data, ASCII/UTF-16 strings, UIDs, arrays and dictionaries.
// Integers are numbers, or BigInt past 2^53. A UID is { UID: n }. Dates decode to Date.

class UID { constructor(n) { this.UID = n; } }

function decode(buf) {
  if (buf.toString('latin1', 0, 8) !== 'bplist00') throw new Error('not a binary plist');
  const t = buf.length - 32;
  const offSize = buf[t + 6], refSize = buf[t + 7];
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const top = Number(buf.readBigUInt64BE(t + 16));
  const tableAt = Number(buf.readBigUInt64BE(t + 24));
  const uint = (p, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + buf[p + i]; return v; };
  const offsets = [];
  for (let i = 0; i < numObjects; i++) offsets.push(uint(tableAt + i * offSize, offSize));
  const cache = new Map();

  function lengthAt(p, low) {                 // a length in the marker's low nibble, or an int after it
    if (low !== 0xf) return [low, p + 1];
    const m = buf[p + 1], n = 1 << (m & 0xf);
    return [uint(p + 2, n), p + 2 + n];
  }
  function obj(i, depth) {
    if (depth > 64) throw new Error('plist too deep');
    if (cache.has(i)) return cache.get(i);
    const p = offsets[i], m = buf[p], hi = m >> 4, low = m & 0xf;
    let v;
    if (m === 0x00) v = null;
    else if (m === 0x08) v = false;
    else if (m === 0x09) v = true;
    else if (hi === 0x1) {
      const n = 1 << low;
      if (n === 8) { v = buf.readBigInt64BE(p + 1); if (v >= -(2n ** 53n) && v <= 2n ** 53n) v = Number(v); }
      else if (n === 16) v = buf.readBigUInt64BE(p + 9);
      else v = uint(p + 1, n);
    } else if (hi === 0x2) v = low === 2 ? buf.readFloatBE(p + 1) : buf.readDoubleBE(p + 1);
    else if (m === 0x33) v = new Date((buf.readDoubleBE(p + 1) + 978307200) * 1000);
    else if (hi === 0x4) { const [n, s] = lengthAt(p, low); v = Buffer.from(buf.subarray(s, s + n)); }
    else if (hi === 0x5) { const [n, s] = lengthAt(p, low); v = buf.toString('latin1', s, s + n); }
    else if (hi === 0x6) {
      const [n, s] = lengthAt(p, low);
      const u = Buffer.from(buf.subarray(s, s + n * 2)); u.swap16(); v = u.toString('utf16le');
    } else if (hi === 0x8) v = new UID(uint(p + 1, low + 1));
    else if (hi === 0xa) {
      const [n, s] = lengthAt(p, low);
      v = []; cache.set(i, v);
      for (let k = 0; k < n; k++) v.push(obj(uint(s + k * refSize, refSize), depth + 1));
      return v;
    } else if (hi === 0xd) {
      const [n, s] = lengthAt(p, low);
      v = {}; cache.set(i, v);
      for (let k = 0; k < n; k++) {
        const key = obj(uint(s + k * refSize, refSize), depth + 1);
        v[key] = obj(uint(s + (n + k) * refSize, refSize), depth + 1);
      }
      return v;
    } else throw new Error('unsupported plist object 0x' + m.toString(16));
    cache.set(i, v);
    return v;
  }
  return obj(top, 0);
}

function encode(value) {
  const objects = [];                         // encoded objects, in order; refs index this
  const strings = new Map();                  // strings are shared, like plistlib does
  function add(v) {
    if (typeof v === 'string' && strings.has(v)) return strings.get(v);
    const i = objects.length;
    objects.push(null);
    if (typeof v === 'string') strings.set(v, i);
    objects[i] = v;
    return i;
  }
  // First pass: flatten into a list of nodes; containers keep their children's refs.
  const nodes = [];
  function flatten(v) {
    if (typeof v === 'string' && strings.has(v)) return strings.get(v);
    const i = nodes.length;
    nodes.push(null);
    if (typeof v === 'string') strings.set(v, i);
    if (Array.isArray(v)) nodes[i] = { arr: v.map(flatten) };
    else if (v && typeof v === 'object' && !(v instanceof UID) && !Buffer.isBuffer(v) && !(v instanceof Date) &&
             !(v instanceof Real)) {
      const keys = Object.keys(v).filter((k) => v[k] !== undefined);
      const kr = keys.map(flatten), vr = keys.map((k) => flatten(v[k]));
      nodes[i] = { dict: [kr, vr] };
    } else nodes[i] = { v };
    return i;
  }
  void add;
  flatten(value);
  const refSize = nodes.length < 256 ? 1 : nodes.length < 65536 ? 2 : 4;
  const intBytes = (n, size) => { const b = Buffer.alloc(size); b.writeUIntBE(n, 0, size); return b; };
  const lenHeader = (hi, n) => n < 15 ? Buffer.from([(hi << 4) | n]) : Buffer.concat([Buffer.from([(hi << 4) | 0xf]), intObj(n)]);
  function intObj(n) {
    if (typeof n === 'bigint') { const b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(n, 1); return b; }
    if (n < 0) { const b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(BigInt(n), 1); return b; }
    if (n < 0x100) return Buffer.from([0x10, n]);
    if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = 0x11; b.writeUInt16BE(n, 1); return b; }
    if (n < 0x100000000) { const b = Buffer.alloc(5); b[0] = 0x12; b.writeUInt32BE(n, 1); return b; }
    const b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(BigInt(n), 1); return b;
  }
  const refs = (list) => Buffer.concat(list.map((r) => intBytes(r, refSize)));
  const parts = [Buffer.from('bplist00', 'latin1')];
  const offsets = [];
  let at = 8;
  for (const node of nodes) {
    let b;
    if (node.arr) b = Buffer.concat([lenHeader(0xa, node.arr.length), refs(node.arr)]);
    else if (node.dict) b = Buffer.concat([lenHeader(0xd, node.dict[0].length), refs(node.dict[0]), refs(node.dict[1])]);
    else {
      const v = node.v;
      if (v === null || v === undefined) b = Buffer.from([0x00]);
      else if (v === false) b = Buffer.from([0x08]);
      else if (v === true) b = Buffer.from([0x09]);
      else if (v instanceof Real) { b = Buffer.alloc(9); b[0] = 0x23; b.writeDoubleBE(v.v, 1); }
      else if (typeof v === 'bigint') b = intObj(v);
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) b = intObj(v);
        else { b = Buffer.alloc(9); b[0] = 0x23; b.writeDoubleBE(v, 1); }
      } else if (v instanceof Date) { b = Buffer.alloc(9); b[0] = 0x33; b.writeDoubleBE(v.getTime() / 1000 - 978307200, 1); }
      else if (Buffer.isBuffer(v)) b = Buffer.concat([lenHeader(0x4, v.length), v]);
      else if (v instanceof UID) {
        const n = v.UID, size = n < 0x100 ? 1 : n < 0x10000 ? 2 : 4;
        b = Buffer.concat([Buffer.from([0x80 | (size - 1)]), intBytes(n, size)]);
      } else if (typeof v === 'string') {
        if (/^[\x00-\x7f]*$/.test(v)) b = Buffer.concat([lenHeader(0x5, v.length), Buffer.from(v, 'latin1')]);
        else { const u = Buffer.from(v, 'utf16le'); u.swap16(); b = Buffer.concat([lenHeader(0x6, u.length / 2), u]); }
      } else throw new Error('cannot encode ' + typeof v);
    }
    offsets.push(at); parts.push(b); at += b.length;
  }
  const offSize = at < 256 ? 1 : at < 65536 ? 2 : 4;
  parts.push(Buffer.concat(offsets.map((o) => intBytes(o, offSize))));
  const trailer = Buffer.alloc(32);
  trailer[6] = offSize; trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(nodes.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  parts.push(trailer);
  return Buffer.concat(parts);
}

// A number that must be written as a real even when it is whole (plistlib writes 1.0 as a real).
class Real { constructor(v) { this.v = v; } }

module.exports = { decode, encode, UID, Real };

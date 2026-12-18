'use strict';
/*
 * Apple TV remote over the network (Apple's Companion protocol), for the TV's Home button:
 * pairing once with the code the Apple TV shows, then HID commands such as Home. A port of the
 * parts of pyatv (github.com/postlund/pyatv, MIT) that do this: protocols/companion/*,
 * auth/hap_srp.py, support/opack.py, auth/hap_tlv8.py, using only node's own crypto.
 *
 *   const atv = require('./appletv');
 *   await atv.discover()                 -> [{ name, host, port }]
 *   const p = await atv.pairStart(dev)   // the Apple TV shows a 4-digit code
 *   await p.finish('1234')               -> credentials (saved by the caller)
 *   await atv.hid(dev, creds, 'home')    // press and release
 */
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

// ---- OPACK ------------------------------------------------------------------------------------

// A number OPACK must carry as a float even when whole (pyatv sends float(...) for these).
class OFloat { constructor(v) { this.v = v; } }
function opackPack(v) {
  if (v === null || v === undefined) return Buffer.from([0x04]);
  if (v instanceof OFloat) { const b = Buffer.alloc(9); b[0] = 0x36; b.writeDoubleLE(v.v, 1); return b; }
  if (v === true) return Buffer.from([0x01]);
  if (v === false) return Buffer.from([0x02]);
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) { const b = Buffer.alloc(9); b[0] = 0x36; b.writeDoubleLE(v, 1); return b; }
    if (v >= 0 && v < 0x28) return Buffer.from([v + 8]);
    if (v >= 0 && v <= 0xff) return Buffer.from([0x30, v]);
    if (v >= 0 && v <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0x31; b.writeUInt16LE(v, 1); return b; }
    if (v >= 0 && v <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0x32; b.writeUInt32LE(v, 1); return b; }
    const b = Buffer.alloc(9); b[0] = 0x33; b.writeBigUInt64LE(BigInt(v), 1); return b;
  }
  if (typeof v === 'bigint') { const b = Buffer.alloc(9); b[0] = 0x33; b.writeBigUInt64LE(v, 1); return b; }
  if (typeof v === 'string') {
    const e = Buffer.from(v, 'utf8');
    if (e.length <= 0x20) return Buffer.concat([Buffer.from([0x40 + e.length]), e]);
    if (e.length <= 0xff) return Buffer.concat([Buffer.from([0x61, e.length]), e]);
    const h = Buffer.alloc(3); h[0] = 0x62; h.writeUInt16LE(e.length, 1); return Buffer.concat([h, e]);
  }
  if (Buffer.isBuffer(v)) {
    if (v.length <= 0x20) return Buffer.concat([Buffer.from([0x70 + v.length]), v]);
    if (v.length <= 0xff) return Buffer.concat([Buffer.from([0x91, v.length]), v]);
    if (v.length <= 0xffff) { const h = Buffer.alloc(3); h[0] = 0x92; h.writeUInt16LE(v.length, 1); return Buffer.concat([h, v]); }
    const h = Buffer.alloc(5); h[0] = 0x93; h.writeUInt32LE(v.length, 1); return Buffer.concat([h, v]);
  }
  if (Array.isArray(v)) {
    const parts = [Buffer.from([0xd0 + Math.min(v.length, 0xf)])].concat(v.map(opackPack));
    if (v.length >= 0xf) parts.push(Buffer.from([0x03]));
    return Buffer.concat(parts);
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    const parts = [Buffer.from([0xe0 + Math.min(keys.length, 0xf)])];
    for (const k of keys) parts.push(opackPack(k), opackPack(v[k]));
    if (keys.length >= 0xf) parts.push(Buffer.from([0x03]));
    return Buffer.concat(parts);
  }
  throw new TypeError('opack: ' + typeof v);
}

function opackUnpack(buf) {
  const objects = [];
  let p = 0;
  function one() {
    const t = buf[p++];
    let v, keep = true;
    if (t === 0x01) { v = true; keep = false; }
    else if (t === 0x02) { v = false; keep = false; }
    else if (t === 0x04) { v = null; keep = false; }
    else if (t === 0x05) { v = buf.subarray(p, p + 16); p += 16; }
    else if (t === 0x06) { v = Number(buf.readBigUInt64LE(p)); p += 8; }
    else if (t >= 0x08 && t <= 0x2f) { v = t - 8; keep = false; }
    else if (t === 0x35) { v = buf.readFloatLE(p); p += 4; }
    else if (t === 0x36) { v = buf.readDoubleLE(p); p += 8; }
    else if ((t & 0xf0) === 0x30) {
      const n = 1 << (t & 0xf);
      v = n === 8 ? Number(buf.readBigUInt64LE(p)) : buf.readUIntLE(p, n); p += n;
    }
    else if (t >= 0x40 && t <= 0x60) { const n = t - 0x40; v = buf.toString('utf8', p, p + n); p += n; }
    else if (t > 0x60 && t <= 0x64) { const nb = t & 0xf; const n = buf.readUIntLE(p, nb); p += nb; v = buf.toString('utf8', p, p + n); p += n; }
    else if (t >= 0x70 && t <= 0x90) { const n = t - 0x70; v = Buffer.from(buf.subarray(p, p + n)); p += n; }
    else if (t >= 0x91 && t <= 0x94) { const nb = 1 << ((t & 0xf) - 1); const n = buf.readUIntLE(p, Math.min(nb, 6)); p += nb; v = Buffer.from(buf.subarray(p, p + n)); p += n; }
    else if ((t & 0xf0) === 0xd0) {
      const c = t & 0xf; v = []; keep = false;
      if (c === 0xf) { while (buf[p] !== 0x03) v.push(one()); p++; }
      else for (let i = 0; i < c; i++) v.push(one());
    }
    else if ((t & 0xe0) === 0xe0) {
      const c = t & 0xf; v = {}; keep = false;
      if (c === 0xf) { while (buf[p] !== 0x03) { const k = one(); v[k] = one(); } p++; }
      else for (let i = 0; i < c; i++) { const k = one(); v[k] = one(); }
    }
    else if (t >= 0xa0 && t <= 0xc0) { v = objects[t - 0xa0]; keep = false; }
    else if (t >= 0xc1 && t <= 0xc4) { const n = t - 0xc0; v = objects[buf.readUIntLE(p, n)]; p += n; keep = false; }
    else throw new TypeError('opack: tag 0x' + t.toString(16));
    if (keep && !objects.some((o) => o === v || (Buffer.isBuffer(o) && Buffer.isBuffer(v) && o.equals(v)))) objects.push(v);
    return v;
  }
  return one();
}

// ---- TLV8 -------------------------------------------------------------------------------------

const TLV = { Method: 0, Identifier: 1, Salt: 2, PublicKey: 3, Proof: 4, EncryptedData: 5, SeqNo: 6, Error: 7, Signature: 10, Name: 0x11 };

function tlvWrite(entries) {            // [[tag, Buffer], ...] in order
  const out = [];
  for (const [tag, val] of entries) {
    let pos = 0;
    do {
      const n = Math.min(255, val.length - pos);
      out.push(Buffer.from([tag, n]), val.subarray(pos, pos + n));
      pos += n;
    } while (pos < val.length);
  }
  return Buffer.concat(out);
}
function tlvRead(buf) {
  const r = {};
  for (let p = 0; p < buf.length;) {
    const tag = buf[p], n = buf[p + 1];
    const v = buf.subarray(p + 2, p + 2 + n);
    r[tag] = r[tag] ? Buffer.concat([r[tag], v]) : Buffer.from(v);
    p += 2 + n;
  }
  return r;
}

// ---- crypto helpers ---------------------------------------------------------------------------

const ED_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');

const edPriv = (seed) => crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed]), format: 'der', type: 'pkcs8' });
const edPubRaw = (priv) => crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
const edSign = (seed, data) => crypto.sign(null, data, edPriv(seed));
const edVerify = (pubRaw, data, sig) => crypto.verify(null, data,
  crypto.createPublicKey({ key: Buffer.concat([ED_SPKI, pubRaw]), format: 'der', type: 'spki' }), sig);

function x25519() {
  const seed = crypto.randomBytes(32);
  const priv = crypto.createPrivateKey({ key: Buffer.concat([X_PKCS8, seed]), format: 'der', type: 'pkcs8' });
  return { priv, pub: crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32) };
}
const x25519Shared = (priv, peerRaw) => crypto.diffieHellman({ privateKey: priv,
  publicKey: crypto.createPublicKey({ key: Buffer.concat([X_SPKI, peerRaw]), format: 'der', type: 'spki' }) });

const hkdf = (salt, info, secret) => Buffer.from(crypto.hkdfSync('sha512', secret, Buffer.from(salt), Buffer.from(info), 32));

function nonce12(n) {                    // a label like 'PV-Msg02' or a counter, left-padded to 12 bytes
  if (typeof n === 'string') return Buffer.concat([Buffer.alloc(12 - n.length), Buffer.from(n)]);
  const b = Buffer.alloc(12); b.writeBigUInt64LE(BigInt(n), 0); return b;   // little-endian counter
}
function seal(key, nonce, data, aad) {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (aad) c.setAAD(aad, { plaintextLength: data.length });
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}
function open(key, nonce, data, aad) {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (aad) d.setAAD(aad, { plaintextLength: data.length - 16 });
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
}

// ---- SRP-6a, as srptools does it for HAP (3072-bit group, SHA-512) -------------------------------

const N = BigInt('0x' +
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD' +
  'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
  'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
  '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
  'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510' +
  '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
  'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C' +
  'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF');
const G = 5n;
const NLEN = 384;

const toBytes = (v) => { let h = v.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };   // minimal, big-endian
const pad = (v) => { const b = toBytes(v); return Buffer.concat([Buffer.alloc(NLEN - b.length), b]); };
const toInt = (b) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const conv = (a) => (typeof a === 'bigint' ? toBytes(a) : typeof a === 'string' ? Buffer.from(a) : a);
const H = (...args) => crypto.createHash('sha512').update(Buffer.concat(args.map(conv))).digest();
const Hi = (...args) => toInt(H(...args));
function modpow(b, e, m) {
  let r = 1n; b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}

function srpClient(pin, aSeed, Bbuf, saltBuf) {
  const I = 'Pair-Setup', P = String(pin);
  const a = toInt(aSeed);
  const A = modpow(G, a, N);
  const B = toInt(Bbuf);
  const s = toInt(saltBuf);
  const k = Hi(N, pad(G));
  const u = Hi(pad(A), pad(B));
  const x = Hi(s, H(I + ':' + P));
  const v = modpow(G, x, N);
  let base = (B - k * v) % N; if (base < 0n) base += N;
  const S = modpow(base, a + u * x, N);
  const K = H(S);
  const M = H(Hi(N) ^ Hi(G), Hi(I), s, A, B, K);
  return { A: toBytes(A), M, K, expectedHAMK: H(A, M, K) };
}

// ---- the connection ---------------------------------------------------------------------------

const FRAME = { PS_Start: 3, PS_Next: 4, PV_Start: 5, PV_Next: 6, E_OPACK: 8 };

class Conn {
  constructor(host, port) {
    this.host = host; this.port = port; this.buf = Buffer.alloc(0);
    this.waiters = []; this.keys = null; this.outN = 0; this.inN = 0; this.xid = crypto.randomInt(1, 65535);
  }
  connect(timeout = 5000) {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, this.host, resolve);
      this.sock.setTimeout(timeout, () => { this.sock.destroy(new Error('timed out')); });
      this.sock.on('error', (e) => { reject(e); this.fail(e); });
      this.sock.on('close', () => { this.fail(new Error('connection closed')); if (this.onClose) this.onClose(); });
      this.sock.on('data', (d) => this.onData(d));
    });
  }
  fail(e) { const w = this.waiters; this.waiters = []; w.forEach((x) => x.reject(e)); }
  close() { try { this.sock.destroy(); } catch (e) {} }
  send(type, payload) {
    let len = payload.length;
    if (this.keys && len) len += 16;
    const header = Buffer.from([type, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
    if (this.keys && payload.length) payload = seal(this.keys.out, nonce12(this.outN++), payload, header);
    this.sock.write(Buffer.concat([header, payload]));
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUIntBE(1, 3);
      if (this.buf.length < 4 + len) break;
      const header = this.buf.subarray(0, 4);
      let payload = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      try {
        if (this.keys && payload.length) payload = open(this.keys.in, nonce12(this.inN++), payload, header);
        const msg = opackUnpack(payload);
        const i = this.waiters.findIndex((w) => w.match(header[0], msg));
        if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg);
        else if (msg && msg._t === 1 && this.onEvent) this.onEvent(msg._i, msg._c || {});
      } catch (e) { /* an event or a frame we don't follow */ }
    }
  }
  wait(match, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const w = { match, resolve, reject };
      this.waiters.push(w);
      setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) { this.waiters.splice(i, 1); reject(new Error('no answer from the Apple TV')); } }, timeout);
    });
  }
  async auth(type, data) {           // pairing frames: the answer comes as PS_Next / PV_Next
    const want = type === FRAME.PS_Start ? FRAME.PS_Next : type === FRAME.PV_Start ? FRAME.PV_Next : type;
    data._x = this.xid++;
    const p = this.wait((t) => t === want);
    this.send(type, opackPack(data));
    const r = await p;
    if (!r._pd) throw new Error('no pairing data');
    const tlv = tlvRead(r._pd);
    if (tlv[TLV.Error]) throw new Error('the Apple TV refused (error ' + tlv[TLV.Error][0] + ')');
    return tlv;
  }
  event(id, content) { this.send(FRAME.E_OPACK, opackPack({ _i: id, _t: 1, _c: content, _x: this.xid++ })); }
  async request(id, content) {
    const x = this.xid++;
    const p = this.wait((t, m) => m && m._x === x && m._t === 3);
    this.send(FRAME.E_OPACK, opackPack({ _i: id, _t: 2, _c: content, _x: x }));
    const r = await p;
    if (r._em) throw new Error(id + ': ' + r._em);
    return r;
  }
}

// ---- pairing ----------------------------------------------------------------------------------

async function pairStart(dev) {
  const c = new Conn(dev.host, dev.port);
  await c.connect(15000);
  const seed = crypto.randomBytes(32);          // our long-term Ed25519 key, also SRP's private a
  const pairingId = Buffer.from(crypto.randomUUID());
  const m2 = await c.auth(FRAME.PS_Start, { _pd: tlvWrite([[TLV.Method, Buffer.from([0])], [TLV.SeqNo, Buffer.from([1])]]), _pwTy: 1 });
  const salt = m2[TLV.Salt], B = m2[TLV.PublicKey];
  return {
    cancel: () => c.close(),
    async finish(pin) {
      try {
        const srp = srpClient(pin, seed, B, salt);
        const m4 = await c.auth(FRAME.PS_Next, { _pd: tlvWrite([[TLV.SeqNo, Buffer.from([3])], [TLV.PublicKey, srp.A], [TLV.Proof, srp.M]]), _pwTy: 1 });
        if (!m4[TLV.Proof] || !m4[TLV.Proof].equals(srp.expectedHAMK)) throw new Error('wrong code');
        const signKey = hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', srp.K);
        const encKey = hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', srp.K);
        const ourPub = edPubRaw(edPriv(seed));
        const sig = edSign(seed, Buffer.concat([signKey, pairingId, ourPub]));
        const sub = tlvWrite([[TLV.Identifier, pairingId], [TLV.PublicKey, ourPub], [TLV.Signature, sig],
                              [TLV.Name, opackPack({ name: 'LG TV' })]]);
        const m6 = await c.auth(FRAME.PS_Next, { _pd: tlvWrite([[TLV.SeqNo, Buffer.from([5])], [TLV.EncryptedData, seal(encKey, nonce12('PS-Msg05'), sub)]]), _pwTy: 1 });
        const dec = tlvRead(open(encKey, nonce12('PS-Msg06'), m6[TLV.EncryptedData]));
        return { ltpk: dec[TLV.PublicKey].toString('hex'), ltsk: seed.toString('hex'),
                 atvId: dec[TLV.Identifier].toString('hex'), clientId: pairingId.toString('hex') };
      } finally { c.close(); }
    }
  };
}

// ---- verifying, and commands ------------------------------------------------------------------

async function session(dev, creds, keepOpen) {
  const c = new Conn(dev.host, dev.port);
  await c.connect();
  if (keepOpen) c.sock.setTimeout(0);
  const eph = x25519();
  const m2 = await c.auth(FRAME.PV_Start, { _pd: tlvWrite([[TLV.SeqNo, Buffer.from([1])], [TLV.PublicKey, eph.pub]]), _auTy: 4 });
  const atvEph = m2[TLV.PublicKey];
  const shared = x25519Shared(eph.priv, atvEph);
  const key = hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', shared);
  const inner = tlvRead(open(key, nonce12('PV-Msg02'), m2[TLV.EncryptedData]));
  const atvId = inner[TLV.Identifier];
  if (atvId.toString('hex') !== creds.atvId) throw new Error('a different Apple TV answered');
  if (!edVerify(Buffer.from(creds.ltpk, 'hex'), Buffer.concat([atvEph, atvId, eph.pub]), inner[TLV.Signature]))
    throw new Error('the Apple TV\u2019s signature did not check out');
  const clientId = Buffer.from(creds.clientId, 'hex');
  const sig = edSign(Buffer.from(creds.ltsk, 'hex'), Buffer.concat([eph.pub, clientId, atvEph]));
  await c.auth(FRAME.PV_Next, { _pd: tlvWrite([[TLV.SeqNo, Buffer.from([3])],
    [TLV.EncryptedData, seal(key, nonce12('PV-Msg03'), tlvWrite([[TLV.Identifier, clientId], [TLV.Signature, sig]]))]]) }).catch((e) => {
    if (!/no pairing data/.test(e.message)) throw e;   // an empty answer is fine here
  });
  c.keys = { out: hkdf('', 'ClientEncrypt-main', shared), in: hkdf('', 'ServerEncrypt-main', shared) };
  if (keepOpen) {
    // Who we are, as pyatv introduces itself; the Apple TV wants it before app and account requests.
    await c.request('_systemInfo', { _bf: 0, _cf: 512, _clFl: 128, _i: 'cafecafecafe', _idsID: Buffer.from(creds.clientId, 'hex'),
      _pubID: 'FF:70:79:61:74:76', _sf: 256, _sv: '170.18', model: 'iPhone10,6', name: 'LG TV' });
  }
  const sid = crypto.randomInt(1, 0xffffffff);
  const r = await c.request('_sessionStart', { _srvT: 'com.apple.tvremoteservices', _sid: sid });
  c.sid = ((BigInt((r._c && r._c._sid) || 0)) << 32n) | BigInt(sid);
  return c;
}

const HID = { up: 1, down: 2, left: 3, right: 4, menu: 5, select: 6, home: 7, volumeup: 8, volumedown: 9,
              siri: 10, screensaver: 11, sleep: 12, wake: 13, playpause: 14, channelup: 15, channeldown: 16,
              guide: 17, pageup: 18, pagedown: 19 };

// times > 1: pressed again quickly in the same session (Home twice is the Apple TV's app switcher).
async function hid(dev, creds, button, holdMs, times) {
  const code = HID[button];
  if (!code) throw new Error('unknown button ' + button);
  const c = await session(dev, creds);
  try {
    for (let i = 0; i < (times || 1); i++) {
      if (i) await new Promise((r) => setTimeout(r, 90));
      await c.request('_hidC', { _hBtS: 1, _hidC: code });
      if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
      await c.request('_hidC', { _hBtS: 2, _hidC: code });
    }
  } finally { c.close(); }
}


// ---- a kept-open connection, with everything Companion can do (pyatv's companion/api.py) ---------

const bplist = require('./bplist');
const MCC = { play: 1, pause: 2, next: 3, previous: 4, getVolume: 5, setVolume: 6, skipBy: 7, ffBegin: 8, ffEnd: 9,
              rewBegin: 10, rewEnd: 11, getCaptions: 12, setCaptions: 13 };
const ATTENTION = { 1: 'asleep', 2: 'screensaver', 3: 'awake', 4: 'idle' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The text field the Apple TV has open (RTI): its session id and text, read from an NSKeyedArchiver
// archive by following UID references (pyatv's keyed_archiver.read_archive_properties).
function archiveGet(archive, path) {
  const data = bplist.decode(archive), objs = data.$objects;
  let el = data.$top;
  for (const k of path) {
    if (el === undefined || el === null) return null;
    el = el[k];
    if (el instanceof bplist.UID) el = objs[el.UID];
  }
  return el === undefined ? null : el;
}
function rtiArchive(objects) {
  return bplist.encode({ $version: 100000, $archiver: 'RTIKeyedArchiver', $top: { textOperations: new bplist.UID(1) }, $objects: objects });
}
const cls = (name) => ({ $classname: name, $classes: [name, 'NSObject'] });
function rtiClear(uuid) {     // pyatv's get_rti_clear_text_payload, same object order
  return rtiArchive(['$null', { $class: new bplist.UID(7), targetSessionUUID: new bplist.UID(5), keyboardOutput: new bplist.UID(2), textToAssert: new bplist.UID(4) },
    { $class: new bplist.UID(3) }, cls('TIKeyboardOutput'), '', { 'NS.uuidbytes': uuid, $class: new bplist.UID(6) }, cls('NSUUID'), cls('RTITextOperations')]);
}
function rtiInsert(uuid, text) {     // pyatv's get_rti_input_text_payload
  return rtiArchive(['$null', { keyboardOutput: new bplist.UID(2), $class: new bplist.UID(7), targetSessionUUID: new bplist.UID(5) },
    { insertionText: new bplist.UID(3), $class: new bplist.UID(4) }, text, cls('TIKeyboardOutput'),
    { 'NS.uuidbytes': uuid, $class: new bplist.UID(6) }, cls('NSUUID'), cls('RTITextOperations')]);
}

class Remote extends require('events') {
  constructor(dev, creds) { super(); this.dev = dev; this.creds = creds; this.c = null; this.connecting = null;
    this.state = { power: 'unknown', keyboard: false, text: null }; }
  get connected() { return !!this.c; }
  async connect() {
    if (this.c) return this.c;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const c = await session(this.dev, this.creds, true);
      c.onEvent = (id, content) => this.onEvent(id, content);
      c.onClose = () => { if (this.c === c) { this.c = null; this.emit('lost'); } };
      // As pyatv does on connect: touch, the TV remote session (needed for attention state), text input, events.
      await c.request('_touchStart', { _height: new OFloat(1000), _tFl: 0, _width: new OFloat(1000) }).catch(() => {});
      this.touchBase = process.hrtime.bigint();
      await c.request('TVRCSessionStart', { ProtocolVersionKey: '1.2' }).catch(() => {});
      for (const ev of ['_iMC', 'SystemStatus', 'TVSystemStatus']) c.event('_interest', { _regEvents: [ev] });
      this.c = c;
      this.textStart().catch(() => {});
      this.attention().catch(() => {});
      return c;
    })();
    try { return await this.connecting; } finally { this.connecting = null; }
  }
  close() { if (this.c) { const c = this.c; this.c = null; c.close(); } }
  async req(id, content) {
    const c = await this.connect();
    try { return await c.request(id, content); }
    catch (e) { if (/closed|timed out|no answer|EPIPE|ECONNRESET/.test(e.message)) this.close(); throw e; }
  }
  onEvent(id, c) {
    if (id === 'SystemStatus' || id === 'TVSystemStatus') { this.state.power = ATTENTION[c.state] || 'unknown'; this.emit('update', this.state); }
    else if (id === '_tiStarted') { this.state.keyboard = true; this.readText(c); this.emit('update', this.state); }
    else if (id === '_tiStopped') { this.state.keyboard = false; this.state.text = null; this.emit('update', this.state); }
    else if (id === '_iMC') { this.state.media = c; this.emit('update', this.state); }
  }

  // Buttons. hold: ms held down; times: pressed again quickly (Home twice is the app switcher).
  async button(name, opts) {
    opts = opts || {};
    const code = HID[name];
    if (!code) throw new Error('unknown button ' + name);
    for (let i = 0; i < (opts.times || 1); i++) {
      if (i) await sleep(90);
      await this.req('_hidC', { _hBtS: 1, _hidC: code });
      if (opts.hold) await sleep(opts.hold);
      await this.req('_hidC', { _hBtS: 2, _hidC: code });
    }
  }
  async attention() {
    const r = await this.req('FetchAttentionState', {});
    this.state.power = ATTENTION[r._c && r._c.state] || 'unknown';
    return this.state.power;
  }
  async apps() {
    const r = await this.req('FetchLaunchableApplicationsEvent', {});
    return Object.entries(r._c || {}).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }
  async launch(idOrUrl) {
    const isUrl = /^[a-z][a-z0-9+.-]*:/i.test(idOrUrl);
    await this.req('_launchApp', isUrl ? { _urlS: idOrUrl } : { _bundleID: idOrUrl });
  }
  async accounts() {
    const r = await this.req('FetchUserAccountsEvent', {});
    return Object.entries(r._c || {}).map(([id, name]) => ({ id, name }));
  }
  async switchAccount(id) { await this.req('SwitchUserAccountEvent', { SwitchAccountID: id }); }
  async mcc(cmd, args) { const r = await this.req('_mcc', Object.assign({ _mcc: MCC[cmd] }, args || {})); return r._c || {}; }
  async getVolume() { const r = await this.mcc('getVolume'); return r._vol !== undefined ? Math.round(r._vol * 100) : null; }
  async setVolume(pct) { await this.mcc('setVolume', { _vol: new OFloat(Math.max(0, Math.min(100, pct)) / 100) }); }
  async skip(seconds) { await this.mcc('skipBy', { _skpS: new OFloat(seconds) }); }
  // Captions: the Apple TV's answer to getCaptions names its own setting keys; set them back the same way.
  async captions(on) {
    const cur = await this.mcc('getCaptions');
    if (on === undefined) return cur;
    const key = Object.keys(cur).find((k) => k !== '_mcc' && typeof cur[k] === 'boolean') || '_cpE';
    await this.mcc('setCaptions', { [key]: !!on });
    return Object.assign({}, cur, { [key]: !!on });
  }

  // Touch surface: 0..1000 on each axis.
  touch(x, y, phase) {
    const clamp = (v) => Math.max(0, Math.min(1000, Math.round(v)));
    this.c.event('_hidT', { _ns: Number(process.hrtime.bigint() - (this.touchBase || 0n)), _tFg: 1, _cx: clamp(x), _tPh: phase, _cy: clamp(y) });
  }
  async swipe(x1, y1, x2, y2, ms) {
    await this.connect();
    ms = ms || 300;
    const steps = Math.max(2, Math.round(ms / 16));
    this.touch(x1, y1, 1);
    for (let i = 1; i <= steps; i++) { await sleep(16); this.touch(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps, 3); }
    this.touch(x2, y2, 4);
  }

  // Text input: what's in the Apple TV's text field, and typing into it.
  readText(c) {
    try {
      if (!c || !c._tiD) { this.state.text = null; return null; }
      this.tiUUID = archiveGet(c._tiD, ['sessionUUID']);
      const t = archiveGet(c._tiD, ['documentState', 'docSt', 'contextBeforeInput']);
      this.state.text = typeof t === 'string' ? t : '';
      return this.state.text;
    } catch (e) { return null; }
  }
  async textStart() {
    await this.req('_tiStop', {}).catch(() => {});
    const r = await this.req('_tiStart', {});
    const c = r._c || {};
    this.state.keyboard = !!c._tiD;
    this.readText(c);
    return c;
  }
  // mode: 'get' | 'set' | 'append' | 'clear'. Returns the text after, or null with no text field open.
  async text(mode, value) {
    const c = await this.textStart();
    if (!c._tiD || !this.tiUUID) return null;
    let cur = this.state.text || '';
    if (mode === 'set' || mode === 'clear') { this.c.event('_tiC', { _tiV: 1, _tiD: rtiClear(this.tiUUID) }); cur = ''; }
    if ((mode === 'set' || mode === 'append') && value) { this.c.event('_tiC', { _tiV: 1, _tiD: rtiInsert(this.tiUUID, value) }); cur += value; }
    this.state.text = cur;
    return cur;
  }
}

// ---- finding Apple TVs (mDNS, _companion-link._tcp) -------------------------------------------

function discover(timeout = 3000) {
  return new Promise((resolve) => {
    const found = {};
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const q = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
      ...'_companion-link._tcp.local'.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])),
      Buffer.from([0, 0, 12, 0, 1])]);
    function name(b, p) {
      const labels = []; let jumped = false, end = p;
      for (let guard = 0; guard < 64; guard++) {
        const l = b[p];
        if (l === 0) { if (!jumped) end = p + 1; break; }
        if ((l & 0xc0) === 0xc0) { if (!jumped) end = p + 2; p = ((l & 0x3f) << 8) | b[p + 1]; jumped = true; continue; }
        labels.push(b.toString('utf8', p + 1, p + 1 + l)); p += 1 + l;
      }
      return [labels.join('.'), end];
    }
    sock.on('message', (b) => {
      try {
        const counts = [b.readUInt16BE(4), b.readUInt16BE(6), b.readUInt16BE(8), b.readUInt16BE(10)];
        let p = 12;
        for (let i = 0; i < counts[0]; i++) { p = name(b, p)[1] + 4; }
        const srv = {}, a = {};
        for (let i = 0; i < counts[1] + counts[2] + counts[3]; i++) {
          const [nm, q2] = name(b, p); p = q2;
          const type = b.readUInt16BE(p), len = b.readUInt16BE(p + 8); const data = p + 10; p = data + len;
          if (type === 33) srv[nm] = { port: b.readUInt16BE(data + 4), target: name(b, data + 6)[0] };
          if (type === 1) a[nm] = [...b.subarray(data, data + 4)].join('.');
        }
        for (const nm of Object.keys(srv).filter((x) => x.endsWith('._companion-link._tcp.local'))) {
          const host = a[srv[nm].target] || Object.values(a)[0];
          if (host) found[nm] = { name: nm.replace('._companion-link._tcp.local', ''), host, port: srv[nm].port };
        }
      } catch (e) {}
    });
    sock.bind(5353, () => {
      try { sock.addMembership('224.0.0.251'); } catch (e) {}
      sock.send(q, 5353, '224.0.0.251');
      setTimeout(() => sock.send(q, 5353, '224.0.0.251'), 600);
    });
    setTimeout(() => { try { sock.close(); } catch (e) {} resolve(Object.values(found)); }, timeout);
  });
}

module.exports = { discover, pairStart, hid, HID, Remote, _opackPack: opackPack, _opackUnpack: opackUnpack, _srpClient: srpClient,
  _hap: { TLV, tlvWrite, tlvRead, hkdf, seal, open, nonce12, x25519, x25519Shared, edSign, edVerify, edPriv, edPubRaw, srpClient, opackPack } };

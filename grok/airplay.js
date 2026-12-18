'use strict';
// What's playing on the Apple TV: Apple's media remote protocol (MRP), carried over an AirPlay 2
// "remote control" session. A port of pyatv's (MIT, postlund/pyatv) airplay/ap2_session.py,
// airplay/channels.py, airplay/auth/hap.py and mrp/player_state.py, on node's own crypto:
//   1. AirPlay pairing (HAP pair-setup over HTTP, a code on the Apple TV's screen) or, first, the
//      Companion pairing tried again here (pair-verify over HTTP, port 7000);
//   2. an encrypted RTSP control connection: SETUP an event channel, RECORD, SETUP a data stream;
//   3. MRP protobufs, in binary plists, on the data stream: device info, then the Apple TV sends
//      what's playing (SetState, UpdateContentItem, SetNowPlayingClient/Player) as it changes.

const net = require('net');
const crypto = require('crypto');
const EventEmitter = require('events');
const atv = require('./appletv');
const bplist = require('./bplist');
const pb = require('./protobuf');

const { TLV, tlvWrite, tlvRead, hkdf, seal, open, nonce12, x25519, x25519Shared, edSign, edVerify, edPriv, edPubRaw,
        srpClient, opackPack } = atv._hap;
const AIRPLAY_PORT = 7000;
const HEADERS = { 'User-Agent': 'AirPlay/320.20', 'Connection': 'keep-alive', 'X-Apple-HKP': '3',
                  'Content-Type': 'application/octet-stream' };

// HAP framing for AirPlay: 1024-byte blocks, a 2-byte little-endian length as AAD, and a nonce of
// 4 zero bytes then a little-endian counter (pyatv's Chacha20Cipher with 8-byte nonces).
function hapNonce(n) { const b = Buffer.alloc(12); b.writeBigUInt64LE(BigInt(n), 4); return b; }
class HapCipher {
  constructor(outKey, inKey) { this.outKey = outKey; this.inKey = inKey; this.outN = 0; this.inN = 0; this.pending = Buffer.alloc(0); }
  encrypt(data) {
    const out = [];
    for (let p = 0; p < data.length; p += 1024) {
      const frame = data.subarray(p, p + 1024);
      const len = Buffer.alloc(2); len.writeUInt16LE(frame.length);
      out.push(len, seal(this.outKey, hapNonce(this.outN++), frame, len));
    }
    return Buffer.concat(out);
  }
  decrypt(data) {
    this.pending = Buffer.concat([this.pending, data]);
    const out = [];
    while (this.pending.length >= 2) {
      const n = this.pending.readUInt16LE(0) + 16;
      if (this.pending.length < 2 + n) break;
      const len = this.pending.subarray(0, 2);
      out.push(open(this.inKey, hapNonce(this.inN++), this.pending.subarray(2, 2 + n), len));
      this.pending = this.pending.subarray(2 + n);
    }
    return Buffer.concat(out);
  }
}

// ---- HTTP/RTSP messages -----------------------------------------------------------------------

function formatMessage(firstLine, headers, body) {
  body = body || Buffer.alloc(0);
  const h = Object.assign({}, headers, { 'Content-Length': body.length });
  const head = firstLine + '\r\n' + Object.entries(h).map(([k, v]) => k + ': ' + v).join('\r\n') + '\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}
// One message off the front of buf, or null if it isn't all there yet: [msg, rest].
function parseMessage(buf) {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const lines = buf.toString('latin1', 0, end).split('\r\n');
  const headers = {};
  for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
  const len = parseInt(headers['content-length'] || '0', 10);
  if (buf.length < end + 4 + len) return null;
  return [{ first: lines[0], headers, body: buf.subarray(end + 4, end + 4 + len) }, buf.subarray(end + 4 + len)];
}

class Channel extends EventEmitter {
  constructor(host, port) { super(); this.host = host; this.port = port; this.buf = Buffer.alloc(0); this.cipher = null; }
  connect(timeout = 6000) {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, this.host, () => { this.sock.setTimeout(0); resolve(); });
      this.sock.setTimeout(timeout, () => this.sock.destroy(new Error('timed out connecting to the Apple TV')));
      this.sock.setNoDelay(true);
      this.sock.on('error', (e) => { reject(e); this.emit('lost', e); });
      this.sock.on('close', () => this.emit('lost', new Error('connection closed')));
      this.sock.on('data', (d) => {
        try { this.buf = Buffer.concat([this.buf, this.cipher ? this.cipher.decrypt(d) : d]); this.onData(); }
        catch (e) { this.sock.destroy(e); }
      });
    });
  }
  write(b) { this.sock.write(this.cipher ? this.cipher.encrypt(b) : b); }
  close() { try { this.sock.destroy(); } catch (e) {} }
  get localIp() { return this.sock.localAddress.replace(/^::ffff:/, ''); }
}

// The control connection: HTTP for pairing, then encrypted RTSP.
class Control extends Channel {
  constructor(host, port) { super(host, port); this.waiting = []; this.cseq = 0;
    this.sessionId = crypto.randomInt(1, 0xffffffff); this.dacpId = crypto.randomBytes(8).toString('hex').toUpperCase();
    this.activeRemote = crypto.randomInt(1, 0xffffffff); }
  onData() {
    for (;;) {
      const r = parseMessage(this.buf); if (!r) return;
      this.buf = r[1];
      const w = this.waiting.shift();
      if (w) w(r[0]);
    }
  }
  request(method, uri, headers, body, protocol = 'HTTP/1.1', timeout = 8000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { const i = this.waiting.indexOf(done); if (i >= 0) this.waiting.splice(i, 1); reject(new Error(method + ' ' + uri + ': no answer')); }, timeout);
      const done = (m) => {
        clearTimeout(t);
        const code = parseInt(m.first.split(' ')[1], 10);
        if (code >= 400) { const e = new Error(method + ' ' + uri + ': ' + m.first); e.code = code; reject(e); } else resolve(m);
      };
      this.waiting.push(done);
      this.write(formatMessage(method + ' ' + uri + ' ' + protocol, headers, body));
    });
  }
  post(path, body) { return this.request('POST', path, HEADERS, body); }
  rtsp(method, uri, body, extra) {
    const h = Object.assign({ 'CSeq': this.cseq++, 'DACP-ID': this.dacpId, 'Active-Remote': this.activeRemote,
      'Client-Instance': this.dacpId, 'User-Agent': 'AirPlay/550.10' }, extra || {});
    let b;
    if (body && !Buffer.isBuffer(body)) { h['Content-Type'] = 'application/x-apple-binary-plist'; b = bplist.encode(body); } else b = body;
    return this.request(method, uri || ('rtsp://' + this.localIp + '/' + this.sessionId), h, b, 'RTSP/1.0');
  }
}

// ---- pairing --------------------------------------------------------------------------------

async function pairStart(host) {
  const c = new Control(host, AIRPLAY_PORT);
  await c.connect(15000);
  await c.post('/pair-pin-start');                         // shows the code on the Apple TV
  const seed = crypto.randomBytes(32);
  const pairingId = Buffer.from(crypto.randomUUID().toUpperCase());
  const m2 = tlvRead((await c.post('/pair-setup', tlvWrite([[TLV.Method, Buffer.from([0])], [TLV.SeqNo, Buffer.from([1])]]))).body);
  if (m2[TLV.Error]) { c.close(); throw new Error('the Apple TV refused to pair (error ' + m2[TLV.Error][0] + ')'); }
  const salt = m2[TLV.Salt], B = m2[TLV.PublicKey];
  return {
    cancel: () => c.close(),
    async finish(pin) {
      try {
        const srp = srpClient(pin, seed, B, salt);
        const m4 = tlvRead((await c.post('/pair-setup', tlvWrite([[TLV.SeqNo, Buffer.from([3])], [TLV.PublicKey, srp.A], [TLV.Proof, srp.M]]))).body);
        if (m4[TLV.Error] || !m4[TLV.Proof] || !m4[TLV.Proof].equals(srp.expectedHAMK)) throw new Error('wrong code');
        const signKey = hkdf('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', srp.K);
        const encKey = hkdf('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', srp.K);
        const ourPub = edPubRaw(edPriv(seed));
        const sig = edSign(seed, Buffer.concat([signKey, pairingId, ourPub]));
        const sub = tlvWrite([[TLV.Identifier, pairingId], [TLV.PublicKey, ourPub], [TLV.Signature, sig],
                              [TLV.Name, opackPack({ name: 'LG TV' })]]);
        const m6 = tlvRead((await c.post('/pair-setup', tlvWrite([[TLV.SeqNo, Buffer.from([5])],
          [TLV.EncryptedData, seal(encKey, nonce12('PS-Msg05'), sub)]]))).body);
        if (m6[TLV.Error]) throw new Error('the Apple TV refused (error ' + m6[TLV.Error][0] + ')');
        const dec = tlvRead(open(encKey, nonce12('PS-Msg06'), m6[TLV.EncryptedData]));
        return { ltpk: dec[TLV.PublicKey].toString('hex'), ltsk: seed.toString('hex'),
                 atvId: dec[TLV.Identifier].toString('hex'), clientId: pairingId.toString('hex') };
      } finally { c.close(); }
    }
  };
}

// Pair-verify on the control connection; returns the shared secret (for every channel's keys).
async function verify(c, creds) {
  const eph = x25519();
  const m2 = tlvRead((await c.post('/pair-verify', tlvWrite([[TLV.SeqNo, Buffer.from([1])], [TLV.PublicKey, eph.pub]]))).body);
  if (m2[TLV.Error]) { const e = new Error('the Apple TV doesn\u2019t know this pairing'); e.code = 470; throw e; }
  const atvEph = m2[TLV.PublicKey];
  const shared = x25519Shared(eph.priv, atvEph);
  const key = hkdf('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', shared);
  const inner = tlvRead(open(key, nonce12('PV-Msg02'), m2[TLV.EncryptedData]));
  if (inner[TLV.Identifier].toString('hex') !== creds.atvId) throw new Error('a different Apple TV answered');
  if (!edVerify(Buffer.from(creds.ltpk, 'hex'), Buffer.concat([atvEph, inner[TLV.Identifier], eph.pub]), inner[TLV.Signature]))
    throw new Error('the Apple TV\u2019s signature did not check out');
  const clientId = Buffer.from(creds.clientId, 'hex');
  const sig = edSign(Buffer.from(creds.ltsk, 'hex'), Buffer.concat([eph.pub, clientId, atvEph]));
  const m4 = tlvRead((await c.post('/pair-verify', tlvWrite([[TLV.SeqNo, Buffer.from([3])],
    [TLV.EncryptedData, seal(key, nonce12('PV-Msg03'), tlvWrite([[TLV.Identifier, clientId], [TLV.Signature, sig]]))]]))).body);
  if (m4[TLV.Error]) { const e = new Error('the Apple TV doesn\u2019t know this pairing'); e.code = 470; throw e; }
  return shared;
}
const keys = (shared, salt, outInfo, inInfo) => [hkdf(salt, outInfo, shared), hkdf(salt, inInfo, shared)];

// ---- the remote control session ---------------------------------------------------------------

// The data stream: 32-byte headers (size, 12-byte type, 4-byte command, seqno, padding), then a
// binary plist { params: { data: <length-prefixed protobufs> } }.
class DataStream extends Channel {
  constructor(host, port) { super(host, port); this.seq = BigInt(crypto.randomInt(0x10000000, 0x1fffffff)) << 4n; }
  onData() {
    while (this.buf.length >= 32) {
      const size = this.buf.readUInt32BE(0);
      if (this.buf.length < size) return;
      const type = this.buf.toString('latin1', 4, 8), seq = this.buf.readBigUInt64BE(20);
      const payload = this.buf.subarray(32, size);
      this.buf = this.buf.subarray(size);
      if (payload.length) {
        try {
          const data = bplist.decode(payload);
          let raw = data && data.params && data.params.data;
          while (raw && raw.length) {
            let msg;
            if (raw[0] === 0x08) { msg = raw; raw = null; }
            else { let n, p; [n, p] = pb.readVarint(raw, 0); n = Number(n); msg = raw.subarray(p, p + n); raw = raw.subarray(p + n); }
            this.emit('message', pb.decode('ProtocolMessage', msg));
          }
        } catch (e) { this.emit('warn', e); }
      }
      if (type === 'sync') this.write(frame('rply', '\0\0\0\0', seq, Buffer.alloc(0)));
    }
  }
  sendMessage(obj) {
    const m = pb.encode('ProtocolMessage', obj);
    const data = Buffer.concat([pb.writeVarint(m.length), m]);
    this.write(frame('sync', 'comm', this.seq++, bplist.encode({ params: { data } })));
  }
}
function frame(type, command, seq, payload) {
  const h = Buffer.alloc(32);
  h.writeUInt32BE(32 + payload.length, 0);
  h.write(type.padEnd(12, '\0'), 4, 'latin1');
  h.write(command.padEnd(4, '\0'), 16, 'latin1');
  h.writeBigUInt64BE(BigInt(seq), 20);
  return Buffer.concat([h, payload]);
}

// The event channel only needs every request answered.
class Events extends Channel {
  onData() {
    for (;;) {
      const r = parseMessage(this.buf); if (!r) return;
      this.buf = r[1];
      const m = r[0], proto = (m.first.split(' ')[2] || 'RTSP/1.0');
      const h = { 'Audio-Latency': '0' };
      if (m.headers.server) h.Server = m.headers.server;
      if (m.headers.cseq) h.CSeq = m.headers.cseq;
      this.write(formatMessage(proto + ' 200 OK', h));
    }
  }
}

const uuid = () => crypto.randomUUID().toUpperCase();

// A live connection. Emits 'update' when what's playing changes, 'lost' when it drops.
class Session extends EventEmitter {
  constructor(host, creds) {
    super(); this.host = host; this.creds = creds; this.waiting = new Map();
    this.clients = {};            // bundle id -> { name, players: { id: state }, active }
    this.activeClient = null; this.volume = null; this.artwork = {};
  }
  async connect() {
    const c = this.control = new Control(this.host, AIRPLAY_PORT);
    await c.connect();
    const shared = await verify(c, this.creds);
    const [cOut, cIn] = keys(shared, 'Control-Salt', 'Control-Write-Encryption-Key', 'Control-Read-Encryption-Key');
    c.cipher = new HapCipher(cOut, cIn);
    c.on('lost', (e) => this.lost(e));

    const r1 = bplist.decode((await c.rtsp('SETUP', null, {
      isRemoteControlOnly: true, osName: 'iPhone OS', sourceVersion: '550.10', timingProtocol: 'None',
      model: 'iPhone10,6', deviceID: 'FF:70:79:61:74:76', osVersion: '14.7.1', osBuildVersion: '18G82',
      macAddress: 'FF:70:79:61:74:76', sessionUUID: uuid(), name: 'LG TV' })).body);
    const ev = this.events = new Events(this.host, r1.eventPort);
    // Channel keys are named from the Apple TV's side: what it reads is what we write.
    const [eOut, eIn] = keys(shared, 'Events-Salt', 'Events-Read-Encryption-Key', 'Events-Write-Encryption-Key');
    await ev.connect(); ev.cipher = new HapCipher(eOut, eIn);
    ev.on('lost', (e) => this.lost(e));
    await c.rtsp('RECORD');

    const seed = BigInt.asUintN(63, BigInt('0x' + crypto.randomBytes(8).toString('hex')));   // kept below 2^63: plists write it signed
    const r2 = bplist.decode((await c.rtsp('SETUP', null, { streams: [{ controlType: 2, channelID: uuid(), seed,
      clientUUID: uuid(), type: 130, wantsDedicatedSocket: true, clientTypeUUID: '1910A70F-DBC0-4242-AF95-115DB30604E1' }] })).body);
    const ds = this.data = new DataStream(this.host, r2.streams[0].dataPort);
    const [dOut, dIn] = keys(shared, 'DataStream-Salt' + seed.toString(), 'DataStream-Output-Encryption-Key', 'DataStream-Input-Encryption-Key');
    await ds.connect(); ds.cipher = new HapCipher(dOut, dIn);
    ds.on('lost', (e) => this.lost(e));
    ds.on('message', (m) => this.onMessage(m));
    ds.on('warn', (e) => this.emit('warn', e));

    this.feedback = setInterval(() => c.rtsp('POST', '/feedback').catch((e) => this.lost(e)), 2000);

    // MRP: say who we are, then ask for updates (pyatv's sequence).
    const info = await this.ask({ type: pb.T.DEVICE_INFO, deviceInfoMessage: {
      uniqueIdentifier: Buffer.from(this.creds.clientId, 'hex').toString(), name: 'LG TV', localizedModelName: 'iPhone',
      systemBuildVersion: '18G82', applicationBundleIdentifier: 'com.apple.TVRemote', applicationBundleVersion: '344.28',
      protocolVersion: 1, lastSupportedMessageType: 108, supportsSystemPairing: true, allowsPairing: true,
      systemMediaApplication: 'com.apple.TVMusic', supportsACL: true, supportsSharedQueue: true,
      supportsExtendedMotion: true, sharedQueueVersion: 2, deviceClass: 1, logicalDeviceCount: 1 } });
    this.deviceInfo = info.deviceInfoMessage || {};
    this.send({ type: pb.T.SET_CONNECTION_STATE, setConnectionStateMessage: { state: 2 } });
    await this.ask({ type: pb.T.CLIENT_UPDATES_CONFIG, clientUpdatesConfigMessage: { artworkUpdates: true,
      nowPlayingUpdates: false, volumeUpdates: true, keyboardUpdates: true, outputDeviceUpdates: true } });
    await this.ask({ type: pb.T.GET_KEYBOARD_SESSION }).catch(() => {});
    this.connected = true;
    return this;
  }
  lost(e) {
    if (this.closed) return;
    this.closed = true; this.connected = false;
    clearInterval(this.feedback);
    for (const ch of [this.data, this.events, this.control]) if (ch) ch.close();
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
    this.emit('lost', e);
  }
  close() { this.lost(new Error('closed')); }
  send(obj) { obj.uniqueIdentifier = uuid(); this.data.sendMessage(obj); }
  ask(obj, timeout = 6000) {
    obj.identifier = uuid();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(obj.identifier); reject(new Error('no answer from the Apple TV')); }, timeout);
      this.waiting.set(obj.identifier, { resolve: (m) => { clearTimeout(t); resolve(m); }, reject });
      this.send(obj);
    });
  }

  // ---- what's playing (pyatv's player_state, simplified) ----
  client(c) {
    const id = (c && c.bundleIdentifier) || '';
    if (!this.clients[id]) this.clients[id] = { id, name: '', players: {}, active: null };
    if (c && c.displayName) this.clients[id].name = c.displayName;
    return this.clients[id];
  }
  player(path) {
    const cl = this.client(path && path.client);
    const pid = (path && path.player && path.player.identifier) || 'MediaRemote-DefaultPlayer';
    if (!cl.players[pid]) cl.players[pid] = { id: pid, items: [], location: 0, state: 0, info: {} };
    return cl.players[pid];
  }
  onMessage(m) {
    if (m.identifier && this.waiting.has(m.identifier)) { const w = this.waiting.get(m.identifier); this.waiting.delete(m.identifier); w.resolve(m); }
    let changed = false;
    if (m.setStateMessage) {
      const s = m.setStateMessage, p = this.player(s.playerPath);
      if (s.playbackState !== undefined) p.state = s.playbackState;
      if (s.nowPlayingInfo) p.info = s.nowPlayingInfo;
      if (s.playbackQueue) {
        p.location = s.playbackQueue.location || 0;
        p.items = (s.playbackQueue.contentItems || []).map((it) => ({ id: it.identifier, metadata: it.metadata || {} }));
        for (const it of s.playbackQueue.contentItems || []) if (it.artworkData && it.artworkData.length) this.artwork[it.identifier] = it.artworkData;
      }
      if (s.displayName) this.client(s.playerPath && s.playerPath.client).name = s.displayName;
      changed = true;
    }
    if (m.updateContentItemMessage) {
      const u = m.updateContentItemMessage, p = this.player(u.playerPath);
      for (const it of u.contentItems || []) {
        const cur = p.items.find((x) => x.id === it.identifier);
        if (cur) Object.assign(cur.metadata, it.metadata || {});
        if (it.artworkData && it.artworkData.length) this.artwork[it.identifier] = it.artworkData;
      }
      changed = true;
    }
    if (m.setNowPlayingClientMessage) { this.activeClient = this.client(m.setNowPlayingClientMessage.client).id; changed = true; }
    if (m.setNowPlayingPlayerMessage) {
      const path = m.setNowPlayingPlayerMessage.playerPath, cl = this.client(path && path.client);
      cl.active = this.player(path).id; changed = true;
    }
    if (m.removeClientMessage) {
      const id = (m.removeClientMessage.client || {}).bundleIdentifier || '';
      delete this.clients[id]; if (this.activeClient === id) this.activeClient = null; changed = true;
    }
    if (m.updateClientMessage) { this.client(m.updateClientMessage.client); changed = true; }
    if (m.volumeDidChangeMessage) { this.volume = m.volumeDidChangeMessage.volume; changed = true; }
    if (changed) this.emit('update', this.nowPlaying());
  }
  activePath() {
    const cl = this.clients[this.activeClient];
    if (!cl) return null;
    const pid = cl.active || Object.keys(cl.players)[0];
    return pid ? { client: { bundleIdentifier: cl.id }, player: { identifier: pid } } : { client: { bundleIdentifier: cl.id } };
  }
  nowPlaying() {
    const cl = this.clients[this.activeClient];
    if (!cl) return { playing: false, state: 'idle' };
    const p = cl.players[cl.active] || Object.values(cl.players)[0];
    if (!p) return { playing: false, state: 'idle', app: cl.name || cl.id, appId: cl.id };
    const item = p.items[p.location] || p.items[0] || { metadata: {} };
    const md = item.metadata, info = p.info || {};
    const state = ['unknown', 'playing', 'paused', 'stopped', 'interrupted', 'seeking'][p.state] || 'unknown';
    // Position now, from the last report and the time since (if playing).
    let pos = md.elapsedTime !== undefined ? md.elapsedTime : info.elapsedTime;
    const at = md.elapsedTimeTimestamp || info.timestamp;
    const rate = md.playbackRate !== undefined ? md.playbackRate : (info.playbackRate !== undefined ? info.playbackRate : (state === 'playing' ? 1 : 0));
    if (pos !== undefined && at && state === 'playing') pos += Math.max(0, (Date.now() / 1000 - 978307200) - at) * rate;
    const duration = md.duration || info.duration;
    const kind = md.mediaType === 2 ? 'video' : md.mediaType === 1 ? 'audio' : undefined;
    const out = {
      playing: state === 'playing', state, app: cl.name || cl.id, appId: cl.id,
      title: md.title || info.title, artist: md.trackArtistName || info.artist, album: md.albumName || info.album,
      series: md.seriesName, season: md.seasonNumber, episode: md.episodeNumber, genre: md.genre,
      mediaType: kind, duration: duration ? Math.round(duration) : undefined,
      position: pos !== undefined ? Math.max(0, Math.round(duration ? Math.min(pos, duration) : pos)) : undefined,
      contentRating: md.localizedContentRating, live: info.isAlwaysLive || undefined,
      artworkId: item.id && (this.artwork[item.id] || md.artworkAvailable || md.artworkURL) ? item.id : undefined,
      artworkURL: md.artworkURL || undefined, volume: this.volume === null ? undefined : Math.round(this.volume * 100),
    };
    if (out.duration && out.position !== undefined) out.remaining = Math.max(0, out.duration - out.position);
    for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === '') delete out[k];
    return out;
  }
  // Artwork for what's playing: cached, or asked for (a playback queue request with artwork).
  async artworkFor(id, width = 600) {
    if (this.artwork[id]) return this.artwork[id];
    const path = this.activePath();
    const r = await this.ask({ type: pb.T.PLAYBACK_QUEUE_REQUEST, playbackQueueRequestMessage: {
      location: 0, length: 1, artworkWidth: width, artworkHeight: -1, returnContentItemAssetsInUserCompletion: true,
      playerPath: path || undefined } }, 6000);
    const q = r.setStateMessage && r.setStateMessage.playbackQueue;
    const it = q && (q.contentItems || []).find((x) => x.artworkData && x.artworkData.length);
    if (it) { this.artwork[it.identifier] = it.artworkData; this.artwork[id] = it.artworkData; return it.artworkData; }
    return null;
  }
  // MRP media commands (CommandInfo.proto): sent to the active app.
  async command(name, options) {
    const CMD = { play: 1, pause: 2, toggle: 3, stop: 4, next: 5, previous: 6, skipForward: 18, skipBackward: 19,
      seek: 45, shuffle: 47, repeat: 46, rate: 20 };
    const command = CMD[name];
    if (!command) throw new Error('unknown command ' + name);
    const r = await this.ask({ type: pb.T.SEND_COMMAND, sendCommandMessage: { command, options: options || undefined,
      playerPath: this.activePath() || undefined } });
    const res = r.sendCommandResultMessage;
    if (res && res.sendError) throw new Error('the Apple TV couldn\u2019t (' + ['', 'app not found', 'connection failed', 'ignored',
      'couldn\u2019t launch the app', 'timed out', 'no such origin', 'invalid options', 'the app doesn\u2019t support it'][res.sendError] + ')');
    const st = res && res.statuses && res.statuses[0];
    if (st && st.statusCode) throw new Error('the app said no (' + ({ 1: 'no such content', 2: 'command failed', 10: 'nothing playing',
      100: 'can\u2019t skip ads' }[st.statusCode] || 'status ' + st.statusCode) + ')');
    return true;
  }
}

module.exports = { pairStart, Session, AIRPLAY_PORT };

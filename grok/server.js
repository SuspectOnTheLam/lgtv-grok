'use strict';
/*
 * grokvoice helper: runs on the TV (node 20) as root, listening on 127.0.0.1:8791 only.
 *
 * - The remote's microphone button: lginput2 logs each press to the system log as NL_BUTTON_CLICK
 *   KEY_VOICE, which this follows. A press starts capturing the microphone at once and opens the Grok
 *   overlay, or relaunches it if it is open (which makes it listen again). Glasshouse's "ai" remote
 *   key is set to nothing, which keeps LG's own voice assistant off so its screen doesn't open.
 * - The Grok overlay runs as com.webos.app.adoverlayex: LG's (unused) ad overlay app, with
 *   /var/lib/grokvoice/overlay bind-mounted over its folder by the boot hook. As a trusted system
 *   overlay it floats over live video (HDMI, YouTube); as a homebrew app the picture went black.
 * - GET  /token      a short-lived xAI realtime client secret ({ value, expires_at }), minted with
 *                    the API key in /var/lib/grokvoice/xai-key (root-only; the page never sees it)
 * - GET  /mic        the microphone as raw 16 kHz 16-bit mono PCM: the capture a button press
 *                    started (what was already heard first, then live), or a new capture. Ends when
 *                    LG stops (its ~10 s limit or silence), on POST /mic/stop, or the page drops it.
 * - POST /mic/stop
 * - GET  /screen/describe  the frames from just before the press, described by a Grok vision model
 *                          ({ text, frames }); ?q= asks something specific. Only when Grok calls
 *                          look_at_screen (see "the screen" below).
 * - POST /duck?on=1|0      turn whatever is playing down while Grok is up, and back
 * - GET  /health
 *
 * LG's voice input (com.webos.service.voiceinput): startStreaming { deviceType: 'remote',
 * subscribe: true } answers with a socketPath carrying the PCM, then state "voice stop" at the end.
 * Until the remote's mic link is up (around a button press) it answers errorCode 2000, so it is
 * asked again every 250 ms for up to 4 s. A stream not stopped blocks the next one (errorCode
 * 3000), so every start comes after a stopStreaming. (As lib/havoice.js in Glasshouse found.)
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const PORT = 8791;
const appletv = require('./appletv');
const ATV_FILE = '/var/lib/grokvoice/appletv.json';   // { device: { name, host, port }, creds }
const OVERLAY_APP = 'com.webos.app.adoverlayex';
const SYSLOG = '/tmp/var/log/messages';
const KEY_FILE = '/var/lib/grokvoice/xai-key';
const API = 'https://api.x.ai/v1/realtime/client_secrets';
const VOICE = 'luna://com.webos.service.voiceinput';
const MIC_WAIT_MS = 4000, MIC_RETRY_MS = 250, MIC_MAX_MS = 15000;
const UNCLAIMED_MS = 10000;                            // a press's capture nobody asked for is dropped

const log = (...a) => console.log(new Date().toISOString(), ...a);

function luna(uri, payload) {
  return new Promise((resolve) => {
    execFile('luna-send', ['-n', '1', '-w', '3000', uri, JSON.stringify(payload)], { timeout: 5000 },
      (err, out) => { try { resolve(JSON.parse(out)); } catch (e) { resolve({ returnValue: false, errorText: String(err || out) }); } });
  });
}

// ---- token ---------------------------------------------------------------------------------

async function token() {
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const r = await fetch(API, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expires_after: { seconds: 600 } })
  });
  const body = await r.text();
  if (!r.ok) throw new Error('xAI ' + r.status + ': ' + body.slice(0, 200));
  return body;
}

// ---- the screen ----------------------------------------------------------------------------
/*
 * A rolling buffer of what's on screen: a small frame every FRAME_EVERY_MS, the last KEEP_FRAMES
 * kept in memory on the TV and sent nowhere. A mic press freezes it (what was on before the
 * overlay appeared, so the overlay is never in it); it rolls again once the overlay closes. Only if
 * Grok calls look_at_screen do the frozen frames go to a Grok vision model, in order, as a short
 * "video". Waiting costs no API credits.
 */
const SHOT = '/tmp/grok-frame.jpg';
const VISION_MODEL = 'grok-4.20-0309-non-reasoning';
let FRAME_EVERY_MS = 2000;   // every 2 s: ~6% of a core less than every second (tv/bench.js)
const KEEP_FRAMES = 12, SEND_FRAMES = 8, MAX_FRAME_AGE_MS = 30000;
const APP_NAMES = { 'com.webos.app.hdmi1': 'HDMI 1, the Apple TV', 'com.webos.app.hdmi2': 'HDMI 2, the Sonos sound bar',
  'com.webos.app.hdmi3': 'HDMI 3', 'com.webos.app.hdmi4': 'HDMI 4, the PS5', 'com.webos.app.home': 'the home screen',
  'youtube.leanback.v4': 'YouTube', 'com.webos.app.livetv': 'Live TV' };
let frames = [];          // { at, app, image (base64 JPEG) }, oldest first
let benchFps = 0, framesCaptured = 0, benchMode = '';
let frozen = null;        // { at, frames, described: Promise|null } while the overlay is up
let framing = false;

// What's in front and whether the TV is on, followed rather than asked for each frame: one capture
// call per frame keeps the frames close together.
let frontApp = '', prevFront = '', frontAt = 0, tvOn = true;
// What was in front when Home was pressed: LG's Home may already have taken over by the time the
// press reaches the log.
function frontBeforeHome() {
  return frontApp === 'com.webos.app.home' && Date.now() - frontAt < 1500 ? prevFront : frontApp;
}
// What's on screen. Grok's own overlay is never it. Remembered across restarts (the overlay stays
// loaded now, and LG may report only it until the next app switch).
const FRONT_FILE = '/var/lib/grokvoice/front-app';
function setFront(id) {
  if (!id || id === OVERLAY_APP || id === frontApp) return;
  prevFront = frontApp; frontApp = id; frontAt = Date.now();
  try { fs.writeFileSync(FRONT_FILE, id); } catch (e) {}
}
try { frontApp = fs.readFileSync(FRONT_FILE, 'utf8').trim(); } catch (e) {}
function followFront() {
  const t = spawn('luna-send', ['-i', 'luna://com.webos.applicationManager/getForegroundAppInfo', '{"subscribe":true}']);
  let buf = '';
  t.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = /"appId"\s*:\s*"([^"]*)"/.exec(line);
      if (m && m[1]) setFront(m[1]);
    }
  });
  t.on('exit', () => setTimeout(followFront, 2000));
}
async function checkPower() {
  const pw = await luna('luna://com.webos.service.tvpower/power/getPowerState', {});
  tvOn = !pw.state || pw.state === 'Active' || pw.state === 'Screen Saver';
  if (!tvOn) frames = [];
  setTimeout(checkPower, 10000);
}

async function grabFrame() {
  const app = frontApp;
  if (!app || !tvOn) return null;
  try { fs.unlinkSync(SHOT); } catch (e) {}
  const r = await luna('luna://com.webos.service.capture/executeOneShot',
    { path: SHOT, method: 'DISPLAY', format: 'JPEG', width: 960, height: 540 });
  if (r.returnValue === false || !fs.existsSync(SHOT)) return null;
  return { at: Date.now(), app, image: fs.readFileSync(SHOT).toString('base64') };
}

async function rollFrames() {
  if (!frozen && !framing && FRAME_EVERY_MS > 0 && settings().screen) {
    framing = true;
    try {
      const f = await grabFrame();
      if (f && !frozen) { frames.push(f); framesCaptured++; if (frames.length > KEEP_FRAMES) frames.shift(); }
    } catch (e) {}
    framing = false;
  }
  setTimeout(rollFrames, FRAME_EVERY_MS > 0 ? FRAME_EVERY_MS : 1000);
}

function freezeFrames() {
  const recent = frames.filter((f) => Date.now() - f.at < MAX_FRAME_AGE_MS);
  // Spread over the buffer: SEND_FRAMES frames from the last few seconds up to the press.
  let pick = recent;
  if (recent.length > SEND_FRAMES) {
    pick = [];
    for (let i = 0; i < SEND_FRAMES; i++) pick.push(recent[Math.round(i * (recent.length - 1) / (SEND_FRAMES - 1))]);
  }
  frozen = { at: Date.now(), frames: pick, described: null };
  const span = pick.length > 1 ? ((pick[pick.length - 1].at - pick[0].at) / 1000).toFixed(1) + ' s' : 'a single frame';
  log('frames frozen:', pick.length, 'over', span);
}
// The buffer is kept: a press soon after still has the seconds before it.
function unfreezeFrames() { frozen = null; }

async function describe(shots, question) {
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const last = shots[shots.length - 1];
  const where = APP_NAMES[last.app] || last.app || 'unknown';
  const span = ((last.at - shots[0].at) / 1000).toFixed(0);
  const content = shots.map((f) => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + f.image, detail: 'high' } }));
  content.push({ type: 'text', text: (shots.length > 1
      ? shots.length + ' frames of the TV screen, oldest first, over the last ' + span + ' seconds. '
      : 'The TV screen. ') + 'It is showing: ' + where + '.' +
    (question ? ' The user asks: ' + question : ' Describe what is on screen and what is happening.') +
    (frozen && frozen.live ? ' These were taken just now, with the voice assistant open: ignore its overlay (a glowing orb, ' +
      'captions or cards, a colored glow around the edges) and describe what is underneath. Say which item is selected ' +
      '(highlighted) if it is a menu.' : '') });
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: VISION_MODEL,
      max_tokens: 400,
      messages: [
        { role: 'system', content: 'You describe a living-room TV screen for a voice assistant that cannot see it. ' +
          'Be concrete: identify the app, show, movie, game, channel or menu if you can, read out important on-screen ' +
          'text (titles, scores, captions, names), and say what is happening, including what changes across the ' +
          'frames. The last frame is what was on screen when the user spoke. If the picture is black or blank, say ' +
          'so: protected video sometimes cannot be captured. Plain prose, 2 to 6 sentences.' },
        { role: 'user', content }
      ]
    })
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('vision ' + r.status + ': ' + JSON.stringify(body).slice(0, 200));
  return ((body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content) || '').trim();
}

// Grok changed what's on screen (opened an app, navigated...): the frames from the press are the past.
function screenChanged() { if (frozen) frozen.stale = true; }
const FRESH_AFTER_MS = 20000;

async function screenDescription(q) {
  const old = frozen && (frozen.stale || Date.now() - frozen.at > FRESH_AFTER_MS);
  if (!frozen || !frozen.frames.length || old) {   // now, not the press: two frames, to see what moves
    const a = await grabFrame();
    await new Promise((r) => setTimeout(r, 700));
    const b = await grabFrame();
    frozen = { at: Date.now(), frames: [a, b].filter(Boolean), described: null, live: true };
  }
  if (!frozen.frames.length) throw new Error('nothing captured');
  if (q) return describe(frozen.frames, q);
  if (!frozen.described) {
    frozen.described = describe(frozen.frames, '');
    frozen.described.catch(() => { if (frozen) frozen.described = null; });
  }
  return frozen.described;
}

// ---- ducking --------------------------------------------------------------------------------
/*
 * While Grok is up, whatever is playing drops to DUCK_VOLUME: LG's audio service sets the input
 * volume of each playing pipeline (com.webos.service.audio/UMI/setInputVolume { streamType,
 * pipelineId, volume }); Grok's own Web Audio isn't one of them, so it stays at full volume.
 */
const DUCK_VOLUME = 8;            // % of normal: the show is just audible under Grok
let ducked = [];          // pipeline ids turned down
let duckTimer = null;

function pipelines() {
  return new Promise((resolve) => {
    execFile('luna-send', ['-n', '1', '-w', '3000', 'luna://com.webos.media/getActivePipelines', '{}'], { timeout: 5000 },
      (err, out) => { try { resolve(JSON.parse(out)); } catch (e) { resolve([]); } });
  });
}

async function setPipelineVolume(id, volume) {
  for (const streamType of ['umimedia', 'umilivetv', 'umitv']) {
    const r = await luna('luna://com.webos.service.audio/UMI/setInputVolume', { streamType, pipelineId: id, volume });
    if (r.returnValue) return true;
  }
  return false;
}

async function duck(on) {
  clearTimeout(duckTimer);
  if (on) {
    // What's playing: the foreground app's pipelines (HDMI ones aren't flagged is_foreground).
    const list = (await pipelines()).filter((p) => p && p.id && (p.is_foreground || (frontApp && p.currentAppId === frontApp)));
    const done = [];
    const level = settings().duck;
    if (level >= 100) return;
    for (const p of list) if (await setPipelineVolume(p.id, level)) done.push(p.id);
    ducked = Array.from(new Set(ducked.concat(done)));
    duckTimer = setTimeout(() => duck(false), 120000);   // never left down
    log('ducked', done.length ? done.join(', ') : '(nothing playing)');
  } else if (ducked.length) {
    const ids = ducked; ducked = [];
    for (const id of ids) await setPipelineVolume(id, 100);
    log('unducked', ids.join(', '));
  }
}

// ---- settings -------------------------------------------------------------------------------
/*
 * /var/lib/grokvoice/settings.json, changed by the Grok Settings app (com.local.grok.settings)
 * and read by the overlay each time it opens. The API key is the "account": the app sees only
 * whether one is set, its name and its last characters. A key can also come from a phone, through
 * a page on the home network (PHONE_PORT) that needs the code shown on the TV.
 */
const SETTINGS_FILE = '/var/lib/grokvoice/settings.json';
const PREVIEW_DIR = '/var/lib/grokvoice/previews';
const PHONE_PORT = 8793;
const DEFAULTS = { voice: 'eve', style: 'orb', textSize: 'medium', duck: 8, closeAfter: 5, screen: true, voiceLevel: 1,
                   appProfile: 'Wilson', atvUser: 'Wilson' };   // picked for Grok on an app's "Who's watching?" screen
const CHOICES = { style: ['orb', 'glow'], textSize: ['small', 'medium', 'large'], duck: [100, 40, 20, 8, 0],
                  closeAfter: [3, 5, 10, 20], voiceLevel: [0.6, 1, 1.5] };

function settings() {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (e) {}
  return Object.assign({}, DEFAULTS, st);
}
function saveSettings(patch) {
  const st = settings();
  for (const k of Object.keys(DEFAULTS)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (k === 'voice' && typeof v === 'string' && /^[a-z0-9_-]{2,40}$/.test(v)) st.voice = v;
    else if (k === 'screen') st.screen = !!v;
    else if ((k === 'appProfile' || k === 'atvUser') && typeof v === 'string' && v.trim().length <= 40) st[k] = v.trim();
    else if (CHOICES[k] && CHOICES[k].indexOf(v) >= 0) st[k] = v;
  }
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(st, null, 2));
  return st;
}

async function keyInfo(key) {
  const r = await fetch('https://api.x.ai/v1/api-key', { headers: { Authorization: 'Bearer ' + key } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.api_key_blocked || d.api_key_disabled || d.team_blocked) throw new Error(r.ok ? 'that key is blocked or disabled' : 'xAI did not accept that key');
  return d;
}
let keyCache = null;
async function accountInfo() {
  let key = '';
  try { key = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch (e) {}
  if (!key) return { set: false };
  if (!keyCache || keyCache.key !== key) {
    let name = '';
    try { name = (await keyInfo(key)).name || ''; } catch (e) { name = '(not working: ' + e.message + ')'; }
    keyCache = { key, name };
  }
  return { set: true, name: keyCache.name, ends: '…' + key.slice(-4) };
}
async function setKey(key) {
  key = String(key || '').trim();
  if (!key) { try { fs.unlinkSync(KEY_FILE); } catch (e) {} keyCache = null; return { set: false }; }
  if (!/^xai-[A-Za-z0-9]{20,}$/.test(key)) throw new Error('that doesn\u2019t look like an xAI API key (xai-…)');
  await keyInfo(key);
  fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  keyCache = null;
  log('API key changed');
  return accountInfo();
}

let voicesCache = null;
async function voices() {
  if (voicesCache) return voicesCache;
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const d = await getJsonAuth('https://api.x.ai/v1/tts/voices', key);
  voicesCache = (d.voices || []).map((v) => ({ id: v.voice_id, name: v.name, gender: v.gender }));
  return voicesCache;
}
async function getJsonAuth(url, key) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return r.json();
}
async function preview(voice) {
  if (!/^[a-z0-9_-]{2,40}$/.test(voice)) throw new Error('bad voice');
  const file = PREVIEW_DIR + '/' + voice + '.mp3';
  if (fs.existsSync(file)) return fs.readFileSync(file);
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const name = voice.charAt(0).toUpperCase() + voice.slice(1);
  const r = await fetch('https://api.x.ai/v1/tts', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Hi, I\u2019m ' + name + '. Press the mic button and ask me anything.', voice_id: voice, language: 'en' })
  });
  if (!r.ok) throw new Error('preview ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.writeFileSync(file, buf);
  return buf;
}

// Pairing a phone: a 6-digit code, good for 10 minutes, for the page on the home network.
let pairing = null;
async function startPairing() {
  const net = await luna('luna://com.palm.connectionmanager/getStatus', {});
  const ip = (net.wifi && net.wifi.ipAddress) || (net.wired && net.wired.ipAddress) || '';
  pairing = { pin: String(Math.floor(100000 + Math.random() * 900000)), until: Date.now() + 600000, tries: 0 };
  return { url: 'http://' + ip + ':' + PHONE_PORT, pin: pairing.pin, minutes: 10 };
}
const PHONE_PAGE = '<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">' +
  '<title>Grok on the TV</title><style>body{font:17px -apple-system,system-ui,sans-serif;background:#0b0b0e;color:#eee;' +
  'margin:0;padding:28px}h1{font-size:22px;font-weight:600}p{color:#aaa}input,button{width:100%;box-sizing:border-box;' +
  'font:inherit;padding:14px;margin:8px 0;border-radius:12px;border:1px solid #333;background:#16161b;color:#fff}' +
  'button{background:#fff;color:#000;font-weight:600;border:0}#m{margin-top:14px}</style></head><body>' +
  '<h1>Grok on the TV</h1><p>Enter the code shown on the TV and your xAI API key (from console.x.ai).</p>' +
  '<input id=p inputmode=numeric placeholder="Code from the TV" autocomplete=off>' +
  '<input id=k placeholder="xai-…" autocomplete=off autocapitalize=off spellcheck=false>' +
  '<button onclick="go()">Save on the TV</button><div id=m></div><script>function go(){var m=document.getElementById("m");' +
  'm.textContent="Checking…";fetch("/key",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(' +
  '{pin:document.getElementById("p").value,key:document.getElementById("k").value})}).then(function(r){return r.json()})' +
  '.then(function(d){m.textContent=d.error?("Not saved: "+d.error):"Saved. You can close this page.";' +
  'if(!d.error)document.getElementById("k").value=""})}</script></body></html>';

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PHONE_PAGE); }
  if (req.method === 'POST' && url === '/key') {
    let body = '';
    for await (const c of req) { body += c; if (body.length > 4096) break; }
    let out;
    try {
      const { pin, key } = JSON.parse(body || '{}');
      if (!pairing || Date.now() > pairing.until) throw new Error('the code has expired: open Grok Settings on the TV again');
      if (++pairing.tries > 5) { pairing = null; throw new Error('too many tries: open Grok Settings on the TV again'); }
      if (String(pin).trim() !== pairing.pin) throw new Error('wrong code');
      if (!String(key || '').trim()) throw new Error('no key');
      out = await setKey(key);
      pairing = null;
    } catch (e) { out = { error: e.message }; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }
  res.writeHead(404); res.end();
}).listen(PHONE_PORT, '0.0.0.0', () => log('phone pairing page on port ' + PHONE_PORT));

// ---- tools: the TV, its location, the weather -------------------------------------------------
/*
 * Grok's function tools, run here as POST /tool { name, args } -> JSON for Grok. Everything is
 * read from or done on the TV itself (luna), except the weather and finding where the TV is
 * (Open-Meteo, free, no key; the postal code's first three characters to Zippopotam once).
 */
const LOCATION_FILE = '/var/lib/grokvoice/location.json';
const WEATHER_CODES = { 0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'rain showers', 81: 'rain showers',
  82: 'heavy rain showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail' };

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'tv-grokvoice/1.0' } });
  if (!r.ok) throw new Error(url.split('?')[0] + ' ' + r.status);
  return r.json();
}

async function tvLocation() {
  try { return JSON.parse(fs.readFileSync(LOCATION_FILE, 'utf8')); } catch (e) {}
  const opt = await luna('luna://com.webos.settingsservice/getSystemSettings', { category: 'option', keys: ['zipcode', 'country'] });
  const tz = await luna('luna://com.palm.systemservice/getPreferences', { keys: ['timeZone'] });
  const zone = (tz.timeZone || {});
  const zip = String((opt.settings || {}).zipcode || '').replace(/\s/g, '').toUpperCase();
  const cc = zone.CountryCode || 'CA';
  let loc = null;
  if (zip) {
    try {
      const z = await getJson('https://api.zippopotam.us/' + cc + '/' + encodeURIComponent(cc === 'CA' ? zip.slice(0, 3) : zip));
      const p = z.places && z.places[0];
      if (p) loc = { name: p['place name'], region: p['state abbreviation'] || p.state, country: z.country,
                     latitude: +p.latitude, longitude: +p.longitude };
    } catch (e) { log('postal lookup failed:', e.message); }
  }
  if (!loc && zone.City) {
    const g = await getJson('https://geocoding-api.open-meteo.com/v1/search?count=1&name=' + encodeURIComponent(zone.City));
    const p = g.results && g.results[0];
    if (p) loc = { name: p.name, region: p.admin1, country: p.country, latitude: p.latitude, longitude: p.longitude };
  }
  if (!loc) throw new Error('could not work out where the TV is');
  loc.timezone = zone.ZoneID || 'auto';
  fs.writeFileSync(LOCATION_FILE, JSON.stringify(loc));
  return loc;
}

async function weather(place, days) {
  let loc = await tvLocation();
  if (place) {
    const g = await getJson('https://geocoding-api.open-meteo.com/v1/search?count=1&name=' + encodeURIComponent(place));
    const p = g.results && g.results[0];
    if (!p) throw new Error('no place called ' + place);
    loc = { name: p.name, region: p.admin1, country: p.country, latitude: p.latitude, longitude: p.longitude, timezone: p.timezone || 'auto' };
  }
  const n = Math.max(1, Math.min(7, days || 5));
  const w = await getJson('https://api.open-meteo.com/v1/forecast?latitude=' + loc.latitude + '&longitude=' + loc.longitude +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=' + encodeURIComponent(loc.timezone || 'auto') + '&forecast_days=' + n);
  const c = w.current || {}, d = w.daily || {};
  return {
    place: [loc.name, loc.region].filter(Boolean).join(', '),
    units: { temperature: '°C', wind: 'km/h' },
    now: { temperature: Math.round(c.temperature_2m), feels_like: Math.round(c.apparent_temperature),
           condition: WEATHER_CODES[c.weather_code] || 'unknown', code: c.weather_code, is_day: !!c.is_day,
           humidity: c.relative_humidity_2m, wind: Math.round(c.wind_speed_10m) },
    days: (d.time || []).map((t, i) => ({ date: t, high: Math.round(d.temperature_2m_max[i]), low: Math.round(d.temperature_2m_min[i]),
           condition: WEATHER_CODES[d.weather_code[i]] || 'unknown', code: d.weather_code[i],
           chance_of_precipitation: d.precipitation_probability_max ? d.precipitation_probability_max[i] : null }))
  };
}

const INPUT_NAMES = { 'com.webos.app.hdmi1': 'Apple TV (HDMI 1)', 'com.webos.app.hdmi2': 'Sonos sound bar (HDMI 2)',
  'com.webos.app.hdmi3': 'HDMI 3', 'com.webos.app.hdmi4': 'PS5 (HDMI 4)', 'com.webos.app.livetv': 'Live TV' };
// The names set on the TV, when it can say, as "Label (HDMI n)".
async function refreshInputNames() {
  const r = await luna('luna://com.webos.service.eim/getAllInputStatus', {});
  for (const d of r.devices || []) {
    if (!d.appId || !d.label) continue;
    INPUT_NAMES[d.appId] = /^HDMI \d$/.test(d.label) ? d.label : d.label + ' (HDMI ' + d.port + ')';
  }
}

async function launchPoints() {
  const r = await luna('luna://com.webos.applicationManager/listLaunchPoints', {});
  return (r.launchPoints || []).map((p) => ({ id: p.id, title: p.title }));
}

function fuzzy(list, name, key) {
  const q = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!q) return null;
  const norm = (x) => String(x[key] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return list.find((x) => norm(x) === q) || list.find((x) => norm(x).startsWith(q)) ||
         list.find((x) => norm(x).includes(q)) || list.find((x) => q.includes(norm(x)) && norm(x).length > 2) || null;
}

async function tvInfo() {
  await refreshInputNames().catch(() => {});
  const [fg, vol, pw, net, apps, tz] = await Promise.all([
    luna('luna://com.webos.applicationManager/getForegroundAppInfo', {}),
    luna('luna://com.webos.service.audio/master/getVolume', {}),
    luna('luna://com.webos.service.tvpower/power/getPowerState', {}),
    luna('luna://com.palm.connectionmanager/getStatus', {}),
    launchPoints(),
    luna('luna://com.palm.systemservice/getPreferences', { keys: ['timeZone'] })
  ]);
  const byId = {}; apps.forEach((a) => { byId[a.id] = a.title; });
  const v = vol.volumeStatus || {};
  let loc = null; try { loc = await tvLocation(); } catch (e) {}
  return {
    now: new Date().toLocaleString('en-CA', { timeZone: (tz.timeZone || {}).ZoneID || 'America/Toronto', dateStyle: 'full', timeStyle: 'short' }),
    location: loc ? [loc.name, loc.region, loc.country].filter(Boolean).join(', ') : null,
    on_screen: INPUT_NAMES[fg.appId] || byId[fg.appId] || fg.appId,
    volume: v.volume, muted: !!v.muteStatus, sound_output: v.soundOutput === 'external_arc' ? 'Sonos sound bar (HDMI ARC)' : v.soundOutput,
    power: pw.state,
    network: net.wifi && net.wifi.state === 'connected' ? 'Wi-Fi ' + (net.wifi.ssid || '') : net.wired && net.wired.state === 'connected' ? 'Ethernet' : 'offline',
    tv: 'LG OLED, webOS',
    inputs: Object.values(INPUT_NAMES),
    apps: apps.filter((a) => !/^com\.webos\.app\.(hdmi|livetv)/.test(a.id)).map((a) => a.title)
  };
}

// ---- everything else the TV knows: Glasshouse's read-only API, and LG's own system details ----
const DETAIL_SECTIONS = {
  model: null,                       // LG's own: model, firmware, serial (and when it was made), panel
  system: 'sysinfo', stats: 'stats', cpu: 'cpu', storage: 'storage', processes: 'processes',
  panel: 'oledcare', activity: 'tv-activity', history: 'history', screen_time: 'screentime',
  picture: 'picture', audio: 'audio', hdmi: 'hdmi', inputs: 'inputs', apps: 'apps', remotes: 'remotes',
  remote_keys: 'remotekeys', services: 'services', lg_settings: 'lgsettings', privacy: 'privacy',
  game: 'game', screensaver: 'screensaver', idle_power_off: 'idlepoweroff', quick_access: 'quickaccess',
  now_playing: 'home/now', home_info: 'home/info', news: 'news', network: 'local-connectivity',
  glasshouse: 'caps'
};
const SECRET = /token|password|passwd|secret|api_?key|apikey|cookie|pin$|^pin|credential|auth/i;
// Small enough for the voice model: secrets out, long lists and deep trees cut down.
function tidy(v, depth) {
  if (Array.isArray(v)) return (depth > 5 ? [] : v.slice(0, 25).map((x) => tidy(x, depth + 1))).concat(v.length > 25 ? ['…' + (v.length - 25) + ' more'] : []);
  if (v && typeof v === 'object') {
    if (depth > 5) return '…';
    const o = {};
    for (const k of Object.keys(v)) if (!SECRET.test(k) && k !== 'writable' && k !== 'ok') o[k] = tidy(v[k], depth + 1);
    return o;
  }
  return typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '…' : v;
}
async function tvDetails(section) {
  if (!(section in DETAIL_SECTIONS)) throw new Error('section must be one of: ' + Object.keys(DETAIL_SECTIONS).join(', '));
  if (section === 'model') {
    const [sys, maker, cell, utt, temp, refresh, errs] = await Promise.all([
      luna('luna://com.webos.service.tv.systemproperty/getSystemInfo', { keys: ['modelName', 'firmwareVersion', 'sdkVersion', 'boardType', 'UHD', 'serialNumber'] }),
      luna('luna://com.webos.service.panelcontroller/getPanelMakerInfo', {}),
      luna('luna://com.webos.service.panelcontroller/getOledCellInfo', {}),
      luna('luna://com.webos.service.oledepl/getOledPanelUTT', {}),
      luna('luna://com.webos.service.oledepl/getPanelTemperature', {}),
      luna('luna://com.webos.service.oledepl/getPixelRefresherInfoList', {}),
      luna('luna://com.webos.service.panelcontroller/getOledPanelErrorHistoryList', {})
    ]);
    const serial = sys.serialNumber || '';
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const mm = parseInt(serial.slice(1, 3), 10);
    return {
      model: sys.modelName, firmware: sys.firmwareVersion, webos_sdk: sys.sdkVersion, board: sys.boardType, uhd: sys.UHD,
      serial,
      manufactured_estimate: /^\d\d\d/.test(serial) && mm >= 1 && mm <= 12
        ? months[mm - 1] + ' 202' + serial[0] + ' (estimated from the serial number: LG serials start with the year\u2019s last digit and the month)' : null,
      panel: { maker: maker.name, cell: cell.cellInfo, oled_panel_utt: utt.oledPanelUTT, temperature_raw: temp.tempMSB,
               pixel_refresher: refresh.returnValue ? { short_runs: refresh.offrsCount, long_runs: refresh.jbCount } : null,
               panel_errors_recorded: errs.totalErrorCount }
    };
  }
  const r = await fetch('http://127.0.0.1:8080/api/' + DETAIL_SECTIONS[section]);
  const d = await r.json().catch(() => ({ error: 'not JSON' }));
  let out = JSON.stringify(tidy(d, 0));
  if (out.length > 9000) out = out.slice(0, 9000) + '…(cut)';
  return { section, data: JSON.parse(out.endsWith('…(cut)') ? JSON.stringify(out) : out) };
}

async function runTool(name, a) {
  a = a || {};
  if (name === 'open_app' || name === 'switch_input' ||
      (name === 'apple_tv' && !['status', 'now_playing', 'apps', 'profiles', 'read_text'].includes(a.action))) screenChanged();
  switch (name) {
    case 'get_tv_info': return tvInfo();
    case 'get_tv_details': return tvDetails(a.section);
    case 'get_weather': return weather(a.place, a.days);
    case 'set_volume': {
      if (typeof a.mute === 'boolean') {
        const r = await luna('luna://com.webos.service.audio/master/muteVolume', { muteStatus: a.mute });
        if (r.returnValue === false) throw new Error(r.errorText || 'mute failed');
      }
      if (typeof a.level === 'number' || typeof a.change === 'number') {
        const cur = ((await luna('luna://com.webos.service.audio/master/getVolume', {})).volumeStatus || {}).volume || 0;
        const level = Math.max(0, Math.min(100, Math.round(typeof a.level === 'number' ? a.level : cur + a.change)));
        const r = await luna('luna://com.webos.service.audio/master/setVolume', { volume: level });
        if (r.returnValue === false) throw new Error(r.errorText || 'volume failed');
        return { volume: level };
      }
      return { ok: true };
    }
    case 'open_app': {
      const app = fuzzy(await launchPoints(), a.name, 'title');
      if (!app) {
        // Not on the TV: open it on the Apple TV, if it has it.
        if (atvConfig()) {
          const out = await appleTv({ action: 'open_app', name: a.name }).catch((e) => ({ error: e.message }));
          if (out.ok) return Object.assign({ on: 'Apple TV (not installed on the TV itself)' }, out);
        }
        throw new Error('no app called ' + a.name + ' on the TV or the Apple TV');
      }
      const r = await luna('luna://com.webos.applicationManager/launch', { id: app.id });
      if (r.returnValue === false) throw new Error(r.errorText || 'could not open it');
      return { opened: app.title };
    }
    case 'switch_input': {
      await refreshInputNames().catch(() => {});
      const list = Object.keys(INPUT_NAMES).map((id) => ({ id, title: INPUT_NAMES[id] }));
      const inp = fuzzy(list, a.name, 'title') || fuzzy(list, String(a.name).replace(/hdmi\s*/i, 'HDMI '), 'title');
      if (!inp) throw new Error('no input called ' + a.name);
      await luna('luna://com.webos.applicationManager/launch', { id: inp.id });
      return { switched_to: inp.title };
    }
    case 'apple_tv': return appleTv(a);
    case 'tv_power': {
      // luna() never throws: check LG's answer, or Grok is told it worked when it didn't.
      let r;
      if (a.action === 'screen_off') r = await luna('luna://com.webos.service.tvpower/power/turnOffScreen', {});
      else if (a.action === 'off') {
        // This firmware has powerOff (no turnOff). Off a moment after the reply, so Grok can answer.
        // The luna service refuses (returnValue false). The remote's own power button works: pressed
        // through tv/remote-grab.py's copy of the remote when it runs, else luna as a last try.
        setTimeout(() => {
          if (remoteGrabActive()) {
            try { fs.writeFileSync('/var/lib/grokvoice/remote-grab.keys', '116\n'); log('power off: power key'); return; }
            catch (e) { log('power off: key failed', e.message); }
          }
          luna('luna://com.webos.service.tvpower/power/powerOff', { reason: 'remoteKey' }).then((x) => log('power off:', JSON.stringify(x)));
        }, 1500);
        return { ok: true, note: 'turning off in a moment' };
      } else throw new Error('action must be screen_off or off');
      if (!r || r.returnValue === false) throw new Error((r && r.errorText) || 'the TV refused');
      return { ok: true };
    }
  }
  throw new Error('unknown tool ' + name);
}

// ---- microphone capture --------------------------------------------------------------------

let cap = null;   // { chunks, bytes, client, sub, sock, timer, done, claimed, started }

function endCapture(c, why) {
  if (!c || c.done) return;
  c.done = true;
  clearTimeout(c.timer);
  clearTimeout(c.unclaimed);
  if (c.sub) c.sub.kill();
  if (c.sock) c.sock.destroy();
  luna(VOICE + '/stopStreaming', { deviceType: c.device || 'remote' });
  if (c.raw && c.raw.length) { try { fs.writeFileSync('/tmp/hilg-last.raw', Buffer.concat(c.raw)); } catch (e) {} c.raw = null; }
  if (c.client && !c.client.writableEnded) c.client.end();
  log('mic stopped:', why, '(' + c.bytes + ' bytes)');
}

// device: 'remote' (the Magic Remote's mic: 16 kHz mono) or 'internal' (the TV's far-field mic,
// for "Hi LG": LG's preprocessed stream is 5 interleaved 16 kHz channels; channel 0 is kept).
const FARFIELD_CHANNELS = 5, FARFIELD_KEEP = 0;   // 0,1,3,4: processed, ~20 dB voice over noise; 2: ~18 dB
function startCapture(why, device) {
  if (cap) endCapture(cap, 'replaced');
  device = device || 'remote';
  const c = cap = { chunks: [], bytes: 0, client: null, sub: null, sock: null, timer: null, device, rest: Buffer.alloc(0),
                    done: false, claimed: false, started: Date.now() };
  c.unclaimed = setTimeout(() => { if (!c.claimed) endCapture(c, 'nobody listened'); }, UNCLAIMED_MS);
  log('mic start:', why, device === 'internal' ? '(TV mic)' : '');
  luna(VOICE + '/stopStreaming', { deviceType: device }).then(() => attempt(c));
  return c;
}
// The far-field mic is quiet (you're metres away): automatic gain from the speech peaks (a peak
// envelope that rises fast and falls slowly, so pauses aren't pumped up), up to 6x, soft-limited.
// The raw 5-channel audio of the last "Hi LG" is kept in memory and written to /tmp for tuning.
const AGC_TARGET = 14000, AGC_MAX = 6;
function farfieldToMono(c, d) {
  if (!c.raw) c.raw = [];
  if (c.rawBytes === undefined) c.rawBytes = 0;
  if (c.rawBytes < 4000000) { c.raw.push(d); c.rawBytes += d.length; }
  const buf = c.rest.length ? Buffer.concat([c.rest, d]) : d;
  const frame = FARFIELD_CHANNELS * 2, frames = Math.floor(buf.length / frame);
  const out = Buffer.alloc(frames * 2);
  if (c.peak === undefined) { c.peak = 1500; c.gain = 3; }
  for (let i = 0; i < frames; i++) {
    const v = buf.readInt16LE(i * frame + FARFIELD_KEEP * 2);
    const a = Math.abs(v);
    c.peak = a > c.peak ? c.peak + (a - c.peak) * 0.02 : c.peak * 0.99995;     // fast up, ~1.3 s down
    const want = Math.max(1, Math.min(AGC_MAX, AGC_TARGET / Math.max(c.peak, 400)));
    c.gain += (want - c.gain) * 0.0005;
    let y = v * c.gain;
    if (y > 24000) y = 24000 + (y - 24000) * 0.15; else if (y < -24000) y = -24000 + (y + 24000) * 0.15;   // soft limit
    out.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(y))), i * 2);
  }
  c.rest = buf.subarray(frames * frame);
  return out;
}

function attempt(c) {
  if (c.done) return;
  const sub = c.sub = spawn('luna-send', ['-i', VOICE + '/startStreaming', JSON.stringify({ deviceType: c.device, subscribe: true })]);
  let buf = '';
  sub.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch (e) { continue; }
      handle(c, r);
    }
  });
  sub.on('exit', () => { if (c.sub === sub) c.sub = null; });
}

function handle(c, r) {
  if (c.done) return;
  if (r.returnValue === false) {
    if (c.sub) { c.sub.kill(); c.sub = null; }
    if (Date.now() - c.started < MIC_WAIT_MS) c.timer = setTimeout(() => attempt(c), MIC_RETRY_MS);
    else endCapture(c, 'no mic: ' + (r.errorCode || '') + ' ' + (r.errorText || ''));
    return;
  }
  if (typeof r.socketPath === 'string' && r.socketPath && !c.sock) {
    log('mic open after', Date.now() - c.started, 'ms');
    const sock = c.sock = net.connect(r.socketPath);
    sock.on('data', (d) => {
      if (c.device === 'internal') d = farfieldToMono(c, d);
      c.bytes += d.length;
      if (c.client) c.client.write(d); else c.chunks.push(d);
    });
    sock.on('error', (e) => endCapture(c, 'socket error ' + e.message));
    sock.on('close', () => endCapture(c, 'socket closed'));
    clearTimeout(c.timer);
    c.timer = setTimeout(() => endCapture(c, 'max length'), MIC_MAX_MS);
  }
  if (r.state === 'voice stop') endCapture(c, 'voice stop');
}

function serveMic(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*' });
  res.flushHeaders();
  // A capture a button press started and nobody has taken yet, or a new one.
  let c = cap && !cap.claimed && (!cap.done || cap.bytes) ? cap : startCapture('page asked');
  c.claimed = true;
  clearTimeout(c.unclaimed);
  for (const ch of c.chunks) res.write(ch);
  c.chunks = [];
  if (c.done) return res.end();
  c.client = res;
  req.on('close', () => { if (cap === c) endCapture(c, 'page closed'); });
}

// ---- the Apple TV --------------------------------------------------------------------------
let atvPairing = null;
const airplay = require('./airplay');

// The Apple TV, kept connected: Companion (buttons, apps, typing, profiles, power) and an AirPlay
// remote-control session (what's playing). Both use the one pairing in ATV_FILE; each reconnects
// by itself, backing off while the Apple TV is away.
const ATV = { remote: null, key: '', air: null, airTimer: null, airBackoff: 5000, np: null, apps: null, appsAt: 0, remoteTimer: null, remoteBackoff: 5000 };
function atvConfig() { try { return JSON.parse(fs.readFileSync(ATV_FILE, 'utf8')); } catch (e) { return null; } }
function atvRemote() {
  const a = atvConfig();
  if (!a) throw new Error('the Apple TV isn\u2019t paired');
  const key = a.device.host + ':' + a.device.port + ':' + a.creds.clientId;
  if (!ATV.remote || ATV.key !== key) {
    if (ATV.remote) ATV.remote.close();
    ATV.key = key;
    ATV.remote = new appletv.Remote(a.device, a.creds);
    ATV.remote.on('lost', () => scheduleRemote());
    // Woken up: tvOS shows "Who's watching?"; picking the usual user over the network clears it.
    let prevPower = null;
    ATV.remote.on('update', (st) => {
      if (st.power === 'awake' && prevPower && prevPower !== 'awake') setTimeout(() => ensureAtvUser('the Apple TV woke'), 1500);
      prevPower = st.power;
    });
  }
  return ATV.remote;
}
function scheduleRemote() {
  clearTimeout(ATV.remoteTimer);
  ATV.remoteTimer = setTimeout(() => {
    if (!atvConfig()) return;
    atvRemote().connect().then(() => { ATV.remoteBackoff = 5000; })
      .catch(() => { ATV.remoteBackoff = Math.min(ATV.remoteBackoff * 2, 300000); scheduleRemote(); });
  }, ATV.remoteBackoff);
}
function startAirPlay() {
  clearTimeout(ATV.airTimer);
  if (ATV.air) { const old = ATV.air; ATV.air = null; old.removeAllListeners('lost'); old.close(); }   // replaced, not lost
  const a = atvConfig();
  if (!a) return;
  const s = new airplay.Session(a.device.host, a.creds);
  s.on('update', (np) => { ATV.np = np; });
  s.on('lost', () => {
    if (ATV.air === s) { ATV.air = null; ATV.np = null; }
    ATV.airTimer = setTimeout(startAirPlay, ATV.airBackoff);
    ATV.airBackoff = Math.min(ATV.airBackoff * 2, 300000);
  });
  s.connect().then(() => { ATV.air = s; ATV.airBackoff = 5000; ATV.np = s.nowPlaying(); log('apple tv: now playing connected'); })
    .catch((e) => { log('apple tv: now playing:', e.message); s.close(); });
}
function startAppleTv() {
  if (!atvConfig()) return;
  atvRemote().connect().then(() => log('apple tv: remote connected')).catch((e) => { log('apple tv: remote:', e.message); scheduleRemote(); });
  startAirPlay();
}

let atvUserAt = 0;
async function ensureAtvUser(why) {
  if (Date.now() - atvUserAt < 8000) return;       // once per wake
  atvUserAt = Date.now();
  const want = settings().atvUser;
  if (!want) return;
  try {
    const list = await withAtv((x) => x.accounts());
    const u = bestMatch(list, want, 'name');
    if (!u) return log('apple tv: no user called', want);
    await withAtv((x) => x.switchAccount(u.id));
    log('apple tv: user', u.name, '(' + why + ')');
  } catch (e) { log('apple tv: user switch failed:', e.message); }
}

// Runs f(remote), recovering the way a press does: a new address (DHCP), or keys refused (pair again,
// reading the code off the screen).
async function withAtv(f) {
  try { return await f(atvRemote()); }
  catch (e) {
    const a = atvConfig();
    const found = (await appletv.discover(3000)).find((d) => d.name === a.device.name);
    if (found && found.host !== a.device.host) {
      a.device = found; fs.writeFileSync(ATV_FILE, JSON.stringify(a), { mode: 0o600 });
      log('apple tv: new address', found.host);
      startAirPlay();
      return f(atvRemote());
    }
    if (/refused|signature|pairing data|different Apple TV/i.test(e.message)) {
      log('apple tv: keys refused (' + e.message + '); pairing again');
      await autoRepair(found || a.device);
      startAirPlay();
      return f(atvRemote());
    }
    if (/closed|timed out|no answer|ECONN|EHOST/.test(e.message)) return f(atvRemote());   // once more, fresh
    throw e;
  }
}
async function atvPress(button, times, hold) {
  times = Math.max(1, Math.min(3, times || 1));
  await withAtv((r) => r.button(button, { times, hold }));
  log('apple tv:', button + (times > 1 ? ' x' + times : '') + (hold ? ' held' : ''));
}

async function atvApps() {
  if (ATV.apps && Date.now() - ATV.appsAt < 600000) return ATV.apps;
  ATV.apps = await withAtv((r) => r.apps()); ATV.appsAt = Date.now();
  return ATV.apps;
}
const norm = (t) => String(t || '').toLowerCase().replace(/\+/g, 'plus').replace(/[^a-z0-9]/g, '');
function bestMatch(list, name, key) {
  const n = norm(name);
  if (!n) return null;
  return list.find((x) => norm(x[key]) === n) || list.find((x) => norm(x[key]).startsWith(n)) ||
         list.find((x) => norm(x[key]).includes(n)) || list.find((x) => n.includes(norm(x[key])) && norm(x[key]).length > 2) || null;
}
// For anything that changes what the Apple TV shows: wake it, and put it on screen.
async function atvToFront() {
  const r = atvRemote();
  if (r.state.power === 'asleep' || r.state.power === 'screensaver') {
    await withAtv((x) => x.button('wake')).catch(() => {});
    await wait(1500); atvUserAt = 0; await ensureAtvUser('Grok woke it');
  }
  if (frontApp !== 'com.webos.app.hdmi1') await luna('luna://com.webos.applicationManager/launch', { id: 'com.webos.app.hdmi1' });
}
function nowPlaying() {
  if (ATV.air && ATV.air.connected) return ATV.np = ATV.air.nowPlaying();
  return ATV.np;
}
const clock = (t) => { t = Math.round(t || 0); const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0'); };

// An app's "Who's watching?" screen (Netflix, Disney+, Prime...): nothing Grok does lands until a
// profile is picked. One look at the screen: if it's a picker, read the names in order, go to the
// far left, step right to the profile and select it; then look again.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function screenJson(question, maxTokens) {
  const shot = await grabFrame();
  if (!shot) return null;
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: VISION_MODEL, max_tokens: maxTokens || 200, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + shot.image, detail: 'high' } },
      { type: 'text', text: question }] }] })
  });
  const d = await r.json().catch(() => ({}));
  try { return JSON.parse(d.choices[0].message.content); } catch (e) { return null; }
}
async function pickProfile(name) {
  name = name || settings().appProfile || 'Wilson';
  let seenPicker = false;
  for (let step = 0; step < 6; step++) {
    const v = await screenJson('Look at this TV screen (an Apple TV app). Is it a profile picker ("Who\'s watching?", ' +
      '"Choose a profile")? Profiles may be in a row or in a vertical list. The highlighted (focused) item is the ' +
      'enlarged, outlined or brighter one; it may be a profile tile, or a button like an edit pencil, Edit, Manage, Add ' +
      'Profile or Kids. The target is the profile named ' + JSON.stringify(name) + ' (if several share the name, the first). ' +
      'Reply as JSON: {"picker": true or false, "profiles": [names in on-screen order], "focused": "what is highlighted", ' +
      '"focused_is_target": true only if the highlighted item is the target profile tile itself (not a pencil or button ' +
      'next to it), "keys": [the up/down/left/right presses that would move the highlight onto the target profile tile, ' +
      'empty if it is already there]}.', 300);
    if (!v || !v.picker) return seenPicker ? { picked: name } : { picker: false };
    seenPicker = true;
    if (v.focused_is_target) {
      log('profile picker: selecting', name, '(focused: ' + v.focused + ')');
      await atvPress('select');
      await wait(2500);
      continue;                                   // look again: the picker should be gone
    }
    const keys = (Array.isArray(v.keys) ? v.keys : []).map((k) => String(k).toLowerCase()).filter((k) => ['up', 'down', 'left', 'right'].includes(k)).slice(0, 6);
    log('profile picker:', (v.profiles || []).join(', '), '| focused:', v.focused, '| keys:', keys.join(' ') || 'none');
    if (!keys.length) return { picker: true, profiles: v.profiles, error: 'couldn\u2019t find the way to ' + name };
    for (const k of keys) { await atvPress(k); await wait(250); }
    await wait(500);
  }
  return { picker: true, error: 'the profile picker is still on screen' };
}

// Navigating the Apple TV by itself: look, decide, press, look again, until the goal is reached.
// The voice model hands over a goal; this loop does the steps (fast, and never blind between them).
const NAV_KEYS = { up: 'up', down: 'down', left: 'left', right: 'right', select: 'select', back: 'menu',
                   home: 'home', play_pause: 'playpause' };
ATV.nav = null;     // { goal, step, thought } while navigating (the overlay shows the thought)
async function navigate(goal, maxSteps) {
  maxSteps = Math.max(1, Math.min(25, maxSteps || 16));
  const history = [];
  let waits = 0, typed = null;
  ATV.nav = { goal, step: 0, thought: 'Looking at the screen' };
  try {
    ATV.navAbort = false;
    for (let step = 1; step <= maxSteps; step++) {
      if (ATV.navAbort) return { done: false, stopped: 'the user pressed Home' };
      ATV.nav.step = step;
      const v = await screenJson(
        'You are operating an Apple TV with its remote, one screen at a time. Goal: ' + JSON.stringify(goal) + '.\n' +
        'Ignore any voice-assistant overlay drawn on top (a glowing orb, captions, a colored glow around the edges).\n' +
        'On tvOS the selected (focused) item is the one that is enlarged, lifted, brighter, outlined or highlighted; ' +
        'exactly one thing is focused in a menu. Say what is focused before choosing keys.\n' +
        'If an ad, a loading or buffering screen, a "starting soon" countdown or a video intro is playing, wait (do not press). ' +
        'If a "Skip" or "Skip Ad" button is focused or showing, you may select it. If a profile picker ("Who\'s watching?") ' +
        'shows, pick the profile named ' + JSON.stringify(settings().appProfile || 'Wilson') + ' (the profile tile itself: ' +
        'never select an edit pencil, Edit, Manage, Add Profile or Kids; profile lists can be vertical).\n' +
        'If an on-screen keyboard or search field is open and you need to enter text, use "type" (the text replaces what is in the field).\n' +
        'Previous steps (oldest first): ' + (history.length ? JSON.stringify(history.slice(-8)) : 'none') + '. Do not repeat keys that did not change anything.\n' +
        'Reply as JSON: {"screen": "what this screen is, briefly", "focused": "the focused item", "done": true if the goal is ' +
        'reached, "wait": true to wait for an ad or loading, "type": "text to type, or empty", "keys": [up to 6 keys from up, ' +
        'down, left, right, select, back, home, play_pause, in order], "thought": "one short sentence on what you are doing ' +
        'next and why", "stuck": true if the goal cannot be reached from here}.', 400);
      if (!v) throw new Error('couldn\u2019t see the screen');
      ATV.nav.thought = v.thought || v.screen || '';
      log('navigate', step + ':', (v.screen || '') + ' | focused: ' + (v.focused || '-') + ' | ' + (v.done ? 'DONE' : v.wait ? 'wait' : v.type ? 'type "' + v.type + '"' : (v.keys || []).join(' ')));
      if (v.done) return { done: true, steps: step, screen: v.screen, focused: v.focused };
      if (v.stuck) return { done: false, stuck: true, steps: step, screen: v.screen, focused: v.focused, why: v.thought };
      if (v.wait) {
        if (++waits > 10) return { done: false, steps: step, screen: v.screen, why: 'still waiting (an ad or loading) after a while' };
        history.push({ screen: v.screen, waited: true });
        step--; await wait(3000); continue;       // waiting doesn't use up steps
      }
      if (v.type && v.type !== typed) {
        const t = await withAtv((x) => x.text('set', v.type));
        if (t === null) history.push({ screen: v.screen, focused: v.focused, typed: v.type, result: 'no text field was open' });
        else { typed = v.type; history.push({ screen: v.screen, focused: v.focused, typed: v.type }); await wait(1200); continue; }
      }
      const keys = (Array.isArray(v.keys) ? v.keys : []).map((k) => NAV_KEYS[String(k).toLowerCase().replace(/[^a-z_]/g, '')]).filter(Boolean).slice(0, 6);
      history.push({ screen: v.screen, focused: v.focused, keys: keys.length ? keys : 'none' });
      if (!keys.length) { await wait(1000); continue; }
      for (const k of keys) { await withAtv((x) => x.button(k)); await wait(k === 'select' || k === 'menu' || k === 'home' ? 700 : 220); }
      await wait(900);                            // let the screen settle before looking again
    }
    return { done: false, steps: maxSteps, why: 'ran out of steps', last: history[history.length - 1] };
  } finally { ATV.nav = null; }
}

// Grok's apple_tv tool.
async function appleTv(a) {
  const act = a.action;
  if (!['status', 'now_playing', 'apps', 'profiles', 'read_text', 'volume', 'captions'].includes(act)) pausedForGrok = false;   // Grok's own change stands
  const r = atvRemote();
  const mrp = () => { if (!ATV.air || !ATV.air.connected) throw new Error('not connected for playback yet'); return ATV.air; };
  // Playback: the app's own media commands (AirPlay/MRP) first, Companion's otherwise.
  const play = async (name, fallback) => { try { await mrp().command(name); } catch (e) { if (!fallback) throw e; await withAtv(fallback); } };
  switch (act) {
    case 'status': {
      const power = await withAtv((x) => x.attention()).catch(() => r.state.power);
      const volume = await withAtv((x) => x.getVolume()).catch(() => undefined);
      return { name: (atvConfig() || {}).device.name, power, on_screen: frontApp === 'com.webos.app.hdmi1',
               text_field_open: !!r.state.keyboard, text_field: r.state.text || undefined, volume, now_playing: nowPlaying() || 'unknown' };
    }
    case 'now_playing': {
      const np = nowPlaying();
      if (!np) return { error: 'what\u2019s playing isn\u2019t available right now' };
      const out = Object.assign({}, np);
      if (np.position !== undefined) out.position_text = clock(np.position);
      if (np.duration) out.duration_text = clock(np.duration);
      if (np.remaining !== undefined) out.remaining_text = clock(np.remaining);
      if (a.show && np.title) out.card = true;
      return out;
    }
    case 'navigate': {
      if (!a.goal) throw new Error('goal needed');
      await atvToFront();
      return navigate(a.goal, a.max_steps);
    }
    case 'press': {
      if (Array.isArray(a.keys) && a.keys.length) {           // several presses in one go
        await atvToFront();
        for (const k of a.keys.slice(0, 20)) {
          const key = NAV_KEYS[String(k).toLowerCase().replace(/[^a-z_]/g, '')];
          if (!key) throw new Error('no such key: ' + k);
          await withAtv((x) => x.button(key)); await wait(key === 'select' || key === 'menu' ? 600 : 200);
        }
        return { ok: true, pressed: a.keys.length };
      }
      const b = String(a.button || '').toLowerCase().replace(/[^a-z]/g, '');
      const MAP = { back: 'menu', ok: 'select', enter: 'select', playpause: 'playpause', tv: 'home', controlcenter: 'home' };
      const button = MAP[b] || b;
      if (!appletv.HID[button]) throw new Error('no such button: ' + a.button);
      if (b === 'controlcenter') { await atvPress('home', 1, 1200); return { ok: true }; }
      await atvToFront();
      await atvPress(button, a.times || 1, a.hold ? 1000 : 0);
      return { ok: true };
    }
    case 'wake': await atvPress('wake'); await atvToFront(); await wait(1500); atvUserAt = 0; await ensureAtvUser('Grok woke it'); return { ok: true };
    case 'sleep': await atvPress('sleep'); return { ok: true };
    case 'apps': return { apps: (await atvApps()).map((x) => x.name) };
    case 'open_app': {
      const app = bestMatch(await atvApps(), a.name, 'name');
      if (!app) return { error: 'no app called ' + a.name + ' on the Apple TV', apps: (await atvApps()).map((x) => x.name) };
      await atvToFront();
      await withAtv((x) => x.launch(app.id));
      await wait(3500);                         // the app's first screen, then any profile picker
      const prof = await pickProfile().catch(() => ({}));
      return Object.assign({ ok: true, opened: app.name }, prof.picked ? { profile_picked: prof.picked } : {},
                           prof.error ? { profile_picker: prof.error, profiles: prof.profiles } : {});
    }
    case 'open_url': {
      if (!a.url) throw new Error('url needed');
      await atvToFront();
      await withAtv((x) => x.launch(a.url));
      await wait(3500);
      const prof = await pickProfile().catch(() => ({}));
      return Object.assign({ ok: true }, prof.picked ? { profile_picked: prof.picked } : {}, prof.error ? { profile_picker: prof.error } : {});
    }
    case 'play': await play('play', (x) => x.mcc('play')); return { ok: true };
    case 'pause': await play('pause', (x) => x.mcc('pause')); return { ok: true };
    case 'play_pause': await atvPress('playpause'); return { ok: true };
    case 'stop': await play('stop'); return { ok: true };
    case 'next': await play('next', (x) => x.mcc('next')); return { ok: true };
    case 'previous': await play('previous', (x) => x.mcc('previous')); return { ok: true };
    case 'skip': {
      const sec = Number(a.seconds) || 10;
      await withAtv((x) => x.skip(sec)).catch(async () => mrp().command(sec > 0 ? 'skipForward' : 'skipBackward', { skipInterval: Math.abs(sec) }));
      return { ok: true, skipped: sec };
    }
    case 'seek': {
      if (typeof a.seconds !== 'number') throw new Error('seconds (the position) needed');
      await mrp().command('seek', { playbackPosition: a.seconds });
      return { ok: true, position: clock(a.seconds) };
    }
    case 'volume': {
      if (typeof a.level !== 'number') return { volume: await withAtv((x) => x.getVolume()) };
      await withAtv((x) => x.setVolume(a.level));
      return { ok: true, volume: a.level };
    }
    case 'read_text': {
      const t = await withAtv((x) => x.text('get'));
      return t === null ? { text_field_open: false } : { text_field_open: true, text: t };
    }
    case 'type_text': case 'append_text': case 'clear_text': {
      await atvToFront();
      const mode = act === 'type_text' ? 'set' : act === 'append_text' ? 'append' : 'clear';
      const t = await withAtv((x) => x.text(mode, a.text || ''));
      if (t === null) return { error: 'no text field is open on the Apple TV (open a search box first)' };
      return { ok: true, text: t };
    }
    case 'swipe': {
      const D = { left: [800, 500, 200, 500], right: [200, 500, 800, 500], up: [500, 800, 500, 200], down: [500, 200, 500, 800] };
      const d = D[String(a.direction || '').toLowerCase()];
      if (!d) throw new Error('direction: left, right, up or down');
      await atvToFront();
      await withAtv((x) => x.swipe(d[0], d[1], d[2], d[3], 250));
      return { ok: true };
    }
    case 'pick_profile': {
      await atvToFront();
      return pickProfile(a.name);
    }
    case 'profiles': return { profiles: (await withAtv((x) => x.accounts())).map((x) => x.name) };
    case 'switch_profile': {
      const list = await withAtv((x) => x.accounts());
      const p = bestMatch(list, a.name, 'name');
      if (!p) return { error: 'no profile called ' + a.name, profiles: list.map((x) => x.name) };
      await withAtv((x) => x.switchAccount(p.id));
      return { ok: true, switched_to: p.name };
    }
    case 'captions': {
      const cur = await withAtv((x) => x.captions(typeof a.on === 'boolean' ? a.on : undefined));
      return { ok: true, captions: cur };
    }
  }
  throw new Error('unknown apple_tv action ' + act);
}

async function toast(message) {
  await luna('luna://com.webos.notification/createToast', { sourceId: 'com.webos.app.adoverlayex', message });
}

// Pairing without anyone typing: the Apple TV shows a code on HDMI 1; it is read off a screenshot.
async function autoRepair(dev) {
  await luna('luna://com.webos.applicationManager/launch', { id: 'com.webos.app.hdmi1' });
  await new Promise((r) => setTimeout(r, 2000));
  const p = await appletv.pairStart(dev);
  try {
    let pin = '';
    for (let attempt = 0; attempt < 3 && !pin; attempt++) {
      await new Promise((r) => setTimeout(r, 2500));
      frontApp = 'com.webos.app.hdmi1';
      const shot = await grabFrame();
      if (!shot) continue;
      const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
      const r = await fetch('https://api.x.ai/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: VISION_MODEL, max_tokens: 10, messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + shot.image, detail: 'high' } },
          { type: 'text', text: 'This Apple TV screen shows a 4-digit pairing code. Reply with only the four digits, or NONE if there is no code.' }
        ] }] })
      });
      const d = await r.json().catch(() => ({}));
      const m = /\b(\d{4})\b/.exec(((d.choices || [])[0] || {}).message ? d.choices[0].message.content : '');
      if (m) pin = m[1];
    }
    if (!pin) {
      p.cancel();
      await toast('The Apple TV needs pairing again: open Grok on the launcher.');
      throw new Error('could not read the pairing code off the screen');
    }
    const creds = await p.finish(pin);
    fs.writeFileSync(ATV_FILE, JSON.stringify({ device: dev, creds }), { mode: 0o600 });
    log('apple tv: paired again by itself');
  } catch (e) { p.cancel(); throw e; }
}

// ---- the Home button on the Apple TV's input ---------------------------------------------------
/*
 * On HDMI 1, Home is the Apple TV's Home: one press, and the Apple TV goes to its Home screen (the
 * TV stays on HDMI 1). Two presses within HOME_DOUBLE_MS: the TV's launcher, as usual. LG opens its
 * Home (the launcher) on the first press regardless; the launcher asks /home/pending and stays
 * blank while a single press is being decided, then the TV goes back to HDMI 1.
 */
const HOME_DOUBLE_MS = 350;
let homePending = null;     // { at, timer }
let lastDoubleAt = 0;
// Presses are timed by the log's own timestamps: lines arrive in batches, so the time they are read
// says nothing about how far apart the presses were.
let lastKeyAt = 0;
function homeEvent(line, kind) {
  const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(line);
  const t = m ? Date.parse(m[1]) : Date.now();
  if (kind === 'key') { lastKeyAt = t; return onHomePress(t); }
  // LG's key handler launching Home: a press only if no button press was logged just before it.
  if (t - lastKeyAt > 500) onHomePress(t);
}
// True while tv/remote-grab.py handles Home itself (it holds the remote; its pid is in this file).
function remoteGrabActive() {
  try { process.kill(parseInt(fs.readFileSync('/var/lib/grokvoice/remote-grab.active', 'utf8'), 10), 0); return true; }
  catch (e) { return false; }
}
function onHomePress(t) {
  if (!fs.existsSync(ATV_FILE) || remoteGrabActive()) return;
  const now = t || Date.now();
  if (homePending && now - homePending.at < HOME_DOUBLE_MS) {   // a second press: the launcher it is
    clearTimeout(homePending.timer);
    homePending = null;
    lastDoubleAt = now;
    log('home: double press, launcher');
    return;
  }
  if (frontBeforeHome() !== 'com.webos.app.hdmi1') return;
  // Back to HDMI 1 only once it is clear there was just one press: switching at once arrived late
  // (luna-send takes up to 0.7 s) and hid the launcher a quick second press had opened. Timed from
  // the press's logged time, with LOG_SLACK_MS for the log reaching us.
  const LOG_SLACK_MS = 120;
  const wait = Math.max(60, now + HOME_DOUBLE_MS + LOG_SLACK_MS - Date.now());
  homePending = { at: now, timer: setTimeout(async () => {
    homePending = null;
    // Back to HDMI 1, unless it never left (the Home press was held back from LG: tv/remote-grab.py).
    if (frontApp !== 'com.webos.app.hdmi1') luna('luna://com.webos.applicationManager/launch', { id: 'com.webos.app.hdmi1' });
    try { await atvPress('home'); } catch (e) { log('home: apple tv failed:', e.message); }
  }, wait) };
}

// ---- the microphone button -----------------------------------------------------------------

let lastPress = 0;

// The overlay loaded hidden in the background, so a press shows it at once (as Glasshouse's bar is).
let preloadTimer = null;
function preload(ms) {
  clearTimeout(preloadTimer);
  preloadTimer = setTimeout(async () => {
    const r = await luna('luna://com.webos.applicationManager/launch', { id: OVERLAY_APP, preload: 'full' });
    log('overlay preload', r.returnValue === false ? 'refused: ' + r.errorText : 'ok');
  }, ms);
}

// The mic button, straight from tv/remote-grab.py (its raw key code, learned once from LG's log
// line): Grok opens ~0.9 s sooner than through the log, which stays as the fallback.
const MIC_KEY_FILE = '/var/lib/grokvoice/mic-key';
let micKey = null, keyPressAt = 0;
try { micKey = parseInt(fs.readFileSync(MIC_KEY_FILE, 'utf8'), 10) || null; } catch (e) {}
const recentKeys = [];      // [code, time] from the remote, last few seconds
const NOT_MIC = new Set([1, 28, 103, 105, 106, 108, 113, 114, 115, 158, 352, 773, 1198]);   // arrows, OK, back, volume, mute...
function onRemoteKey(code) {
  const now = Date.now();
  recentKeys.push([code, now]);
  while (recentKeys.length && now - recentKeys[0][1] > 4000) recentKeys.shift();
  if (micKey && code === micKey) { keyPressAt = now; onMicPress('key'); }
}
function learnMicKey(line) {
  if (micKey) return;
  const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(line);
  const t = m ? Date.parse(m[1]) : Date.now() - 900;
  const c = recentKeys.filter(([k, at]) => !NOT_MIC.has(k) && at >= t - 600 && at <= t + 400).pop();
  if (!c) return;
  micKey = c[0];
  try { fs.writeFileSync(MIC_KEY_FILE, String(micKey)); } catch (e) {}
  log('mic button: learned key code', micKey);
}

// The Apple TV's sound goes to the soundbar untouched (eARC passthrough): the TV can't turn it down
// for Grok, so the Apple TV is paused while Grok is open, and resumed after, unless Grok itself
// changed what's playing.
let pausedForGrok = false;
async function pauseForGrok() {
  try {
    if (frontApp !== 'com.webos.app.hdmi1' || !ATV.air || !ATV.air.connected) return;
    const np = ATV.air.nowPlaying();
    if (!np || np.state !== 'playing') return;
    await ATV.air.command('pause');
    pausedForGrok = true;
    log('apple tv: paused for Grok');
  } catch (e) { log('apple tv: pause for Grok failed:', e.message); }
}
async function resumeAfterGrok() {
  if (!pausedForGrok) return;
  pausedForGrok = false;
  try { await ATV.air.command('play'); log('apple tv: resumed after Grok'); }
  catch (e) { log('apple tv: resume failed:', e.message); }
}

async function onMicPress(via) {
  const now = Date.now();
  if (now - lastPress < 600) return;
  if (via !== 'key' && now - keyPressAt < 2500) return;     // the log's copy of a press already handled
  lastPress = now;
  pauseForGrok();
  startCapture(via === 'hilg' ? '"Hi LG"' : 'button', via === 'hilg' ? 'internal' : 'remote');
  if (!frozen) freezeFrames();
  const r = await luna('luna://com.webos.applicationManager/launch', { id: OVERLAY_APP });
  log('mic button: overlay', r.returnValue === false ? 'failed: ' + r.errorText : 'opened');
}

// LG Channels: LG keeps it loaded in the background (memory the TV is short of). Closed whenever
// it runs without being on screen; opening it yourself still works.
const UNWANTED = ['com.webos.app.lgchannels'];
const closedAt = {}, leaveUntil = {};
async function closeUnwanted() {
  const r = await luna('luna://com.webos.applicationManager/running', {});
  for (const a of (r.running || [])) {
    if (!UNWANTED.includes(a.id) || frontApp === a.id || Date.now() < (leaveUntil[a.id] || 0)) continue;
    // LG relaunching it straight away: closing again would only start a fight (each launch costs
    // more than leaving it). Leave it for an hour.
    if (Date.now() - (closedAt[a.id] || 0) < 60000) { leaveUntil[a.id] = Date.now() + 3600000; log('LG keeps relaunching', a.id + '; left alone for an hour'); continue; }
    closedAt[a.id] = Date.now();
    await luna('luna://com.webos.applicationManager/closeByAppId', { id: a.id });
    log('closed in the background:', a.id);
  }
}
setInterval(() => closeUnwanted().catch(() => {}), 120000);
setTimeout(() => closeUnwanted().catch(() => {}), 30000);

// Home closes Grok (and stops anything it is doing on the Apple TV).
let overlayVisible = false;
function dismissGrok(why) {
  if (ATV.nav) ATV.navAbort = true;
  if (!overlayVisible) return;
  overlayVisible = false;
  log('grok dismissed:', why);
  // The page hides itself (staying loaded); closing it is only the fallback.
  luna('luna://com.webos.applicationManager/launch', { id: OVERLAY_APP, params: { dismiss: true } }).then((r) => {
    if (r.returnValue === false) luna('luna://com.webos.applicationManager/closeByAppId', { id: OVERLAY_APP }).then(() => preload(1200));
  });
}

// The system log, read as it grows: the kernel says when it changes (inotify), and a 250 ms check
// backs that up (rotation, missed events). BusyBox's tail -F only looked once a second, which put
// ~0.95 s between "Hi LG" (or a log-only key) and Grok.
function followSyslog() {
  let pos = 0, buf = '';
  try { pos = fs.statSync(SYSLOG).size; } catch (e) {}
  const read = () => {
    let st;
    try { st = fs.statSync(SYSLOG); } catch (e) { return; }
    if (st.size < pos) pos = 0;                         // rotated or truncated
    if (st.size === pos) return;
    const len = Math.min(st.size - pos, 1 << 20), b = Buffer.alloc(len);
    try { const fd = fs.openSync(SYSLOG, 'r'); fs.readSync(fd, b, 0, len, pos); fs.closeSync(fd); } catch (e) { return; }
    pos += len;
    onLog(b.toString('utf8'));
  };
  try { fs.watch(require('path').dirname(SYSLOG), (ev, name) => { if (!name || name === require('path').basename(SYSLOG)) read(); }); }
  catch (e) { log('syslog: no inotify, polling only'); }
  setInterval(read, 250);
  function onLog(d) {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.indexOf('NL_BUTTON_CLICK') >= 0 && line.indexOf('"KEY_VOICE"') >= 0) { learnMicKey(line); onMicPress('log'); }
      // "Hi LG", heard by LG's own wake-word engine (no extra listening): Grok, through the TV's mic.
      if (line.indexOf('NL_FARVOICE_TRIGGER') >= 0 && /"pass":"true"/.test(line) && !overlayVisible) onMicPress('hilg');
      if (line.indexOf('NL_POWER_STATE') >= 0 && /"new":"Active"/.test(line) && atvConfig())
        setTimeout(() => { atvUserAt = 0; ensureAtvUser('the TV turned on'); }, 5000);
      if (line.indexOf('NL_APP_LAUNCH') >= 0 && UNWANTED.some((id) => line.indexOf('"' + id + '"') >= 0))
        setTimeout(() => closeUnwanted().catch(() => {}), 4000);
      if (line.indexOf('NL_BUTTON_CLICK') >= 0 && line.indexOf('"KEY_HOME"') >= 0) { dismissGrok('home'); homeEvent(line, 'key'); }
      // Not every press is logged as a button: LG's key handler launching Home is a press too.
      if (line.indexOf('NL_APP_LAUNCH_BEGIN') >= 0 && line.indexOf('"com.webos.app.home"') >= 0 &&
          line.indexOf('starfish.keyfilters') >= 0) homeEvent(line, 'launch');
      // The overlay went away (however it closed): the sound comes back, the frames roll again.
      if (line.indexOf('NL_VSC') >= 0 && line.indexOf('"' + OVERLAY_APP + '"') >= 0 && line.indexOf('"visible":false') >= 0) {
        overlayVisible = false; duck(false); unfreezeFrames(); resumeAfterGrok();
      }
      if (line.indexOf('NL_VSC') >= 0 && line.indexOf('"' + OVERLAY_APP + '"') >= 0 && line.indexOf('"visible":true') >= 0) overlayVisible = true;
      // The compositor's own word on which full-screen app became visible.
      if (line.indexOf('NL_VSC') >= 0 && line.indexOf('_WEBOS_WINDOW_TYPE_CARD') >= 0 && line.indexOf('"visible":true') >= 0) {
        const m = /"app_id":"([^"]+)"/.exec(line);
        if (m) setFront(m[1]);
      }
    }
  }
}

// ---- http ----------------------------------------------------------------------------------

http.createServer(async (req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST',
                 'Access-Control-Allow-Private-Network': 'true', 'Cache-Control': 'no-store' };
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (url === '/health') { res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/token') {
      const t = await token();
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(t);
    }
    if (url === '/mic' && req.method === 'GET') return serveMic(req, res);
    if (url === '/screen/describe') {
      const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
      let text;
      try { text = await screenDescription(q); }
      catch (e) { log('describe failed:', e.message); throw e; }
      log('described', frozen.frames.length, 'frames', (q ? '(q: ' + q + ') ' : '') + JSON.stringify(text.slice(0, 160)));
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(JSON.stringify({ text, frames: frozen.frames.length }));
    }
    if (url.startsWith('/settings')) {
      const json = (o) => { res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end(JSON.stringify(o)); };
      const readBody = async () => { let b = ''; for await (const c of req) b += c; return JSON.parse(b || '{}'); };
      try {
        if (url === '/settings' && req.method === 'GET') return json(Object.assign(settings(), { account: await accountInfo(), front: frontApp }));
        if (url === '/settings' && req.method === 'POST') return json(saveSettings(await readBody()));
        if (url === '/settings/key' && req.method === 'POST') return json(await setKey((await readBody()).key));
        if (url === '/settings/voices') return json(await voices());
        if (url === '/settings/pair') return json(await startPairing());
        if (url === '/settings/preview') {
          const v = new URL(req.url, 'http://x').searchParams.get('voice') || '';
          const buf = await preview(v);
          res.writeHead(200, Object.assign({ 'Content-Type': 'audio/mpeg' }, cors));
          return res.end(buf);
        }
      } catch (e) { return json({ error: e.message }); }
    }
    // The TV's inputs with the names set for them (for the launcher's tiles).
    if (url === '/inputs') {
      const r = await luna('luna://com.webos.service.eim/getAllInputStatus', {});
      const list = (r.devices || []).map((d) => ({ appId: d.appId, label: d.label, connected: !!d.connected, port: d.port, icon: d.icon }));
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(JSON.stringify(list));
    }
    // Conversations, kept on the TV for the Grok app: the newest MAX_HISTORY.
    if (url === '/history') {
      const HFILE = '/var/lib/grokvoice/history.json', MAX_HISTORY = 100;
      let all = [];
      try { all = JSON.parse(fs.readFileSync(HFILE, 'utf8')); } catch (e) {}
      if (req.method === 'POST') {
        let body = '';
        for await (const c of req) body += c;
        const conv = JSON.parse(body || '{}');
        if (conv.id && Array.isArray(conv.turns) && conv.turns.length) {
          all = all.filter((x) => x.id !== conv.id);
          all.unshift({ id: conv.id, at: Date.now(), turns: conv.turns.slice(-60) });
          fs.writeFileSync(HFILE, JSON.stringify(all.slice(0, MAX_HISTORY)));
        }
        res.writeHead(200, cors); return res.end('ok');
      }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(JSON.stringify(all));
    }
    // ---- the Apple TV, over the network (Companion protocol: appletv.js) ----
    if (url.startsWith('/atv')) {
      const json = (o) => { res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end(JSON.stringify(o)); };
      const q = new URL(req.url, 'http://x').searchParams;
      try {
        if (url === '/atv/discover') return json(await appletv.discover(4000));
        if (url === '/atv/pair/start') {
          const devs = await appletv.discover(4000);
          const dev = devs.find((d) => !q.get('name') || d.name === q.get('name')) || devs[0];
          if (!dev) throw new Error('no Apple TV found on the network');
          if (atvPairing) atvPairing.p.cancel();
          atvPairing = { dev, p: await appletv.pairStart(dev) };
          return json({ pairing: dev.name, note: 'enter the code shown on the Apple TV' });
        }
        if (url === '/atv/pair/finish') {
          if (!atvPairing) throw new Error('start pairing first');
          const creds = await atvPairing.p.finish(q.get('pin'));
          fs.writeFileSync(ATV_FILE, JSON.stringify({ device: atvPairing.dev, creds }), { mode: 0o600 });
          setTimeout(startAppleTv, 500);
          const name = atvPairing.dev.name; atvPairing = null;
          return json({ paired: name });
        }
        // Home while Grok is open only closes Grok; the Apple TV gets Home again once it's closed.
        if (url === '/atv/press' && (q.get('button') || 'home') === 'home' && overlayVisible) {
          dismissGrok('home'); return json({ ok: true, grokClosed: true });
        }
        if (url === '/atv/press') { await atvPress(q.get('button') || 'home', parseInt(q.get('times') || '1', 10), parseInt(q.get('hold') || '0', 10)); return json({ ok: true }); }
        if (url === '/atv/status') {
          const r = atvConfig() ? atvRemote() : null;
          return json({ paired: !!r, name: r && r.dev.name, remote: !!(r && r.connected), power: r && r.state.power,
                        keyboard: !!(r && r.state.keyboard), nowPlayingConnected: !!(ATV.air && ATV.air.connected), nowPlaying: nowPlaying() });
        }
        if (url === '/atv/artwork') {
          const np = nowPlaying();
          const img = np && np.artworkId && ATV.air ? await ATV.air.artworkFor(np.artworkId).catch(() => null) : null;
          if (!img) { res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }); return res.end(); }
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=300', 'Access-Control-Allow-Origin': '*' });
          return res.end(img);
        }
        if (url === '/atv/apps') return json({ apps: await atvApps() });
        if (url === '/atv/nav') return json(ATV.nav || {});
        if (url === '/atv/repair') {      // pair again by itself (the code is read off the screen)
          try {
            const a = atvConfig();
            const dev = (await appletv.discover(4000)).find((d) => !a || d.name === a.device.name) || (a && a.device);
            if (!dev) throw new Error('no Apple TV found on the network');
            await autoRepair(dev);
            startAppleTv();
            return json({ ok: true });
          } catch (e) { return json({ ok: false, error: e.message }); }
        }
        if (url === '/atv/tool') {     // for testing from a shell: query values as numbers and booleans where they look like them
          const args = {};
          for (const [k, v] of q.entries()) args[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v === 'true' ? true : v === 'false' ? false : v;
          return json(await appleTv(args));
        }
        if (url === '/atv') { let a = null; try { a = JSON.parse(fs.readFileSync(ATV_FILE, 'utf8')); } catch (e) {} return json(a ? { paired: a.device.name, host: a.device.host } : { paired: false }); }
      } catch (e) { log('atv:', e.message); return json({ error: e.message }); }
    }
    if (url === '/home/pending') {
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      const lastFrame = frames.length ? frames[frames.length - 1] : null;
      return res.end(JSON.stringify({ pending: !!homePending, double: Date.now() - lastDoubleAt < 2000, grab: remoteGrabActive(),
                                      front: frontApp, before: frontBeforeHome(),
                                      frame: lastFrame && lastFrame.app === frontApp ? lastFrame.at : 0 }));
    }
    // The newest frame of the picture (for the launcher's freeze frame while a Home press is decided).
    if (url === '/screen/latest') {
      const f = frames.length ? frames[frames.length - 1] : null;
      if (!f) { res.writeHead(404, cors); return res.end(); }
      res.writeHead(200, Object.assign({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }, cors));
      return res.end(Buffer.from(f.image, 'base64'));
    }
    // An input's icon as the TV has it: a device's own brand logo at full size where LG has one,
    // otherwise LG's icon for the kind of input, at the largest size there is.
    if (url === '/inputs/icon') {
      const app = new URL(req.url, 'http://x').searchParams.get('app') || '';
      const r = await luna('luna://com.webos.service.eim/getAllInputStatus', {});
      const d = (r.devices || []).find((x) => x.appId === app);
      if (!d || !d.icon) { res.writeHead(404, cors); return res.end(); }
      const tries = [];
      if (/brandlogo/.test(d.iconPrefix || '')) {
        try {
          const b = JSON.parse(fs.readFileSync('/mnt/lg/cmn_data/iconnectivity/brandlogo/device_brandlogo.txt', 'utf8'));
          for (const e of b.brandLogoList || []) {
            if ((e.imagePath || []).some((x) => x.endsWith('/' + d.icon))) tries.push(...e.imagePath.slice().reverse());
          }
        } catch (e) {}
      } else {
        for (const size of ['2k', 'medium']) tries.push('/usr/palm/plugins/inputapps/assets/' + size + '/' + d.icon);
      }
      tries.push((d.iconPrefix || '') + d.icon);
      const file = tries.find((f) => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } });
      if (!file) { res.writeHead(404, cors); return res.end(); }
      res.writeHead(200, Object.assign({ 'Content-Type': 'image/png', 'Cache-Control': 'max-age=60' }, cors));
      return res.end(fs.readFileSync(file));
    }
    if (url === '/tool' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const { name, args } = JSON.parse(body || '{}');
      let out;
      try { out = await runTool(name, args); } catch (e) { out = { error: e.message }; }
      log('tool', name, JSON.stringify(args || {}), '->', JSON.stringify(out).slice(0, 160));
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      return res.end(JSON.stringify(out));
    }
    if (url === '/duck') {
      const on = new URL(req.url, 'http://x').searchParams.get('on') !== '0';
      await duck(on);
      res.writeHead(200, cors); return res.end('ok');
    }
    // Only the capture the page holds: not one a new button press has just started.
    // The overlay closed: sound back up, the frames roll again, and it loads hidden for next time.
    // Benchmark hooks (tv/bench.js): the capture interval (0: off) and the overlay's drawn frame rate.
    if (url === '/bench/frames') { FRAME_EVERY_MS = parseInt(new URL(req.url, 'http://x').searchParams.get('ms') || '1000', 10); res.writeHead(200, cors); return res.end(String(FRAME_EVERY_MS)); }
    if (url === '/bench/fps') { const bq = new URL(req.url, 'http://x').searchParams; benchFps = parseFloat(bq.get('fps') || '0'); benchMode = bq.get('mode') || ''; res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/bench/stat') { res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors)); return res.end(JSON.stringify({ fps: benchFps, mode: benchMode, frameMs: FRAME_EVERY_MS, captured: framesCaptured, frozen: !!frozen, framing, tvOn, front: frontApp, screen: settings().screen })); }
    if (url === '/remote/key') { onRemoteKey(parseInt(new URL(req.url, 'http://x').searchParams.get('code') || '0', 10)); res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/log') { log('page:', (new URL(req.url, 'http://x').searchParams.get('m') || '').slice(0, 3000)); res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/hidden') { overlayVisible = false; duck(false); unfreezeFrames(); resumeAfterGrok(); log('overlay hidden (kept loaded)'); res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/preload') { duck(false); unfreezeFrames(); preload(1500); res.writeHead(200, cors); return res.end('ok'); }
    if (url === '/mic/stop') { if (cap && cap.claimed) endCapture(cap, 'asked'); res.writeHead(200, cors); return res.end('ok'); }
    res.writeHead(404, cors); res.end('not found');
  } catch (e) {
    log('error', url, e.message);
    if (!res.headersSent) res.writeHead(500, Object.assign({ 'Content-Type': 'text/plain' }, cors));
    res.end(e.message);
  }
}).listen(PORT, '127.0.0.1', () => { log('grokvoice listening on 127.0.0.1:' + PORT); setTimeout(startAppleTv, 3000); });

followSyslog();
followFront();
checkPower();
rollFrames();
preload(20000);   // after a boot, once the TV has settled

// Never die on one bad request: log it and carry on.
process.on('uncaughtException', (e) => log('uncaught', (e && e.stack) || e));
process.on('unhandledRejection', (e) => log('unhandled', (e && e.stack) || e));
process.on('SIGTERM', () => { endCapture(cap, 'exit'); process.exit(0); });

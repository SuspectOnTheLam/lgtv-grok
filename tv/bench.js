'use strict';
// Performance benchmark for Grok's overlay and the screen capture, run on the TV:
//   node /var/lib/grokvoice/bench.js [seconds-per-mode] [rounds]   (results: /tmp/bench.json)
// Each mode puts the overlay in a given look (no mic, no xAI) and/or sets the capture interval,
// waits for it to settle, then measures: GPU busy % (Mali dvfs counters), total CPU %, the CPU of the
// overlay's renderer, WebAppMgr's browser process (it holds the in-process GPU thread), the
// compositor (surface-manager), the capture service and the Grok helper, the load average, and the
// frames the overlay actually drew. Modes run interleaved over several rounds to even out noise.

const fs = require('fs');
const { execFileSync } = require('child_process');

const SECS = parseInt(process.argv[2] || '12', 10);
const ROUNDS = parseInt(process.argv[3] || '2', 10);
const SETTLE = 4000;
const TCK = 100;   // getconf CLK_TCK on this TV
const HELPER = 'http://127.0.0.1:8791';
const OVERLAY = 'com.webos.app.adoverlayex';

const MODES = [
  { name: 'hidden, capture off', frames: 0, bench: 'off' },
  { name: 'hidden, capture 1 s', frames: 1000, bench: 'off' },
  { name: 'hidden, capture 2 s', frames: 2000, bench: 'off' },
  { name: 'canvas orb (20 fps)', frames: 0, bench: { style: 'orb', state: 'speaking' } },
  { name: 'canvas orb (10 fps)', frames: 0, bench: { style: 'orb', state: 'speaking', fps: 10 } },
  { name: 'canvas glow (20 fps)', frames: 0, bench: { style: 'glow', state: 'speaking' } },
  { name: 'lite orb static', frames: 0, bench: { style: 'lite', state: 'speaking', motion: 'static' } },
  { name: 'lite orb CSS pulse', frames: 0, bench: { style: 'lite', state: 'speaking', motion: 'pulse' } },
  { name: 'lite orb reactive 10 Hz', frames: 0, bench: { style: 'lite', state: 'speaking', motion: 'reactive' } },
  { name: 'lite glow reactive 10 Hz', frames: 0, bench: { style: 'liteglow', state: 'speaking', motion: 'reactive' } },
  { name: 'lite orb reactive + agent', frames: 0, bench: { style: 'lite', state: 'speaking', motion: 'reactive', agent: true } },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const luna = (uri, payload) => { try { return execFileSync('luna-send', ['-n', '1', '-w', '4000', uri, JSON.stringify(payload)], { encoding: 'utf8' }); } catch (e) { return ''; } };
const get = async (path) => { try { return await (await fetch(HELPER + path)).text(); } catch (e) { return ''; } };

function pids() {
  const out = {};
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let cmd = '';
    try { cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').replace(/\0/g, ' '); } catch (e) { continue; }
    if (cmd.includes('--app-id=' + OVERLAY) && cmd.includes('--type=renderer')) out.overlay = d;
    else if (cmd.startsWith('/usr/bin/WebAppMgr') && !cmd.includes('--type=')) out.wam = d;
    else if (/surface-manager/.test(cmd) && !out.compositor) out.compositor = d;
    else if (/captureservice|capture-service|capture_service/.test(cmd)) out.capture = d;
    else if (/grokvoice\/server\.js/.test(cmd)) out.helper = d;
  }
  return out;
}
function procTicks(pid) {
  try {
    const f = fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ');
    return parseInt(f[11], 10) + parseInt(f[12], 10);
  } catch (e) { return null; }
}
// All processes' CPU time (ticks): immune to cores going on and offline, unlike /proc/stat.
function allTicks() {
  let sum = 0;
  for (const d of fs.readdirSync('/proc')) { if (/^\d+$/.test(d)) { const t = procTicks(d); if (t !== null) sum += t; } }
  return sum;
}
function gpuRaw() {
  try {
    const m = /busy_time: (\d+) idle_time: (\d+)/.exec(fs.readFileSync('/sys/kernel/debug/mali0/dvfs_utilization', 'utf8'));
    return { busy: Number(m[1]), idle: Number(m[2]) };
  } catch (e) { return null; }
}
// GPU busy %, sampled each second over the window; intervals where the counters reset are skipped.
async function gpuOver(ms) {
  const vals = [];
  let prev = gpuRaw();
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(1000);
    const cur = gpuRaw();
    if (prev && cur) {
      const db = cur.busy - prev.busy, di = cur.idle - prev.idle;
      if (db >= 0 && di >= 0 && db + di > 0) vals.push(100 * db / (db + di));
    }
    prev = cur;
  }
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}
function snapshot(p) {
  const s = { t: Date.now(), all: allTicks(), proc: {} };
  for (const k of Object.keys(p)) s.proc[k] = procTicks(p[k]);
  return s;
}

async function setMode(m) {
  await get('/bench/frames?ms=' + m.frames);
  const bench = m.bench === 'off' ? 'off' : Object.assign({ name: m.name }, m.bench);
  luna('luna://com.webos.applicationManager/launch', { id: OVERLAY, params: { bench } });
  if (bench === 'off') return true;
  // Wait until the overlay says it is showing this mode (it reports every 2 s).
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    const st = JSON.parse((await get('/bench/stat')) || '{}');
    if (st.mode === m.name) return true;
  }
  console.log('!! overlay never confirmed', m.name);
  return false;
}

function screenOn() {
  return /"state"\s*:\s*"Active"/.test(luna('luna://com.webos.service.tvpower/power/getPowerState', {}));
}

(async () => {
  if (!screenOn()) { console.log('The TV is off (standby): turn it on and run again.'); process.exit(1); }
  const ncpu = 0;
  const results = {};
  for (let round = 0; round < ROUNDS; round++) {
    for (const m of MODES) {
      if (!screenOn()) { console.log('!! the TV went off: stopping'); await setMode({ frames: 1000, bench: 'off' }); process.exit(1); }
      const ok = await setMode(m);
      await sleep(SETTLE);
      if (!ok) continue;
      const p = pids();
      const captured0 = JSON.parse((await get('/bench/stat')) || '{}').captured || 0;
      const a = snapshot(p);
      const g = await gpuOver(SECS * 1000);
      const b = snapshot(p);
      const st = JSON.parse((await get('/bench/stat')) || '{}');
      const secs = (b.t - a.t) / 1000;
      const pct = (d) => 100 * d / (secs * TCK);          // % of one core
      const r = {
        gpu: g,
        total: pct(b.all - a.all),
        load: parseFloat(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
        fps: m.bench === 'off' ? 0 : (st.fps || 0),
        caps: +(((st.captured || 0) - captured0) / secs).toFixed(2),
      };
      for (const k of Object.keys(p)) if (a.proc[k] !== null && b.proc[k] !== null) r[k] = pct(b.proc[k] - a.proc[k]);
      (results[m.name] = results[m.name] || []).push(r);
      console.log('round', round + 1, '|', m.name.padEnd(28), Object.entries(r).map(([k, v]) => k + ' ' + (v === null || v === undefined ? '-' : Number(v).toFixed(1))).join('  '));
    }
  }
  await setMode({ frames: 1000, bench: 'off' });   // back to normal
  const avg = {};
  for (const [name, rs] of Object.entries(results)) {
    avg[name] = {};
    for (const k of Object.keys(rs[0])) { const v = rs.map((x) => x[k]).filter((x) => x !== null && x !== undefined); avg[name][k] = v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1) : null; }
  }
  fs.writeFileSync('/tmp/bench.json', JSON.stringify({ at: new Date().toISOString(), secs: SECS, rounds: ROUNDS, ncpu, avg, results }, null, 1));
  console.log('\nAVERAGES');
  for (const [name, r] of Object.entries(avg)) console.log(name.padEnd(28), Object.entries(r).map(([k, v]) => k + ' ' + v).join('  '));
  process.exit(0);
})();

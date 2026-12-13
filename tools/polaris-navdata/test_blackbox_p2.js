/* Black Box Theater, phase 2 (blackbox.js), end to end: Polaris Navdata against a stand-in X-Plane flying a whole flight
   (parked, taxi, take-off, climb, cruise, an unstable approach: fast through 1000 ft, the gear still up through 500 ft;
   a hard landing, a bounce, rollout, taxi, parked: IN), a stand-in EFB server that looks the recording over with the
   server's own FOQA (workers/polaris-efb-api/src/foqa.js) and keeps the clips, and a stand-in Polaris Cam replay door
   (replay.json's port and token, as replay.js; its .mp4 starting with ftyp). Then blackbox.js on its own: the settings,
   thinning, the approach speed, the runway, a touch-and-go, and Polaris Cam closed.
   node test_blackbox_p2.js */
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');
const { DR } = require('./xplane');
let ok = true; const ck = (name, cond, extra) => { ok = ok && !!cond; console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(50); } return fn(); };
const KEY = 'nk.eyJ1IjoiUEFXMDAwNiJ9.c2lnbmF0dXJl';
const nowUs = () => Number(process.hrtime.bigint() / 1000n);
/* the arrival: RJAA's runway 34R/16L (their thresholds) */
const THR34 = [35.7432, 140.3926], THR16 = [35.7742, 140.3792];
const R_E = 6371008.8, RAD = Math.PI / 180;
const brg = (a, b) => { const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD), x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD); return ((Math.atan2(y, x) / RAD) + 360) % 360; };
const H34 = brg(THR34, THR16);
/* a point d metres along the runway's heading from its threshold */
const along = (d) => { const dl = d / R_E, h = H34 * RAD, la1 = THR34[0] * RAD, lo1 = THR34[1] * RAD, la = Math.asin(Math.sin(la1) * Math.cos(dl) + Math.cos(la1) * Math.sin(dl) * Math.cos(h)), lo = lo1 + Math.atan2(Math.sin(h) * Math.sin(dl) * Math.cos(la1), Math.cos(dl) - Math.sin(la1) * Math.sin(la)); return [la / RAD, lo / RAD]; };

/* ---- an X-Plane folder: RJAA's runways (for the runway landed on) ---- */
const XPD = fs.mkdtempSync(path.join(os.tmpdir(), 'xpb-')), DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pnd-bb-')), CLIPS = path.join(DATA, 'cam-replays');
fs.mkdirSync(path.join(XPD, 'Resources', 'default data', 'CIFP'), { recursive: true }); fs.mkdirSync(CLIPS, { recursive: true });
const dms = (v, p, n) => { const a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60), s = Math.round(((a - d) * 60 - m) * 6000); return (v >= 0 ? p : n) + String(d).padStart(p === 'N' ? 2 : 3, '0') + String(m).padStart(2, '0') + String(s).padStart(4, '0'); };
const rwyRec = (n, [la, lo]) => `RWY:RW${n},+0000,     ,00135, ,IAA ,3,   ;${dms(la, 'N', 'S')},${dms(lo, 'E', 'W')},0000;`;
fs.writeFileSync(path.join(XPD, 'Resources', 'default data', 'CIFP', 'RJAA.dat'), [rwyRec('34R', THR34), rwyRec('16L', THR16)].join('\n') + '\n');
fs.writeFileSync(path.join(XPD, 'Resources', 'default data', 'earth_fix.dat'), 'I\n1200 Version - data cycle 2511.\n99\n');
fs.writeFileSync(path.join(XPD, 'Resources', 'default data', 'earth_nav.dat'), 'I\n1200 Version\n99\n');

/* ---- X-Plane's Web API (the black box's gear, flaps, speedbrake and autopilot too) ---- */
const ID = Object.fromEntries(DR.map((d, i) => [d[1], 800 + i])), KEYOF = Object.fromEntries(DR.map((d, i) => [800 + i, d[0]]));
const V = { theta: 0, phi: 0, psi: H34, mpsi: H34 + 8, hpath: H34, ias: 0, ias2: 0, tas: 0, gs: 0, vs: 0, alt: 135, baro: 29.92, ra: 0, slip: 0, mach: 0, gnd: 1, la: 35.76, lo: 140.38, oat: 12, wsp: 4, wd: 330, gf: 1,
  pbrk: 1, fob: 9000, eng: [0, 0], icao: Buffer.from('B738').toString('base64'), gear: 1, flaps: 0, sbrk: 0, ap: 0 };
const XS = { subs: 0, socks: new Set() };
const xsrv = http.createServer((q, r) => { const u = new URL(q.url, 'http://x');
  if (u.pathname === '/api/capabilities') return r.end(JSON.stringify({ api: { versions: ['v1', 'v2'] }, 'x-plane': { version: '12.2.0' } }));
  const nm = u.searchParams.get('filter[name]'); if (ID[nm]) return r.end(JSON.stringify({ data: [{ id: ID[nm], name: nm }] })); r.statusCode = 404; r.end('{}'); });
const xw = new WebSocketServer({ noServer: true }); xsrv.on('upgrade', (q, s, h) => xw.handleUpgrade(q, s, h, (w) => xw.emit('connection', w)));
xw.on('connection', (w) => { XS.socks.add(w); w.sub = false; w.on('close', () => XS.socks.delete(w));
  w.on('message', (m) => { const j = JSON.parse(String(m)); if (j.type === 'dataref_subscribe_values') { w.sub = true; XS.subs++; } if (j.type === 'dataref_unsubscribe_values') w.sub = false; w.send(JSON.stringify({ type: 'result', req_id: j.req_id, success: true })); }); });
/* the values as the simulator has them now, and on the shared clock when each was set (for what the recording shows) */
const SET = [];
setInterval(() => { for (const w of XS.socks) if (w.sub) { const data = {}; for (const [id, k] of Object.entries(KEYOF)) data[id] = V[k]; w.send(JSON.stringify({ type: 'dataref_update_values', data })); } }, 100).unref();
const set = (o) => { Object.assign(V, o); SET.push({ us: nowUs(), o: { ...o } }); };

/* ---- the EFB server: its own reel code (workers/polaris-efb-api/src/reel.js: the FlightReel Durable Object on
   node:sqlite, R2 kept in memory), for this pilot's key ---- */
const SV = { calls: [], tel: [], clips: [], flight: { fid: 'OFP-88', flight: 'PAW88', from: 'RJTT', to: 'RJAA', at: Date.now() }, oo: {}, refuseTel: 0, gsx: [] };
let FQ = null, RL = null, REEL = null;
const R2 = new Map();
const ENV = {
  REEL: { idFromName: (x) => x, get: () => ({ fetch: (u, init) => REEL.fetch(new Request(u, init)) }) },
  CHARTS: {
    put: async (k, v, o) => { const b = typeof v === 'string' ? Buffer.from(v) : Buffer.from(v instanceof ArrayBuffer ? new Uint8Array(v) : v); R2.set(k, { v: b, ct: o && o.httpMetadata && o.httpMetadata.contentType, etag: '"' + crypto.createHash('md5').update(b).digest('hex') + '"' }); },
    head: async (k) => { const x = R2.get(k); return x ? { size: x.v.length, httpEtag: x.etag, httpMetadata: { contentType: x.ct } } : null; },
    get: async (k, o) => { const x = R2.get(k); if (!x) return null; const g = o && o.range, b = g ? x.v.subarray(g.offset || 0, g.length != null ? (g.offset || 0) + g.length : undefined) : x.v;
      return { body: new Uint8Array(b), size: x.v.length, httpEtag: x.etag, httpMetadata: { contentType: x.ct }, text: async () => b.toString('utf8'), arrayBuffer: async () => new Uint8Array(b).buffer }; },
    delete: async (ks) => { for (const k of [].concat(ks)) R2.delete(k); },
  },
};
function mkSql() {
  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(':memory:');
  return { exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
}
const esrv = http.createServer((q, r) => { const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', async () => {
  const u = new URL(q.url, 'http://x'), p = u.pathname, body = Buffer.concat(parts); SV.calls.push(q.method + ' ' + p);
  const send = (o, s = 200) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify(o)); };
  if (q.headers.authorization !== 'Bearer ' + KEY) return send({ error: 'Not paired', unpaired: true }, 401);
  if (p === '/api/nav/ticket') return send({ ticket: 'T1' });
  if (p === '/api/nav/flight') return send({ flight: SV.flight, oo: SV.oo, want: [] });
  if (p === '/api/nav/gsx') { SV.gsx.push(JSON.parse(body)); return send({ ok: true }); }
  if (p === '/api/nav/navproc') return send({ ok: true });
  if (p === '/api/nav/reel/telemetry' || p === '/api/nav/reel/clip') {
    if (p === '/api/nav/reel/telemetry' && SV.refuseTel > 0) { SV.refuseTel--; return send({ error: 'down' }, 503); }
    const ct = q.headers['content-type'] || '', at = Date.now();
    const req = new Request('https://efb-api.test' + q.url, { method: q.method, headers: { 'Content-Type': ct, 'Content-Length': String(body.length) }, body: q.method === 'POST' ? body : undefined });
    const res = await RL.reelNav(req, new URL(req.url), p, ENV, { u: 'PAW0006', kid: 'K1' }, { 'Access-Control-Allow-Origin': '*' });
    const txt = await res.text(); let out = null; try { out = JSON.parse(txt); } catch (e) { out = null; }
    if (res.status === 200 && p === '/api/nav/reel/telemetry') SV.tel.push({ id: out.id, j: JSON.parse(body.toString('utf8')), A: out, at, bytes: body.length, ctype: ct });
    if (res.status === 200 && p === '/api/nav/reel/clip') SV.clips.push({ id: u.searchParams.get('id'), ev: u.searchParams.get('ev'), cam: +u.searchParams.get('cam'), size: body.length, t0: +u.searchParams.get('t0'), dur: +u.searchParams.get('dur'), ct, at, sha: crypto.createHash('sha256').update(body).digest('hex') });
    r.statusCode = res.status; r.setHeader('Content-Type', res.headers.get('Content-Type') || 'application/json'); r.end(txt); return;
  }
  send({ error: 'Not found' }, 404); }); });
esrv.on('upgrade', (q, s) => s.destroy());

/* ---- Polaris Cam's replay door (played here): pictures kept for the last 60 s; a clip waits for its end ---- */
const CAM = { seen: [], status: 0, token: crypto.randomBytes(16).toString('hex'), start: 0, srv: null, files: [] };
function mp4Of(n, start, end) {
  const box = (t, b) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + b.length); h.write(t, 4, 'latin1'); return Buffer.concat([h, b]); };
  const meta = Buffer.from(JSON.stringify({ start, end, n }));
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2avc1mp41', 'latin1')), box('free', meta), box('mdat', crypto.randomBytes(2000 + n * 10))]);
}
function camDoor(infoFile) {
  CAM.start = nowUs();
  CAM.srv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', async () => {
    const send = (o, s = 200) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.setHeader('Connection', 'close'); r.end(JSON.stringify(o)); };
    /* the cameras it keeps for its replay (as Polaris Cam's window: its 落地重播 choice), asked apart (CAM.status) */
    if (q.method === 'GET' && q.url === '/replay/status' && q.headers.origin === undefined && q.headers.authorization === 'Bearer ' + CAM.token) { CAM.status++; return send({ ok: true, app: 'Polaris Cam', cams: [0, 2] }); }
    const seen = { at: Date.now(), us: nowUs(), headers: { ...q.headers }, url: q.url, body: b }; CAM.seen.push(seen);
    if (q.headers.origin !== undefined) return send({ ok: false, error: 'requests from web pages are not taken' }, 403);
    if (q.headers.authorization !== 'Bearer ' + CAM.token) return send({ ok: false, error: 'the token is missing or wrong' }, 401);
    if (q.method !== 'POST' || q.url !== '/replay/clip') return send({ ok: false, error: 'not found' }, 404);
    let j; try { j = JSON.parse(b); } catch (e) { return send({ ok: false, error: 'not JSON' }, 400); }
    const td = j.touchdown_qpc_us, start0 = td - Math.min(60000, j.before_ms) * 1000, end = td + Math.min(30000, j.after_ms) * 1000;
    while (nowUs() < end + 50000) await sleep(20);
    /* only the last 60 s (as Polaris Cam's replay buffer), and only since it started */
    const kept = Math.max(nowUs() - 60e6, CAM.start), start = Math.max(start0, kept);
    if (start >= end) { seen.status = 404; return send({ ok: false, error: 'no pictures of camera ' + (j.cam + 1) + ' kept for that time (its replay on, and the camera live?)' }, 404); }
    const n = Math.round((end - start) / 33333) + 1, file = path.join(CLIPS, 'bb-' + CAM.files.length + '-cam' + (j.cam + 1) + '.mp4'), buf = mp4Of(n, start, end);
    fs.writeFileSync(file, buf); CAM.files.push({ file, cam: j.cam, start, end, sha: crypto.createHash('sha256').update(buf).digest('hex') }); seen.status = 200;
    send({ ok: true, path: file, frames: n, keyframes: Math.ceil(n / 30), duration_ms: Math.round((end - start) / 1000), cam: j.cam, start_qpc_us: start, end_qpc_us: end, touchdown_qpc_us: td, width: 1280, height: 720, bytes: buf.length, slow: 1 });
  }); });
  return new Promise((res) => CAM.srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(infoFile, JSON.stringify({ port: CAM.srv.address().port, token: CAM.token, pid: process.pid })); res(); }));
}

/* ---- blackbox.js on its own ---- */
async function unit() {
  const B = require('./blackbox');
  const s = B.settings({ enabled: false, cams: [2, 2, 0, 9, 1.5], clips: false, airMs: 5, doneMs: 1e9 });
  ck('settings: the defaults (on, Polaris Cam\'s cameras, with clips, 10 s in the air, sent 20 s after the touchdown)', B.DEFAULTS.enabled === true && B.DEFAULTS.cams === null && B.DEFAULTS.clips === true && B.DEFAULTS.airMs === 10000 && B.DEFAULTS.doneMs === 20000 && B.SETTINGS_FILE === 'black-box.json');
  ck('settings: from the file only what is right (cameras 0-3, each once), each in its range', s.enabled === false && s.cams.join() === '2,0' && s.clips === false && s.airMs === 1000 && s.doneMs === 600000 && B.settings({ cams: 3 }).cams.join() === '3' && B.settings({ cams: [] }).cams === null && B.settings({ cams: [9] }).cams === null && B.settings([1]).enabled === true, s);
  ck('the columns: the server\'s (foqa.js FIELDS)', B.COLS.join() === FQ.FIELDS.join(), B.COLS);
  const f = { p: 2.345, b: -12.34, h: 330.06, mv: -7.5, ias: 141.26, gs: 139, vs: -742, alt: 1203, ra: 1068, la: 35.1234567, lo: 140.7654321, gf: 1.234, g: 0, gear: 1, flaps: 0.625, sp: -0.5, ap: 1 };
  ck('a sample: rounded, the heading true, the levers', JSON.stringify(B.sampleOf(f, 123, [1, 1])) === JSON.stringify([123, 35.12346, 140.76543, 1203, 1068, 139, 141.3, -742, 322.6, 2.3, -12.3, 1.23, 0.63, 1, -0.5, 1, 0]), B.sampleOf(f, 123, [1, 1]));
  ck('a sample from MSFS: its pitch and bank signs as set on the EFB; what the simulator does not give is null', JSON.stringify(B.sampleOf({ p: 3, b: 10, g: 1 }, 5, [-1, -1]).slice(9, 17)) === JSON.stringify([-3, -10, null, null, null, null, null, 1]));
  /* thinning: the middle every other, the take-off and the last 15 minutes kept */
  const rows = []; for (let i = 0; i < 20000; i++) rows.push([i * 200, i]);
  const went = B.thin(rows), tail = rows.filter((r) => r[0] > 3999800 - 900000);
  ck('thinned: the first 900 and the last 15 min as they were, the middle every other', went && rows.length < 20000 && rows.slice(0, 900).every((r, i) => r[1] === i) && tail.length === 4500 && rows.slice(900, 905).map((r) => r[1]).join() === '900,902,904,906,908', rows.length);
  ck('the approach speed: the middle IAS between 50 and 300 ft RA before the touchdown', B.vappOf([[0, 0, 0, 0, 400, 0, 170], [200, 0, 0, 0, 290, 0, 141], [400, 0, 0, 0, 250, 0, 139], [600, 0, 0, 0, 200, 0, 140], [800, 0, 0, 0, 120, 0, 138], [1000, 0, 0, 0, 60, 0, 145], [1200, 0, 0, 0, 30, 0, 120]].map((r) => [...r, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1300) === 140 && B.vappOf([], 0) === null);
  const RW = [{ n: '34R', la: THR34[0], lo: THR34[1], h: +H34.toFixed(1), len: 13123 }, { n: '16L', la: THR16[0], lo: THR16[1], h: +((H34 + 180) % 360).toFixed(1), len: 13123 }];
  const td = along(500), r1 = B.runwayOf(RW, td[0], td[1], H34 + 2), r2 = B.runwayOf(RW, td[0], td[1], (H34 + 180) % 360), r3 = B.runwayOf(RW, td[0] + 0.01, td[1], H34);
  ck('the runway landed on: by the track, the touchdown on it; none off it', r1 && r1.id === '34R' && r1.lat === THR34[0] && Math.abs(r1.hdg - H34) < 0.1 && r2 && r2.id === '16L' && r3 === null, { r1, r2, r3 });

  /* a touch-and-go, then the landing; Polaris Cam closed: the flight sent all the same, without video */
  const logs = [], api = [], realNow = Date.now; let clock = 1e12; Date.now = () => clock;
  const cloud = { on: true, oo: {}, cal: [1, 1], ac: 'A20N', flight: { fid: 'F9', flight: 'PAW9', from: 'RJTT', to: 'RJAA' }, flying: () => true,
    api: async (m, p, b) => { api.push({ m, p, b }); return p === '/api/nav/reel/telemetry' ? { ok: true, id: 'R1', worst: 'ok', events: [{ id: 'e1', code: 'TOUCHDOWN' }], wantClips: [{ evId: 'e1', code: 'TOUCHDOWN', t: b.td, beforeMs: 20000, afterMs: 8000 }] } : null; },
    upload: async () => { throw new Error('no upload without Polaris Cam'); } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnd-bb-unit-'));
  const bb = new B.BlackBox({ log: (m) => logs.push(m), dir, info: path.join(dir, 'none.json'), cloud, procs: async () => { throw new Error('no'); }, changed() {}, nowUs: () => clock * 1000 }); clearInterval(bb.tick);
  try {
    const feed = (ms, fr) => { for (let t = 0; t < ms; t += 100) { clock += 100; bb.onFrame({ h: 0, mv: 0, la: 35, lo: 140, alt: fr.g ? 0 : 2000, ra: fr.g ? 0 : 1500, gf: 1, ...fr }, 'xp'); } };
    feed(5000, { g: 1, gs: 10, ias: 0 }); ck('(on the ground, no flight moving: not recording, nothing wanted; the 30 s before kept)', !bb.rec && bb.pre.length >= 20 && !bb.wantLive, bb.pre.length);
    cloud.oo = { OUT: '01:00' }; ck('a flight under way, moving: the simulator\'s values wanted (not yet recording)', bb.wantLive && !bb.rec);
    feed(3000, { g: 1, gs: 120, ias: 120 }); feed(20000, { g: 0, gs: 160, ias: 160, vs: 1500 });
    ck('airborne faster than 40 kt: recording, from the 30 s before', bb.rec && bb.rec.rows.length > 100 && bb.rec.rows[0][0] === 0 && bb.rec.rows[1][0] - bb.rec.rows[0][0] >= 180 && bb.rec.rows[1][0] - bb.rec.rows[0][0] <= 220, bb.rec && bb.rec.rows.length);
    feed(300, { g: 1, gs: 130, ias: 130, vs: -300 }); feed(15000, { g: 0, gs: 150, ias: 150, vs: 1000 });
    ck('a touch-and-go: not the landing (still recording, no touchdown)', bb.rec && !bb.rec.td && logs.some((l) => /airborne again/.test(l)), logs.slice(-3));
    feed(300, { g: 0, gs: 130, ias: 130, vs: -820 }); feed(100, { g: 1, gs: 128, ias: 128, vs: -80, gf: 1.48, tdv: -610 }); feed(1000, { g: 1, gs: 100, ias: 100, gf: 1.6 });
    ck('the touchdown: its rate (the simulator\'s), the most G in the 1.5 s after', bb.rec && bb.rec.td && bb.rec.td.vs === -610 && bb.rec.td.g === 1.6, bb.rec && bb.rec.td);
    feed(25000, { g: 1, gs: 30, ias: 30 });
    ck('faster than 25 kt: still the landing, however long', bb.rec && bb.rec.td);
    feed(1000, { g: 1, gs: 15, ias: 15 }); await sleep(100);
    ck('slower than 25 kt 20 s after the touchdown: the landing over, sent', !bb.rec && api.some((a) => a.p === '/api/nav/reel/telemetry'));
    await until(() => logs.some((l) => /Polaris Cam is not running/.test(l)), 3000);
    const t = (api.find((a) => a.p === '/api/nav/reel/telemetry') || {}).b || {};
    ck('sent: its key, the plan, the aircraft, the touchdown on the recording\'s clock, the columns; no runway (not read)', /^[0-9a-f]{24}$/.test(t.k) && t.fid === 'F9' && t.flight === 'PAW9' && t.to === 'RJAA' && t.ac === 'A20N' && t.tdVs === -610 && t.rwy === null && t.cols.join() === B.COLS.join() && t.samples.length > 200 && Math.abs(t.samples.find((r) => r[16] === 1 && r[0] > t.td - 300)[0] - t.td) <= 200, { k: t.k, td: t.td, n: (t.samples || []).length });
    ck('Polaris Cam closed: said once, the flight kept without video', logs.filter((l) => /Polaris Cam is not running/.test(l)).length === 1 && /the flight is kept without video/.test(logs.find((l) => /Polaris Cam is not running/.test(l))), logs.slice(-3));
    feed(3000, { g: 1, gs: 5, ias: 0 }); ck('after the landing, on the ground: not recording again', !bb.rec);
    /* IN: the landing over at once; and with no landing seen, nothing sent */
    cloud.oo = { OUT: '01:00', OFF: '01:10' }; feed(500, { g: 0, gs: 200, ias: 200 }); const n0 = api.length;
    cloud.oo.IN = '02:00'; cloud.oo.ON = '01:59'; bb.poll();
    ck('IN with no landing seen: let go, nothing sent', !bb.rec && api.length === n0 && logs.some((l) => /IN with no landing seen/.test(l)));
    /* turned off in black-box.json: nothing */
    fs.writeFileSync(path.join(dir, B.SETTINGS_FILE), JSON.stringify({ enabled: false })); bb.load(); cloud.oo = { OUT: '01:00' };
    feed(2000, { g: 0, gs: 200, ias: 200 }); ck('turned off: not recording, nothing wanted', !bb.rec && !bb.wantLive);
  } finally { Date.now = realNow; bb.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ---- blackbox.js on its own, with Polaris Cam: the touchdown's clip cut at once and sent at IN (more than a minute
   later, when Polaris Cam no longer has it); the instant replay's taken instead; a touch-and-go; the server's refusals
   that stay refusals not asked again. Frames and both clocks stood in for; Polaris Cam's door played here, keeping the
   last 60 s of pictures on that clock ---- */
async function unitClips() {
  const B = require('./blackbox'), { camRequest } = require('./replay'), sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnd-bb-clips-')), files = path.join(dir, 'cam'), INFO = path.join(dir, 'replay.json'); fs.mkdirSync(files);
  fs.writeFileSync(path.join(dir, B.SETTINGS_FILE), JSON.stringify({ cams: [0, 1] }));
  const realNow = Date.now; let clock = 2e12; Date.now = () => clock; const us = () => clock * 1000;
  /* (cams: those it keeps for its replay, null: it does not say, as an older one; asked: how often it was asked) */
  const cam = { seen: [], files: [], token: crypto.randomBytes(16).toString('hex'), cams: [0, 1], asked: 0 };
  const srv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
    const send = (o, s = 200) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.setHeader('Connection', 'close'); r.end(JSON.stringify(o)); };
    if (q.headers.authorization !== 'Bearer ' + cam.token || q.headers.origin !== undefined) return send({ ok: false, error: 'no' }, 401);
    if (q.method === 'GET' && q.url === '/replay/status') { cam.asked++; return cam.cams ? send({ ok: true, app: 'Polaris Cam', cams: cam.cams }) : send({ ok: false, error: 'not found' }, 404); }
    const j = JSON.parse(b), seen = { us: us(), j }; cam.seen.push(seen);
    const end = j.touchdown_qpc_us + j.after_ms * 1000, start = Math.max(j.touchdown_qpc_us - j.before_ms * 1000, us() - 60e6);
    if (start >= end) { seen.status = 404; return send({ ok: false, error: 'no pictures of camera ' + (j.cam + 1) + ' kept for that time' }, 404); }
    const n = Math.round((end - start) / 33333) + 1, file = path.join(files, 'c' + cam.files.length + '-cam' + (j.cam + 1) + '.mp4'), buf = mp4Of(n, start, end);
    fs.writeFileSync(file, buf); cam.files.push({ file, cam: j.cam, start, end, sha: sha(buf) }); seen.status = 200;
    send({ ok: true, path: file, frames: n, duration_ms: Math.round((end - start) / 1000), cam: j.cam, start_qpc_us: start, end_qpc_us: end, touchdown_qpc_us: j.touchdown_qpc_us, slow: 1 });
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const info = { port: srv.address().port, token: cam.token }; fs.writeFileSync(INFO, JSON.stringify(info));
  /* the EFB server: what it answers each time (SV.tel, SV.up), what it was sent */
  const calls = [], ups = [], logs = [], SV = {
    tel: (b) => ({ ok: true, id: 'R' + calls.length, worst: 'amber', events: [{ id: 'e1', code: 'TOUCHDOWN' }], wantClips: [{ evId: 'e1', code: 'TOUCHDOWN', t: b.td + 120, beforeMs: 20000, afterMs: 8000 }] }),
    up: (buf) => ({ ok: true, size: buf.length }) };
  const cloud = { on: true, oo: {}, cal: [1, 1], ac: 'B738', flight: { fid: 'F1', flight: 'PAW1', from: 'RJTT', to: 'RJAA' }, flying: () => true,
    api: async (m, p, b, ms, out) => { calls.push({ p, b }); return SV.tel(b, out || {}); },
    upload: async (p, buf, type, ms, out) => { ups.push({ q: Object.fromEntries(new URL('http://x' + p).searchParams), sha: sha(buf), size: buf.length }); return SV.up(buf, out || {}); } };
  let RP = null;
  const bb = new B.BlackBox({ log: (m) => logs.push(m), dir, info: INFO, cloud, procs: async () => null, changed() {}, nowUs: us, retryMs: 20, replay: () => RP }); clearInterval(bb.tick);
  const feed = (ms, fr) => { for (let t = 0; t < ms; t += 100) { clock += 100; bb.onFrame({ h: 0, mv: 0, la: 35, lo: 140, alt: fr.g ? 0 : 2000, ra: fr.g ? 0 : 1500, gf: 1, ...fr }, 'xp'); } };
  /* a flight to its touchdown: its time on the shared clock (before(us): just before it) */
  const toTouchdown = (before) => {
    cloud.oo = {}; feed(2000, { g: 1, gs: 5, ias: 0 }); cloud.oo = { OUT: '01:00' };
    feed(2000, { g: 1, gs: 100, ias: 100 }); feed(15000, { g: 0, gs: 150, ias: 150, vs: -500 }); feed(300, { g: 0, gs: 130, ias: 130, vs: -400 });
    const td = us() + 100000; if (before) before(td);
    feed(100, { g: 1, gs: 128, ias: 128, gf: 1.3, tdv: -380 }); return td;
  };
  /* the landing over (taxiing slower than 25 kt, 20 s after the touchdown) and the flight sent */
  const taxiIn = async () => { feed(21000, { g: 1, gs: 15, ias: 15 }); await until(() => bb.busy === 0 && !bb.rec, 5000); };
  const fresh = () => { cam.seen.length = 0; calls.length = 0; ups.length = 0; logs.length = 0; };
  const tdT0 = (td) => (u) => +u.q.t0 === Math.round((td - 20e6 - calls[0].b.qpcBaseUs) / 1000);
  try {
    /* ---- 1: IN 75 s after the touchdown: the clips cut then are sent, Polaris Cam not asked again ---- */
    const td1 = toTouchdown(), R1 = bb.rec;
    ck('(the touchdown seen, recording)', R1 && R1.td && R1.td.us === td1 && R1.td.vs === -380, R1 && R1.td);
    await R1.cutting;
    ck('the touchdown: its clip asked of Polaris Cam at once, each camera chosen (1 and 2) one after the other: the 20 s before it and the 8 s after, at normal speed', cam.seen.length === 2 && cam.seen.map((s) => s.j.cam).join() === '0,1' && cam.seen.every((s) => s.us === td1 && s.j.touchdown_qpc_us === td1 && s.j.before_ms === B.TD_BEFORE && s.j.after_ms === B.TD_AFTER && s.j.slow === 1), cam.seen.map((s) => s.j));
    ck('kept with the recording: Polaris Cam\'s files, where they start and end on the shared clock', R1.saved.length === 2 && R1.saved.every((s) => s.startUs === td1 - 20e6 && s.endUs === td1 + 8e6 && s.dur === 28000 && cam.files.some((f) => f.file === s.path)) && logs.filter((l) => /^Black box: the touchdown's clip from camera [12] kept \(28\.0 s\), for the flight's replay\.$/.test(l)).length === 2, { saved: R1.saved, logs: logs.slice(-3) });
    feed(75000, { g: 1, gs: 30, ias: 30 });
    ck('75 s on, rolling out faster than 25 kt: still the landing, nothing sent yet', bb.rec === R1 && !calls.length);
    cloud.oo.ON = '01:59'; cloud.oo.IN = '02:00'; bb.poll();
    await until(() => bb.busy === 0 && !bb.last, 5000);
    ck('IN: the flight sent, the touchdown wanted on video', calls.length === 1 && calls[0].p === '/api/nav/reel/telemetry' && logs.some((l) => /the landing is over \(IN\)/.test(l)));
    ck('the touchdown\'s clips cut at the time sent on (Polaris Cam not asked again), each camera, the very files', cam.seen.length === 2 && ups.length === 2 && ups.map((u) => u.q.cam).join() === '0,1' && ups.every((u) => u.q.id === 'R1' && u.q.ev === 'e1' && cam.files.some((f) => f.sha === u.sha && f.cam === +u.q.cam)) && logs.includes('Black box: 2 of 2 clips sent with the flight (2 cut at the touchdown).'), { seen: cam.seen.length, ups, logs: logs.slice(-4) });
    ck('their place on the recording\'s clock: where Polaris Cam cut them (the touchdown 20 s in), their length', ups.every(tdT0(td1)) && ups.every((u) => +u.q.dur === 28000), ups.map((u) => u.q));
    const late = await camRequest(info, 'POST', '/replay/clip', { cam: 0, touchdown_qpc_us: td1 + 120000, before_ms: 20000, after_ms: 8000, slow: 1 }, 5000);
    ck('(Polaris Cam asked now would have had none of it: the last minute only)', late.status === 404, late);
    ck('the flight sent: its clips forgotten, nothing waited for', R1.saved.length === 0 && R1.cutting === null && bb.last === null && bb.waits.size === 0);

    /* ---- 2: a kept clip gone from disk: Polaris Cam asked again (too late now: said and skipped) ---- */
    fresh();
    const td2 = toTouchdown(), R2 = bb.rec; await R2.cutting;
    for (const s of R2.saved) fs.unlinkSync(s.path);
    feed(75000, { g: 1, gs: 30, ias: 30 }); cloud.oo.ON = '01:59'; cloud.oo.IN = '02:00'; bb.poll();
    await until(() => bb.busy === 0 && !bb.last, 5000);
    ck('a kept clip no longer on disk: Polaris Cam asked again for the moment (it has none of it now): said, skipped', cam.seen.length === 4 && cam.seen.slice(2).every((s) => s.status === 404 && s.j.touchdown_qpc_us === td2 + 120000) && ups.length === 0 && logs.some((l) => /^Black box: TOUCHDOWN, camera 1: Polaris Cam: no pictures of camera 1/.test(l)) && logs.includes('Black box: 0 of 2 clips sent with the flight.'), { seen: cam.seen.map((s) => s.status), logs: logs.slice(-4) });

    /* ---- 3: sent soon after the touchdown, the moment wanted wider than the touchdown's clip: Polaris Cam asked (it
       still has it all), its clip sent ---- */
    fresh(); SV.tel = (b) => ({ ok: true, id: 'R3', events: [{ id: 'e1', code: 'UNSTABLE_500' }, { id: 'e2', code: 'TOUCHDOWN' }], wantClips: [{ evId: 'e2', code: 'TOUCHDOWN', t: b.td, beforeMs: 30000, afterMs: 8000 }] });
    const td3 = toTouchdown(); await bb.rec.cutting; await taxiIn();
    const wide = cam.seen.slice(2);
    ck('a wider moment, soon after: asked of Polaris Cam (its window as wanted), its longer clip sent instead', cam.seen.length === 4 && wide.every((s) => s.j.before_ms === 30000 && s.j.after_ms === 8000) && ups.length === 2 && ups.every((u) => +u.q.dur === 38000 && cam.files.some((f) => f.sha === u.sha && f.start === td3 - 30e6)) && logs.includes('Black box: 2 of 2 clips sent with the flight.'), { seen: cam.seen.map((s) => s.j), ups: ups.map((u) => u.q) });
    SV.tel = (b) => ({ ok: true, id: 'R' + calls.length, events: [{ id: 'e1', code: 'TOUCHDOWN' }], wantClips: [{ evId: 'e1', code: 'TOUCHDOWN', t: b.td + 120, beforeMs: 20000, afterMs: 8000 }] });

    /* ---- 4: a touch-and-go forgets the touchdown's clips; the landing after it, its own ---- */
    fresh();
    const tg = toTouchdown(), R4 = bb.rec; await R4.cutting;
    ck('(a touchdown, its clips kept)', R4.saved.length === 2 && R4.saved.every((s) => s.startUs === tg - 20e6));
    feed(1000, { g: 1, gs: 120, ias: 120 }); feed(12000, { g: 0, gs: 150, ias: 150, vs: 800 });
    ck('airborne again (a touch-and-go): its clips forgotten', bb.rec === R4 && !R4.td && R4.saved.length === 0 && logs.some((l) => /airborne again/.test(l)));
    feed(3000, { g: 0, gs: 140, ias: 140, vs: -500 }); const td4 = us() + 100000; feed(100, { g: 1, gs: 128, ias: 128, gf: 1.2, tdv: -250 });
    await R4.cutting; await taxiIn();
    ck('the landing after it: its own clips cut and sent (the touch-and-go\'s left out)', cam.seen.length === 4 && cam.seen.slice(2).every((s) => s.j.touchdown_qpc_us === td4) && ups.length === 2 && ups.every(tdT0(td4)) && calls[0].b.tdVs === -250, { ups: ups.map((u) => u.q), td4 });

    /* ---- 5: the instant replay cutting the same (replay.js): its clip taken, Polaris Cam not asked twice ---- */
    fresh();
    const td5 = toTouchdown((td) => { RP = { cam: 0, us: td, beforeMs: 20000, afterMs: 8000, slow: 1 }; }), R5 = bb.rec; RP = null;
    await until(() => R5.saved.length === 1, 3000);
    ck('the instant replay cutting camera 1\'s: only camera 2 asked here, camera 1 waited for', cam.seen.length === 1 && cam.seen[0].j.cam === 1 && R5.saved[0].cam === 1 && bb.waits.size === 1);
    const rpf = path.join(files, 'instant-replay.mp4'), rpb = mp4Of(840, td5 - 20e6, td5 + 8e6); fs.writeFileSync(rpf, rpb);
    bb.noteClip({ ok: true, cam: 0, tdUs: td5, beforeMs: 20000, afterMs: 8000, slow: 1, path: rpf, startUs: td5 - 20e6, endUs: td5 + 8e6, dur: 28000 });
    await R5.cutting;
    ck('its clip kept for camera 1 (said so), no longer waited for', R5.saved.some((s) => s.cam === 0 && s.path === rpf) && bb.waits.size === 0 && logs.some((l) => /camera 1 kept \(28\.0 s, the instant replay's\)/.test(l)));
    await taxiIn();
    ck('sent: the instant replay\'s for camera 1, its own for camera 2; Polaris Cam asked once in all', cam.seen.length === 1 && ups.length === 2 && ups.find((u) => u.q.cam === '0').sha === sha(rpb) && ups.every(tdT0(td5)), ups.map((u) => u.q));
    /* slowed (not on the recording's clock): cut here; the instant replay's not made: cut here after all */
    fresh();
    toTouchdown((td) => { RP = { cam: 0, us: td, beforeMs: 20000, afterMs: 8000, slow: 2 }; }); RP = null; await bb.rec.cutting;
    ck('the instant replay slowed: both cameras cut here', cam.seen.length === 2 && bb.rec.saved.length === 2);
    await taxiIn(); fresh();
    const td6 = toTouchdown((td) => { RP = { cam: 0, us: td, beforeMs: 20000, afterMs: 8000, slow: 1 }; }), R6 = bb.rec; RP = null;
    await until(() => R6.saved.length === 1, 3000);
    bb.noteClip({ ok: false, cam: 0, tdUs: td6, beforeMs: 20000, afterMs: 8000, slow: 1 });
    await R6.cutting;
    ck('the instant replay\'s clip not made: camera 1\'s cut here after all', cam.seen.length === 2 && cam.seen[1].j.cam === 0 && cam.seen[1].j.touchdown_qpc_us === td6 && R6.saved.length === 2);
    await taxiIn();

    /* ---- 6: the server's refusals that stay refusals: not asked again (400, 413); offline or 5xx: asked again ---- */
    for (const st of [400, 413]) {
      fresh(); SV.tel = (b, out) => { out.status = st; return null; };
      toTouchdown(); await bb.rec.cutting; await taxiIn();
      ck('the recording refused (HTTP ' + st + '): not sent again, said; no clip', calls.length === 1 && ups.length === 0 && logs.includes('Black box: the EFB server refused the flight (HTTP ' + st + '): not sent again.'), { calls: calls.length, logs: logs.slice(-2) });
    }
    fresh(); SV.tel = (b, out) => { out.status = 503; return null; };
    toTouchdown(); await bb.rec.cutting; await taxiIn();
    ck('the server away (503): asked again, 3 times in all', calls.length === 3 && logs.some((l) => /did not take the flight \(offline/.test(l)), calls.length);
    SV.tel = (b) => ({ ok: true, id: 'R' + calls.length, events: [{ id: 'e1', code: 'TOUCHDOWN' }], wantClips: [{ evId: 'e1', code: 'TOUCHDOWN', t: b.td + 120, beforeMs: 20000, afterMs: 8000 }] });
    fresh(); SV.up = (buf, out) => { out.status = 413; return null; };
    toTouchdown(); await bb.rec.cutting; await taxiIn();
    ck('a clip refused (HTTP 413): not sent again; the next camera\'s still tried', ups.length === 2 && logs.filter((l) => /: the EFB server refused the clip \(HTTP 413\)\.$/.test(l)).length === 2 && logs.includes('Black box: 0 of 2 clips sent with the flight.'), { ups: ups.length, logs: logs.slice(-3) });
    fresh(); SV.up = (buf, out) => { out.status = 404; return null; };
    toTouchdown(); await bb.rec.cutting; await taxiIn();
    ck('the reel gone (HTTP 404): no more clips for it', ups.length === 1 && logs.includes('Black box: no more video for this flight.'), { ups: ups.length, logs: logs.slice(-3) });
    fresh(); SV.up = (buf, out) => { out.status = 502; return null; };
    toTouchdown(); await bb.rec.cutting; await taxiIn();
    ck('a clip not taken (502): sent again once, each camera', ups.length === 4 && logs.filter((l) => /: the EFB server did not take the clip\.$/.test(l)).length === 2, ups.length);
    SV.up = (buf) => ({ ok: true, size: buf.length });

    /* ---- 7: clips off in black-box.json: nothing asked at the touchdown; a rate not known is sent as null ---- */
    fresh(); fs.writeFileSync(path.join(dir, B.SETTINGS_FILE), JSON.stringify({ cams: [0, 1], clips: false })); clock += 1000; bb.load();
    cloud.oo = {}; feed(2000, { g: 1, gs: 5, ias: 0 }); cloud.oo = { OUT: '01:00' };
    feed(2000, { g: 1, gs: 100, ias: 100 }); feed(15000, { g: 0, gs: 150, ias: 150 }); feed(300, { g: 0, gs: 130, ias: 130 }); feed(100, { g: 1, gs: 128, ias: 128, gf: 1.2 });
    ck('clips off: none asked at the touchdown; its rate not known: null, said so', cam.seen.length === 0 && bb.rec && bb.rec.td && bb.rec.td.vs === null && logs.some((l) => /^Black box: touchdown \(its rate not known\)/.test(l)), bb.rec && bb.rec.td);
    await taxiIn();
    ck('sent with tdVs null (not 0 fpm); no clip', calls.length === 1 && calls[0].b.tdVs === null && ups.length === 0 && cam.seen.length === 0, calls[0] && calls[0].b.tdVs);

    /* ---- 8: the cameras Polaris Cam keeps for its replay (its 落地重播 choice): taken when black-box.json names none; of
       those it names, those Polaris Cam keeps; the file's when Polaris Cam does not say ---- */
    const setFile = (o) => { fs.writeFileSync(path.join(dir, B.SETTINGS_FILE), JSON.stringify(o)); bb.cfgAt = -1; bb.load(); };
    fresh(); setFile({}); cam.cams = [2]; cam.asked = 0;
    const td8 = toTouchdown(), R8 = bb.rec; await R8.cutting;
    ck('black-box.json naming no camera: Polaris Cam asked which it keeps (camera 3), that one cut', cam.asked === 1 && cam.seen.length === 1 && cam.seen[0].j.cam === 2 && cam.seen[0].j.touchdown_qpc_us === td8 && R8.cams.join() === '2' && R8.saved.length === 1 && R8.saved[0].cam === 2, { asked: cam.asked, seen: cam.seen.map((s) => s.j.cam), cams: R8.cams });
    await taxiIn();
    ck('sent with the flight as camera 3\'s (Polaris Cam not asked again: the touchdown\'s cameras)', ups.length === 1 && ups[0].q.cam === '2' && ups.every(tdT0(td8)) && cam.seen.length === 1 && cam.asked === 1, { ups: ups.map((u) => u.q), asked: cam.asked });
    fresh(); setFile({ cams: [0, 1] }); cam.cams = [1, 3];
    toTouchdown(); await bb.rec.cutting;
    ck('black-box.json\'s cameras 1 and 2, Polaris Cam keeping 2 and 4: camera 2 alone, said so', cam.seen.length === 1 && cam.seen[0].j.cam === 1 && logs.includes('Black box: cameras 1, 2 (black-box.json) not all kept by Polaris Cam: camera 2.'), { seen: cam.seen.map((s) => s.j.cam), logs: logs.slice(-3) });
    await taxiIn();
    fresh(); cam.cams = [3];
    toTouchdown(); await bb.rec.cutting;
    ck('black-box.json\'s cameras, Polaris Cam keeping none of them: Polaris Cam\'s (camera 4)', cam.seen.length === 1 && cam.seen[0].j.cam === 3 && logs.includes('Black box: cameras 1, 2 (black-box.json) not all kept by Polaris Cam: camera 4.'), { seen: cam.seen.map((s) => s.j.cam), logs: logs.slice(-3) });
    await taxiIn();
    fresh(); cam.cams = null;
    toTouchdown(); await bb.rec.cutting;
    ck('Polaris Cam not saying which it keeps (an older one): black-box.json\'s cameras', cam.seen.length === 2 && cam.seen.map((s) => s.j.cam).join() === '0,1', cam.seen.map((s) => s.j.cam));
    await taxiIn();
    /* the instant replay cutting Polaris Cam's camera, known only once Polaris Cam said it (rp.ready): waited for */
    fresh(); setFile({}); cam.cams = [2];
    let said = null; const td9 = toTouchdown((td) => { RP = { cam: null, ready: new Promise((r) => { said = r; }), us: td, beforeMs: 20000, afterMs: 8000, slow: 1 }; }), R9 = bb.rec; RP = null;
    await sleep(50); ck('(the black box waiting for the instant replay\'s camera)', bb.waits.size === 0 && cam.seen.length === 0);
    said(2); await until(() => bb.waits.size === 1, 3000);
    ck('the instant replay cutting camera 3 (said once Polaris Cam answered it): waited for, not asked here', bb.waits.size === 1 && [...bb.waits][0].cam === 2 && cam.seen.length === 0);
    const f9 = path.join(files, 'instant-replay-3.mp4'), b9 = mp4Of(840, td9 - 20e6, td9 + 8e6); fs.writeFileSync(f9, b9);
    bb.noteClip({ ok: true, cam: 2, tdUs: td9, beforeMs: 20000, afterMs: 8000, slow: 1, path: f9, startUs: td9 - 20e6, endUs: td9 + 8e6, dur: 28000 });
    await R9.cutting; await taxiIn();
    ck('its clip kept and sent for camera 3; Polaris Cam asked for none here', ups.length === 1 && ups[0].q.cam === '2' && ups[0].sha === sha(b9) && cam.seen.length === 0, ups.map((u) => u.q));
    fresh();
    toTouchdown((td) => { RP = { cam: null, ready: Promise.resolve(null), us: td, beforeMs: 20000, afterMs: 8000, slow: 1 }; }); RP = null; await bb.rec.cutting;
    ck('the instant replay cutting none after all (Polaris Cam not there for it): camera 3 cut here', cam.seen.length === 1 && cam.seen[0].j.cam === 2 && bb.rec.saved.length === 1);
    await taxiIn();
  } finally { Date.now = realNow; bb.stop(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
  const SRC = path.join(__dirname, '..', '..', 'workers', 'polaris-efb-api', 'src');
  process.removeAllListeners('warning');   /* (node:sqlite says it is experimental) */
  FQ = await import(pathToFileURL(path.join(SRC, 'foqa.js')).href); RL = await import(pathToFileURL(path.join(SRC, 'reel.js')).href);
  REEL = new RL.FlightReel({ storage: { sql: mkSql() } });
  try { await unit(); } catch (e) { ck('blackbox.js on its own: no error', false, e.stack); }
  try { await unitClips(); } catch (e) { ck('blackbox.js with Polaris Cam: no error', false, e.stack); }
  await new Promise((r) => esrv.listen(0, '127.0.0.1', r));
  const xpPort = await new Promise((r) => { const t = http.createServer(); t.listen(0, '127.0.0.1', () => { const pt = t.address().port; t.close(() => r(pt)); }); });
  fs.writeFileSync(path.join(DATA, 'cloud.json'), JSON.stringify({ key: KEY, enc: false, kid: 'K1', auto: true, cal: [1, 1] }));
  fs.writeFileSync(path.join(DATA, 'black-box.json'), JSON.stringify({ cams: [0, 2], doneMs: 6000 }));
  fs.writeFileSync(path.join(DATA, 'instant-replay.json'), JSON.stringify({ enabled: false }));
  const INFO = path.join(DATA, 'replay.json');
  await camDoor(INFO);
  const port = 28850 + Math.floor(Math.random() * 400), EXE = process.env.NAVDATA_EXE;
  const env = { ...process.env }; if (EXE) delete env.NODE_PATH;
  const argv = ['--port', String(port), '--xp-port', String(xpPort), '--xplane', XPD, '--no-link', '--idle-sec', '3', '--stay', '--data-dir', DATA, '--cloud-server', 'http://127.0.0.1:' + esrv.address().port, '--cloud-poll-sec', '1', '--replay-info', INFO];
  const nav = EXE ? spawn(path.resolve(EXE), argv, { env }) : spawn(process.execPath, [path.join(__dirname, 'main.js'), ...argv], { env });
  nav.out = ''; nav.stdout.on('data', (d) => { nav.out += d; }); nav.stderr.on('data', (d) => { nav.out += d; });
  console.log('testing ' + (EXE ? path.resolve(EXE) : path.join(__dirname, 'main.js')));
  const lastG = () => SV.gsx[SV.gsx.length - 1] || { oo: {} };
  const pos = (d) => { const p = along(d); return { la: p[0], lo: p[1] }; };
  try {
    await new Promise((r) => xsrv.listen(xpPort, '127.0.0.1', r));
    await until(() => XS.subs > 0 && SV.gsx.length, 20000);
    ck('paired, X-Plane read for the flight under way', XS.subs > 0 && SV.calls.includes('GET /api/nav/flight'));
    /* ---- the flight: parked, taxi, take-off ---- */
    set({ eng: [1, 1], pbrk: 0, gs: 4 }); await until(() => lastG().oo.OUT, 8000);
    set({ gs: 12 }); await sleep(2500);
    ck('OUT, taxiing: not recording yet', !/Black box: recording/.test(nav.out));
    set({ gs: 70, ias: 72, la: THR16[0], lo: THR16[1], flaps: 0.25 }); await sleep(1000);
    set({ gs: 140, ias: 146, theta: 7.6 }); await sleep(600);
    const LO = { us: nowUs() }; set({ gnd: 0, ra: 12, alt: 150, vs: 1400, theta: 8.2, gs: 150, ias: 152 }); await sleep(1500);
    set({ ra: 900, alt: 1040, vs: 2400, theta: 12, gear: 0, ias: 180, gs: 190, ap: 1 }); await sleep(1500);
    ck('airborne: recording (with the take-off roll before it)', /Black box: recording the flight \(5 samples a second, from \d+ s before\)/.test(nav.out), nav.out.split('\n').filter((l) => /Black box/.test(l)));
    set({ ra: 6000, alt: 6200, vs: 1800, theta: 6, ias: 250, gs: 300, flaps: 0 }); await sleep(2000);
    set({ ra: 11000, alt: 11200, vs: 0, theta: 2.5, ias: 280, gs: 330, phi: 22 }); await sleep(1500); set({ phi: 0 }); await sleep(1000);
    /* ---- the approach: fast through 1000 ft, the gear still up through 500 ft ---- */
    set({ ra: 2500, alt: 2640, vs: -900, theta: 1, ias: 190, gs: 185, ap: 0, flaps: 0.5, ...pos(-14000) }); await sleep(1500);
    set({ ra: 1150, alt: 1290, vs: -800, ias: 172, gs: 168, flaps: 0.75, ...pos(-6400) }); await sleep(1200);
    const G1000 = nowUs(); set({ ra: 980, alt: 1120, ias: 170, gs: 166, ...pos(-5400) }); await sleep(1200);
    set({ ra: 760, alt: 900, ias: 160, gs: 156, ...pos(-4300) }); await sleep(1200);
    set({ ra: 560, alt: 700, ias: 150, gs: 146, ...pos(-3200) }); await sleep(1200);
    const G500 = nowUs(); set({ ra: 480, alt: 620, ias: 145, gs: 141, ...pos(-2700) }); await sleep(1200);
    set({ gear: 1, flaps: 1 }); await sleep(400);
    set({ ra: 290, alt: 430, ias: 141, gs: 137, vs: -760, ...pos(-1600) }); await sleep(1200);
    set({ ra: 190, alt: 330, ias: 140, gs: 136, ...pos(-1050) }); await sleep(1200);
    set({ ra: 110, alt: 250, ias: 139, gs: 135, ...pos(-600) }); await sleep(1200);
    set({ ra: 55, alt: 195, ias: 140, gs: 136, theta: 3.5, ...pos(-250) }); await sleep(1200);
    set({ ra: 6, alt: 141, ias: 137, gs: 133, theta: 5, vs: -660, ...pos(380) }); await sleep(300);
    /* ---- a hard landing (-660 fpm, 1.86 G) and a bounce ---- */
    const TD = { us: nowUs(), at: Date.now() }; set({ gnd: 1, ra: 0, alt: 135, gf: 1.86, vs: -60, ...pos(420) }); await sleep(400); set({ gf: 1.1, theta: 2 }); await sleep(400);
    set({ gnd: 0, ra: 3, vs: 150, gf: 1, ...pos(520) }); await sleep(600); set({ gnd: 1, ra: 0, gf: 1.25, vs: -80, ...pos(600) }); await sleep(300);
    set({ gf: 1, vs: 0, theta: 0, sbrk: 1, ...pos(700) });
    /* rollout, taxi */
    await sleep(800); set({ gs: 80, ias: 82, ...pos(1100) }); await sleep(1200); set({ gs: 40, ias: 42, ...pos(1700) }); await sleep(1200); set({ gs: 8, ias: 16, sbrk: 0, ...pos(2000) });   // (X-Plane's ground speed in m/s: 16 kt)
    ck('the touchdown seen (the simulator\'s rate), the bounce the same one', await until(() => (nav.out.match(/Black box: touchdown -?\d+ fpm/g) || []).length === 1, 4000) && /Black box: touchdown -660 fpm/.test(nav.out), nav.out.split('\n').filter((l) => /Black box/.test(l)));
    /* ---- the landing over (6 s after the touchdown, slower than 25 kt): the recording to the server ---- */
    await until(() => SV.tel.length, 20000);
    const T = SV.tel[0] || { j: {}, A: { events: [], wantClips: [], summary: {} } }, j = T.j, A = T.A;
    ck('the landing over: sent once taxiing slower than 25 kt (6 s after the touchdown as set), as JSON, with the key', SV.tel.length === 1 && T.at - TD.at >= 6000 && T.at - TD.at < 14000 && /^application\/json/.test(T.ctype) && SV.calls.includes('POST /api/nav/reel/telemetry'), { ms: T.at - TD.at, ctype: T.ctype });
    const rows = j.samples || [], dt = rows.slice(1).map((r, i) => r[0] - rows[i][0]), mean = dt.reduce((a, b) => a + b, 0) / Math.max(1, dt.length);
    ck('5 samples a second (200 ms apart on average; each the first frame past its beat), on the recording\'s clock from 0', rows.length > 140 && rows[0][0] === 0 && Math.abs(mean - 200) < 6 && dt.every((d) => d >= 60 && d <= 350), { n: rows.length, mean, min: Math.min(...dt), max: Math.max(...dt) });
    ck('stamped on the shared clock: the recording\'s start (qpcBaseUs), and its touchdown within 0.3 s of the wheels\' (QPC)', Number.isInteger(j.qpcBaseUs) && j.qpcBaseUs < LO.us && Math.abs(j.qpcBaseUs + j.td * 1000 - TD.us) < 300000 && Math.abs(j.t0 - (Date.now() - (nowUs() - j.qpcBaseUs) / 1000)) < 1500, { td: (j.qpcBaseUs + j.td * 1000 - TD.us) / 1000 });
    const at = (us) => rows.reduce((b, r) => (Math.abs(j.qpcBaseUs + r[0] * 1000 - us) < Math.abs(j.qpcBaseUs + b[0] * 1000 - us) ? r : b), rows[0]), C = (k) => j.cols.indexOf(k);
    const s500 = at(G500 + 400000), s1000 = at(G1000 + 400000);
    ck('the values as flown: the gear up through 500 ft, fast through 1000 ft, the heading true, the aircraft', s500[C('gear')] === 0 && s500[C('ra')] === 480 && s1000[C('ias')] === 170 && Math.abs(s1000[C('hdg')] - H34) < 0.6 && j.ac === 'B738' && rows.some((r) => r[C('ap')] === 1) && rows.some((r) => r[C('sp')] === 1), { s500, s1000 });
    ck('the plan, the times, the approach speed flown (140 kt), the runway landed on (RJAA 34R, from its procedures), the simulator\'s touchdown rate', j.fid === 'OFP-88' && j.flight === 'PAW88' && j.from === 'RJTT' && j.to === 'RJAA' && j.oo.OUT && j.oo.OFF && j.vapp === 140 && j.rwy && j.rwy.id === '34R' && Math.abs(j.rwy.hdg - H34) < 0.2 && j.tdVs === -660 && /^[0-9a-f]{24}$/.test(j.k), { vapp: j.vapp, rwy: j.rwy, oo: j.oo });
    /* ---- the server's FOQA on it ---- */
    const codes = A.events.map((e) => e.code + ':' + e.sev);
    ck('FOQA: unstable at 1000 ft (amber: fast) and at 500 ft (red: gear up), a hard landing (red), the touchdown measured', codes.includes('UNSTABLE_1000:amber') && codes.includes('UNSTABLE_500:red') && codes.includes('TOUCHDOWN:red') && codes.includes('HARD_LANDING:red') && A.worst === 'red' && A.summary.tdVs === -660 && A.summary.tdG === 1.86, { codes, summary: A.summary });
    const u5 = A.events.find((e) => e.code === 'UNSTABLE_500') || {}, u1 = A.events.find((e) => e.code === 'UNSTABLE_1000') || {};
    ck('FOQA: what it says (the gear up; IAS against the approach speed)', /gear up/.test(u5.detail || '') && /IAS 1[67]\d kt \(Vapp\+\d+\)/.test(u1.detail || ''), { u1: u1.detail, u5: u5.detail });
    ck('FOQA: the touchdown on the runway (about 420 m past the threshold: not long)', Math.abs(A.summary.tdDistM - 420) < 60 && !codes.some((c) => /LONG_LANDING/.test(c)), A.summary.tdDistM);
    ck('the clips wanted: the touchdown\'s, and the approach\'s (within what Polaris Cam can cut)', A.wantClips.length >= 1 && A.wantClips.some((w) => w.code === 'TOUCHDOWN') && A.wantClips.every((w) => w.beforeMs <= 60000 && w.afterMs <= 30000), A.wantClips);
    /* ---- the clips: the touchdown's cut at once (Polaris Cam keeps a minute or so), then each moment wanted, sent on ---- */
    const nWant = A.wantClips.length * 2;
    await until(() => /Black box: \d+ of \d+ clips? sent with the flight/.test(nav.out), 30000);
    const asked = CAM.seen.filter((s) => s.url === '/replay/clip'), bodies = asked.map((s) => JSON.parse(s.body));
    ck('Polaris Cam asked with its token and no Origin, on 127.0.0.1', asked.length >= 2 && asked.every((s) => s.headers.authorization === 'Bearer ' + CAM.token && s.headers.origin === undefined && /^127\.0\.0\.1:\d+$/.test(s.headers.host)), asked.length);
    const cut = asked.slice(0, 2), cutB = bodies.slice(0, 2);
    ck('the touchdown\'s clip asked at once (not when the flight is sent), for cameras 1 and 3 (black-box.json; one after the other, as Polaris Cam answers): the 20 s before and the 8 s after the wheels, on the shared clock', cut.length === 2 && cut[0].at - TD.at < 1500 && cut[0].at < T.at && cut[1].at - TD.at < 12000 && cutB.map((b) => b.cam).join() === '0,2' && cutB.every((b) => b.before_ms === 20000 && b.after_ms === 8000 && b.slow === 1 && Math.abs(b.touchdown_qpc_us - TD.us) < 300000), { cut: cut.map((s) => s.at - TD.at), cutB, wheels: TD.us });
    ck('the touchdown\'s clips kept with the recording, said in the log', /Black box: the touchdown's clip from camera 1 kept \(28\.0 s\)/.test(nav.out) && /Black box: the touchdown's clip from camera 3 kept \(28\.0 s\)/.test(nav.out), nav.out.split('\n').filter((l) => /clip from camera/.test(l)));
    /* each moment wanted: the touchdown's clip when it shows the moment's window (within 1 s), else Polaris Cam asked
       (it still has it: the flight was sent seconds after the touchdown) */
    const later = asked.slice(2), laterB = bodies.slice(2), reused = +((nav.out.match(/clips? sent with the flight \((\d+) cut at the touchdown\)/) || [])[1] || 0);
    ck('then each moment wanted, for each camera: the touchdown\'s clip, or asked of Polaris Cam on the shared clock, its window as wanted', later.length + reused === nWant && laterB.every((b) => A.wantClips.some((w) => Math.abs(b.touchdown_qpc_us - (j.qpcBaseUs + w.t * 1000)) < 2 && b.before_ms === w.beforeMs && b.after_ms === w.afterMs && b.slow === 1)), { later: laterB, reused, nWant });
    const tdW = A.wantClips.find((w) => w.code === 'TOUCHDOWN'), tdClips = SV.clips.filter((c) => c.ev === tdW.evId);
    ck('the touchdown\'s clips sent on (each camera), as video/mp4, the very files Polaris Cam made, their start on the recording\'s clock and length', tdClips.length === 2 && tdClips.every((c) => c.ct === 'video/mp4' && c.id === T.id && CAM.files.some((f) => f.sha === c.sha && f.cam === c.cam)) && tdClips.every((c) => { const f = CAM.files.find((x) => x.sha === c.sha); return Math.abs(c.t0 - (f.start - j.qpcBaseUs) / 1000) <= 1 && Math.abs(c.dur - (f.end - f.start) / 1000) <= 1; }), tdClips);
    const missing = later.filter((s) => s.status === 404).length;
    ck('each clip sent one Polaris Cam made; a moment it no longer kept, said and skipped', SV.clips.every((c) => CAM.files.some((f) => f.sha === c.sha)) && SV.clips.length + missing === nWant && (missing === 0 || /Polaris Cam: no pictures of camera/.test(nav.out)) && new RegExp('Black box: ' + SV.clips.length + ' of ' + nWant + ' clips? sent').test(nav.out), { clips: SV.clips.length, files: CAM.files.length, missing });
    const tdC = tdClips[0] || {}, tdRel = tdW.t;
    ck('the clip and the values line up: the touchdown inside the clip, where the recording has it; the window as wanted (a kept clip within 1 s of it)', tdC.t0 < tdRel && tdC.t0 + tdC.dur > tdRel && tdC.t0 <= tdRel - tdW.beforeMs + 1050 && tdC.t0 + tdC.dur >= tdRel + tdW.afterMs - 1050, { t0: tdC.t0, dur: tdC.dur, td: tdRel, before: tdW.beforeMs });
    /* ---- on the server: the reel, its telemetry and clips in R2, as the admin's Black Box Theater reads them ---- */
    const kept = REEL.call({ op: 'get', id: T.id }).reel || {}, keptClips = JSON.parse(kept.clips || '[]'), tel = R2.get(RL.telKey(T.id));
    const doc = tel ? JSON.parse(tel.v.toString('utf8')) : { rows: [] };
    ck('on the server: the reel (this pilot\'s, red), its telemetry in R2 (every sample, the shared clock\'s start), each clip in R2 as video/mp4', kept.u === 'PAW0006' && kept.worst === 'red' && kept.flight === 'PAW88' && doc.rows.length === rows.length && doc.qpcBaseUs === j.qpcBaseUs && keptClips.length === SV.clips.length && SV.clips.every((c) => { const o = R2.get(RL.clipKey(T.id, c.ev, c.cam)); return o && o.ct === 'video/mp4' && crypto.createHash('sha256').update(o.v).digest('hex') === c.sha; }), { u: kept.u, worst: kept.worst, rows: doc.rows.length, clips: keptClips });
    const cu = new URL('https://efb-api.test/admin/api/reels/' + T.id + '/clip/' + tdW.evId + '/0'), part = await RL.reelsAdmin(new Request(cu, { headers: { Range: 'bytes=0-11' } }), cu, cu.pathname, ENV, 'fw@test', false);
    ck('the admin\'s player can stream it: 206, the first 12 bytes (… ftyp)', part.status === 206 && Buffer.from(await part.arrayBuffer()).toString('latin1', 4, 8) === 'ftyp' && part.headers.get('Accept-Ranges') === 'bytes', part.status);
    /* ---- taxi in, parked: IN; nothing more sent; X-Plane let go ---- */
    set({ gs: 0, ias: 0, eng: [0, 0], pbrk: 1 }); await until(() => lastG().oo.IN, 12000);
    await sleep(2500);
    ck('IN stamped; the flight sent once only (not again at IN), no recording since', !!lastG().oo.IN && SV.tel.length === 1 && (nav.out.match(/Black box: recording the flight/g) || []).length === 1, { tel: SV.tel.length, oo: lastG().oo });
    ck('Navdata\'s log: the recording, the touchdown, the flight sent with its FOQA, the clips', /Black box: the landing is over \(taxiing\): sending the flight \(\d+ samples/.test(nav.out) && /Black box: the flight sent \(FOQA: red · .*HARD_LANDING/.test(nav.out), nav.out.split('\n').filter((l) => /Black box/.test(l)));

    /* ---- a second flight: the server away at first (sent again), then Polaris Cam closed: the flight without video ---- */
    SV.flight = { fid: 'OFP-89', flight: 'PAW89', from: 'RJAA', to: 'RJTT', at: Date.now() }; SV.oo = {}; SV.refuseTel = 1;
    await until(() => !lastG().oo.IN && lastG().fid === 'OFP-89', 10000);
    set({ eng: [1, 1], pbrk: 0, gs: 10 }); await until(() => lastG().oo.OUT, 8000);
    CAM.srv.close(); fs.unlinkSync(INFO); const seen0 = CAM.seen.length;
    set({ gs: 140, ias: 146 }); await sleep(500); set({ gnd: 0, ra: 50, vs: 1500, gear: 1 }); await sleep(11500);
    set({ ra: 40, vs: -300, ias: 135, gs: 130 }); await sleep(800); set({ gnd: 1, ra: 0, gf: 1.12, vs: -20 }); await sleep(400); set({ gf: 1, gs: 8, ias: 16, vs: 0 });
    await until(() => SV.tel.length === 2, 30000);
    ck('the server away at first (503): sent again, 10 s later, with the same key', SV.tel.length === 2 && SV.tel[1].j.k !== SV.tel[0].j.k && SV.calls.filter((c) => c === 'POST /api/nav/reel/telemetry').length === 3 && SV.tel[1].j.fid === 'OFP-89', SV.calls.filter((c) => /reel/.test(c)));
    await until(() => /Polaris Cam is not running, or its replay is off/.test(nav.out), 8000);
    ck('Polaris Cam closed: said once, nothing asked of it (nor at the touchdown), the flight kept without video; Navdata still running', /Black box: Polaris Cam is not running, or its replay is off \(no .*replay\.json\): the flight is kept without video/.test(nav.out) && (nav.out.match(/Black box: Polaris Cam is not running/g) || []).length === 1 && !/no clip of the touchdown/.test(nav.out) && CAM.seen.length === seen0 && nav.exitCode === null, nav.out.split('\n').filter((l) => /Black box/.test(l)).slice(-3));
    ck('no error in Navdata', !/Error \(kept running\)/.test(nav.out), nav.out.split('\n').filter((l) => /Error/.test(l)));
  } catch (e) { ck('no error', false, e.stack); }
  finally { try { nav.kill(); } catch (e) { /* gone */ } try { CAM.srv.close(); } catch (e) { /* closed */ } }
  if (!ok) console.log('--- Polaris Navdata said:\n' + nav.out + '\n--- its files: ' + DATA);
  else { await until(() => nav.exitCode !== null || nav.signalCode !== null, 3000); for (const d of [DATA, XPD]) try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* in use */ } }
  console.log(ok ? 'ALL OK' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
})();

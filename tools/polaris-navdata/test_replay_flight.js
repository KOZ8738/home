/* Black Box Theater, phase 1 (replay.js), over a whole flight: Polaris Navdata against a stand-in X-Plane (parked,
   taxi, a bump on the takeoff roll, takeoff, climb, cruise, approach, a touchdown with a bounce, rollout, taxi; then
   circuits), a stand-in OBS (with a REPLAY scene, no "Polaris Replay" source at first), a stand-in desk, and Polaris
   Cam's replay door: the real one when POLARIS_CAM_REPLAY_TEST_EXE names polaris-cam-replay-test.exe (its --serve mode:
   H.264 from this PC's encoder, the .mp4 from Polaris Cam's own muxer), or one played here. Between Navdata and it, a
   go-between that keeps what Navdata sent (the token, no Origin, the touchdown's time).
   node test_replay_flight.js */
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { DR } = require('./xplane');
let ok = true; const ck = (name, cond, extra) => { ok = ok && !!cond; console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 500) : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(50); } return fn(); };
const KEY = 'nk.eyJ1IjoiUEFXMDAwNiJ9.c2lnbmF0dXJl', PW = 'obs-secret-7';
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64');
/* the shared clock, as Navdata and Polaris Cam read it */
const nowUs = () => Number(process.hrtime.bigint() / 1000n);
const CFG = { delayMs: 3000, beforeMs: 3000, afterMs: 1500, airMs: 5000, gapMs: 12000 };

/* ---- replay.js on its own: the settings, what is a touchdown, and the director's TAKE at the worst moment ---- */
async function unit() {
  const { Replay, settings, DEFAULTS, pickCam } = require('./replay');
  const s = settings({ enabled: false, scene: 'X', cam: 7, delayMs: -5, beforeMs: '9', afterMs: 1e9, slow: 2.6, airMs: 1, gapMs: null });
  ck('settings: the defaults (12 s after the touchdown; 20 s before, 8 s after; Polaris Cam\'s camera; REPLAY, “Polaris Replay”)', DEFAULTS.enabled === true && DEFAULTS.scene === 'REPLAY' && DEFAULTS.source === 'Polaris Replay' && DEFAULTS.cam === null && DEFAULTS.delayMs === 12000 && DEFAULTS.beforeMs === 20000 && DEFAULTS.afterMs === 8000);
  ck('settings: from the file only what is right, each kept in its range', s.enabled === false && s.scene === 'X' && s.cam === 3 && s.delayMs === 0 && s.beforeMs === 20000 && s.afterMs === 30000 && s.slow === 3 && s.airMs === 1000 && s.gapMs === 60000 && settings(null).scene === 'REPLAY' && settings([1]).cam === null && settings({ cam: '2' }).cam === null, s);
  /* the camera: Polaris Cam's first (its 落地重播 choice); the file's while Polaris Cam keeps it; camera 1 when it did not say */
  const pk = (w, c) => pickCam(w, c).cam;
  ck('the camera: Polaris Cam\'s first; the file\'s while Polaris Cam keeps it, else Polaris Cam\'s; with no word from Polaris Cam (or none kept), the file\'s or camera 1',
    pk(null, [2]) === 2 && pk(null, [3, 1]) === 3 && pk(1, [3, 1]) === 1 && pk(0, [2]) === 2 && pk(null, null) === 0 && pk(3, null) === 3 && pk(null, []) === 0 && pk(2, []) === 2
    && /is not kept by Polaris Cam/.test(pickCam(0, [2]).why) && /did not say/.test(pickCam(null, null).why) && /keeps no camera/.test(pickCam(null, []).why));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnd-replay-unit-')), logs = [];
  const obs = { on: true, st: 'on', reqs: [], req: async (t, d) => { obs.reqs.push({ t, d }); return {}; } };
  const desk = { scenes: ['A', 'B', 'REPLAY'], pgm: 'A', lastTake: 0, held: false, sent: [], gate: null,
    hold(on) { this.held = on; return ''; }, send(m) { this.sent.push(m); },
    put(name) { return new Promise((r) => { const go = () => { this.pgm = name; r(''); }; if (this.gate) this.gate.push(go); else go(); }); } };
  const R = new Replay({ log: (m) => logs.push(m), obs, desk, info: path.join(dir, 'none.json'), dir, changed() {} }); clearInterval(R.tick);
  /* what is a touchdown: frames on a clock of their own */
  const realNow = Date.now; let clock = 1e12; Date.now = () => clock;
  const hits = []; const touchdown = R.touchdown; R.touchdown = (f, p, now) => { hits.push(now); R.lastTd = now; };
  const feed = (ms, f, every = 100) => { for (let t = 0; t < ms; t += every) { clock += every; R.onFrame(f); } };
  const air = { g: 0, ias: 140, vs: -600 }, ground = (ias) => ({ g: 1, ias, vs: 0, gf: 1.2 });
  try {
    feed(3000, ground(0)); feed(2000, ground(80)); feed(400, { g: 0, ias: 85 }); feed(500, ground(90));
    ck('touchdown: none on the ground, nor for a bump on the takeoff roll (0.4 s in the air)', hits.length === 0, hits.length);
    feed(12000, air); feed(300, ground(130));
    ck('touchdown: after 12 s in the air, on the ground faster than 40 kt', hits.length === 1);
    feed(1000, air); feed(1000, ground(120)); feed(3000, air); feed(1000, ground(110));
    ck('touchdown: a bounce (1 s up), and a touch-and-go within 60 s, are the same one', hits.length === 1, hits.length);
    clock += 61000; feed(15000, { g: 0, ias: 35, vs: -300 }); feed(500, ground(30));
    ck('touchdown: none at 35 kt in the air before it (a helicopter, a slow hop)', hits.length === 1, hits.length);
    feed(15000, air); clock += 3000; feed(500, ground(130));
    ck('touchdown: none across 3 s without values (the simulator paused, a flight loaded)', hits.length === 1, hits.length);
    feed(15000, air); feed(500, ground(130));
    ck('touchdown: the next landing, more than 60 s after', hits.length === 2, hits.length);
  } finally { Date.now = realNow; R.touchdown = touchdown; }
  /* the director's TAKE while OBS is switching to the replay */
  const mk = () => ({ id: 1, at: Date.now() - 1000, us: 0, vs: -150, g: 1.25, cfg: { ...R.cfg }, state: 'clip', clip: { path: path.join(dir, 'x.mp4'), dur: 400, frames: 12 }, timer: null });
  desk.gate = []; let T = mk(); R.td = T; const playing = R.play(T);
  await until(() => desk.gate.length, 2000);
  desk.lastTake = Date.now(); R.take(); desk.gate.shift()(); await playing;
  ck('a TAKE while OBS switches to the replay: it ends there, the desk told once, the auto director let go', R.onAir === null && R.td === null && !desk.held && desk.sent.length === 1 && desk.sent[0].on === false, desk.sent);
  /* a new touchdown while a replay is on air: that one ends (back to the scene before), this one comes */
  desk.gate = null; desk.sent = []; desk.pgm = 'B'; desk.lastTake = 0; T = mk(); R.td = T; await R.play(T);
  ck('(on air)', R.onAir === T && desk.held && desk.pgm === 'REPLAY' && desk.sent[0].on === true);
  R.lastTd = 0; R.touchdown({ g: 1, gf: 1.1, tdv: -90 }, { g: 0, ias: 130, vs: -90, gf: 1 }, Date.now()); await sleep(50);
  ck('a new touchdown while a replay is on air: it ends (back to B, the desk told), the auto director let go, the new one asked for', R.onAir === null && !desk.held && desk.pgm === 'B' && desk.sent.some((m) => m.on === false) && logs.some((l) => /Polaris Cam is not running/.test(l)), { sent: desk.sent, pgm: desk.pgm });
  R.stop();
  /* the director's TAKE while Polaris Cam is still being asked which camera it keeps (it answers late): the replay
     is off, yet its camera still said (cutting().ready: the black box waits on it), the clip still told */
  const tok = crypto.randomBytes(16).toString('hex'), slow = http.createServer((q, r) => {
    const send = (s, o) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify(o)); };
    if (q.headers.authorization !== 'Bearer ' + tok) return send(401, { ok: false });
    if (q.url === '/replay/status') return setTimeout(() => send(200, { ok: true, app: 'Polaris Cam', cams: [1] }), 400);
    send(404, { ok: false, error: 'no pictures of camera 2 kept for that time' });
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const slowInfo = path.join(dir, 'slow-replay.json'), told = []; fs.writeFileSync(slowInfo, JSON.stringify({ port: slow.address().port, token: tok }));
  desk.pgm = 'A'; desk.lastTake = 0;
  const R2 = new Replay({ log: () => {}, obs, desk, info: slowInfo, dir, changed() {}, clip: (c) => told.push(c) }); clearInterval(R2.tick);
  R2.touchdown({ g: 1, gf: 1.2, tdv: -150 }, { g: 0, ias: 130, vs: -150, gf: 1 }, Date.now());
  const rp = R2.cutting(); desk.lastTake = Date.now(); R2.take();
  const said = await Promise.race([rp.ready, sleep(5000).then(() => 'never')]);
  await until(() => told.length, 3000);
  ck('a TAKE before Polaris Cam said which camera it keeps: the replay off, its camera still said (camera 2), the clip told to the black box once', rp.cam === null && R2.td === null && said === 1 && told.length === 1 && told[0].cam === 1 && told[0].ok === false, { said, told });
  R2.stop(); slow.close(); fs.rmSync(dir, { recursive: true, force: true });
}

/* ---- an .mp4, read back: every box, avcC, the samples by their AVCC lengths ---- */
function readMp4(b) {
  const boxes = (s, e) => { const out = []; let i = s; while (i + 8 <= e) { const n = b.readUInt32BE(i), t = b.toString('latin1', i + 4, i + 8); if (n < 8 || i + n > e) throw new Error('the box ' + t + ' runs over'); out.push({ t, s: i, e: i + n, p: i + 8 }); i += n; } if (i !== e) throw new Error('bytes after the last box'); return out; };
  const kid = (L, t) => { const x = L.find((y) => y.t === t); if (!x) throw new Error('no ' + t); return x; };
  const R = {}, top = boxes(0, b.length); R.top = top.map((x) => x.t); R.brand = b.toString('latin1', 8, 12);
  const moov = kid(top, 'moov'), mdat = kid(top, 'mdat'), M = boxes(moov.p, moov.e), mvhd = kid(M, 'mvhd');
  R.movieScale = b.readUInt32BE(mvhd.p + 12); R.movieDur = b.readUInt32BE(mvhd.p + 16);
  const trak = kid(M, 'trak'), T = boxes(trak.p, trak.e), tkhd = kid(T, 'tkhd'); R.w = b.readUInt32BE(tkhd.p + 76) >>> 16; R.h = b.readUInt32BE(tkhd.p + 80) >>> 16;
  const mdia = kid(T, 'mdia'), D = boxes(mdia.p, mdia.e), mdhd = kid(D, 'mdhd'), hdlr = kid(D, 'hdlr');
  R.scale = b.readUInt32BE(mdhd.p + 12); R.dur = b.readUInt32BE(mdhd.p + 16); R.handler = b.toString('latin1', hdlr.p + 8, hdlr.p + 12);
  const minf = kid(D, 'minf'), I = boxes(minf.p, minf.e); kid(I, 'vmhd'); const dinf = kid(I, 'dinf'); kid(boxes(dinf.p, dinf.e), 'dref');
  const stbl = kid(I, 'stbl'), S = boxes(stbl.p, stbl.e), stsd = kid(S, 'stsd');
  const avc1 = kid(boxes(stsd.p + 8, stsd.e), 'avc1'), avcC = kid(boxes(avc1.s + 86, avc1.e), 'avcC');
  R.ew = b.readUInt16BE(avc1.s + 32); R.eh = b.readUInt16BE(avc1.s + 34);
  let i = avcC.p; if (b[i] !== 1) throw new Error('avcC version ' + b[i]);
  R.lengthSize = (b[i + 4] & 3) + 1; R.sps = []; R.pps = [];
  for (let k = 0, n = b[i + 5] & 31, at = i + 6; k <= n; k++) {
    if (k === n) { i = at; break; }
    const L = b.readUInt16BE(at); R.sps.push(b.subarray(at + 2, at + 2 + L)); at += 2 + L;
  }
  for (let k = 0, n = b[i], at = i + 1; k < n; k++) { const L = b.readUInt16BE(at); R.pps.push(b.subarray(at + 2, at + 2 + L)); at += 2 + L; }
  const stts = kid(S, 'stts'), stss = kid(S, 'stss'), stsc = kid(S, 'stsc'), stsz = kid(S, 'stsz'), stco = kid(S, 'stco');
  R.durations = []; for (let k = 0, n = b.readUInt32BE(stts.p + 4); k < n; k++) for (let c = 0, cnt = b.readUInt32BE(stts.p + 8 + k * 8); c < cnt; c++) R.durations.push(b.readUInt32BE(stts.p + 12 + k * 8));
  R.sync = []; for (let k = 0, n = b.readUInt32BE(stss.p + 4); k < n; k++) R.sync.push(b.readUInt32BE(stss.p + 8 + k * 4));
  R.perChunk = b.readUInt32BE(stsc.p + 4) === 1 ? b.readUInt32BE(stsc.p + 12) : 0;
  R.sizes = []; if (b.readUInt32BE(stsz.p + 4) === 0) for (let k = 0, n = b.readUInt32BE(stsz.p + 8); k < n; k++) R.sizes.push(b.readUInt32BE(stsz.p + 12 + k * 4));
  R.chunks = b.readUInt32BE(stco.p + 4); R.offset = b.readUInt32BE(stco.p + 8); R.mdatAt = mdat.p;
  R.units = []; let at = R.offset;
  for (const n of R.sizes) { const end = at + n, u = []; while (at < end) { const L = b.readUInt32BE(at); if (!L || at + 4 + L > end) throw new Error('an AVCC length past its sample'); u.push(b[at + 4] & 31); at += 4 + L; } R.units.push(u); }
  R.whole = at === mdat.e;
  return R;
}
/* the stand-in Polaris Cam's .mp4 (its pictures are not real H.264: only the real Polaris Cam's are; the boxes are) */
function makeMp4(n, frameUs, w, h) {
  const box = (t, ...p) => { const body = Buffer.concat(p), head = Buffer.alloc(8); head.writeUInt32BE(8 + body.length); head.write(t, 4, 'latin1'); return Buffer.concat([head, body]); };
  const u32 = (...v) => { const x = Buffer.alloc(4 * v.length); v.forEach((y, i) => x.writeUInt32BE(y >>> 0, i * 4)); return x; };
  const u16 = (...v) => { const x = Buffer.alloc(2 * v.length); v.forEach((y, i) => x.writeUInt16BE(y & 0xffff, i * 2)); return x; };
  const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xda, 0x02, 0x80, 0xbf, 0xe5]), pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  const samples = []; for (let i = 0; i < n; i++) { const slice = Buffer.concat([Buffer.from([i % 30 === 0 ? 0x65 : 0x41]), crypto.randomBytes(200)]); samples.push(Buffer.concat([u32(slice.length), slice])); }
  const d = Math.round(frameUs * 0.09), total = d * n;
  const avcC = box('avcC', Buffer.from([1, 0x42, 0xc0, 0x1e, 0xff, 0xe1]), u16(sps.length), sps, Buffer.from([1]), u16(pps.length), pps);
  const avc1 = box('avc1', Buffer.alloc(6), u16(1), Buffer.alloc(16), u16(w, h), u32(0x480000, 0x480000, 0), u16(1), Buffer.alloc(32), u16(0x18, 0xffff), avcC);
  const keys = []; for (let i = 0; i < n; i += 30) keys.push(i + 1);
  const stbl = (off) => box('stbl', box('stsd', u32(0, 1), avc1), box('stts', u32(0, 1, n, d)), box('stss', u32(0, keys.length, ...keys)), box('stsc', u32(0, 1, 1, n, 1)), box('stsz', u32(0, 0, n, ...samples.map((s) => s.length))), box('stco', u32(0, 1, off)));
  const moov = (off) => box('moov', box('mvhd', u32(0, 0, 0, 1000, Math.round(total / 90)), u32(0x10000), u16(0x100, 0), Buffer.alloc(8), u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000), Buffer.alloc(24), u32(2)),
    box('trak', box('tkhd', u32(3, 0, 0, 1, 0, Math.round(total / 90)), Buffer.alloc(8), u16(0, 0, 0, 0), u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000), u32(w << 16, h << 16)),
      box('mdia', box('mdhd', u32(0, 0, 0, 90000, total), u16(0x55c4, 0)), box('hdlr', u32(0, 0), Buffer.from('vide'), Buffer.alloc(12), Buffer.from('VideoHandler\0')),
        box('minf', box('vmhd', u32(1), Buffer.alloc(8)), box('dinf', box('dref', u32(0, 1), box('url ', u32(1)))), stbl(off)))));
  const ftyp = box('ftyp', Buffer.from('isom'), u32(0x200), Buffer.from('isomiso2avc1mp41'));
  const off = ftyp.length + moov(0).length + 8;
  return Buffer.concat([ftyp, moov(off), box('mdat', ...samples)]);
}

/* ---- OBS: a REPLAY scene, no Media Source for it yet ---- */
const O = { scenes: ['CAM 1 · Centre', 'CAM 2 · Captain', 'CAM 3 · Tower', 'REPLAY'], pgm: 'CAM 1 · Centre', inputs: {}, socks: new Set(), reqs: [], pgmLog: [] };
const osrv = http.createServer(), ow = new WebSocketServer({ server: osrv });
ow.on('connection', (w) => {
  O.socks.add(w); w.on('close', () => O.socks.delete(w));
  const salt = crypto.randomBytes(8).toString('base64'), challenge = crypto.randomBytes(8).toString('base64');
  w.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.4', rpcVersion: 1, authentication: { salt, challenge } } }));
  w.on('message', (m) => {
    const j = JSON.parse(String(m)), d = j.d || {};
    if (j.op === 1) { if (d.authentication !== sha(sha(PW + salt) + challenge)) { w.close(4009, 'Authentication failed.'); return; } w.ident = true; w.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })); return; }
    if (j.op !== 6 || !w.ident) return;
    const t = d.requestType, q = d.requestData || {}; O.reqs.push({ t, q, at: Date.now() });
    const ans = (data, okk = true, comment, code) => w.send(JSON.stringify({ op: 7, d: { requestType: t, requestId: d.requestId, requestStatus: { result: okk, code: okk ? 100 : code || 600, comment }, responseData: data } }));
    const ev = (type, data) => { for (const s of O.socks) if (s.ident) s.send(JSON.stringify({ op: 5, d: { eventType: type, eventIntent: 4, eventData: data } })); };
    if (t === 'GetSceneList') return ans({ currentProgramSceneName: O.pgm, currentPreviewSceneName: null, scenes: O.scenes.map((n, i) => ({ sceneIndex: O.scenes.length - 1 - i, sceneName: n })).reverse() });
    if (t === 'SetCurrentProgramScene') { if (!O.scenes.includes(q.sceneName)) return ans({}, false, 'No source was found by the name of `' + q.sceneName + '`.'); O.pgm = q.sceneName; O.pgmLog.push({ name: O.pgm, at: Date.now(), us: nowUs() }); ans({}); return ev('CurrentProgramSceneChanged', { sceneName: O.pgm }); }
    if (t === 'SetInputSettings') { const x = O.inputs[q.inputName]; if (!x) return ans({}, false, 'No source was found by the name of `' + q.inputName + '`.', 600); x.settings = q.overlay === false ? { ...q.inputSettings } : { ...x.settings, ...q.inputSettings }; return ans({}); }
    if (t === 'CreateInput') { if (O.inputs[q.inputName]) return ans({}, false, 'A source already exists by that input name.', 601); if (!O.scenes.includes(q.sceneName)) return ans({}, false, 'No scene.', 600); O.inputs[q.inputName] = { kind: q.inputKind, scene: q.sceneName, settings: { ...q.inputSettings } }; return ans({ inputUuid: 'u-1', sceneItemId: 7 }); }
    if (t === 'GetVideoSettings') return ans({ baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 });
    if (t === 'SetSceneItemTransform') return ans({});
    if (t === 'GetSourceScreenshot') return ans({ imageData: 'data:image/jpg;base64,' + Buffer.from(q.sourceName).toString('base64') });
    if (t === 'GetStreamStatus') return ans({ outputActive: false, outputReconnecting: false, outputDuration: 0, outputCongestion: 0, outputBytes: 0, outputSkippedFrames: 0, outputTotalFrames: 0 });
    if (t === 'GetRecordStatus') return ans({ outputActive: false, outputPaused: false, outputDuration: 0, outputBytes: 0 });
    if (t === 'GetStats') return ans({ cpuUsage: 3.4, activeFps: 30, renderSkippedFrames: 0, renderTotalFrames: 9000, outputSkippedFrames: 0, outputTotalFrames: 9000 });
    ans({}, false, 'Not in this stand-in');
  });
});
const reqs = (t) => O.reqs.filter((r) => r.t === t);

/* ---- X-Plane's Web API ---- */
const ID = Object.fromEntries(DR.map((d, i) => [d[1], 800 + i])), KEYOF = Object.fromEntries(DR.map((d, i) => [800 + i, d[0]]));
const V = { theta: 0, phi: 0, psi: 70, mpsi: 73, hpath: 70, ias: 0, ias2: 0, tas: 0, gs: 0, vs: 0, alt: 28, baro: 29.92, ra: 0, slip: 0, mach: 0, gnd: 1, la: 22.3100, lo: 113.8950, oat: 24, wsp: 5, wd: 80, gf: 1, pbrk: 1, fob: 30000, eng: [1, 1], icao: Buffer.from('A321').toString('base64') };
const XS = { subs: 0, socks: new Set() };
const xsrv = http.createServer((q, r) => { const u = new URL(q.url, 'http://x');
  if (u.pathname === '/api/capabilities') return r.end(JSON.stringify({ api: { versions: ['v1', 'v2'] }, 'x-plane': { version: '12.2.0' } }));
  const nm = u.searchParams.get('filter[name]'); if (ID[nm]) return r.end(JSON.stringify({ data: [{ id: ID[nm], name: nm }] })); r.statusCode = 404; r.end('{}'); });
const xw = new WebSocketServer({ noServer: true }); xsrv.on('upgrade', (q, s, h) => xw.handleUpgrade(q, s, h, (w) => xw.emit('connection', w)));
xw.on('connection', (w) => { XS.socks.add(w); w.sub = false; w.on('close', () => XS.socks.delete(w));
  w.on('message', (m) => { const j = JSON.parse(String(m)); if (j.type === 'dataref_subscribe_values') { w.sub = true; XS.subs++; } if (j.type === 'dataref_unsubscribe_values') w.sub = false; w.send(JSON.stringify({ type: 'result', req_id: j.req_id, success: true })); }); });
setInterval(() => { for (const w of XS.socks) if (w.sub) { const data = {}; for (const [id, k] of Object.entries(KEYOF)) data[id] = V[k]; w.send(JSON.stringify({ type: 'dataref_update_values', data })); } }, 100).unref();
const set = (o) => Object.assign(V, o);

/* ---- the EFB server and the desk (played here) ---- */
const SV = { desk: false, pc: null, m: [] };
const esrv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
  const p = q.url.split('?')[0], send = (o, s = 200) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify(o)); };
  if (q.headers.authorization !== 'Bearer ' + KEY) return send({ error: 'Not paired' }, 401);
  if (p === '/api/nav/ticket') return send({ ticket: 'T9' });
  if (p === '/api/nav/flight') return send({ flight: null, oo: {}, want: [], desk: SV.desk });
  if (p === '/api/nav/gsx' || p === '/api/nav/navproc' || p === '/api/nav/live') return send({ ok: true });
  send({ error: 'Not found' }, 404); }); });
const ew = new WebSocketServer({ noServer: true });
esrv.on('upgrade', (q, s, h) => { if (!q.url.startsWith('/api/nav/desk/ws')) { s.destroy(); return; } ew.handleUpgrade(q, s, h, (w) => { SV.pc = w; w.on('close', () => { if (SV.pc === w) SV.pc = null; }); w.on('message', (m) => SV.m.push({ ...JSON.parse(String(m)), at: Date.now() })); }); });
const toPc = (o) => SV.pc && SV.pc.send(JSON.stringify(o));
const got = (t, f) => SV.m.filter((x) => x.t === t && (!f || f(x)));

/* ---- Polaris Cam's replay door: the real one, or one played here; and the go-between Navdata talks to ---- */
/* (seen: the clips asked; status: the cameras asked; mock.cams: those the one played here keeps) */
const CAM = { seen: [], status: [], backend: null, token: '', exe: process.env.POLARIS_CAM_REPLAY_TEST_EXE || '', proc: null, out: '', mock: { clips: 0, cams: [0] } };
function mockCam(dir, infoFile) {
  const token = crypto.randomBytes(16).toString('hex');
  const srv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', async () => {
    const send = (o, s = 200) => { r.statusCode = s; r.setHeader('Content-Type', 'application/json'); r.setHeader('Connection', 'close'); r.end(JSON.stringify(o)); };
    if (q.headers.origin !== undefined) return send({ ok: false, error: 'requests from web pages are not taken' }, 403);
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(q.headers.host || ''))) return send({ ok: false, error: 'only 127.0.0.1 is served' }, 403);
    if (q.headers.authorization !== 'Bearer ' + token) return send({ ok: false, error: 'the token is missing or wrong' }, 401);
    if (q.method === 'GET' && q.url === '/replay/status') return send({ ok: true, app: 'Polaris Cam', pid: process.pid, qpc_us: nowUs(), cams: CAM.mock.cams });
    if (q.method !== 'POST' || q.url !== '/replay/clip') return send({ ok: false, error: 'not found' }, 404);
    let j; try { j = JSON.parse(b); } catch (e) { return send({ ok: false, error: 'not JSON' }, 400); }
    if (!CAM.mock.cams.includes(j.cam)) return send({ ok: false, error: 'no pictures of camera ' + (j.cam + 1) + ' kept for that time' }, 404);
    const td = j.touchdown_qpc_us, before = j.before_ms * 1000, after = j.after_ms * 1000, slow = j.slow || 1;
    while (nowUs() < td + after + 100000) await sleep(20);
    const start = Math.floor((td - before) / 1e6) * 1e6, end = td + after, n = Math.round((end - start) / 33333) + 1;
    const file = path.join(dir, 'replay-mock-' + (++CAM.mock.clips) + '-cam' + (j.cam + 1) + '.mp4');
    fs.writeFileSync(file, makeMp4(n, 33333 * slow, 640, 360));
    send({ ok: true, path: file, frames: n, keyframes: Math.ceil(n / 30), duration_ms: Math.round(n * 33.333 * slow), cam: j.cam, start_qpc_us: start, end_qpc_us: start + n * 33333, touchdown_qpc_us: td, width: 640, height: 360, slow });
  }); });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(infoFile, JSON.stringify({ port: srv.address().port, token, pid: process.pid })); res({ port: srv.address().port, token, close: () => srv.close() }); }));
}
async function realCam(dir, infoFile) {
  const c = spawn(path.resolve(CAM.exe), ['--serve', infoFile, dir, '900'], { windowsHide: true }); CAM.proc = c;
  c.stdout.on('data', (d) => { CAM.out += d; }); c.stderr.on('data', (d) => { CAM.out += d; });
  await until(() => /serving \d+/.test(CAM.out) && fs.existsSync(infoFile), 20000);
  const j = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
  return { port: j.port, token: j.token, close: () => { try { fs.writeFileSync(infoFile + '.stop', ''); } catch (e) { /* gone */ } } };
}
/* what Navdata sends, kept, and passed on as it is (but to the door's own Host) */
function goBetween(infoFile) {
  const srv = http.createServer((q, r) => { const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', () => {
    const body = Buffer.concat(parts), seen = { method: q.method, url: q.url, headers: { ...q.headers }, body: body.toString('utf8'), at: Date.now(), us: nowUs() };
    (q.url === '/replay/status' ? CAM.status : CAM.seen).push(seen);
    const B = CAM.backend, headers = { ...q.headers, host: '127.0.0.1:' + B.port };
    const f = http.request({ host: '127.0.0.1', port: B.port, path: q.url, method: q.method, headers, agent: false }, (a) => {
      const back = []; a.on('data', (d) => back.push(d)); a.on('end', () => { const t = Buffer.concat(back); seen.status = a.statusCode; seen.answer = t.toString('utf8'); seen.answeredAt = Date.now(); r.writeHead(a.statusCode, { 'Content-Type': 'application/json', 'Content-Length': t.length, Connection: 'close' }); r.end(t); });
    });
    f.on('error', (e) => { seen.status = 502; r.writeHead(502); r.end(JSON.stringify({ ok: false, error: e.message })); });
    f.end(body);
  }); });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => { fs.writeFileSync(infoFile, JSON.stringify({ port: srv.address().port, token: CAM.backend.token, pid: process.pid })); res(srv); }));
}

(async () => {
  try { await unit(); } catch (e) { ck('replay.js on its own: no error', false, e.stack); }
  await new Promise((r) => osrv.listen(0, '127.0.0.1', r)); await new Promise((r) => esrv.listen(0, '127.0.0.1', r));
  const xpPort = await new Promise((r) => { const t = http.createServer(); t.listen(0, '127.0.0.1', () => { const pt = t.address().port; t.close(() => r(pt)); }); });
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pnd-replay-')), XPD = fs.mkdtempSync(path.join(os.tmpdir(), 'xpd-')), CLIPS = path.join(DATA, 'replays');
  fs.mkdirSync(path.join(XPD, 'Resources', 'default data', 'CIFP'), { recursive: true }); fs.mkdirSync(CLIPS, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'cloud.json'), JSON.stringify({ key: KEY, enc: false, kid: 'K1', auto: true, cal: [1, 1] }));
  fs.writeFileSync(path.join(DATA, 'instant-replay.json'), JSON.stringify(CFG));
  const CAM_INFO = path.join(DATA, 'cam-replay.json'), NAV_INFO = path.join(DATA, 'replay.json');
  CAM.backend = CAM.exe ? await realCam(CLIPS, CAM_INFO) : await mockCam(CLIPS, CAM_INFO);
  const gb = await goBetween(NAV_INFO);
  console.log('Polaris Cam: ' + (CAM.exe ? path.resolve(CAM.exe) + ' (' + (CAM.out.match(/serving \d+ \(([^)]*)\)/) || [])[1] + ')' : 'played here (the real one: POLARIS_CAM_REPLAY_TEST_EXE=polaris-cam-replay-test.exe)'));
  const port = 28450 + Math.floor(Math.random() * 400), EXE = process.env.NAVDATA_EXE, obsPort = osrv.address().port;
  const env = { ...process.env }; if (EXE) delete env.NODE_PATH;
  const argv = ['--port', String(port), '--xp-port', String(xpPort), '--xplane', XPD, '--no-link', '--idle-sec', '3', '--data-dir', DATA, '--cloud-server', 'http://127.0.0.1:' + esrv.address().port, '--cloud-poll-sec', '1', '--replay-info', NAV_INFO];
  const nav = EXE ? spawn(path.resolve(EXE), argv, { env }) : spawn(process.execPath, [path.join(__dirname, 'main.js'), ...argv], { env });
  nav.out = ''; nav.stdout.on('data', (d) => { nav.out += d; }); nav.stderr.on('data', (d) => { nav.out += d; });
  console.log('testing ' + (EXE ? path.resolve(EXE) : path.join(__dirname, 'main.js')));
  let x = null;
  const clipOf = (s) => { try { return JSON.parse(s.answer); } catch (e) { return {}; } };
  const pgmAfter = (t) => O.pgmLog.filter((p) => p.at >= t);
  try {
    for (let i = 0; i < 60 && !x; i++) { x = await new Promise((r) => { const w = new WebSocket('ws://localhost:' + port, { origin: 'https://koz8738.com' }), m = []; w.on('message', (d) => { m.push(JSON.parse(String(d))); if (m.length === 1) r({ w, m }); }); w.on('error', () => r(null)); }); if (!x) await sleep(250); }
    x.w.send(JSON.stringify({ cmd: 'obs', on: true, port: obsPort, pw: PW, remote: false }));
    SV.desk = true;
    await until(() => SV.pc && got('scenes').length, 15000);
    ck('set up: OBS connected (with a REPLAY scene), on the desk', SV.pc && got('scenes').pop().list.includes('REPLAY'), got('scenes').pop());
    x.w.close();
    await new Promise((r) => xsrv.listen(xpPort, '127.0.0.1', r));
    await until(() => XS.subs > 0 && got('fl', (m) => m.f).length, 20000);
    ck('X-Plane read (the flight on the desk, a replay possible)', XS.subs > 0);

    /* ---- the flight ---- */
    set({ gnd: 1, gs: 0, ias: 0, vs: 0, pbrk: 1 }); await sleep(1500);
    set({ pbrk: 0, gs: 6, ias: 0 }); await sleep(2000);                                                   // taxi
    set({ gs: 30, ias: 60 }); await sleep(700); set({ gs: 42, ias: 82, gnd: 0, ra: 1 }); await sleep(300);  // a bump on the takeoff roll
    set({ gnd: 1, ra: 0, gf: 1.2 }); await sleep(500); set({ gf: 1 });
    const takeoff = async () => { set({ pbrk: 0, gs: 70, ias: 140, theta: 8 }); await sleep(500); set({ gnd: 0, ra: 40, alt: 70, vs: 2200, gf: 1.1 }); await sleep(300); set({ gf: 1 }); };
    const fly = async (ms) => {
      set({ ra: 1500, alt: 1600, vs: 2500, ias: 200, gs: 110 }); await sleep(ms * 0.3);                     // climb
      set({ ra: 10500, alt: 11000, vs: 0, ias: 280, gs: 150 }); await sleep(ms * 0.3);                    // cruise
      set({ ra: 1800, alt: 1900, vs: -700, ias: 150, gs: 75 }); await sleep(ms * 0.3);                    // approach
    };
    const touchdown = async (vs, gf) => { set({ ra: 4, alt: 32, vs, ias: 134, gs: 70, theta: 3 }); await sleep(350); const us = nowUs(), at = Date.now(); set({ gnd: 1, ra: 0, gf }); await sleep(250); set({ gf: 1.04, vs: -20, theta: 0 }); return { us, at }; };
    const rollout = async () => { await sleep(500); set({ gs: 45, ias: 90 }); await sleep(800); set({ gs: 25, ias: 50 }); await sleep(800); set({ gs: 10, ias: 20, vs: 0 }); };
    ck('parked, taxi, a bump on the takeoff roll: no replay asked for', CAM.seen.length === 0, CAM.seen.length);
    await takeoff(); await fly(6500);
    /* the director's TAKE before the touchdown: not "after" it, so the replay still comes */
    toPc({ cmd: { id: 'k0', op: 'scene', name: 'CAM 2 · Captain' } }); await until(() => O.pgm === 'CAM 2 · Captain', 3000);
    /* landing 1: a touchdown at -160 fpm, 1.32 G, and a bounce */
    const L1 = await touchdown(-160, 1.32);
    await sleep(300); set({ gnd: 0, ra: 3, vs: 120 }); await sleep(700); set({ gnd: 1, ra: 0, gf: 1.18, vs: -90 }); await sleep(250); set({ gf: 1, vs: 0 });
    await rollout();
    await until(() => CAM.seen.length && CAM.seen[0].status, 10000);
    const s1 = CAM.seen[0] || { headers: {}, body: '{}' }, b1 = JSON.parse(s1.body || '{}'), c1 = clipOf(s1);
    ck('the touchdown: one clip asked of Polaris Cam, at once, with its token and no Origin, on 127.0.0.1', CAM.seen.length === 1 && s1.method === 'POST' && s1.url === '/replay/clip' && s1.headers.authorization === 'Bearer ' + CAM.backend.token && s1.headers.origin === undefined && /^127\.0\.0\.1:\d+$/.test(s1.headers.host) && s1.at - L1.at < 800, { n: CAM.seen.length, h: s1.headers, ms: s1.at - L1.at });
    ck('stamped on the shared clock: within 0.5 s after the wheels touched', b1.touchdown_qpc_us >= L1.us && b1.touchdown_qpc_us - L1.us < 500000, { navdata: b1.touchdown_qpc_us, wheels: L1.us, ms: (b1.touchdown_qpc_us - L1.us) / 1000 });
    ck('what was asked: camera 1, 3 s before, 1.5 s after', b1.cam === 0 && b1.before_ms === 3000 && b1.after_ms === 1500 && b1.slow === 1 && Number.isInteger(b1.touchdown_qpc_us), b1);
    const st1 = CAM.status.filter((s) => s.at >= L1.at - 500 && s.at <= s1.at);
    ck('the camera asked of Polaris Cam first (GET /replay/status, its token, no Origin): the one it keeps for its replay, camera 1', st1.length >= 1 && st1.every((s) => s.method === 'GET' && s.headers.authorization === 'Bearer ' + CAM.backend.token && s.headers.origin === undefined) && /Instant replay: camera 1 \(the one Polaris Cam keeps for its replay\)/.test(nav.out), { st: st1.length });
    ck('Polaris Cam answered with the clip: from before to after the touchdown', s1.status === 200 && c1.ok && c1.start_qpc_us <= b1.touchdown_qpc_us - 3000000 && c1.end_qpc_us >= b1.touchdown_qpc_us + 1500000 - 50000 && c1.frames > 100, { status: s1.status, frames: c1.frames, dur: c1.duration_ms, before: (b1.touchdown_qpc_us - c1.start_qpc_us) / 1e6, after: (c1.end_qpc_us - b1.touchdown_qpc_us) / 1e6, answered: s1.answeredAt - s1.at });
    let m1 = {}; try { m1 = readMp4(fs.readFileSync(c1.path)); } catch (e) { m1 = { err: e.message }; }
    ck('the .mp4: ftyp, moov, mdat; avcC with its SPS and PPS; a sample each picture (stsz), key pictures (stss), AVCC lengths filling each sample',
      !m1.err && m1.top.join() === 'ftyp,moov,mdat' && m1.brand === 'isom' && m1.handler === 'vide' && m1.lengthSize === 4 && m1.sps.length === 1 && (m1.sps[0][0] & 31) === 7 && m1.pps.length === 1 && (m1.pps[0][0] & 31) === 8
      && m1.sizes.length === c1.frames && m1.durations.length === c1.frames && m1.sync[0] === 1 && m1.units[0].includes(5) && m1.units.every((u) => u.includes(5) || u.includes(1)) && m1.whole && m1.offset === m1.mdatAt && m1.perChunk === c1.frames
      && Math.abs(m1.dur / m1.scale * 1000 - c1.duration_ms) <= 2 && m1.w === c1.width && m1.h === c1.height,
      m1.err ? m1 : { frames: m1.sizes.length, keys: m1.sync.length, w: m1.w, h: m1.h, ms: Math.round(m1.dur / m1.scale * 1000), file: path.basename(c1.path || '') });
    await until(() => O.pgm === 'REPLAY', 8000);
    const on1 = pgmAfter(L1.at).find((p) => p.name === 'REPLAY'), made = reqs('CreateInput')[0], tr = reqs('SetSceneItemTransform')[0], si1 = reqs('SetInputSettings')[0];
    ck('OBS had no “Polaris Replay”: made in the REPLAY scene (a Media Source), filling the picture', made && made.q.sceneName === 'REPLAY' && made.q.inputName === 'Polaris Replay' && made.q.inputKind === 'ffmpeg_source' && tr && tr.q.sceneItemId === 7 && tr.q.sceneItemTransform.boundsWidth === 1920 && tr.q.sceneItemTransform.boundsType === 'OBS_BOUNDS_SCALE_INNER', made && made.q);
    ck('the Media Source given the clip, played once from its start', si1 && si1.q.inputName === 'Polaris Replay' && si1.q.overlay === true && made.q.inputSettings.local_file === c1.path && made.q.inputSettings.looping === false && made.q.inputSettings.restart_on_activate === true && O.inputs['Polaris Replay'].settings.local_file === c1.path && fs.existsSync(c1.path), O.inputs['Polaris Replay']);
    const r1 = got('replay', (m) => m.on === true)[0];
    ck('on air 3 s after the touchdown (no sooner), the desk told: the vertical speed, the G, how long', on1 && on1.at - L1.at >= 2900 && on1.at - L1.at < 4500 && r1 && r1.vs === -160 && r1.g === 1.32 && r1.dur === c1.duration_ms && r1.cam === 0, { ms: on1 && on1.at - L1.at, r1 });
    await until(() => O.pgm !== 'REPLAY', c1.duration_ms + 5000);
    const back1 = pgmAfter(on1 ? on1.at : 0).find((p) => p.name !== 'REPLAY'), off1 = got('replay', (m) => m.on === false)[0];
    ck('back to the scene before (CAM 2) when it ended, 1.5 s after its end; the desk told', back1 && back1.name === 'CAM 2 · Captain' && back1.at - on1.at >= c1.duration_ms + 1400 && back1.at - on1.at < c1.duration_ms + 3000 && off1 && off1.at >= back1.at - 500, { back: back1, ms: back1 && back1.at - on1.at, dur: c1.duration_ms });
    ck('the bounce: the same touchdown (no second clip)', CAM.seen.length === 1 && got('replay', (m) => m.on === true).length === 1, CAM.seen.length);

    /* landing 2: camera 3 chosen in Polaris Cam during the flight (its 落地重播; the one played here); the director's
       TAKE while the replay is on air */
    await takeoff(); CAM.mock.cams = [2]; await fly(6500);
    const L2 = await touchdown(-230, 1.41); await rollout();
    await until(() => O.pgm === 'REPLAY', 9000);
    const si2 = reqs('SetInputSettings').pop(), c2 = clipOf(CAM.seen[1] || {});
    ck('landing 2: the Media Source there now, its file changed (overlay), on air', CAM.seen.length === 2 && si2 && si2.q.inputSettings.local_file === c2.path && si2.q.overlay === true && reqs('CreateInput').length === 1 && O.pgm === 'REPLAY', { n: CAM.seen.length });
    const b2 = JSON.parse((CAM.seen[1] || {}).body || '{}'), r2 = got('replay', (m) => m.on === true && m.at > L2.at)[0], want2 = CAM.exe ? 0 : 2;
    ck('landing 2: the camera Polaris Cam keeps now (camera 3 chosen there; Navdata\'s settings as they were): its clip asked, the desk told so, the black box waiting for that one (Polaris Cam asked once)', b2.cam === want2 && r2 && r2.cam === want2 && (CAM.exe || /Instant replay: camera 3 \(the one Polaris Cam keeps for its replay\)/.test(nav.out)), { b2, r2 });
    CAM.mock.cams = [0];
    await sleep(800); const take = Date.now(), offs = got('replay', (m) => m.on === false).length;
    toPc({ cmd: { id: 'k1', op: 'scene', name: 'CAM 3 · Tower' } });
    const ack = await until(() => got('ack', (k) => k.id === 'k1')[0], 4000);
    await until(() => got('replay', (m) => m.on === false).length > offs, 3000);
    ck('a TAKE during the replay: it yields at once, the desk told it ended', ack && ack.ok && O.pgm === 'CAM 3 · Tower' && got('replay', (m) => m.on === false).length === offs + 1 && got('replay', (m) => m.on === false).pop().at - take < 1500, ack);
    await sleep(c2.duration_ms + 2500);
    ck('and nothing switches back after it', O.pgm === 'CAM 3 · Tower' && pgmAfter(take + 1).every((p) => p.name === 'CAM 3 · Tower'), pgmAfter(take + 1));

    /* landing 3: the director's TAKE after the touchdown, before the replay: none */
    await takeoff(); await fly(6500);
    const L3 = await touchdown(-120, 1.2);
    await sleep(700); toPc({ cmd: { id: 'k2', op: 'scene', name: 'CAM 1 · Centre' } }); await rollout();
    await sleep(CFG.delayMs + 3000);
    ck('landing 3: a TAKE after the touchdown, so no replay (OBS left on the director’s scene)', CAM.seen.length === 3 && O.pgm === 'CAM 1 · Centre' && !pgmAfter(L3.at).some((p) => p.name === 'REPLAY') && got('replay', (m) => m.on === true && m.at > L3.at).length === 0 && /director took a scene after the touchdown/.test(nav.out), pgmAfter(L3.at));

    /* landing 4: the auto director (taxi: CAM 3) waits while the replay is on air, and has its way after */
    /* (turned on in the air, where its rules have nothing: OBS stays on CAM 1, the scene before the replay) */
    await takeoff(); await sleep(3500); toPc({ cfg: { auto: { on: true, every: 600, rules: { taxi: ['CAM 3 · Tower'] } } } }); await fly(4500);
    const L4 = await touchdown(-180, 1.27);
    await sleep(500); set({ gs: 45, ias: 90 });
    await until(() => O.pgm === 'REPLAY', 9000);
    set({ gs: 10, ias: 20, vs: 0 });  // taxi speed once the replay is on air
    const on4 = pgmAfter(L4.at).find((p) => p.name === 'REPLAY'), c4 = clipOf(CAM.seen[3] || {});
    ck('landing 4: the auto director turned on in the air changed nothing; the replay on air', O.pgm === 'REPLAY' && on4 && !pgmAfter(L4.at - 9000).some((p) => p.name === 'CAM 3 · Tower'), pgmAfter(L4.at - 9000));
    await until(() => got('ph', (m) => m.ph === 'taxi' && m.at > L4.at).length, 8000);
    const taxiAt = (got('ph', (m) => m.ph === 'taxi' && m.at > L4.at)[0] || {}).at;
    ck('landing 4: the phase turned to taxi while the replay was on air; the auto director waited', on4 && taxiAt > on4.at && O.pgm === 'REPLAY', { taxi: taxiAt - L4.at, on: on4 && on4.at - L4.at });
    await until(() => O.pgm !== 'REPLAY', c4.duration_ms + 5000);
    const after4 = pgmAfter(on4 ? on4.at + 1 : 0);
    ck('when it ended: the auto director’s scene for the phase now (CAM 3), not the one before (CAM 1)', after4.length && after4[0].name === 'CAM 3 · Tower' && after4[0].at - on4.at >= c4.duration_ms + 1400 && got('auto', (m) => m.name === 'CAM 3 · Tower' && m.at > on4.at).length === 1, after4);
    toPc({ cfg: { auto: { on: false, every: 600, rules: {} } } });

    /* landing 5: Polaris Cam gone */
    CAM.backend.close(); fs.unlinkSync(NAV_INFO); if (CAM.proc) await until(() => CAM.proc.exitCode !== null, 10000);
    await takeoff(); await fly(6500);
    const L5 = await touchdown(-140, 1.15); await rollout(); await sleep(CFG.delayMs + 1500);
    ck('landing 5: Polaris Cam not running: no replay, said why, nothing switched', CAM.seen.length === 4 && /No instant replay: Polaris Cam is not running/.test(nav.out) && !pgmAfter(L5.at).some((p) => p.name === 'REPLAY'), nav.out.split('\n').filter((l) => /replay|Touchdown/i.test(l)).slice(-3));
    const logged = nav.out.split('\n').filter((l) => /Touchdown|replay/i.test(l));
    ck('Navdata’s log: each touchdown, each replay', logged.filter((l) => /Touchdown -?\d+ fpm: asking Polaris Cam/.test(l)).length === 5 && logged.some((l) => /Instant replay on air/.test(l)), logged.slice(0, 12));
    if (CAM.exe) ck('Polaris Cam (real): stopped, its clips written', /stopped: 4 clips written/.test(CAM.out), CAM.out.trim().split('\n').pop());
    else ck('the stand-in Polaris Cam: 4 clips', CAM.mock.clips === 4, CAM.mock.clips);
  } catch (e) { ck('no error', false, e.stack); }
  finally { try { nav.kill(); } catch (e) { /* gone */ } try { CAM.backend.close(); } catch (e) { /* gone */ } try { if (CAM.proc && CAM.proc.exitCode === null) { await until(() => CAM.proc.exitCode !== null, 5000); if (CAM.proc.exitCode === null) CAM.proc.kill(); } } catch (e) { /* gone */ } try { gb.close(); } catch (e) { /* gone */ } }
  if (!ok) console.log('--- Polaris Navdata said:\n' + nav.out + (CAM.out ? '\n--- Polaris Cam said:\n' + CAM.out : '') + '\n--- its files: ' + DATA);
  else { await until(() => nav.exitCode !== null || nav.signalCode !== null, 3000); for (const d of [DATA, XPD]) try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* in use */ } }
  console.log(ok ? 'ALL OK' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
})();

/* Black Box Theater, phase 2: the flight recorded here, looked over on the EFB server (its FOQA: the touchdown, an
   unstable approach, a long landing, high bank, a tailstrike's pitch, sinking fast low), and the moments it flags kept
   on video from Polaris Cam, for the Operations admin's Replays (the Black Box Theater player).
   - Recorded in memory, 5 times a second, from the take-off roll (OFF stamped, or in the air faster than 40 kt; the
     30 s before kept too) to the end of the landing: each sample stamped on the clock Polaris Cam stamps its pictures
     with (Windows' QueryPerformanceCounter in microseconds, process.hrtime here: replay.js), so a clip and the values
     line up to the picture. At most 60 000 samples (3 h 20 min at 5 a second): past that the middle of the flight is
     kept more thinly (the take-off and the last part as they were).
   - The landing ends at IN, or 20 s after the touchdown once taxiing slower than 25 kt (a touchdown: on the ground
     after 10 s in the air, faster than 40 kt; a bounce is the same one, a touch-and-go is not one). The recording then
     goes to the server (POST /api/nav/reel/telemetry, the key cloud.js keeps), which answers with the moments it wants
     on video; each is asked of Polaris Cam (POST /replay/clip on 127.0.0.1: replay.json's port and token, as replay.js)
     for each camera chosen, and the .mp4 sent on (POST /api/nav/reel/clip). Polaris Cam keeps the last minute or so:
     a moment from before that comes without video (the player shows the values alone). Polaris Cam closed, the server
     away: said once in the log, nothing else stopped. Only while paired with the EFB server (the key).
   - Settings (each may be left out): Navdata's folder\black-box.json, { enabled, cams (the cameras for the clips, 0-3:
     [0]), clips (false: the values only), airMs, doneMs (the touchdown: after that long in the air; the landing over:
     that long after it) }. */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { camRequest, defaultInfo, nowUs } = require('./replay');

const DEFAULTS = Object.freeze({ enabled: true, cams: Object.freeze([0]), clips: true, airMs: 10000, doneMs: 20000 });
const SETTINGS_FILE = 'black-box.json';
/* a sample each STEP_MS; MAX of them; the PRE_MS before the start kept; the take-off (HEAD samples) and the last TAIL_MS
   never thinned; the recording sent within BODY_MAX bytes (the server takes 4 MiB) */
const STEP_MS = 200, MAX = 60000, PRE_MS = 30000, HEAD = 900, TAIL_MS = 15 * 60000, BODY_MAX = 4000000;
/* the touchdown's G: the most in the G_MS after it; values more than STALE_MS apart are not taken for a touchdown; the
   landing over without frames (the simulator closed after it) after QUIET_MS */
const G_MS = 1500, STALE_MS = 2000, QUIET_MS = 60000, TAXI_KT = 25, LIFT_KT = 40;
/* the server's columns, in its order (workers/polaris-efb-api/src/foqa.js FIELDS) */
const COLS = Object.freeze(['t', 'lat', 'lon', 'alt', 'ra', 'gs', 'ias', 'vs', 'hdg', 'pitch', 'bank', 'g', 'flaps', 'gear', 'sp', 'ap', 'onG']);
const CLIP_MAX = 25 * 1024 * 1024, WANT_MAX = 4;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rnd = (v, d) => (v == null ? null : +v.toFixed(d));
const wrap = (a) => ((a % 360) + 360) % 360;
const R_E = 6371008.8, RAD = Math.PI / 180;
const distM = (a1, o1, a2, o2) => { const x = Math.sin((a2 - a1) * RAD / 2) ** 2 + Math.cos(a1 * RAD) * Math.cos(a2 * RAD) * Math.sin((o2 - o1) * RAD / 2) ** 2; return 2 * R_E * Math.asin(Math.min(1, Math.sqrt(x))); };
const bearing = (a1, o1, a2, o2) => { const y = Math.sin((o2 - o1) * RAD) * Math.cos(a2 * RAD), x = Math.cos(a1 * RAD) * Math.sin(a2 * RAD) - Math.sin(a1 * RAD) * Math.cos(a2 * RAD) * Math.cos((o2 - o1) * RAD); return wrap(Math.atan2(y, x) / RAD); };
const angle = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/* the settings: the defaults, and from the file what is right */
function settings(o) {
  const c = { ...DEFAULTS, cams: [...DEFAULTS.cams] }; o = o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  if (typeof o.enabled === 'boolean') c.enabled = o.enabled;
  if (typeof o.clips === 'boolean') c.clips = o.clips;
  if (Array.isArray(o.cams)) { const L = [...new Set(o.cams.filter((x) => Number.isInteger(x) && x >= 0 && x <= 3))].slice(0, 4); if (L.length) c.cams = L; }
  else if (Number.isInteger(o.cams) && o.cams >= 0 && o.cams <= 3) c.cams = [o.cams];
  const n = (k, lo, hi) => { if (typeof o[k] === 'number' && Number.isFinite(o[k])) c[k] = Math.max(lo, Math.min(hi, Math.round(o[k]))); };
  n('airMs', 1000, 600000); n('doneMs', 1000, 600000);
  return c;
}

/* one sample from a frame (xplane.js / msfs.js frameOf): [us, then COLS after t]. The heading true (the track's
   geometry: the runway's heading is true), the simulator's own when it gives none */
function sampleOf(f, us, cal) {
  const h = num(f.h), mv = num(f.mv) || 0, la = num(f.la), lo = num(f.lo);
  const sw = (v) => (v == null ? null : num(+v) == null ? null : +v ? 1 : 0);
  return [us, la != null && lo != null ? rnd(la, 5) : null, la != null && lo != null ? rnd(lo, 5) : null, rnd(num(f.alt), 0), rnd(num(f.ra), 0), rnd(num(f.gs), 0), rnd(num(f.ias), 1), rnd(num(f.vs), 0),
    h == null ? null : rnd(wrap(h + mv), 1), rnd((num(f.p) || 0) * cal[1], 1), rnd((num(f.b) || 0) * cal[0], 1), rnd(num(f.gf), 2),
    f.flaps == null ? null : rnd(num(+f.flaps), 2), sw(f.gear), f.sp == null ? null : rnd(num(+f.sp), 2), sw(f.ap), f.g ? 1 : 0];
}

/* the middle of a recording kept more thinly (every other sample): the first HEAD samples and those of the last TAIL_MS
   (from the last sample's time) as they were. Gives whether any went */
function thin(rows, tailMs = TAIL_MS) {
  if (rows.length <= HEAD + 2) return false;
  const lastT = rows[rows.length - 1][0], out = [];
  let k = 0, went = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], mid = i >= HEAD && lastT - r[0] > tailMs;
    if (mid && k++ % 2 === 1) { went = true; continue; }
    out.push(r);
  }
  if (went) { rows.length = 0; for (const r of out) rows.push(r); }
  return went;
}

/* the approach speed flown: the middle IAS between 50 and 300 ft RA in the 5 minutes before the touchdown */
function vappOf(rows, tdT) {
  const I = COLS.indexOf('ias'), RA = COLS.indexOf('ra'), G = COLS.indexOf('onG'), L = [];
  for (const r of rows) if (r[0] <= tdT && tdT - r[0] <= 300000 && !r[G] && r[RA] != null && r[RA] >= 50 && r[RA] <= 300 && r[I] != null && r[I] > 40) L.push(r[I]);
  if (L.length < 5) return null;
  L.sort((a, b) => a - b); return Math.round(L[Math.floor(L.length / 2)]);
}

/* the runway landed on: of the airport's runway ends (navdata rw: { n, la, lo, h (true), len (ft) }), the one whose
   heading is the track's (within 30°), with the touchdown on it (from 300 m before its threshold to its far end, within
   120 m of its centreline); the nearest to its centreline */
function runwayOf(rw, la, lo, trk) {
  let best = null;
  for (const r of Array.isArray(rw) ? rw : []) {
    if (!r || num(r.la) == null || num(r.lo) == null || num(r.h) == null) continue;
    if (trk != null && angle(r.h, trk) > 30) continue;
    const d = distM(r.la, r.lo, la, lo), b = d < 0.5 ? r.h : bearing(r.la, r.lo, la, lo), along = d * Math.cos((b - r.h) * RAD), cross = Math.abs(d * Math.sin((b - r.h) * RAD));
    const len = (num(r.len) || 13000) * 0.3048;
    if (along < -300 || along > len + 300 || cross > 120) continue;
    if (!best || cross < best.cross) best = { id: String(r.n || '').slice(0, 8), lat: r.la, lon: r.lo, hdg: r.h, cross };
  }
  return best && { id: best.id, lat: best.lat, lon: best.lon, hdg: best.hdg };
}

class BlackBox {
  /* o = { log(), dir (Navdata's folder, for black-box.json), info (Polaris Cam's replay.json; the default otherwise),
           cloud (cloud.js's Cloud: its key, api(), upload(), flight, oo, cal, ac), procs(icao) -> Promise<data> (the
           airport's runways), changed() (whether it wants the simulator's values changed), nowUs() (the shared clock;
           for the tests) } */
  constructor(o) {
    this.o = o; this.us = o.nowUs || nowUs; this.info = o.info || defaultInfo(); this.file = o.dir ? path.join(o.dir, SETTINGS_FILE) : '';
    this.cfg = settings(null); this.cfgAt = -1; this.load();
    this.pre = []; this.rec = null; this.prev = null; this.prevAt = 0; this.wanted = false; this.busy = 0; this.sent = []; this.n = 0;
    this.tick = setInterval(() => this.poll(), 1000);
  }
  /* black-box.json, read again when it changes */
  load() {
    let at = 0; try { at = this.file ? fs.statSync(this.file).mtimeMs : 0; } catch (e) { at = 0; }
    if (at === this.cfgAt) return; this.cfgAt = at;
    let j = null; if (at) try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.o.log('Black box: ' + SETTINGS_FILE + ' is not JSON: the defaults are used.'); }
    this.cfg = settings(j);
    if (!this.cfg.enabled && this.rec) { this.rec = null; this.o.log('Black box: turned off in ' + SETTINGS_FILE + ': this flight is not recorded.'); }
  }
  get paired() { const c = this.o.cloud; return !!(c && c.on); }
  /* the simulator's values: wanted while recording, and for a flight under way once it moves (the take-off roll) */
  get wantLive() {
    if (!this.cfg.enabled || !this.paired) return false;
    if (this.rec) return true;
    const c = this.o.cloud; return !!(c.flying && c.flying() && c.oo && c.oo.OUT && !c.oo.ON);
  }
  poll() {
    this.load();
    const R = this.rec, now = Date.now();
    /* the landing over with no values since (the simulator closed, or paused, after it) */
    if (R && R.td && now - R.lastAt > QUIET_MS) this.finish('no values since the landing');
    else if (R && !R.td && now - R.lastAt > 6 * 3600_000) { this.rec = null; this.o.log('Black box: no values for 6 hours: the recording is let go.'); }
    if (R && this.rec === R && this.inNow(R)) this.finish('IN');
    if (!this.paired && this.rec) { this.rec = null; this.o.log('Black box: no longer paired with the EFB server: the recording is let go.'); }
    const w = this.wantLive; if (w !== this.wanted) { this.wanted = w; this.o.changed(); }
  }
  inNow(R) { const c = this.o.cloud, oo = (c && c.oo) || {}; return !!oo.IN && !R.inAtStart; }
  /* ---- the frames ---- */
  onFrame(f, from) {
    if (!this.cfg.enabled || !this.paired || !f) return;
    const now = Date.now(), us = this.us(), p = this.prev, fresh = p && now - this.prevAt < STALE_MS; this.prev = f; this.prevAt = now;
    const c = this.o.cloud, cal = from === 'msfs' && Array.isArray(c.cal) ? c.cal : [1, 1];
    let R = this.rec;
    if (!R) {
      /* the 30 s before: kept, for the take-off roll */
      if (this.due(this, us)) { this.pre.push(sampleOf(f, us, cal)); while (this.pre.length && us - this.pre[0][0] > PRE_MS * 1000) this.pre.shift(); }
      const oo = (c && c.oo) || {}, air = !f.g && (+f.gs || 0) > LIFT_KT;
      if (air || (oo.OFF && !oo.ON && !this.offSeen)) this.start(f, now, us, cal);
      if (oo.OFF && !oo.ON) this.offSeen = true; else if (!oo.OFF) this.offSeen = false;
      R = this.rec; if (!R) return;
    } else if (this.due(R, us)) this.add(R, sampleOf(f, us, cal));
    R.lastAt = now; if (f.ac) R.ac = String(f.ac).slice(0, 12);
    /* in the air since; the touchdown (a bounce is the same one); a touch-and-go is not the landing */
    if (!f.g && (!fresh || p.g)) R.airSince = now;
    if (fresh && !p.g && f.g && (+p.ias || 0) > LIFT_KT && R.airSince && now - R.airSince >= this.cfg.airMs) {
      R.td = { at: now, us, vs: Math.round(+f.tdv || +p.vs || 0), sim: !!f.tdv, g: Math.max(+f.gf || 1, +p.gf || 1) };
      this.o.log(`Black box: touchdown ${R.td.vs} fpm (the flight sent ${Math.round(this.cfg.doneMs / 1000)} s after it, once slower than ${TAXI_KT} kt).`);
    }
    const T = R.td;
    if (T && now - T.at <= G_MS) { T.g = Math.max(T.g, +f.gf || 0); if (!T.sim && f.tdv) { T.sim = true; T.vs = Math.round(+f.tdv); } }
    if (T && !f.g && R.airSince > T.at && now - R.airSince >= this.cfg.airMs) { R.td = null; this.o.log('Black box: airborne again (a touch-and-go or a go-around): still recording.'); }
    if (R.td && f.g && (+f.gs || 0) < TAXI_KT && now - R.td.at >= this.cfg.doneMs) this.finish('taxiing');
  }
  start(f, now, us, cal) {
    const c = this.o.cloud, pre = this.pre.filter((r) => us - r[0] <= PRE_MS * 1000), base = pre.length ? pre[0][0] : us;
    const R = { id: ++this.n, k: crypto.randomBytes(12).toString('hex'), baseUs: base, t0: Math.round(now - (us - base) / 1000), rows: [], lastUs: 0, nextUs: this.nextUs || 0, lastAt: now, airSince: 0, td: null,
      ac: String((c && c.ac) || '').slice(0, 12), inAtStart: !!(c && c.oo && c.oo.IN), fid: c && c.flight ? c.flight.fid : '' };
    this.pre = []; this.rec = R;
    for (const r of pre) this.add(R, r);
    if (!pre.length || this.due(R, us)) this.add(R, sampleOf(f, us, cal));
    this.o.log('Black box: recording the flight (5 samples a second' + (pre.length ? ', from ' + Math.round((us - base) / 1e6) + ' s before' : '') + ').');
    this.wanted = this.wantLive; this.o.changed();
  }
  /* a sample due: on a 200 ms beat (the first frame past each beat: 5 a second on average, whatever the frames'
     rate), the beat started afresh after a gap */
  due(o, us) {
    const step = STEP_MS * 1000;
    if (!o.nextUs || us - o.nextUs > step) { o.nextUs = us + step; return true; }
    if (us < o.nextUs) return false;
    o.nextUs += step; return true;
  }
  add(R, s) {
    R.lastUs = s[0]; s = s.slice(); s[0] = Math.round((s[0] - R.baseUs) / 1000); R.rows.push(s);
    if (R.rows.length >= MAX) { if (!thin(R.rows)) R.rows.splice(HEAD, R.rows.length - MAX + 1); }
  }
  /* ---- the landing over: to the server, then the clips ---- */
  finish(why) {
    const R = this.rec; if (!R) return; this.rec = null;
    if (!R.td) { this.o.log('Black box: ' + why + ' with no landing seen: the recording is let go.'); return; }
    R.tdT = Math.round((R.td.us - R.baseUs) / 1000); R.why = why;
    this.o.log(`Black box: the landing is over (${why}): sending the flight (${R.rows.length} samples, ${Math.round((R.rows[R.rows.length - 1][0] - R.rows[0][0]) / 60000)} min).`);
    this.busy++; this.wanted = this.wantLive; this.o.changed();
    this.send(R).catch((e) => this.o.log('Black box: ' + ((e && e.message) || e))).finally(() => { this.busy--; });
  }
  /* the flight's plan: cloud.js's, else asked of the server (an EFB open on this PC does the rest) */
  async plan() {
    const c = this.o.cloud;
    if (c.flight) return { fid: c.flight.fid, flight: c.flight.flight, from: c.flight.from, to: c.flight.to, oo: { ...c.oo } };
    const j = await c.api('GET', '/api/nav/flight');
    const f = j && j.flight; if (!f || !(Date.now() - (f.at || 0) < 24 * 3600_000)) return { oo: {} };
    return { fid: f.fid, flight: f.flight, from: f.from, to: f.to, oo: j.oo && typeof j.oo === 'object' ? j.oo : {} };
  }
  async runway(P, R) {
    const S = R.rows.find((r) => r[0] >= R.tdT) || R.rows[R.rows.length - 1], la = S[1], lo = S[2]; if (la == null || lo == null) return null;
    /* the track: from the samples just before the touchdown */
    const B = R.rows.filter((r) => r[0] <= R.tdT && R.tdT - r[0] <= 6000 && r[1] != null);
    const trk = B.length >= 2 && distM(B[0][1], B[0][2], la, lo) > 30 ? bearing(B[0][1], B[0][2], la, lo) : S[8];
    for (const ic of [P.to, P.from]) {
      if (!/^[A-Z0-9]{3,4}$/.test(String(ic || ''))) continue;
      let timer = null;
      try {
        const d = await Promise.race([this.o.procs(ic), new Promise((res) => { timer = setTimeout(() => res(null), 15000); })]);
        const r = d && runwayOf(d.rw, la, lo, trk); if (r) return r;
      } catch (e) { /* not read: none */ } finally { clearTimeout(timer); }
    }
    return null;
  }
  async send(R) {
    const c = this.o.cloud, P = await this.plan().catch(() => ({ oo: {} }));
    const rwy = await this.runway(P, R).catch(() => null);
    const body = { k: R.k, fid: P.fid || R.fid || '', flight: P.flight || '', from: P.from || '', to: P.to || '', ac: R.ac || String(c.ac || '').slice(0, 12), oo: P.oo || {},
      vapp: vappOf(R.rows, R.tdT), rwy, qpcBaseUs: R.baseUs, t0: R.t0, td: R.tdT, tdVs: R.td.vs, tdG: +R.td.g.toFixed(2), cols: COLS, samples: R.rows };
    let s = JSON.stringify(body);
    for (let i = 0; s.length > BODY_MAX && i < 40; i++) { if (!thin(body.samples, 5 * 60000)) break; s = JSON.stringify(body); }
    let j = null;
    for (let i = 0; i < 3 && !(j && j.ok); i++) {
      if (i) await new Promise((r) => setTimeout(r, 10000));
      if (!this.paired) return;
      j = await c.api('POST', '/api/nav/reel/telemetry', body, 90000);
    }
    if (!j || !j.ok || typeof j.id !== 'string') { this.o.log('Black box: the EFB server did not take the flight (offline, or an older server): not sent.'); return; }
    const want = (Array.isArray(j.wantClips) ? j.wantClips : []).filter((w) => w && /^e\d{1,3}$/.test(String(w.evId)) && Number.isFinite(+w.t)).slice(0, WANT_MAX);
    const evs = Array.isArray(j.events) ? j.events : [];
    this.o.log(`Black box: the flight sent (FOQA: ${j.worst || '?'}${evs.length ? ' · ' + evs.map((e) => e.code).join(', ') : ''}); ${want.length} moment${want.length === 1 ? '' : 's'} wanted on video.`);
    this.sent.push({ id: j.id, k: R.k, want, clips: [] }); if (this.sent.length > 10) this.sent.shift();
    if (!this.cfg.clips || !want.length) return;
    await this.clips(R, j.id, want);
  }
  /* each moment from Polaris Cam, for each camera chosen, sent on (one at a time; what fails is said and skipped) */
  async clips(R, id, want) {
    let info;
    try { const j = JSON.parse(fs.readFileSync(this.info, 'utf8')); if (!(j.port >= 1 && j.port <= 65535) || !/^[0-9a-f]{32}$/i.test(String(j.token || ''))) throw new Error('no port or token'); info = { port: j.port | 0, token: String(j.token) }; }
    catch (e) { this.o.log('Black box: Polaris Cam is not running, or its replay is off (' + (e.code === 'ENOENT' ? 'no ' + this.info : e.message) + '): the flight is kept without video.'); return; }
    const c = this.o.cloud, done = this.sent.find((x) => x.id === id) || { clips: [] };
    let sent = 0, tried = 0;
    for (const w of want) for (const cam of this.cfg.cams) {
      tried++;
      const at = R.baseUs + Math.round(+w.t * 1000), before = Math.max(0, Math.min(60000, Math.round(+w.beforeMs || 0))), after = Math.max(0, Math.min(30000, Math.round(+w.afterMs || 0)));
      let r;
      try { r = await camRequest(info, 'POST', '/replay/clip', { cam, touchdown_qpc_us: at, before_ms: before, after_ms: after, slow: 1 }, after + 30000); }
      catch (e) { this.o.log('Black box: Polaris Cam did not answer (' + ((e && e.message) || e) + '): no more video for this flight.'); return; }
      const a = r.json || {};
      if (r.status !== 200 || !a.ok) { this.o.log(`Black box: ${w.code || w.evId}, camera ${cam + 1}: Polaris Cam: ${a.error || 'HTTP ' + r.status}.`); continue; }
      const file = String(a.path || ''); let buf;
      try { if (!path.isAbsolute(file) || !/\.mp4$/i.test(file)) throw new Error('no file'); if (fs.statSync(file).size > CLIP_MAX) throw new Error('over 25 MB'); buf = fs.readFileSync(file); }
      catch (e) { this.o.log(`Black box: ${w.code || w.evId}, camera ${cam + 1}: the clip could not be read (${e.message}).`); continue; }
      const t0 = Number.isFinite(+a.start_qpc_us) && +a.start_qpc_us > 0 ? Math.round((+a.start_qpc_us - R.baseUs) / 1000) : Math.round(+w.t - before);
      const q = new URLSearchParams({ id, ev: String(w.evId), cam: String(cam), t0: String(t0), dur: String(Math.max(0, Math.round(+a.duration_ms || 0))) });
      const up = await c.upload('/api/nav/reel/clip?' + q.toString(), buf, 'video/mp4', 120000);
      if (up && up.ok) { sent++; done.clips.push({ ev: w.evId, cam, size: buf.length, t0 }); }
      else this.o.log(`Black box: ${w.code || w.evId}, camera ${cam + 1}: the EFB server did not take the clip.`);
    }
    this.o.log(`Black box: ${sent} of ${tried} clip${tried === 1 ? '' : 's'} sent with the flight.`);
  }
  stop() { clearInterval(this.tick); this.rec = null; this.pre = []; }
}

module.exports = { BlackBox, settings, sampleOf, thin, vappOf, runwayOf, COLS, DEFAULTS, SETTINGS_FILE, MAX };

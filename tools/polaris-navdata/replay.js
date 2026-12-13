/* Black Box Theater, phase 1: the landing again, at once, on the broadcast. Polaris Cam (on this PC) keeps the last
   minute of a camera's pictures in memory (its H.264, as for the back office); at the touchdown Navdata asks it for the
   20 s before and the 8 s after as an .mp4, and 12 s after the touchdown puts it on air in OBS: the scene REPLAY, its
   Media Source "Polaris Replay" playing that file once, then back to the scene that was on air.
   The touchdown: from the simulator's values, as the EFB and cloud.js take it (on the ground after a while in the
   air, faster than 40 kt), stamped at once on the clock Polaris Cam stamps its pictures with: Windows'
   QueryPerformanceCounter, which Node's process.hrtime reads too (in microseconds, Polaris Cam's replay_buffer.hpp). A
   bounce is the same touchdown (one more within 60 s, or after less than 10 s in the air, is not another).
   Polaris Cam: on 127.0.0.1 only, the port and a token it makes each start in %LOCALAPPDATA%\Polaris Cam\replay.json
   (only this Windows user can read it); every request carries the token (Authorization: Bearer) and no Origin (a web
   page's request always has one, and Polaris Cam refuses it).
   Only when it can be shown: on (instant-replay.json), OBS connected and a scene called REPLAY in it. Not over the
   director: a TAKE on the desk after the touchdown means no replay, and one during it ends it there (no switching back);
   the auto director waits while it is on air, and a phase that changed meanwhile is taken up when it ends. The desk is
   told { t:'replay', on:true, vs, g, dur, cam } when it starts and { t:'replay', on:false } when it ends.
   The camera: the one Polaris Cam keeps for its replay (its 落地重播 choice in its window, or the first camera ticked
   when that one is not: GET /replay/status, its "cams"), asked at the touchdown; so the pilot chooses it there alone.
   Settings (each may be left out): Navdata's folder\instant-replay.json, { enabled, scene, source, cam (0-3: this camera
   rather than Polaris Cam's first, while Polaris Cam keeps it), delayMs, beforeMs, afterMs, slow (1-4: the clip that
   many times slower), airMs and gapMs (a touchdown: after that long in the air, and that long after the last one) }.
   The clip, once Polaris Cam has cut it (or could not), is told to the black box too (o.clip: blackbox.js keeps the
   touchdown's for the flight's reel rather than asking Polaris Cam twice), shown or not; cutting() says which camera and
   window it is being cut for meanwhile. */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');

/* (cam null: Polaris Cam's) */
const DEFAULTS = Object.freeze({ enabled: true, scene: 'REPLAY', source: 'Polaris Replay', cam: null, delayMs: 12000, beforeMs: 20000, afterMs: 8000, slow: 1, airMs: 10000, gapMs: 60000 });
const SETTINGS_FILE = 'instant-replay.json';
/* a touchdown's G: the most in the G_MS after it; the clip waited for at most WAIT_MS past its time; back BACK_MS after
   it ended; values more than STALE_MS apart are not taken for a touchdown (the simulator paused, a flight loaded);
   Polaris Cam's cameras waited for STATUS_MS at most */
const G_MS = 1500, WAIT_MS = 20000, BACK_MS = 1500, STALE_MS = 2000, STATUS_MS = 3000;
/* the shared clock: Windows' QueryPerformanceCounter in microseconds, as Polaris Cam stamps its pictures */
const nowUs = () => Number(process.hrtime.bigint() / 1000n);
const defaultInfo = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Polaris Cam', 'replay.json');

/* the settings: the defaults, and from the file what is right */
function settings(o) {
  const c = { ...DEFAULTS }; o = o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  if (typeof o.enabled === 'boolean') c.enabled = o.enabled;
  for (const k of ['scene', 'source']) if (typeof o[k] === 'string' && o[k].trim() && o[k].length <= 200) c[k] = o[k];
  const num = (k, lo, hi) => { if (typeof o[k] === 'number' && Number.isFinite(o[k])) c[k] = Math.max(lo, Math.min(hi, Math.round(o[k]))); };
  num('cam', 0, 3); num('delayMs', 0, 120000); num('beforeMs', 1000, 60000); num('afterMs', 0, 30000); num('slow', 1, 4);
  num('airMs', 1000, 600000); num('gapMs', 5000, 3600000);
  return c;
}

/* Polaris Cam's answer to one request (127.0.0.1, the token, no Origin): { status, json } */
function camRequest(info, method, p, body, ms) {
  return new Promise((res, rej) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const q = http.request({ host: '127.0.0.1', port: info.port, path: p, method, agent: false, timeout: ms,
      headers: { Authorization: 'Bearer ' + info.token, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, (r) => {
      const parts = []; r.on('data', (d) => parts.push(d));
      r.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (e) { /* not JSON */ } res({ status: r.statusCode, json }); });
      r.on('error', rej);
    });
    q.on('timeout', () => q.destroy(new Error('Polaris Cam did not answer')));
    q.on('error', rej);
    q.end(data || undefined);
  });
}
/* the cameras Polaris Cam keeps for its replay now (GET /replay/status, its "cams": 0-3, the first its 落地重播
   choice), or null when it did not say (not answering, an answer of another kind) */
async function camCams(info, ms = STATUS_MS) {
  try {
    const r = await camRequest(info, 'GET', '/replay/status', null, ms), L = r.status === 200 && r.json && r.json.ok && r.json.cams;
    return Array.isArray(L) ? [...new Set(L.filter((x) => Number.isInteger(x) && x >= 0 && x <= 3))] : null;
  } catch (e) { return null; }
}
/* the camera to cut: the one wanted (0-3, or null for Polaris Cam's) while Polaris Cam keeps it, else Polaris Cam's
   first; when Polaris Cam keeps none or did not say, the one wanted, or camera 1. And why, for the log */
function pickCam(want, cams) {
  if (cams && cams.length) {
    if (want != null && cams.includes(want)) return { cam: want, why: SETTINGS_FILE + '\'s' };
    return { cam: cams[0], why: want == null ? 'the one Polaris Cam keeps for its replay' : SETTINGS_FILE + '\'s camera ' + (want + 1) + ' is not kept by Polaris Cam' };
  }
  return { cam: want != null ? want : 0, why: cams ? 'Polaris Cam keeps no camera now (its broadcast off?)' : 'Polaris Cam did not say which it keeps' };
}

class Replay {
  /* o = { log(), obs (ObsLink), desk (Desk), info (Polaris Cam's replay.json; the default otherwise), dir (Navdata's folder,
           for instant-replay.json), changed() (whether it wants the simulator's values changed), clip({ ok, cam, tdUs,
           beforeMs, afterMs, slow, path, startUs, endUs, dur }) (each clip asked of Polaris Cam, once it answered: the
           black box's) } */
  constructor(o) {
    this.o = o; this.info = o.info || defaultInfo(); this.file = o.dir ? path.join(o.dir, SETTINGS_FILE) : '';
    this.cfg = { ...DEFAULTS }; this.cfgAt = -1; this.load();
    this.prev = null; this.prevAt = 0; this.airSince = 0; this.lastTd = 0; this.n = 0;
    this.td = null; this.onAir = null; this.wanted = false; this.cut = null;
    this.tick = setInterval(() => this.poll(), 1000);
  }
  /* instant-replay.json, read again when it changes */
  load() {
    let at = 0; try { at = this.file ? fs.statSync(this.file).mtimeMs : 0; } catch (e) { at = 0; }
    if (at === this.cfgAt) return; this.cfgAt = at;
    let j = null; if (at) try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.o.log('Instant replay: ' + SETTINGS_FILE + ' is not JSON: the defaults are used.'); }
    this.cfg = settings(j);
  }
  /* why it cannot be shown now ('' when it can) */
  why() {
    const c = this.cfg, b = this.o.obs;
    if (!c.enabled) return 'off in ' + SETTINGS_FILE;
    if (!b.on || b.st !== 'on') return 'OBS is not connected';
    if (!this.o.desk.scenes.includes(c.scene)) return 'OBS has no scene called “' + c.scene + '”';
    return '';
  }
  /* the simulator's values: wanted only while a replay could be shown */
  get wantLive() { return !this.why(); }
  poll() { this.load(); const w = this.wantLive; if (w !== this.wanted) { this.wanted = w; this.o.changed(); } }
  /* ---- the touchdown ---- */
  onFrame(f) {
    const now = Date.now(), p = this.prev, fresh = p && now - this.prevAt < STALE_MS; this.prev = f; this.prevAt = now;
    if (!f.g && (!fresh || p.g)) this.airSince = now;
    if (fresh && !p.g && f.g && (+p.ias || 0) > 40 && this.airSince && now - this.airSince >= this.cfg.airMs && now - this.lastTd >= this.cfg.gapMs) this.touchdown(f, p, now);
    const T = this.td;
    if (T && now - T.at <= G_MS) { T.g = Math.max(T.g, +f.gf || 0); if (!T.vsSim && f.tdv) { T.vsSim = true; T.vs = +f.tdv; } }
  }
  touchdown(f, p, now) {
    const us = nowUs(); this.lastTd = now;
    const vs = +f.tdv || +p.vs || 0, why = this.why();
    if (why) { this.o.log('Touchdown ' + Math.round(vs) + ' fpm: no instant replay (' + why + ').'); return; }
    /* (the one before still on air, or waited for: this one instead) */
    if (this.onAir) this.end(this.onAir, 'done'); else if (this.td) this.cancel(this.td, '');
    const c = this.cfg, T = { id: ++this.n, at: now, us, vs, vsSim: !!f.tdv, g: Math.max(+f.gf || 1, +p.gf || 1), cfg: { ...c }, state: 'clip', clip: null, timer: null };
    this.td = T;
    this.o.log(`Touchdown ${Math.round(vs)} fpm: asking Polaris Cam for the replay (${c.beforeMs / 1000} s before, ${c.afterMs / 1000} s after).`);
    T.timer = setTimeout(() => this.due(T), c.delayMs);
    this.fetch(T);
  }
  /* the clip being cut now: { cam (null until Polaris Cam said which it keeps), ready (its camera once known: null when
     none is cut), us (the touchdown), beforeMs, afterMs, slow }, or null (the black box's) */
  cutting() { return this.cut ? { ...this.cut } : null; }
  /* ---- the clip, from Polaris Cam ---- */
  async fetch(T) {
    const c = T.cfg; let known = null;
    const cut = { cam: null, ready: new Promise((r) => { known = r; }), us: T.us, beforeMs: c.beforeMs, afterMs: c.afterMs, slow: c.slow };
    /* Polaris Cam's answer told to the black box (once), whether it is shown or not; none before the camera is known
       (the black box waits for none then) */
    let told = false; this.cut = cut;
    const tell = (j, file) => {
      if (told) return; told = true; known(cut.cam); if (this.cut === cut) this.cut = null;
      if (this.o.clip && cut.cam != null) try { this.o.clip({ cam: cut.cam, us: cut.us, beforeMs: cut.beforeMs, afterMs: cut.afterMs, slow: cut.slow, tdUs: T.us, ok: !!j, path: j ? file : '', startUs: j ? +j.start_qpc_us || 0 : 0, endUs: j ? +j.end_qpc_us || 0 : 0, dur: j ? +j.duration_ms || 0 : 0 }); } catch (e) { /* the black box's own */ }
    };
    let info;
    try { const j = JSON.parse(fs.readFileSync(this.info, 'utf8')); if (!(j.port >= 1 && j.port <= 65535) || !/^[0-9a-f]{32}$/i.test(String(j.token || ''))) throw new Error('no port or token'); info = { port: j.port | 0, token: String(j.token) }; }
    catch (e) { tell(null); return this.failed(T, 'Polaris Cam is not running, or its replay is off (' + (e.code === 'ENOENT' ? 'no ' + this.info : e.message) + ')'); }
    /* the camera: Polaris Cam's, asked now (the pilot may have changed it, or ticked another, during the flight) */
    const p = pickCam(c.cam, await camCams(info));
    cut.cam = T.cam = p.cam; known(p.cam);
    this.o.log(`Instant replay: camera ${p.cam + 1} (${p.why}).`);
    try {
      const r = await camRequest(info, 'POST', '/replay/clip', { cam: p.cam, touchdown_qpc_us: T.us, before_ms: c.beforeMs, after_ms: c.afterMs, slow: c.slow }, c.afterMs + 30000);
      const j = r.json || {};
      if (r.status !== 200 || !j.ok) { tell(null); return this.failed(T, 'Polaris Cam: ' + (j.error || 'HTTP ' + r.status)); }
      const file = String(j.path || '');
      if (!path.isAbsolute(file) || !/\.mp4$/i.test(file) || !fs.existsSync(file)) { tell(null); return this.failed(T, 'Polaris Cam gave no file'); }
      tell(j, file);
      if (T !== this.td || T.state === 'off') return;
      T.clip = { path: file, dur: Math.max(1, +j.duration_ms || 0), frames: +j.frames || 0 }; this.o.log(`The replay is ready: ${T.clip.frames} pictures, ${(T.clip.dur / 1000).toFixed(1)} s (${path.basename(file)}).`);
      if (T.state === 'wait') this.play(T);
    } catch (e) { tell(null); this.failed(T, 'Polaris Cam: ' + ((e && e.message) || e)); }
  }
  failed(T, why) { if (T !== this.td || T.state === 'off') return; this.o.log('No instant replay: ' + why + '.'); this.cancel(T, ''); }
  /* its time: on air if the clip is there; else waited for (a while) */
  due(T) {
    if (T !== this.td || T.state !== 'clip') return;
    if (T.clip) return this.play(T);
    T.state = 'wait'; T.timer = setTimeout(() => { if (T === this.td && T.state === 'wait') this.failed(T, 'Polaris Cam had no clip ' + (WAIT_MS / 1000) + ' s after its time'); }, WAIT_MS);
  }
  cancel(T, why) { clearTimeout(T.timer); T.state = 'off'; if (this.td === T) this.td = null; if (why) this.o.log('No instant replay: ' + why + '.'); }
  /* ---- on air ---- */
  async play(T) {
    clearTimeout(T.timer); const c = T.cfg, D = this.o.desk, obs = this.o.obs;
    const why = this.why() || (D.lastTake > T.at ? 'the director took a scene after the touchdown' : '');
    if (why) return this.cancel(T, why);
    T.state = 'load';
    const settingsIn = { is_local_file: true, local_file: T.clip.path, looping: false, restart_on_activate: true, clear_on_media_end: false };
    try { await obs.req('SetInputSettings', { inputName: c.source, inputSettings: settingsIn, overlay: true }); }
    catch (e) {
      /* no such source yet: made in the REPLAY scene, filling the picture */
      if (!/no (source|input) was found|not found/i.test(String(e.message))) return this.cancel(T, 'OBS: ' + e.message);
      try {
        const made = await obs.req('CreateInput', { sceneName: c.scene, inputName: c.source, inputKind: 'ffmpeg_source', inputSettings: settingsIn, sceneItemEnabled: true });
        this.o.log(`Instant replay: made the Media Source “${c.source}” in the scene “${c.scene}”.`);
        try {
          const v = await obs.req('GetVideoSettings');
          await obs.req('SetSceneItemTransform', { sceneName: c.scene, sceneItemId: made.sceneItemId, sceneItemTransform: { positionX: 0, positionY: 0, alignment: 5, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: +v.baseWidth || 1920, boundsHeight: +v.baseHeight || 1080 } });
        } catch (x) { /* left at its own size */ }
      } catch (x) { return this.cancel(T, 'OBS could not make the Media Source “' + c.source + '”: ' + x.message); }
    }
    /* (a TAKE while OBS was asked) */
    if (T !== this.td || T.state !== 'load') return;
    if (D.lastTake > T.at) return this.cancel(T, 'the director took a scene after the touchdown');
    T.prev = D.pgm !== c.scene ? D.pgm : ''; T.state = 'air'; T.onAt = Date.now(); this.onAir = T; D.hold(true);
    const err = await D.put(c.scene, 'replay');
    /* (a TAKE meanwhile ended it already: OBS takes the requests in order, so the director's scene is the one on air) */
    if (this.onAir !== T) return;
    if (err) { this.onAir = null; D.hold(false); return this.cancel(T, 'OBS: ' + err); }
    this.o.log(`Instant replay on air (${(T.clip.dur / 1000).toFixed(1)} s), then back to “${T.prev || '(the same)'}”.`);
    D.send({ t: 'replay', on: true, vs: Math.round(T.vs), g: +T.g.toFixed(2), dur: T.clip.dur, cam: T.cam != null ? T.cam : 0 });
    T.timer = setTimeout(() => this.end(T, 'done'), T.clip.dur + BACK_MS);
  }
  /* ended: by itself (back to the scene before, or the auto director's if a phase changed meanwhile), or by a TAKE or
     another scene put on air in OBS (left as it is) */
  async end(T, how) {
    if (this.onAir !== T) return; clearTimeout(T.timer); this.onAir = null; T.state = 'off'; if (this.td === T) this.td = null;
    const D = this.o.desk, c = T.cfg, auto = D.hold(false), took = D.lastTake > T.onAt;
    if (how === 'done' && !took && D.pgm === c.scene) {
      const to = auto || T.prev;
      if (to && D.scenes.includes(to)) { const err = await D.put(to, auto ? 'auto' : 'replay'); if (err) this.o.log('Instant replay: could not go back to “' + to + '”: ' + err); }
    } else if (how !== 'done') this.o.log('Instant replay ended by ' + (how === 'take' ? 'the director’s TAKE' : 'another scene in OBS') + '.');
    D.send({ t: 'replay', on: false });
  }
  /* the director's TAKE on the desk (desk.js): the replay yields */
  take() {
    if (this.onAir) return this.end(this.onAir, 'take');
    if (this.td) this.cancel(this.td, 'the director took a scene after the touchdown');
  }
  /* OBS's events: another scene on air while the replay is (from OBS itself, say) */
  event(type, d) {
    const T = this.onAir;
    if (T && type === 'CurrentProgramSceneChanged' && String((d && d.sceneName) || '') !== T.cfg.scene) this.end(T, 'away');
  }
  stop() {
    clearInterval(this.tick);
    if (this.td) this.cancel(this.td, '');
    if (this.onAir) { clearTimeout(this.onAir.timer); this.onAir = null; try { this.o.desk.hold(false); } catch (e) { /* gone */ } }
  }
}

/* (camRequest: also the black box's, blackbox.js) */
module.exports = { Replay, settings, nowUs, defaultInfo, camRequest, camCams, pickCam, DEFAULTS, SETTINGS_FILE };

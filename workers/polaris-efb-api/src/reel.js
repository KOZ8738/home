/* ---------- Black Box Theater, phase 2: the flight reels (Dec 2026) ----------
   Polaris Navdata on a pilot's simulator PC records each flight at 5 Hz (its blackbox.js) and, once the aircraft has
   landed and slowed to taxi, sends the recording here. The server looks it over with the FOQA rules (foqa.js), keeps
   it, and answers with the moments worth video (wantClips); Navdata then uploads Polaris Cam's .mp4 of each moment.
   Operations watch them on /admin › Replays: the cameras, the numbers and the glidepath in step, with the FOQA events
   as bookmarks.

   Kept:
     R2, the bucket bound as CHARTS (as the photos, under their own prefix; nothing to set up):
         reels/<id>/telemetry.json         the samples as rows ({ v, cols, rows, t0, qpcBaseUs, ... })
         reels/<id>/<evId>-c<cam>.mp4      a camera's clip of a moment
       (a lifecycle rule on this bucket that deletes old objects must leave reels/ out, as photos/)
     the Durable Object REEL, one named "reels" (SQLite): one row a reel (who, the flight, what FOQA found, its clips),
     the latest REEL_LIMITS.keep (100); an older one goes with its files (best effort): everything under reels/<id>/,
     as R2 lists it, so a clip its row no longer lists goes too.

   Polaris Navdata, with its key (Authorization: Bearer, see nav.js):
     POST /api/nav/reel/telemetry  JSON (4 MB at most) { k, fid, flight, from, to, ac, oo, vapp, rwy: { id, lat, lon,
                                   hdg }, qpcBaseUs, t0, td, tdVs, tdG, cols, samples }  (samples: objects, or rows in the
                                   order cols gives; 60 000 at most, more are left out)
                                   -> { ok, id, worst, score, events, summary, wantClips }
                                   (k, the recording's own key: sent again, the same reel is kept, not a second one)
     POST /api/nav/reel/clip?id=&ev=&cam=0..3[&t0=&dur=]   the .mp4 (video/mp4 or application/octet-stream, 25 MB at
                                   most, an ISO BMFF file: "ftyp" at byte 4), of a reel of this pilot's -> { ok, size }
                                   t0: where the clip starts on the recording's clock (ms), dur its length (ms)
   Staff (Cloudflare Access and the roles, mail.js: whoever sees Flight Watch or Reports; deleting, administrators):
     GET    /admin/api/reels                          -> { reels } newest first
     GET    /admin/api/reels/<id>                     -> { reel, telemetry }
     GET    /admin/api/reels/<id>/clip/<evId>/<cam>   the .mp4, with Range (206 Partial Content), for <video> to seek
     DELETE /admin/api/reels/<id>                     -> { ok, id }   the reel and its files */
import { analyzeFoqa, cleanSamples, toRows, FIELDS } from './foqa.js';

export const REEL_LIMITS = Object.freeze({ keep: 100, bytes: 4 * 1048576, samples: 60000, clip: 25 * 1048576, clips: 16, cams: 4, list: 100 });
const ID = /^[A-Za-z0-9_-]{16}$/, EV = /^e[0-9]{1,3}$/, KEY = /^[A-Za-z0-9_-]{8,40}$/, PILOT = /^[A-Za-z0-9_-]{1,32}$/;
export class ReelError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const J = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const bucket = (env) => (env && env.CHARTS) || null;
export const telKey = (id) => 'reels/' + id + '/telemetry.json';
export const clipKey = (id, ev, cam) => 'reels/' + id + '/' + ev + '-c' + cam + '.mp4';
const line = (v, n) => [...String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, n).join('').trim();
const code = (v, n) => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, n);
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const newId = () => { let s = ''; for (const x of crypto.getRandomValues(new Uint8Array(12))) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_'); };
const parse = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch (e) { return d; } };
/* an .mp4 (ISO BMFF): its first box is ftyp */
export const isMp4 = (b) => !!b && b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
/* the runway as sent: { id, lat, lon, hdg } (true heading), or null */
function rwyIn(r) {
  if (!r || typeof r !== 'object' || !fin(r.lat) || !fin(r.lon) || Math.abs(r.lat) > 90 || Math.abs(r.lon) > 180) return null;
  return { id: code(r.id, 4), lat: Math.round(r.lat * 1e6) / 1e6, lon: Math.round(r.lon * 1e6) / 1e6, hdg: fin(r.hdg) ? Math.round((((r.hdg % 360) + 360) % 360) * 10) / 10 : null };
}
const ooIn = (o) => { const r = {}; if (o && typeof o === 'object') for (const k of ['OUT', 'OFF', 'ON', 'IN']) if (/^\d\d:\d\d$/.test(String(o[k] || ''))) r[k] = o[k]; return r; };

/* ---------- the Durable Object: the reels' index ---------- */
export class FlightReel {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reel (id TEXT PRIMARY KEY, u TEXT NOT NULL, k TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL,
      fid TEXT NOT NULL DEFAULT '', flight TEXT NOT NULL DEFAULT '', dep TEXT NOT NULL DEFAULT '', arr TEXT NOT NULL DEFAULT '', ac TEXT NOT NULL DEFAULT '',
      worst TEXT NOT NULL DEFAULT 'ok', score INTEGER NOT NULL DEFAULT 100, tdvs REAL, tdg REAL, meta TEXT NOT NULL DEFAULT '{}', clips TEXT NOT NULL DEFAULT '[]')`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS reel_t ON reel (t)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS reel_uk ON reel (u, k)');
  }
  rows(q, ...b) { return this.sql.exec(q, ...b).toArray(); }
  one(q, ...b) { return this.rows(q, ...b)[0] || null; }
  async fetch(req) {
    let a; try { a = await req.json(); } catch (e) { return J({ error: 'Bad call' }, 400); }
    try { return J(this.call(a)); }
    catch (e) { return J({ error: e.message || 'Error' }, e.status || 500); }
  }
  call(a) {
    switch (a && a.op) {
      case 'find': return { id: this.find(String(a.u || ''), String(a.k || '')) };
      case 'put': return this.put(a.r || {}, Math.max(1, Math.min(1000, +a.keep || REEL_LIMITS.keep)));
      case 'get': return { reel: this.get(String(a.id || '')) };
      case 'list': return { reels: this.rows('SELECT * FROM reel ORDER BY t DESC, id DESC LIMIT ?', Math.max(1, Math.min(500, +a.n || REEL_LIMITS.list))) };
      case 'own': return this.own(String(a.id || ''), String(a.u || ''), String(a.ev || ''), +a.cam);
      case 'clip': return this.clip(a);
      case 'del': { const r = this.get(String(a.id || '')); if (!r) throw new ReelError(404, 'That replay is not there any more'); this.sql.exec('DELETE FROM reel WHERE id = ?', r.id); return { ok: true, reel: r }; }
      default: throw new ReelError(400, 'Unknown call');
    }
  }
  get(id) { return ID.test(id) ? this.one('SELECT * FROM reel WHERE id = ?', id) : null; }
  find(u, k) { if (!k) return null; const r = this.one('SELECT id FROM reel WHERE u = ? AND k = ?', u, k); return r ? r.id : null; }
  /* a reel, new or sent again (the same u and k: the same row, its clips kept), then the oldest past keep let go:
     -> { reel, gone: [rows] } (the worker deletes their files) */
  put(r, keep) {
    const id = String(r.id || ''), u = String(r.u || '');
    if (!ID.test(id) || !PILOT.test(u)) throw new ReelError(400, 'Bad reel');
    const was = this.get(id);
    if (was && was.u !== u) throw new ReelError(403, 'Not your replay');
    const t = was ? was.t : Math.max(Date.now(), ((this.one('SELECT MAX(t) AS t FROM reel') || {}).t || 0) + 1);
    const evIds = new Set(((r.meta && r.meta.events) || []).map((e) => e.id));
    const clips = was ? parse(was.clips, []).filter((c) => evIds.has(c.ev)) : [];
    this.sql.exec(`INSERT OR REPLACE INTO reel (id, u, k, t, fid, flight, dep, arr, ac, worst, score, tdvs, tdg, meta, clips) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, u, String(r.k || ''), t, String(r.fid || ''), String(r.flight || ''), String(r.dep || ''), String(r.arr || ''), String(r.ac || ''),
      ['ok', 'amber', 'red'].includes(r.worst) ? r.worst : 'ok', Math.max(0, Math.min(100, Math.round(+r.score || 0))), fin(r.tdvs) ? r.tdvs : null, fin(r.tdg) ? r.tdg : null,
      JSON.stringify(r.meta || {}), JSON.stringify(clips));
    const gone = this.rows('SELECT * FROM reel ORDER BY t DESC, id DESC LIMIT -1 OFFSET ?', keep);
    for (const g of gone) this.sql.exec('DELETE FROM reel WHERE id = ?', g.id);
    return { reel: this.get(id), gone, again: !!was };
  }
  /* may this pilot upload this camera's clip of this moment: the reel theirs, the moment one of its events, room for it */
  own(id, u, ev, cam) {
    const r = this.get(id);
    if (!r) throw new ReelError(404, 'That replay is not there any more');
    if (r.u !== u) throw new ReelError(403, 'Not your replay');
    if (!EV.test(ev) || !(parse(r.meta, {}).events || []).some((e) => e.id === ev)) throw new ReelError(400, 'No such moment in this replay');
    if (!(Number.isInteger(cam) && cam >= 0 && cam < REEL_LIMITS.cams)) throw new ReelError(400, 'cam is 0 to 3');
    const C = parse(r.clips, []);
    if (C.length >= REEL_LIMITS.clips && !C.some((c) => c.ev === ev && c.cam === cam)) throw new ReelError(409, 'This replay has all the clips it can keep');
    return { ok: true };
  }
  clip(a) {
    const id = String(a.id || ''), ev = String(a.ev || ''), cam = +a.cam;
    this.own(id, String(a.u || ''), ev, cam);
    const r = this.get(id), C = parse(r.clips, []).filter((c) => !(c.ev === ev && c.cam === cam));
    C.push({ ev, cam, size: Math.max(0, Math.round(+a.size || 0)), t0: fin(+a.t0) ? Math.round(+a.t0) : null, dur: fin(+a.dur) ? Math.max(0, Math.round(+a.dur)) : null, at: Date.now() });
    C.sort((x, y) => (x.t0 == null ? 0 : x.t0) - (y.t0 == null ? 0 : y.t0) || x.cam - y.cam);
    this.sql.exec('UPDATE reel SET clips = ? WHERE id = ?', JSON.stringify(C), id);
    return { ok: true, clips: C };
  }
}

/* ---------- Worker side ---------- */
async function reels(env, a) {
  if (!env || !env.REEL || typeof env.REEL.idFromName !== 'function') throw new ReelError(503, 'Replays are not set up on the server yet');
  let r;
  try { r = await env.REEL.get(env.REEL.idFromName('reels')).fetch('https://reel/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) }); }
  catch (e) { console.warn('[reel] index', e && e.message); throw new ReelError(503, 'Replays are not available right now'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ReelError(r.status, j.error || 'Replays are not available right now');
  return j;
}
/* a reel's files in R2 (its clips as its row lists them) */
const filesOf = (row) => [telKey(row.id), ...parse(row.clips, []).filter((c) => EV.test(String(c.ev)) && c.cam >= 0 && c.cam < 4).map((c) => clipKey(row.id, c.ev, c.cam))];
export const reelPrefix = (id) => 'reels/' + id + '/';
/* everything under reels/<id>/ (a clip its row no longer lists: a moment gone when the recording was sent again, an
   upload whose row was not updated), as R2 lists it; null when it cannot be listed (the tracked files then) */
async function listed(B, id) {
  if (typeof B.list !== 'function') return null;
  const keys = []; let cursor;
  try {
    for (let n = 0; n < 20; n++) {
      const r = await B.list({ prefix: reelPrefix(id), cursor, limit: 1000 });
      for (const o of (r && r.objects) || []) if (o && typeof o.key === 'string' && o.key.startsWith(reelPrefix(id))) keys.push(o.key);
      if (!r || !r.truncated || !r.cursor) return keys;
      cursor = r.cursor;
    }
    return keys;
  } catch (e) { console.warn('[reel] list', id, e && e.message); return null; }
}
async function dropFiles(env, rows) {
  const B = bucket(env); if (!B) return;
  const keys = new Set();
  for (const row of rows) {
    if (!row || !ID.test(String(row.id || ''))) continue;
    for (const k of filesOf(row)) keys.add(k);
    for (const k of (await listed(B, row.id)) || []) keys.add(k);
  }
  /* (R2 deletes 1000 keys a call at most) */
  const L = [...keys];
  for (let i = 0; i < L.length; i += 1000) { try { await B.delete(L.slice(i, i + 1000)); } catch (e) { console.warn('[reel] delete', e && e.message); } }
}
/* a reel as staff see it (full: with what FOQA found, for the player). t is when the server took it in (the list's
   order); tdAt when it touched down (UTC ms): the recording's start (t0) plus the touchdown on its clock (tdT), null
   when either is not known. t0 is the simulator PC's own clock, so a touchdown after the reel came in (more than
   TD_AHEAD) or long before it (TD_BEHIND, past any flight and a late upload) is a clock that is off: not known either */
const TD_AHEAD = 5 * 60_000, TD_BEHIND = 30 * 3600_000;
export function reelView(row, full) {
  const m = parse(row.meta, {}), clips = parse(row.clips, []), ev = Array.isArray(m.events) ? m.events : [], sm = m.summary || {};
  const td = fin(m.t0) && fin(sm.tdT) ? m.t0 + sm.tdT : null;
  const out = { id: row.id, u: row.u, t: row.t, fid: row.fid, flight: row.flight, dep: row.dep, arr: row.arr, ac: row.ac, worst: row.worst, score: row.score,
    tdVs: row.tdvs, tdG: row.tdg, n: m.n || 0, durationMs: sm.durationMs || 0, t0: m.t0 || null,
    tdAt: td != null && fin(row.t) && td <= row.t + TD_AHEAD && td >= row.t - TD_BEHIND ? td : null,
    codes: [...new Set(ev.filter((e) => e.sev !== 'ok' || e.code === 'TOUCHDOWN').map((e) => e.code))], clips: clips.length };
  if (full) Object.assign(out, { events: ev, summary: m.summary || {}, want: m.want || [], clips, oo: m.oo || {}, vapp: m.vapp || null, rwy: m.rwy || null, bytes: m.bytes || 0 });
  return out;
}
const fail = (e, where) => { if (!(e instanceof ReelError)) console.warn('[' + where + ']', e && (e.stack || e.message)); return [{ error: e instanceof ReelError ? e.message : 'Replays are not available right now' }, e instanceof ReelError ? e.status : 500]; };

/* POST /api/nav/reel/telemetry: a recording, looked over and kept */
async function telemetry(req, env, nav) {
  const B = bucket(env); if (!B) throw new ReelError(503, 'Replays are not set up on the server yet');
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new ReelError(415, 'Send JSON');
  if (+(req.headers.get('Content-Length') || 0) > REEL_LIMITS.bytes) throw new ReelError(413, 'The recording is too large (4 MB at most)');
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > REEL_LIMITS.bytes) throw new ReelError(413, 'The recording is too large (4 MB at most)');
  let b; try { b = JSON.parse(new TextDecoder().decode(buf)); } catch (e) { throw new ReelError(400, 'Bad body'); }
  if (!b || typeof b !== 'object' || !Array.isArray(b.samples)) throw new ReelError(400, 'No samples');
  const S = cleanSamples(b.samples, b.cols, REEL_LIMITS.samples);
  if (S.length < 10) throw new ReelError(400, 'Too few samples');
  const rwy = rwyIn(b.rwy), vapp = fin(b.vapp) && b.vapp > 40 && b.vapp < 400 ? Math.round(b.vapp) : null;
  /* the touchdown as Navdata measured it (the simulator's rate; the most G from every frame, which 5 samples a second
     can miss): numbers only, analyzeFoqa keeps them to their ranges */
  const A = analyzeFoqa(S, { vapp, rwyLat: rwy && rwy.lat, rwyLon: rwy && rwy.lon, rwyHdg: rwy && rwy.hdg, touchdown: fin(b.td) ? b.td : null,
    tdVs: fin(b.tdVs) ? b.tdVs : null, tdG: fin(b.tdG) ? b.tdG : null });
  const k = KEY.test(String(b.k || '')) ? String(b.k) : '';
  const id = (k && (await reels(env, { op: 'find', u: nav.u, k })).id) || newId();
  const flight = { fid: line(b.fid, 40), flight: code(b.flight, 12), dep: code(b.from, 4), arr: code(b.to, 4), ac: code(b.ac, 8) };
  const t0 = fin(b.t0) && b.t0 > 1.5e12 && b.t0 < 4e12 ? Math.round(b.t0) : null, qpcBaseUs = fin(b.qpcBaseUs) && b.qpcBaseUs > 0 ? Math.round(b.qpcBaseUs) : null;
  const doc = JSON.stringify({ v: 1, id, ...flight, t0, qpcBaseUs, td: A.summary.tdT, vapp, rwy, cols: FIELDS, rows: toRows(S) });
  await B.put(telKey(id), doc, { httpMetadata: { contentType: 'application/json' } });
  const meta = { events: A.events, summary: A.summary, want: A.wantClips, oo: ooIn(b.oo), vapp, rwy, t0, qpcBaseUs, n: S.length, bytes: doc.length };
  const r = await reels(env, { op: 'put', r: { id, u: nav.u, k, ...flight, worst: A.worst, score: A.score, tdvs: A.summary.tdVs, tdg: A.summary.tdG, meta } });
  if (r.gone && r.gone.length) await dropFiles(env, r.gone);
  return { ok: true, id, worst: A.worst, score: A.score, events: A.events, summary: A.summary, wantClips: A.wantClips };
}
/* POST /api/nav/reel/clip: one camera's clip of a moment of the pilot's own reel */
async function clipUp(req, url, env, nav) {
  const B = bucket(env); if (!B) throw new ReelError(503, 'Replays are not set up on the server yet');
  const id = String(url.searchParams.get('id') || ''), ev = String(url.searchParams.get('ev') || ''), cs = String(url.searchParams.get('cam') || ''), cam = /^[0-3]$/.test(cs) ? +cs : -1;
  if (!ID.test(id)) throw new ReelError(400, 'Which replay?');
  if (!EV.test(ev)) throw new ReelError(400, 'Which moment?');
  if (cam < 0) throw new ReelError(400, 'cam is 0 to 3');
  if (!/^(video\/mp4|application\/octet-stream)\b/i.test(req.headers.get('Content-Type') || '')) throw new ReelError(415, 'Send the clip as video/mp4');
  if (+(req.headers.get('Content-Length') || 0) > REEL_LIMITS.clip) throw new ReelError(413, 'The clip is too large (25 MB at most)');
  /* whose it is, before a byte is kept: another pilot's reel is never written over */
  await reels(env, { op: 'own', id, u: nav.u, ev, cam });
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > REEL_LIMITS.clip) throw new ReelError(413, 'The clip is too large (25 MB at most)');
  if (!isMp4(buf)) throw new ReelError(415, 'Not an MP4 video');
  const num = (k, lo, hi) => { const v = url.searchParams.get(k); return v != null && v !== '' && Number.isFinite(+v) ? Math.max(lo, Math.min(hi, Math.round(+v))) : null; };
  await B.put(clipKey(id, ev, cam), buf, { httpMetadata: { contentType: 'video/mp4' } });
  await reels(env, { op: 'clip', id, u: nav.u, ev, cam, size: buf.length, t0: num('t0', -120000, 30 * 3600_000), dur: num('dur', 0, 600000) });
  return { ok: true, size: buf.length };
}
/* /api/nav/reel/*, for Polaris Navdata (nav: { u, kid }, see nav.js) */
export async function reelNav(req, url, path, env, nav, h = {}) {
  try {
    if (req.method !== 'POST') return J({ error: 'Method not allowed' }, 405, h);
    if (path === '/api/nav/reel/telemetry') return J(await telemetry(req, env, nav), 200, h);
    if (path === '/api/nav/reel/clip') return J(await clipUp(req, url, env, nav), 200, h);
    return J({ error: 'Not found' }, 404, h);
  } catch (e) { const [b, s] = fail(e, 'reel nav'); return J(b, s, h); }
}

/* a Range header against a size: { s, e } (inclusive), null (none, or one not understood: the whole file), or 'bad' (416) */
export function byteRange(h, size) {
  const v = String(h || '').trim(); if (!v) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(v); if (!m) return null;   /* several ranges, or another unit: the whole file */
  if (m[1] === '' && m[2] === '') return 'bad';
  if (m[1] === '') { const n = +m[2]; if (!n || !size) return 'bad'; return { s: Math.max(0, size - n), e: size - 1 }; }
  const s = +m[1], e = m[2] === '' ? size - 1 : Math.min(+m[2], size - 1);
  if (!Number.isSafeInteger(s) || s >= size || e < s) return 'bad';
  return { s, e };
}
async function clipOut(req, env, id, ev, cam) {
  const B = bucket(env); if (!B) throw new ReelError(503, 'Replays are not set up on the server yet');
  const row = (await reels(env, { op: 'get', id })).reel;
  if (!row || !parse(row.clips, []).some((c) => c.ev === ev && c.cam === cam)) throw new ReelError(404, 'No such clip');
  const key = clipKey(id, ev, cam), head = await B.head(key);
  if (!head) throw new ReelError(404, 'No such clip');
  const size = +head.size || 0, hd = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline; filename="polaris-replay-' + id + '-' + ev + '-cam' + (cam + 1) + '.mp4"', ...(head.httpEtag ? { ETag: head.httpEtag } : {}) };
  const rg = byteRange(req.headers.get('Range'), size);
  if (rg === 'bad') return new Response(null, { status: 416, headers: { ...hd, 'Content-Range': 'bytes */' + size } });
  if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { ...hd, 'Content-Length': String(size) } });
  if (!rg) { const o = await B.get(key); if (!o) throw new ReelError(404, 'No such clip'); return new Response(o.body, { status: 200, headers: { ...hd, 'Content-Length': String(size) } }); }
  const o = await B.get(key, { range: { offset: rg.s, length: rg.e - rg.s + 1 } });
  if (!o) throw new ReelError(404, 'No such clip');
  return new Response(o.body, { status: 206, headers: { ...hd, 'Content-Range': 'bytes ' + rg.s + '-' + rg.e + '/' + size, 'Content-Length': String(rg.e - rg.s + 1) } });
}
/* /admin/api/reels/* (who: the staff member; mail.js has checked their role; admin: an administrator, who may delete) */
export async function reelsAdmin(req, url, path, env, who, admin) {
  try {
    const m = path.match(/^\/admin\/api\/reels(?:\/([A-Za-z0-9_-]{16})(?:\/clip\/(e[0-9]{1,3})\/([0-3]))?)?$/);
    if (!m) return J({ error: 'Not found' }, 404);
    const [, id, ev, cam] = m, get = req.method === 'GET' || req.method === 'HEAD';
    if (ev) { if (!get) return J({ error: 'Method not allowed' }, 405); return await clipOut(req, env, id, ev, +cam); }
    if (!id) {
      if (!get) return J({ error: 'Method not allowed' }, 405);
      return J({ reels: (await reels(env, { op: 'list', n: REEL_LIMITS.list })).reels.map((r) => reelView(r, false)), keep: REEL_LIMITS.keep });
    }
    if (get) {
      const row = (await reels(env, { op: 'get', id })).reel;
      if (!row) throw new ReelError(404, 'That replay is not there any more');
      let telemetry = null;
      const B = bucket(env);
      if (B) { try { const o = await B.get(telKey(id)); if (o) telemetry = parse(await o.text(), null); } catch (e) { console.warn('[reel] telemetry', id, e && e.message); } }
      return J({ reel: reelView(row, true), telemetry });
    }
    if (req.method === 'DELETE') {
      if (!admin) throw new ReelError(403, 'Only an administrator can delete a replay');
      const r = await reels(env, { op: 'del', id });
      await dropFiles(env, [r.reel]);
      return J({ ok: true, id, by: who || '' });
    }
    return J({ error: 'Method not allowed' }, 405);
  } catch (e) { const [b, s] = fail(e, 'reels admin'); return J(b, s); }
}

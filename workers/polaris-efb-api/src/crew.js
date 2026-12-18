/* ---------- Crew: check-in, briefing notifications, Web Push, flown tracks ----------
   One Durable Object (SQLite) named "crew". It keeps
     - the VAPID key pair for Web Push (made on first use, never leaves the object),
     - the pilots' push subscriptions (one per device) and which kinds of notification each device wants,
     - each pilot's current check-in (one vAMSYS booking) and the briefing notifications scheduled for it,
     - an outbox of pushes, sent in small batches from the object's alarm (a Worker may make only so many requests
       at once, and a notice to every pilot can mean many devices),
     - the track of a checked-in flight, read from the vAMSYS flight map every few minutes while it flies, so the
       logbook can draw it even when vAMSYS has no position reports for a PIREP,
     - each pilot's Clock alarms, merged by id from all their devices, which it rings by push (alarmSync).
   Push messages are encrypted for each device (RFC 8291, aes128gcm) and signed with VAPID (RFC 8292); the push
   services (Apple, Google, Mozilla) see only ciphertext.

   kinds of notification ("cats"): mail (notices, messages, staff replies), brief (check-in and briefings)

   Do Not Disturb follows the EFB on each device: the EFB sends its two switches (on now; on while flying) with the
   subscription and whenever they change. While Do Not Disturb is on, mail pushes for that device are held; "while
   flying" is decided here, from the vAMSYS flight map (the pilot's flight is airborne) or VATSIM (the pilot's CID
   above 2,500 ft and faster than 120 kt), as the EFB does. When it ends, the device gets one notification:
   "N messages arrived during your flight". Flight briefings are not held, like checklist alerts in the EFB. */

import { aocSend } from './aoc.js';
/* the push services of Chrome / Edge / Samsung (FCM), Firefox, Safari and Windows */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
import { loadsheetMsg, cleanWeights, lsRevision, lsFigOf } from './loadsheet.js';
import { aocTpl } from './aoctpl.js';
import { readPolicy, checkPlan, fetchTafs, releaseNo, releaseMsg, logCheck, cleanPlan, dispPlan, dispKey, baseKey, weightItems, WEIGHT_KEYS } from './dispatch.js';

const DAY = 86_400_000, MIN = 60_000;
/* Flight Watch's tracks (ltrk): a gap longer than this starts a new track; points kept per track; points sent out */
const LT_GAP = 45 * MIN, LT_MAX = 4000, LT_OUT = 600;
const ltKm = (a, b, c, d) => { const r = Math.PI / 180, h = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2; return 12742 * Math.asin(Math.min(1, Math.sqrt(h))); };
/* pushes per alarm run (each is one outgoing request). 35 kept within the Workers Free plan's 50 requests; on Workers
   Paid an invocation may make thousands, so a notice to every pilot goes out in fewer runs. The outbox stays here
   (not on the jobs queue): it is already kept in this object's SQLite, tried three times, and woken by its alarm. */
const BATCH = 100;
const TRAIL_EVERY = 3 * MIN, TRAIL_MAX = 2000;
const JOB_LEASE = 2 * MIN;          // how long a claim on a queued job holds (jobClaim)
const te = (s) => new TextEncoder().encode(s);
const cat = (...a) => { const n = a.reduce((x, b) => x + b.length, 0), o = new Uint8Array(n); let i = 0; for (const b of a) { o.set(b, i); i += b.length; } return o; };
export const b64u = {
  enc: (buf) => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec: (s) => { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); },
};
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
class CrewError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/* ---------- Web Push ---------- */
export async function pushEncrypt(payload, p256dh, auth) {
  const S = crypto.subtle, ua = b64u.dec(p256dh), au = b64u.dec(auth);
  if (ua.length !== 65 || au.length < 16) throw new Error('bad subscription keys');
  const as = await S.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await S.exportKey('raw', as.publicKey));
  const uaKey = await S.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await S.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const hk = async (salt, ikm, info, len) => new Uint8Array(await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await S.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
  const ikm = await hk(au, shared, cat(te('WebPush: info\0'), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hk(salt, ikm, te('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(salt, ikm, te('Content-Encoding: nonce\0'), 12);
  const key = await S.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await S.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(typeof payload === 'string' ? te(payload) : payload, new Uint8Array([2]))));
  const head = new Uint8Array(21 + 65); head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = 65; head.set(asPub, 21);
  return cat(head, ct);
}
export async function vapidHeader(endpoint, keys, now = Date.now()) {
  const h = b64u.enc(te('{"typ":"JWT","alg":"ES256"}'));
  const c = b64u.enc(te(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: 'https://koz8738.com/efb/' })));
  const k = await crypto.subtle.importKey('jwk', keys.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, te(h + '.' + c));
  return 'vapid t=' + h + '.' + c + '.' + b64u.enc(sig) + ', k=' + keys.pub;
}

/* ---------- vAMSYS (Operations API) for the flight map, inside the object ---------- */
let opsTok = null;
async function opsGet(env, path) {
  if (!env.VAMSYS_CLIENT_ID || !env.VAMSYS_CLIENT_SECRET) throw new Error('vAMSYS keys are not set');
  if (!opsTok || Date.now() > opsTok.exp) {
    const r = await fetch('https://vamsys.io/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.VAMSYS_CLIENT_ID, client_secret: env.VAMSYS_CLIENT_SECRET, scope: env.VAMSYS_SCOPE || 'ops:read' }) });
    if (!r.ok) throw new Error('vAMSYS token ' + r.status);
    const j = await r.json(); opsTok = { v: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in || 3600) - 120) * 1000 };
  }
  const r = await fetch('https://vamsys.io/api/v3/operations' + path, { headers: { Authorization: 'Bearer ' + opsTok.v, Accept: 'application/json' } });
  if (r.status === 401) opsTok = null;
  if (!r.ok) throw new Error('vAMSYS ' + path + ' ' + r.status);
  return r.json();
}
const num = (v) => (v == null || v === '' || isNaN(+v) ? null : +v);
/* a position report from vAMSYS, whatever it is called: [lat, lon, alt ft, ground speed kt, time ms] */
export function posrep(p) {
  if (!p || typeof p !== 'object') return null;
  const loc = p.location || p.position || {};
  const lat = num(p.latitude ?? p.lat ?? loc.lat ?? loc.latitude), lon = num(p.longitude ?? p.lon ?? p.lng ?? loc.lon ?? loc.lng ?? loc.longitude);
  if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const t = Date.parse(p.created_at || p.createdAt || p.timestamp || p.time || p.reported_at || p.sim_time || '') || null;
  return [Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, Math.round(num(p.altitude ?? p.altitude_msl ?? p.alt ?? p.altitudeMsl) ?? 0), Math.round(num(p.ground_speed ?? p.groundSpeed ?? p.groundspeed ?? p.gs) ?? 0) || null, t];
}
export function downsample(a, n) { if (a.length <= n) return a; const out = [], step = (a.length - 1) / (n - 1); for (let i = 0; i < n; i++) out.push(a[Math.round(i * step)]); return out; }

/* ---------- the Durable Object ---------- */
export class Crew {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    const x = (q) => this.sql.exec(q);
    x('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    x("CREATE TABLE IF NOT EXISTS subs (ep TEXT PRIMARY KEY, u TEXT NOT NULL, cid TEXT NOT NULL DEFAULT '', p256dh TEXT NOT NULL, auth TEXT NOT NULL, cats TEXT NOT NULL DEFAULT 'mail,brief', at INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0)");
    x('CREATE TABLE IF NOT EXISTS ci (u TEXT PRIMARY KEY, bid TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)');
    x('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, u TEXT NOT NULL DEFAULT \'\', data TEXT NOT NULL DEFAULT \'{}\')');
    x('CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, ep TEXT NOT NULL, payload TEXT NOT NULL, ttl INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)');
    x("CREATE TABLE IF NOT EXISTS trk (bid TEXT PRIMARY KEY, u TEXT NOT NULL, dep TEXT NOT NULL DEFAULT '', arr TEXT NOT NULL DEFAULT '', t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, pts TEXT NOT NULL DEFAULT '[]')");
    for (const c of ['dnd INTEGER NOT NULL DEFAULT 0', 'dndf INTEGER NOT NULL DEFAULT 1']) { try { x('ALTER TABLE subs ADD COLUMN ' + c); } catch (e) {} }
    x('CREATE TABLE IF NOT EXISTS held (id INTEGER PRIMARY KEY AUTOINCREMENT, ep TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL)');
    x('CREATE INDEX IF NOT EXISTS held_ep ON held (ep)');
    x('CREATE INDEX IF NOT EXISTS subs_u ON subs (u)'); x('CREATE INDEX IF NOT EXISTS jobs_at ON jobs (at)'); x('CREATE INDEX IF NOT EXISTS trk_u ON trk (u)');
    /* every Polaris flight's track for Flight Watch: points [lat, lon, ft, unix s] (see ltrk) */
    x("CREATE TABLE IF NOT EXISTS ltrk (k TEXT PRIMARY KEY, cs TEXT NOT NULL, dep TEXT NOT NULL DEFAULT '', arr TEXT NOT NULL DEFAULT '', t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, pts TEXT NOT NULL DEFAULT '[]')");
    x('CREATE INDEX IF NOT EXISTS ltrk_cs ON ltrk (cs, t1)');
    /* Clock alarms, the same on every device of a pilot (see alarmSync): one row per alarm or tombstone, and the
       running timer and snoozes of each device */
    x("CREATE TABLE IF NOT EXISTS al (u TEXT NOT NULL, id TEXT NOT NULL, t INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0, old INTEGER NOT NULL DEFAULT 0, lg TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (u, id))");
    x("CREATE TABLE IF NOT EXISTS aleph (u TEXT NOT NULL, dev TEXT NOT NULL, at INTEGER NOT NULL, list TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (u, dev))");
  }
  rows(q, ...b) { return this.sql.exec(q, ...b).toArray(); }
  one(q, ...b) { return this.rows(q, ...b)[0] || null; }
  async fetch(req) {
    let a; try { a = await req.json(); } catch (e) { return J({ error: 'Bad call' }, 400); }
    try { return J(await this.call(a)); } catch (e) { return J({ error: e.message || 'Error' }, e.status || 500); }
  }
  async call(a) {
    switch (a.op) {
      case 'key': return { key: (await this.vapid()).pub };
      case 'sub': { const r = this.sub(a); await this.wake(); return r; }
      case 'dnd': return this.setDnd(a);
      /* only a subscription of that pilot's (P2, Dec 2026): the EFB's /api/efb/push/unsub and signing out (auth.js) both
         name the pilot signed in, so nobody takes another pilot's device off push; no pilot named is refused. The answer
         is the same whether or not it was theirs (nothing to learn about someone else's endpoint). */
      case 'unsub': if (!a.u) throw new CrewError(400, 'No pilot'); this.sql.exec('DELETE FROM subs WHERE ep = ? AND u = ?', String(a.endpoint || ''), String(a.u)); return { ok: true };
      case 'unsubAll': this.sql.exec('DELETE FROM subs WHERE u = ?', String(a.u || '')); return { ok: true };
      case 'subGet': { const s = this.one('SELECT u, cats, ok FROM subs WHERE ep = ?', String(a.endpoint || '')); return { sub: s && s.u === a.u ? { cats: s.cats.split(',').filter(Boolean), ok: s.ok } : null }; }
      case 'notify': { const n = this.enqueue(a.to || {}, a.cat || 'mail', a.payload || {}); await this.wake(); return { ok: true, devices: n }; }
      case 'schedule': this.job(a.id, a.at, a.kind, a.u || '', a.data || {}); await this.wake(); return { ok: true };
      case 'unjob': this.sql.exec('DELETE FROM jobs WHERE id = ?', String(a.id || '')); return { ok: true };
      case 'checkin': { const r = this.checkin(a); await this.wake(); return r; }
      case 'checkout': return this.checkout(a.u);
      case 'ciOfp': { const r = await this.dispQ(String(a.u || ''), () => this.ciOfp(a)); await this.wake(); return r; }
      case 'dispCapt': { const r = await this.dispQ(String(a.u || ''), () => this.dispCapt(a)); await this.wake(); return r; }
      case 'ciList': return { list: this.rows('SELECT u, data, at FROM ci').map((r) => { const d = JSON.parse(r.data); return { u: r.u, to: d.to || '', altn: d.altn || '', std: d.std || null, sta: d.sta || null, fl: d.callsign || d.flight || '', from: d.from || '', at: r.at,
        disp: d.disp ? { res: d.disp.res, rel: d.disp.rel ? d.disp.rel.no : '', capt: !!d.disp.capt, at: d.disp.at } : null }; }) };
      /* Documents: a pilot's "I have read it" on a Polaris document that asks for it (docs.js): kv ack:<doc id>:<pilot> -> { v, t } */
      case 'docAck': {
        const id = String(a.id || '').slice(0, 40), u = String(a.u || '').slice(0, 20), v = Math.round(+a.v) || 0;
        if (!/^[a-z0-9]{8,40}$/.test(id) || !u || !(v > 0)) throw new CrewError(400, 'Bad document');
        const t = Date.now(); this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'ack:' + id + ':' + u, JSON.stringify({ v, t }));
        return { ok: true, v, t };
      }
      case 'docAcks': {
        const out = {}, me = a.u ? String(a.u) : '';
        for (const r of this.rows("SELECT k, v FROM kv WHERE k LIKE 'ack:%'")) { const [, id, who] = r.k.split(':'); if (me && who !== me) continue; (out[id] = out[id] || {})[who] = JSON.parse(r.v); }
        return { acks: out };
      }
      case 'wxSeen': { const r = this.wxSeen(a); if (r.sent) await this.wake(); return r; }
      case 'gsxSet': { const r = this.gsxSet(a); if (r.sent) await this.wake(); return r; }
      case 'aocSeen': return this.aocSeen(a);
      case 'aocAck': return this.aocAck(a);
      case 'aocRcpts': return this.aocRcpts(a);
      case 'syncGet': return { sync: this.syncGet(String(a.u || '')) };
      case 'syncSet': return this.syncSet(a);
      case 'gsxGet': { const row = this.one('SELECT v FROM kv WHERE k = ?', 'gsx:' + String(a.u || '')); return { gsx: row ? JSON.parse(row.v) : null }; }
      case 'navWant': return this.navWant(a);
      case 'ciGet': { const r = this.one('SELECT * FROM ci WHERE u = ?', String(a.u || '')); return { checkin: r ? { ...JSON.parse(r.data), at: r.at, jobs: this.rows("SELECT at, kind FROM jobs WHERE u = ? AND kind = 'brief' ORDER BY at", r.u).map((j) => ({ at: j.at, kind: j.kind })) } : null }; }
      case 'trkFind': return { track: this.trkFind(a) };
      case 'ltrk': return this.ltrk(a);
      case 'jobClaim': return this.jobClaim(a);
      case 'jobSet': return this.jobSet(a);
      case 'alarmSync': { const r = this.alarmSync(String(a.u || ''), a); await this.wake(); return r; }
      case 'alarmGet': { if (!a.u) throw new CrewError(400, 'No pilot'); return { ok: true, ...this.alarmOut(String(a.u)) }; }
      default: throw new CrewError(400, 'Unknown call');
    }
  }

  async vapid() {
    const r = this.one("SELECT v FROM kv WHERE k = 'vapid'");
    if (r) return JSON.parse(r.v);
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const keys = { jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('vapid', ?)", JSON.stringify(keys));
    return keys;
  }
  sub(a) {
    const s = a.sub || {}, ep = String(s.endpoint || ''), k = s.keys || {};
    if (!/^https:\/\/[^\s]+$/.test(ep) || ep.length > 1000) throw new CrewError(400, 'Not a push subscription');
    let host = ''; try { host = new URL(ep).hostname.toLowerCase(); } catch (e) { /* not a URL */ }
    if (!PUSH_HOSTS.test(host)) throw new CrewError(400, 'That push service isn’t supported');
    if (!k.p256dh || !k.auth) throw new CrewError(400, 'The subscription has no keys');
    if (!a.u) throw new CrewError(400, 'No pilot');
    const cats = (Array.isArray(a.cats) ? a.cats : ['mail', 'brief']).filter((c) => c === 'mail' || c === 'brief').join(',');
    /* a device another pilot has registered (P2, Dec 2026): not taken over by its endpoint alone, which would send
       that pilot's notifications to keys of the caller's choosing. Taken over only with the same keys (p256dh and
       auth, which only that browser and this object have: another pilot now signed in on the same device), and then
       what was held for the pilot before is dropped (their messages, not the new pilot's). The same pilot, or a new
       endpoint: as before. */
    const prev = this.one('SELECT u, p256dh, auth FROM subs WHERE ep = ?', ep);
    if (prev && prev.u !== String(a.u)) {
      if (prev.p256dh !== String(k.p256dh) || prev.auth !== String(k.auth)) throw new CrewError(403, 'This device is registered for push by another pilot');
      this.sql.exec('DELETE FROM held WHERE ep = ?', ep);
    }
    const old = this.one('SELECT dnd, dndf FROM subs WHERE ep = ?', ep) || { dnd: 0, dndf: 1 };
    const dnd = a.dnd != null ? (a.dnd ? 1 : 0) : old.dnd, dndf = a.dndFlight != null ? (a.dndFlight ? 1 : 0) : old.dndf;
    this.sql.exec('INSERT OR REPLACE INTO subs (ep, u, cid, p256dh, auth, cats, at, ok, fails, dnd, dndf) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT ok FROM subs WHERE ep = ?), 0), 0, ?, ?)',
      ep, String(a.u), String(a.cid || ''), String(k.p256dh), String(k.auth), cats, Date.now(), ep, dnd, dndf);
    /* at most 6 devices per pilot: the oldest go */
    const L = this.rows('SELECT ep FROM subs WHERE u = ? ORDER BY at DESC', String(a.u));
    for (const x of L.slice(6)) this.sql.exec('DELETE FROM subs WHERE ep = ?', x.ep);
    return { ok: true, cats: cats.split(',').filter(Boolean), dnd: !!dnd, dndFlight: !!dndf };
  }
  async setDnd(a) {
    const r = this.one('SELECT u FROM subs WHERE ep = ?', String(a.endpoint || ''));
    if (!r || r.u !== String(a.u)) throw new CrewError(404, 'This device is not registered for push');
    this.sql.exec('UPDATE subs SET dnd = ?, dndf = ? WHERE ep = ?', a.dnd ? 1 : 0, a.dndFlight === false ? 0 : 1, String(a.endpoint));
    await this.wake();
    return { ok: true };
  }
  /* is this pilot flying right now? (vAMSYS flight map, else VATSIM by CID; each read at most once a minute) */
  async flying(u, cid) {
    const now = Date.now();
    if (!this.fm || now - this.fm.at > 60_000) { let d = null; try { d = (await opsGet(this.env, '/flight-map')).data || []; } catch (e) {} this.fm = { at: now, d: d || (this.fm && this.fm.d) || [] }; }
    const f = this.fm.d.find((x) => x.pilot && String(x.pilot.username || '').toUpperCase() === u);
    if (f) { const pr = f.progress || {}; if (/climb|cruise|descent|final|takeoff|airborne|en.?route/i.test(String(pr.currentPhase || pr.phase || ''))) return true; if (+pr.altitude > 2500 && +pr.groundSpeed > 120) return true; }
    if (!cid) return false;
    if (!this.vs || now - this.vs.at > 60_000) { let p = null; try { const r = await fetch('https://data.vatsim.net/v3/vatsim-data.json'); if (r.ok) p = ((await r.json()).pilots || []).map((x) => [String(x.cid), x.altitude, x.groundspeed]); } catch (e) {} this.vs = { at: now, p: p || (this.vs && this.vs.p) || [] }; }
    const v = this.vs.p.find((x) => x[0] === String(cid));
    return !!(v && v[1] > 2500 && v[2] > 120);
  }
  async dndNow(sub) { return !!sub.dnd || (!!sub.dndf && (await this.flying(sub.u, sub.cid))); }
  /* held mail pushes: one summary per device once its Do Not Disturb has ended */
  async releaseHeld() {
    const eps = this.rows('SELECT ep, COUNT(*) AS n, MIN(at) AS t0 FROM held GROUP BY ep');
    for (const h of eps) {
      const sub = this.one('SELECT * FROM subs WHERE ep = ?', h.ep);
      if (!sub) { this.sql.exec('DELETE FROM held WHERE ep = ?', h.ep); continue; }
      if (await this.dndNow(sub) && Date.now() - h.t0 < DAY) continue;
      const L = this.rows('SELECT payload FROM held WHERE ep = ? ORDER BY id', h.ep).map((r) => { try { return JSON.parse(r.payload); } catch (e) { return {}; } });
      this.sql.exec('DELETE FROM held WHERE ep = ?', h.ep);
      const first = L[0] || {}, n = L.length;
      const body = JSON.stringify({ title: n > 1 ? n + ' messages arrived while Do Not Disturb was on' : 'A message arrived while Do Not Disturb was on', body: (first.title || '') + (n > 1 ? ' and ' + (n - 1) + ' more' : first.body ? ' — ' + first.body : ''), url: '#mail', tag: 'held', cat: 'mail' });
      this.sql.exec('INSERT INTO outbox (ep, payload, ttl, tries, at) VALUES (?, ?, ?, 0, ?)', h.ep, body.slice(0, 2000), 6 * 3600, Date.now());
    }
  }
  /* queue one payload for every matching device; returns how many */
  enqueue(to, c, payload) {
    let L;
    const who = (t) => this.rows("SELECT ep, cats FROM subs WHERE (? != '' AND u = ?) OR (? != '' AND cid = ?)", t.u || '', t.u || '', t.cid ? String(t.cid) : '', t.cid ? String(t.cid) : '');
    if (to.all) L = this.rows('SELECT ep, cats FROM subs');
    else if (Array.isArray(to.many)) { const by = new Map(); for (const t of to.many) for (const s of who(t || {})) by.set(s.ep, s); L = [...by.values()]; } // a crew: each device once
    else L = who(to);
    L = L.filter((s) => c === 'alarm' || s.cats.split(',').includes(c));   // an alarm reaches every device with push on
    const body = JSON.stringify({ title: String(payload.title || 'Polaris EFB').slice(0, 120), body: String(payload.body || '').slice(0, 600), url: String(payload.url || '#mail').slice(0, 120), tag: String(payload.tag || '').slice(0, 64), cat: c });
    for (const s of L) this.sql.exec('INSERT INTO outbox (ep, payload, ttl, tries, at) VALUES (?, ?, ?, 0, ?)', s.ep, body, payload.ttl || 4 * 3600, Date.now());
    return L.length;
  }
  job(id, at, kind, u, data) { this.sql.exec('INSERT OR REPLACE INTO jobs (id, at, kind, u, data) VALUES (?, ?, ?, ?, ?)', String(id), Math.round(at), kind, u, JSON.stringify(data)); }
  async wake(at) {
    const nj = this.one('SELECT MIN(at) AS at FROM jobs'), ob = this.one('SELECT COUNT(*) AS n FROM outbox');
    let next = at || Infinity;
    if (ob && ob.n) next = Math.min(next, Date.now() + 50);
    if (nj && nj.at != null) next = Math.min(next, Math.max(Date.now() + 50, nj.at));
    const hd = this.one('SELECT COUNT(*) AS n FROM held'); if (hd && hd.n) next = Math.min(next, Date.now() + 2 * MIN);
    if (next === Infinity) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur == null || cur > next || cur < Date.now() - 5000) await this.ctx.storage.setAlarm(next);
  }

  /* ---- check-in ---- */
  checkin(a) {
    const u = String(a.u || ''), b = a.booking || {}; if (!u || !b.id) throw new CrewError(400, 'No booking');
    const now = Date.now(), std = Date.parse(b.departureTime || '') || 0, sta = Date.parse(b.arrivalTime || '') || 0;
    const data = { bookingId: String(b.id), flight: b.flight || '', callsign: b.callsign || '', from: b.from || '', to: b.to || '', fromName: b.fromName || '', toName: b.toName || '',
      std: std || null, sta: sta || null, altn: /^[A-Z0-9]{4}$/.test(a.altn || '') ? a.altn : '', type: b.type || '', registration: b.registration || '', altitude: b.altitude ?? null, costIndex: b.costIndex ?? null, route: b.route || '', network: b.network || '' };
    this.checkout(u, true);
    this.sql.exec('INSERT OR REPLACE INTO ci (u, bid, data, at) VALUES (?, ?, ?, ?)', u, data.bookingId, JSON.stringify(data), now);
    const fl = data.callsign || data.flight || 'your flight', hhmm = (t) => new Date(t).toISOString().slice(11, 16) + 'Z';
    this.enqueue({ u }, 'brief', { title: 'Checked in · ' + fl, body: `${data.from} → ${data.to}${std ? ' · STD ' + hhmm(std) : ''}${data.type ? ' · ' + data.type : ''}${data.registration ? ' ' + data.registration : ''}. Your briefing is ready.`, url: '#simbrief', tag: 'ci-' + data.bookingId });
    if (std && std - 45 * MIN > now) this.job('brief:dep:' + u, std - 45 * MIN, 'brief', u, { phase: 'dep', icao: data.from, fl, std, bid: data.bookingId });
    if (sta && sta - 40 * MIN > now) this.job('brief:arr:' + u, sta - 40 * MIN, 'brief', u, { phase: 'arr', icao: data.to, fl, sta, bid: data.bookingId });
    /* record the flown track from the flight map while it flies */
    this.sql.exec('INSERT OR REPLACE INTO trk (bid, u, dep, arr, t0, t1, seen, pts) VALUES (?, ?, ?, ?, ?, ?, 0, COALESCE((SELECT pts FROM trk WHERE bid = ?), \'[]\'))', data.bookingId, u, data.from, data.to, now, now, data.bookingId);
    this.job('trail:' + u, Math.max(now + MIN, std ? std - 30 * MIN : now + MIN), 'trail', u, { bid: data.bookingId, until: (sta || std || now) + (sta ? 4 : 20) * 3600_000 });
    return { ok: true, checkin: { ...data, at: now } };
  }
  /* the destination or alternate weather for a checked-in flight got worse (or came back): tell the pilot, once per change */
  wxSeen(a) {
    const u = String(a.u || ''), icao = String(a.icao || ''); if (!u || !icao) return { ok: false };
    const k = 'wxw:' + u + ':' + icao, row = this.one('SELECT v FROM kv WHERE k = ?', k), prev = row ? JSON.parse(row.v) : null;
    const R = { VFR: 0, MVFR: 1, IFR: 2, LIFR: 3 }, r = R[a.cat] ?? null, pr = prev ? (R[prev.cat] ?? null) : null;
    const hz = Array.isArray(a.hz) ? a.hz.map(String).slice(0, 6) : [], newHz = hz.filter((x) => !(prev && (prev.hz || []).includes(x)));
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify({ cat: a.cat || (prev && prev.cat) || '', hz, at: Date.now() }));
    const parts = [];
    if (r != null && r >= 2 && (pr == null || r > pr)) parts.push('now ' + a.cat);
    if (newHz.length) parts.push(newHz.join(', '));
    const better = prev && pr != null && pr >= 2 && r != null && r <= 1;
    if (!parts.length && !better) return { ok: true, sent: false };
    const who = a.role === 'altn' ? 'Alternate' : 'Destination', fl = a.fl ? ' · ' + a.fl : '';
    const title = parts.length ? `${who} ${icao}: ${parts.join(' · ')}` : `${who} ${icao}: back to ${a.cat}`;
    this.enqueue({ u }, 'brief', { title, body: String(a.raw || '').slice(0, 180) + fl, url: '#wx', tag: 'wx-' + icao });
    return { ok: true, sent: true };
  }
  /* airports the pilot's iPad asked Polaris Navdata (on the simulator PC, sending by itself) for: kept 10 minutes from
     the last change, at most 8. a.icao alone asks (again); with a.st 'done' or 'error' (and a.err) Navdata answered;
     a.get lists those still asked for (for Navdata), a.one reports one (for the iPad) */
  navWant(a) {
    const u = String(a.u || ''); if (!u) return { ok: false };
    const k = 'nw:' + u, row = this.one('SELECT v FROM kv WHERE k = ?', k), now = Date.now();
    let L = (row ? JSON.parse(row.v) : []).filter((x) => x && now - x.t < 600000);
    const ic = String(a.icao || '').toUpperCase(), okIc = /^[A-Z0-9]{3,4}$/.test(ic);
    if (a.get) return { want: L.filter((x) => x.st === 'ask').map((x) => x.icao) };
    if (a.one) { const x = okIc && L.find((y) => y.icao === ic); return { want: x ? { st: x.st, err: x.err || '', t: x.t, asked: x.asked || x.t } : null }; }
    if (!okIc) return { ok: false };
    const was = L.find((x) => x.icao === ic);
    if (a.st === 'done' || a.st === 'error') { if (!was) return { ok: true }; Object.assign(was, { st: a.st, t: now, err: a.st === 'error' ? String(a.err || '').slice(0, 200) : '' }); }
    else { L = L.filter((x) => x.icao !== ic); L.push({ icao: ic, st: 'ask', t: now, asked: now }); L = L.slice(-8); }
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(L));
    return { ok: true };
  }
  /* GSX Pro's ground services, sent by the EFB open on the simulator PC (gsx.js): kept per pilot for the pilot's other
     devices, and a push when a service the pilot may be waiting for away from the screen has finished */
  gsxSet(a) {
    const u = String(a.u || ''); if (!u || !a.v || typeof a.v !== 'object') return { ok: false };
    const K = ['coua', 'board', 'deboard', 'cater', 'fuel', 'dep', 'deice', 'cargoB', 'cargoD', 'hose', 'paxB', 'paxD', 'pax', 'fob'], v = {};
    for (const k of K) { const n = Number(a.v[k]); if (Number.isFinite(n) && n >= 0 && n < 1000000) v[k] = Math.round(n); }
    const k = 'gsx:' + u, row = this.one('SELECT v FROM kv WHERE k = ?', k), prev = row ? JSON.parse(row.v) : null, p = (prev && prev.v) || {};
    /* the OOOI times the simulator PC stamped, for the flight plan it has open (fid), so the pilot's iPad shows them too */
    const oo = {}; if (a.oo && typeof a.oo === 'object') for (const x of ['OUT', 'OFF', 'ON', 'IN']) if (/^\d\d:\d\d$/.test(String(a.oo[x] || ''))) oo[x] = a.oo[x];
    const fid = String(a.fid || '').slice(0, 40), same = !!prev && (prev.fid || '') === fid, now = Date.now();
    /* from Polaris Navdata itself (no EFB open on the simulator PC; see nav.js): a time already kept for this flight
       stays (Navdata only fills the empty ones), and the turnaround is worked out here from what changed */
    if (a.nav && same && prev.oo) for (const x of ['OUT', 'OFF', 'ON', 'IN']) if (prev.oo[x]) oo[x] = prev.oo[x];
    /* the last touchdown (Navdata sends it; kept through the EFB's own posts, 12 hours) */
    let land = prev && prev.land && now - prev.land.t < 12 * 3600_000 ? prev.land : null;
    if (a.land && typeof a.land === 'object' && Number.isFinite(+a.land.t) && Number.isFinite(+a.land.fpm) && Math.abs(now - a.land.t) < 12 * 3600_000) {
      const L = a.land; land = { t: Math.round(+L.t), fpm: Math.round(+L.fpm), g: +(+L.g || 1).toFixed(2), ias: Math.round(+L.ias || 0), pitch: +(+L.pitch || 0).toFixed(1), fl: String(L.fl || '').slice(0, 12), fid: String(L.fid || '').slice(0, 40) };
    }
    /* the turnaround so far: when each service was called (4), started (5) and finished (6) */
    const SV = ['board', 'cater', 'fuel', 'deice', 'dep', 'deboard'];
    let log = (Array.isArray(a.log) ? a.log : []).slice(-60)
      .filter((e) => e && SV.includes(e.k) && [4, 5, 6].includes(e.s) && Number.isFinite(e.t)).map((e) => ({ k: e.k, s: e.s, t: Math.round(e.t) }));
    if (a.nav) {
      log = same && Array.isArray(prev.log) ? prev.log.slice(-60) : [];
      for (const s of SV) if (prev && same ? p[s] !== v[s] && v[s] >= 4 && v[s] <= 6 : v[s] === 4 || v[s] === 5) log.push({ k: s, s: v[s], t: now });
      log = log.slice(-60);
    }
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify({ v, at: now, ac: String(a.ac || '').slice(0, 60), fid, oo, log, ...(land ? { land } : {}) }));
    /* only a change seen within the last 10 minutes counts (a bridge coming back online is not news) */
    const fresh = prev && Date.now() - prev.at < 600000, done = (x) => fresh && p[x] !== 6 && v[x] === 6;
    const msgs = [];
    if (done('board')) msgs.push(['Boarding complete', (v.paxB ? v.paxB + ' passengers on board. ' : '') + 'Time for the final loadsheet.', 'gsx-board']);
    if (done('fuel')) msgs.push(['Refuelling complete', 'The fuel truck is done.', 'gsx-fuel']);
    if (done('cater')) msgs.push(['Catering complete', 'The catering truck is done.', 'gsx-cater']);
    if (done('deboard')) msgs.push(['Deboarding complete', (v.paxD ? v.paxD + ' passengers off. ' : '') + 'Ready for the next flight.', 'gsx-deboard']);
    for (const m of msgs) this.enqueue({ u }, 'brief', { title: 'GSX · ' + m[0], body: m[1], url: '#gsx', tag: m[2] });
    return { ok: true, sent: msgs.length > 0 };
  }
  /* AOC receipts (see aoc.js): kv 'aocr:<message id>:<pilot>' -> { d: when the pilot's EFB first had it, a: when the pilot
     pressed ACCEPT, r: or REJECT }. Kept 30 days. */
  aocSeen(a) {
    const u = String(a.u || ''), now = Date.now(), r = {}; if (!u) return { r };
    for (const raw of (Array.isArray(a.ids) ? a.ids : []).slice(0, 100)) {
      const id = String(raw).replace(/[^a-z0-9]/gi, '').slice(0, 24); if (!id) continue;
      const k = 'aocr:' + id + ':' + u, row = this.one('SELECT v FROM kv WHERE k = ?', k);
      let v = row ? JSON.parse(row.v) : null;
      if (!v) { v = { d: now }; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(v)); }
      r[id] = v;
    }
    return { r };
  }
  aocAck(a) {
    const u = String(a.u || ''), id = String(a.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 24); if (!u || !id) throw new CrewError(400, 'No message');
    const k = 'aocr:' + id + ':' + u, row = this.one('SELECT v FROM kv WHERE k = ?', k), v = row ? JSON.parse(row.v) : {}, now = Date.now();
    if (!v.d) v.d = now;
    /* the first answer stands: ACCEPT (a) or REJECT (r) */
    if (!v.a && !v.r) v[a.rej ? 'r' : 'a'] = Math.min(now, Number(a.at) > v.d ? Number(a.at) : now);
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(v));
    return { ok: true, r: v };
  }
  aocRcpts(a) {
    const want = new Set((Array.isArray(a.ids) ? a.ids : []).map(String)), r = {}, old = Date.now() - 30 * 86400_000;
    for (const row of this.rows("SELECT k, v FROM kv WHERE k >= 'aocr:' AND k < 'aocr;'")) {
      const [, id, ...rest] = row.k.split(':'), v = JSON.parse(row.v);
      if ((v.d || 0) < old) { this.sql.exec('DELETE FROM kv WHERE k = ?', row.k); continue; }
      if (want.has(id)) (r[id] || (r[id] = [])).push({ u: rest.join(':'), d: v.d || 0, a: v.a || 0, r: v.r || 0 });
    }
    return { r };
  }
  /* the pilot's SimBrief ID and plan, for the pilot's other devices (see syncPost): each kept with the time it was set
     on the device, and the later one wins. The plan itself is in KV (gzipped); this keeps where. */
  syncGet(u) { const row = this.one('SELECT v FROM kv WHERE k = ?', 'sync:' + u); return row ? JSON.parse(row.v) : { sb: '', sbAt: 0, ofp: null }; }
  syncSet(a) {
    const u = String(a.u || ''); if (!u) return { ok: false };
    const cur = this.syncGet(u), old = (cur.ofp && cur.ofp.blob) || ''; let took = false, drop = '';
    if (a.sb != null && Number(a.sbAt) > (cur.sbAt || 0)) { cur.sb = String(a.sb).trim().slice(0, 64); cur.sbAt = Number(a.sbAt); took = true; }
    if (a.ofp && Number(a.ofp.at) > ((cur.ofp && cur.ofp.at) || 0)) { cur.ofp = a.ofp; took = true; if (old && old !== a.ofp.blob) drop = old; }
    else if (a.ofp && a.ofp.blob) drop = a.ofp.blob;   // older than the plan kept: its copy goes
    if (took) this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'sync:' + u, JSON.stringify(cur));
    return { ok: true, took, drop, sync: cur };
  }
  checkout(u, quiet) {
    this.sql.exec('DELETE FROM ci WHERE u = ?', u);
    this.sql.exec('DELETE FROM kv WHERE k LIKE ?', 'wxw:' + u + ':%');
    this.sql.exec("DELETE FROM jobs WHERE u = ? AND kind IN ('brief', 'ls')", u);
    if (!quiet) this.sql.exec("DELETE FROM jobs WHERE u = ? AND kind = 'trail'", u);
    return { ok: true };
  }
  /* the plan for the checked-in flight (from the EFB): its weights (the final loadsheet goes 15 minutes before STD) and
     its summary for the dispatch release (dispatch.js), checked now; a.recheck checks the same plan again. A check that
     could not be made (the policy in the ops ledger not answering) releases nothing: dispErr says so. Run in the
     pilot's queue (dispQ) whole, the plan stored there too: no new plan lands while a check or the captain's
     acceptance of the one before is waiting.
     GSX Pro's count (w.paxAct, loadsheet.js) after the final loadsheet went out sends it again as the next edition
     (lsAgain, half a minute later, so a few posts in a row send one). It stays with the same weights when another
     of the pilot's devices, without GSX, sends them without it: GSX counted the passengers on board, that device did
     not count them again */
  async ciOfp(a) {
    const u = String(a.u || ''); if (!u) throw new CrewError(400, 'No pilot');
    if (!a.w && !a.p) throw new CrewError(400, 'The plan has no weights');
    const row = this.one('SELECT bid, data FROM ci WHERE u = ?', u);
    if (!row || String(row.bid) !== String(a.bookingId || '')) throw new CrewError(409, 'Check in to this flight first');
    const d = JSON.parse(row.data), now = Date.now();
    if (a.w) {
      const o = d.w;
      if (a.w.paxAct == null && o && o.paxAct != null && ['units', 'gen', 'pax', 'zfw', 'tow'].every((k) => o[k] === a.w[k])) { a.w.paxAct = o.paxAct; if (o.paxSrc) a.w.paxSrc = o.paxSrc; }
      d.w = a.w; d.wAt = now;
    }
    if (a.p) d.p = a.p;
    this.sql.exec('UPDATE ci SET data = ? WHERE u = ?', JSON.stringify(d), u);
    let r;
    if (!d.w) r = { ok: true };
    else if (d.lsSent) { r = { ok: true, sent: d.lsSent }; const ed = lsRevision(d, now); if (ed) { this.job('ls:' + u, now + 30_000, 'ls', u, { bid: d.bookingId }); r.rev = ed; } }
    else if (d.std && now > d.std + 60 * MIN) r = { ok: true, late: true };
    else { const at = Math.max(now + MIN, d.std ? d.std - 15 * MIN : now + 15 * MIN); this.job('ls:' + u, at, 'ls', u, { bid: d.bookingId }); r = { ok: true, at }; }
    try { r.disp = await this.dispatch(u, String(d.bookingId), !!a.recheck); }
    catch (e) { console.warn('[dispatch]', e && e.message); r.dispErr = 'Polaris Dispatch could not check the plan just now: check again in a minute'; }
    return r;
  }
  /* one plan post (with its check) or captain's acceptance at a time for each pilot: two devices sending the same plan
     at once (or a new plan while the captain accepts) both wait for the weather and the ledger, and must not both
     release it, nor one release a plan the other replaced */
  dispQ(u, fn) {
    const Q = this.dispTail || (this.dispTail = new Map()), prev = Q.get(u) || Promise.resolve();
    const p = prev.then(fn, fn), tail = p.then(() => {}, () => {});
    Q.set(u, tail); tail.then(() => { if (Q.get(u) === tail) Q.delete(u); });
    return p;
  }
  /* the dispatch release (dispatch.js): the plan checked against the policy; released (an AOC to the crew) when it
     meets it, or when the captain has accepted what it does not (dispCapt). Kept with the check-in as d.disp
     { key, at, res, items, etd, eta, rel: { no, at } | null, capt: { reason, at, keys } | null, n }. The policy is
     read from the ops ledger (readPolicy): one that cannot be read throws, and nothing is released.
     With GSX's count the plan is checked on the final weights (dispatch.js dispPlan) and its key has the count in it
     (dispKey): the same plan with a new count is checked again, and is still the same plan (baseKey) for the release
     it had (dispWeights) */
  async dispatch(u, bid, force) {
    const P = await readPolicy(this.env); if (!P.on) return null;
    let row = this.one('SELECT bid, data FROM ci WHERE u = ?', u); if (!row || String(row.bid) !== bid) return null;
    let d = JSON.parse(row.data); const p = d.p; if (!p) return null;
    const key = dispKey(d, p), now = Date.now();
    /* the same plan: a release stands until the pilot asks for a new check (an EFB opened again, even in flight, must
       not take it away); one not given yet is checked again after 10 minutes (the weather may have improved) */
    if (!force && d.disp && d.disp.key === key && (d.disp.rel || now - d.disp.at < 10 * MIN)) return d.disp;
    if (!force && d.disp && d.disp.rel && baseKey(d.disp.key) === baseKey(key)) return this.dispWeights(u, bid, d, key);
    const wx = await fetchTafs([d.from, d.to, ...(p.alts || []), p.toAlt].filter(Boolean));
    /* the policy and the check-in read again: both may have changed while the weather was asked for (staff turned it
       off or raised a minimum) */
    const P2 = await readPolicy(this.env); if (!P2.on) return null;
    row = this.one('SELECT bid, data FROM ci WHERE u = ?', u); if (!row || String(row.bid) !== bid) return null;
    d = JSON.parse(row.data); if (!d.p || dispKey(d, d.p) !== key) return d.disp || null;
    const chk = checkPlan(d, dispPlan(d, d.p), wx, P2, Date.now());
    const prev = d.disp && baseKey(d.disp.key) === baseKey(key) ? d.disp : null, soft = chk.items.filter((x) => x.sev === 'soft').map((x) => x.k);
    /* the captain's word stands for this plan while nothing new is found */
    const capt = prev && prev.capt && chk.res === 'hold' && soft.every((k) => prev.capt.keys.includes(k)) ? prev.capt : null;
    const disp = { key, at: Date.now(), res: capt ? 'capt' : chk.res, items: chk.items, etd: chk.etd, eta: chk.eta, rel: null, capt, n: (d.disp && d.disp.n) || 0 };
    const ok = disp.res === 'ok' || disp.res === 'remarks' || disp.res === 'capt';
    if (ok && prev && prev.rel) disp.rel = prev.rel;
    else if (ok) await this.dispRelease(u, d, disp);
    else if (!prev || prev.res !== disp.res || prev.rel) this.dispTell(u, bid, d, disp, prev);
    /* the check-in as it is now (the release waited for the AOC ledger), with this check */
    row = this.one('SELECT bid, data FROM ci WHERE u = ?', u); if (!row || String(row.bid) !== bid) return disp;
    d = JSON.parse(row.data); this.dispKeep(u, d, disp);
    if (!prev || prev.res !== disp.res || (disp.rel && !prev.rel)) await logCheck(this.env, { u, bid, key, cs: d.callsign || d.flight || '', from: d.from || '', to: d.to || '', res: disp.res, rel: disp.rel ? disp.rel.no : '', items: chk.items });
    return disp;
  }
  /* not released, or a release withdrawn: a push to the pilot with the first thing found */
  dispTell(u, bid, d, disp, prev) {
    const first = disp.items.find((x) => x.sev === 'hard') || disp.items.find((x) => x.sev === 'soft');
    const gsx = first && WEIGHT_KEYS.includes(first.k) && d.w && d.w.paxAct != null;
    this.enqueue({ u }, 'brief', { title: (prev && prev.rel ? 'Dispatch release withdrawn · ' : 'Not released · ') + (d.callsign || d.flight || ''), body: (first ? first.t + '. ' : '') + (disp.res === 'hold' ? 'Plan again, or accept it as captain in the EFB.' : gsx ? 'Offload to within the limit, or plan again in SimBrief.' : 'Plan again in SimBrief.'), url: '#simbrief', tag: 'disp-' + bid });
  }
  /* a new GSX count for a plan already released (the same plan, d.disp.rel): only its weights are checked again, on
     the final weights. The rest of the release stands as it does for the same plan (the weather is not read again:
     a count is not the pilot asking for a new check, and Check again still checks everything). Within the limits the
     release is kept, with no new number; over one it is withdrawn, as a plan over a limit would be. Nothing waits
     between reading the check-in (d, read just now) and keeping this on it */
  async dispWeights(u, bid, d, key) {
    const prev = d.disp, wi = weightItems(dispPlan(d, d.p)), items = [...wi, ...prev.items.filter((x) => !WEIGHT_KEYS.includes(x.k))];
    if (!wi.length) { const disp = { ...prev, key, at: Date.now(), items }; this.dispKeep(u, d, disp); return disp; }
    const disp = { ...prev, key, at: Date.now(), res: 'fail', items, rel: null, capt: null };
    this.dispTell(u, bid, d, disp, prev); this.dispKeep(u, d, disp);
    await logCheck(this.env, { u, bid, key, cs: d.callsign || d.flight || '', from: d.from || '', to: d.to || '', res: disp.res, rel: '', items });
    return disp;
  }
  /* a check kept on the check-in d (as read just now): only on the plan it was made for; the release numbers given are
     counted on the check-in itself (relN), so a check not kept never gives its number out again */
  dispKeep(u, d, disp) {
    if (disp.rel) d.relN = Math.max(d.relN || 0, disp.n || 0);
    if (d.p && dispKey(d, d.p) === disp.key) d.disp = disp;
    this.sql.exec('UPDATE ci SET data = ? WHERE u = ?', JSON.stringify(d), u);
  }
  /* a release number, and the release to the crew as an AOC message (by callsign, as the loadsheet is) */
  async dispRelease(u, d, disp) {
    disp.n = Math.max(disp.n || 0, d.relN || 0) + 1; disp.rel = { no: releaseNo(d, disp.n), at: Date.now() };
    const { title, body } = releaseMsg(d, d.p, disp, Date.now(), await aocTpl(this.env).catch(() => null)), cs = String(d.callsign || d.flight || '').replace(/\s+/g, '').toUpperCase();
    const to = /^[A-Z0-9]{2,10}$/.test(cs) ? { crew: 1, cs, m: [{ pilot: u, cid: '', name: '' }] } : { pilot: u, cid: '', name: '' };
    await aocSend(this.env, { title, body, to, push: true, by: 'AUTO', auto: 'rel' }, (t, c, p) => this.enqueue(t, c, p));
  }
  /* the captain accepts what is below the policy (soft findings only), with a reason: released CAPT DISCRETION. Run in
     the pilot's queue (dispQ, as plan posts are), and staff may have changed the policy since the hold: so after the
     weather is read, the policy and the check-in are read again and the plan checked under the policy as it is, and
     it is released only when release is still on, it is still the plan the captain saw, it cannot fail, and it has
     the same soft findings as those the captain accepted (a.keys, as the EFB showed them; the stored hold's when an
     older EFB sends none). The release is kept on the check-in as it is then, on that plan only (dispKeep). */
  async dispCapt(a) {
    const u = String(a.u || ''), bid = String(a.bookingId || ''), reason = String(a.reason || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (reason.length < 4) throw new CrewError(400, 'Write why the flight can go as planned');
    const cur = () => { const row = this.one('SELECT bid, data FROM ci WHERE u = ?', u); if (!row || String(row.bid) !== bid) throw new CrewError(409, 'Check in to this flight first'); return JSON.parse(row.data); };
    let d = cur(); const disp0 = d.disp;
    if (!disp0 || !d.p || disp0.key !== dispKey(d, d.p)) throw new CrewError(409, 'The plan has not been checked yet');
    if (disp0.rel) return { ok: true, disp: disp0 };
    if (disp0.res === 'fail') throw new CrewError(409, 'The plan cannot be released as it is: plan again');
    if (disp0.res !== 'hold') throw new CrewError(409, 'Nothing to accept');
    const key = disp0.key, sorted = (L) => [...new Set(L)].sort().join(' ');
    const saw = sorted(Array.isArray(a.keys) ? a.keys.map((k) => String(k).slice(0, 40)).slice(0, 30) : disp0.items.filter((x) => x.sev === 'soft').map((x) => x.k));
    const P = await readPolicy(this.env); if (!P.on) throw new CrewError(409, 'Dispatch release is off: nothing to accept');
    const wx = await fetchTafs([d.from, d.to, ...(d.p.alts || []), d.p.toAlt].filter(Boolean));
    const P2 = await readPolicy(this.env); if (!P2.on) throw new CrewError(409, 'Dispatch release is off: nothing to accept');
    /* from here to the release nothing waits: the check is made on the check-in and the policy as they are now */
    d = cur(); if (!d.p || dispKey(d, d.p) !== key) throw new CrewError(409, 'A new plan came in: it is being checked, look at it again');
    if (d.disp && d.disp.rel) return { ok: true, disp: d.disp };
    const chk = checkPlan(d, dispPlan(d, d.p), wx, P2, Date.now()), soft = chk.items.filter((x) => x.sev === 'soft').map((x) => x.k);
    if (chk.res === 'fail') throw new CrewError(409, 'The plan cannot be released as it is now (' + (chk.items.find((x) => x.sev === 'hard') || {}).t + '): plan again');
    if (sorted(soft) !== saw) throw new CrewError(409, 'The check has changed since you saw it: press Check again and look at it before you accept');
    const disp = { key, at: Date.now(), res: 'capt', items: chk.items, etd: chk.etd, eta: chk.eta, rel: null, capt: { reason, at: Date.now(), keys: soft }, n: (d.disp && d.disp.n) || disp0.n || 0 };
    await this.dispRelease(u, d, disp);
    /* the release went out: kept on the check-in as it is now */
    const row = this.one('SELECT bid, data FROM ci WHERE u = ?', u);
    if (row && String(row.bid) === bid) this.dispKeep(u, JSON.parse(row.data), disp);
    await logCheck(this.env, { u, bid, key, cs: d.callsign || d.flight || '', from: d.from || '', to: d.to || '', res: 'capt', rel: disp.rel.no, capt: { reason }, items: disp.items });
    return { ok: true, disp };
  }
  /* Flight Watch's tracks: the server's cron adds a point for each Polaris flight about every 30 s (trackTick in index.js),
     the admin's Flight Watch adds one too while it is open, and reads the tracks of the flights it shows. A flight is its
     callsign and airports; seen again within LT_GAP it is the same flight, else a new track starts (its first points the
     position reports vAMSYS gives, when it gives any). Parked aircraft add no points. Kept 2 days.
     a.add: [{ cs, dep, arr, lat, lon, alt, t, seed: [[lat, lon]...] }], a.get: [{ cs, dep, arr }] -> { tracks: { cs: [[lat, lon]...] } } */
  ltrk(a) {
    const now = Date.now(), r5 = (v) => Math.round(v * 1e5) / 1e5, out = {};
    const key = (f) => [String(f.cs || '').toUpperCase().slice(0, 12), String(f.dep || '').toUpperCase().slice(0, 4), String(f.arr || '').toUpperCase().slice(0, 4)];
    const cur = (cs, dep, arr) => {
      const r = this.one('SELECT * FROM ltrk WHERE cs = ? ORDER BY t1 DESC LIMIT 1', cs);
      return r && now - r.t1 < LT_GAP && (!r.dep || !dep || r.dep === dep) && (!r.arr || !arr || r.arr === arr) ? r : null;
    };
    for (const f of Array.isArray(a.add) ? a.add.slice(0, 200) : []) {
      const [cs, dep, arr] = key(f), lat = +f.lat, lon = +f.lon, t = Math.min(now, +f.t || now);
      if (!cs || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const p = [r5(lat), r5(lon), Math.round(+f.alt || 0), Math.round(t / 1000)], r = cur(cs, dep, arr);
      if (!r) {
        const seed = (Array.isArray(f.seed) ? f.seed.slice(0, 2000) : []).filter((q) => Array.isArray(q) && isFinite(q[0]) && isFinite(q[1]) && Math.abs(q[0]) <= 90).map((q) => [r5(+q[0]), r5(+q[1]), Math.round(+q[2] || 0), 0]);
        this.sql.exec('INSERT OR REPLACE INTO ltrk (k, cs, dep, arr, t0, t1, pts) VALUES (?, ?, ?, ?, ?, ?, ?)', cs + ':' + t, cs, dep, arr, t, t, JSON.stringify(downsample([...seed, p], LT_MAX)));
        continue;
      }
      const pts = JSON.parse(r.pts || '[]'), l = pts[pts.length - 1];
      if (l && p[3] - l[3] < 20) continue; // this moment is in already (the cron and an open page both add)
      const moved = !l || ltKm(l[0], l[1], p[0], p[1]) > 0.15;
      if (moved) pts.push(p);
      this.sql.exec('UPDATE ltrk SET t1 = ?, dep = ?, arr = ?, pts = ? WHERE k = ?', Math.max(r.t1, t), r.dep || dep, r.arr || arr, moved ? JSON.stringify(pts.length > LT_MAX ? downsample(pts, LT_MAX) : pts) : r.pts, r.k);
    }
    for (const f of Array.isArray(a.get) ? a.get.slice(0, 200) : []) {
      const [cs, dep, arr] = key(f), r = cs ? cur(cs, dep, arr) : null;
      if (!r) continue;
      const pts = JSON.parse(r.pts || '[]');
      if (pts.length > 1) out[cs] = downsample(pts, LT_OUT).map((q) => [q[0], q[1]]);
    }
    if (Array.isArray(a.add) && a.add.length && Math.random() < 0.02) this.sql.exec('DELETE FROM ltrk WHERE t1 < ?', now - 2 * DAY);
    return { tracks: out };
  }
  trkFind(a) {
    let r = a.bid ? this.one('SELECT * FROM trk WHERE bid = ?', String(a.bid)) : null;
    if (!r && a.u) {
      /* same pilot and airports, recorded around the PIREP's time */
      const t = +a.t || Date.now();
      r = this.rows('SELECT * FROM trk WHERE u = ? AND dep = ? AND arr = ? ORDER BY ABS(t1 - ?) LIMIT 1', String(a.u), String(a.dep || ''), String(a.arr || ''), t)[0] || null;
      if (r && Math.abs(r.t1 - t) > 2 * DAY) r = null;
    }
    if (!r) return null;
    const pts = JSON.parse(r.pts || '[]');
    return pts.length > 1 ? { pts, src: 'EFB' } : null;
  }

  /* ---- once-only marks: the jobs queue's (jobs.js) and the cron's automatic AOCs (index.js aocOnce):
     kv job:<key> -> { s: 'busy' | 'done', t, ttl } ----
     A claim answers 'done' (sent before, within ttl ms: 14 days unless the mark says), 'busy' (another try has it, for
     JOB_LEASE) or 'ok' (yours now). Here and not in KV because this object answers every caller the same at once;
     KV's copy elsewhere can be a minute behind, and the cron runs every minute. */
  jobClaim(a) {
    const k = 'job:' + String(a.k || '').slice(0, 160), now = Date.now(), row = this.one('SELECT v FROM kv WHERE k = ?', k);
    if (!a.k) throw new CrewError(400, 'No job');
    const v = row ? JSON.parse(row.v) : null;
    if (v && v.s === 'done' && now - v.t < (v.ttl || 14 * DAY)) return { r: 'done' };
    if (v && v.s === 'busy' && now - v.t < (v.lease || JOB_LEASE)) return { r: 'busy' };
    /* lease (ms): how long the claim holds if neither done nor given up is heard of (the cron's automatic messages
       claim for their whole dedupe window, so a done mark that could not be written still keeps them from repeating) */
    const lease = Math.round(+a.lease) > 0 ? Math.min(Math.round(+a.lease), 14 * DAY) : 0;
    this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify({ s: 'busy', t: now, ...(lease ? { lease } : {}) }));
    if (Math.random() < 0.05) for (const r of this.rows("SELECT k, v FROM kv WHERE k LIKE 'job:%'")) { try { if (now - JSON.parse(r.v).t > 14 * DAY) this.sql.exec('DELETE FROM kv WHERE k = ?', r.k); } catch (e) {} }
    return { r: 'ok' };
  }
  /* done: true marks it sent; otherwise the claim is given up (the next try may have it at once) */
  jobSet(a) {
    const k = 'job:' + String(a.k || '').slice(0, 160); if (!a.k) throw new CrewError(400, 'No job');
    const ttl = Math.round(+a.ttl) > 0 ? Math.min(Math.round(+a.ttl), 14 * DAY) : 0;
    if (a.done) this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify({ s: 'done', t: Date.now(), ...(ttl ? { ttl } : {}) }));
    else this.sql.exec("DELETE FROM kv WHERE k = ? AND v LIKE '%\"busy\"%'", k);
    return { ok: true };
  }

  /* ---- alarm: due jobs, then a batch of pushes ---- */
  async alarm() {
    const now = Date.now();
    for (const j of this.rows('SELECT * FROM jobs WHERE at <= ? ORDER BY at LIMIT 10', now + 1000)) {
      this.sql.exec('DELETE FROM jobs WHERE id = ?', j.id);
      try { await this.runJob(j, JSON.parse(j.data || '{}')); } catch (e) { console.warn('[crew job]', j.kind, e && e.message); }
    }
    try { await this.releaseHeld(); } catch (e) { console.warn('[crew held]', e && e.message); }
    await this.sendBatch();
    await this.wake();
  }
  async runJob(j, d) {
    if (j.kind === 'brief') {
      let raw = '';
      try { const r = await fetch('https://aviationweather.gov/api/data/metar?format=raw&hours=2&ids=' + encodeURIComponent(d.icao)); if (r.ok) raw = (await r.text()).trim().split('\n')[0] || ''; } catch (e) {}
      const dep = d.phase === 'dep';
      this.enqueue({ u: j.u }, 'brief', { title: (dep ? 'Departure briefing · ' : 'Arrival briefing · ') + d.icao, body: (raw || 'No current METAR for ' + d.icao + '.') + (dep ? ' · ' + d.fl + ' off-block in 45 min' : ' · ' + d.fl + ' lands in about 40 min'), url: '#simbrief', tag: 'brief-' + d.phase + '-' + d.bid, ttl: 3600 });
    } else if (j.kind === 'mail') {
      /* a scheduled notice: push when it goes out (it may have been moved or deleted since) */
      const got = await this.env.STORE.get('mail:v1:index', 'json').catch(() => undefined), list = Array.isArray(got) ? got : [], m = list.find((x) => x.id === d.id);
      if (!m) { const err = got === undefined, k = err ? 'ne' : 'nm', n = (d[k] || 0) + 1; if (n <= (err ? 3 : 2)) this.job(j.id, Date.now() + (err ? 300_000 : 90_000), 'mail', '', { ...d, [k]: n }); return; }
      const at = m.sendAt || m.t; if (at > Date.now() + 1000) { this.job(j.id, at, 'mail', '', d); return; }
      this.enqueue(mailTo(m), 'mail', mailPayload(m));
    } else if (j.kind === 'cal') {
      /* a calendar reminder: the entry may have been moved, changed or deleted since */
      const list = (await this.env.STORE.get('cal:v1:index', 'json').catch(() => null)) || [], v = list.find((x) => x.id === d.id);
      if (!v || !v.efb || !(+v.remind > 0) || calOccNear(v, d.occ) !== d.occ) return;
      if (Math.abs(Date.now() - (d.occ - v.remind * 60_000)) < 10 * 60_000) {
        const hm = new Date(d.occ).toISOString().slice(11, 16).replace(':', '') + 'Z', inMin = Math.round((d.occ - Date.now()) / 60_000);
        const when = v.allDay ? 'Today' : 'Starts ' + hm + (inMin >= 90 ? ' (in ' + Math.round(inMin / 60) + ' h)' : inMin > 0 ? ' (in ' + inMin + ' min)' : '');
        const to = !v.to ? { all: true } : mailTo({ to: v.to });
        if (to.all || (to.many && to.many.length)) this.enqueue(to, 'mail', { title: 'Polaris · ' + String(v.title || 'Calendar').slice(0, 80), body: [when, v.loc].filter(Boolean).join(' · '), url: '#calendar', tag: 'cal-' + v.id + '-' + d.occ });
      }
      const nx = calNext(v, d.occ + 60_000); if (nx) this.job(j.id, nx - v.remind * 60_000, 'cal', '', { id: v.id, occ: nx });
    } else if (j.kind === 'alarm') {
      const t = d.kind === 'timer';
      this.enqueue({ u: j.u }, 'alarm', { title: t ? 'Timer' : 'Alarm · ' + (d.hm || hhmmTz(j.at, d.tz)), body: d.label || (t ? 'Your timer is done.' : 'Polaris EFB alarm'), url: '#timer', tag: 'alarm-' + d.id, ttl: 900 });
      if (d.dev != null) {
        /* a device's timer or snooze rings once: it goes from the device's list, so no later sync books it again */
        const e = this.one('SELECT list FROM aleph WHERE u = ? AND dev = ?', j.u, d.dev), L = e ? JSON.parse(e.list).filter((x) => !(x.id === d.id && x.at === d.at)) : [];
        if (L.length) this.sql.exec('UPDATE aleph SET list = ? WHERE u = ? AND dev = ?', JSON.stringify(L), j.u, d.dev);
        else this.sql.exec('DELETE FROM aleph WHERE u = ? AND dev = ?', j.u, d.dev);
      } else if (!t && Array.isArray(d.rep) && d.rep.length) {
        /* the next day is booked from the alarm as the list has it now (a sync may have changed its time or days while
           this push was due), not from this push; a push booked before the list was kept (no row) books itself */
        const r = this.one('SELECT dead, data FROM al WHERE u = ? AND id = ?', j.u, d.id), x = r && !r.dead ? JSON.parse(r.data) : null;
        const nd = r ? (x && x.on ? alJob(d.id, x) : null) : d, nx = nd ? alarmNext(nd, Date.now() + 60_000) : null;
        if (nx && nx <= Date.now() + 8 * DAY) this.job(j.id, nx, 'alarm', j.u, nd);
      } else if (!t) {
        /* a one-off alarm that rang is switched off in the pilot's list (as iOS does), so every device shows it off and
           the next sync does not ring it again */
        const r = this.one('SELECT t, data FROM al WHERE u = ? AND id = ? AND dead = 0', j.u, d.id), x = r ? JSON.parse(r.data) : null;
        if (x && x.on && x.at === d.at) { x.on = false; this.sql.exec('UPDATE al SET t = ?, data = ? WHERE u = ? AND id = ?', Math.max(Date.now(), r.t + 1), JSON.stringify(x), j.u, d.id); }
      }
    } else if (j.kind === 'trail') {
      await this.trail(j.u, d);
    } else if (j.kind === 'ls') {
      /* the final loadsheet, as an AOC message to the crew (staff can turn it off on /admin) */
      const row = this.one('SELECT bid, data FROM ci WHERE u = ?', j.u); if (!row || String(row.bid) !== String(d.bid)) return;
      const ci = JSON.parse(row.data); if (!ci.w) return;
      if (ci.lsSent) { await this.lsAgain(j.u, String(d.bid)); return; }
      const plan = await this.env.STORE.get('stands:v1:plan', 'json').catch(() => null); if (plan && plan.ls === false) return;
      const { title, body, figures } = loadsheetMsg(ci, ci.w, Date.now(), await aocTpl(this.env).catch(() => null)), cs = String(ci.callsign || ci.flight || '').replace(/\s+/g, '').toUpperCase();
      const to = /^[A-Z0-9]{2,10}$/.test(cs) ? { crew: 1, cs, m: [{ pilot: j.u, cid: '', name: '' }] } : { pilot: j.u, cid: '', name: '' };
      await aocSend(this.env, { title, body, to, push: true, by: 'AUTO', auto: 'ls' }, (t, c, p) => this.enqueue(t, c, p));
      /* marked on the check-in as it is now, not on the copy read before the waits: a release or a newer plan stored
         meanwhile (dispatch) stays. With what was sent: its edition and figures (lsRevision) */
      const now = this.one('SELECT bid, data FROM ci WHERE u = ?', j.u);
      if (now && String(now.bid) === String(d.bid)) {
        const f = JSON.parse(now.data); Object.assign(f, { lsSent: Date.now(), lsEd: 1, lsFig: lsFigOf(figures) });
        this.sql.exec('UPDATE ci SET data = ? WHERE u = ?', JSON.stringify(f), j.u);
      }
    }
  }
  /* the final loadsheet again, as its next edition, with GSX's count (lsRevision says when). Not once the flight has
     gone: off blocks by GSX (offBlocks), or airborne by the vAMSYS flight map or VATSIM (flying). Its figures are
     marked on the check-in before the message goes (nothing waits between that read and the write), so it is sent
     once however many runs or posts come; one that then cannot be sent is not tried again */
  async lsAgain(u, bid) {
    const read = () => { const r = this.one('SELECT bid, data, at FROM ci WHERE u = ?', u); return r && String(r.bid) === bid ? { ci: JSON.parse(r.data), at: r.at } : null; };
    let r = read(); if (!r || !lsRevision(r.ci, Date.now()) || this.offBlocks(u, r.at)) return;
    const plan = await this.env.STORE.get('stands:v1:plan', 'json').catch(() => null); if (plan && plan.ls === false) return;
    const s = this.one("SELECT cid FROM subs WHERE u = ? AND cid != '' LIMIT 1", u);
    if (await this.flying(u, s ? s.cid : '').catch(() => false)) return;
    const T = await aocTpl(this.env).catch(() => null);
    r = read(); if (!r || this.offBlocks(u, r.at)) return;
    const ci = r.ci, ed = lsRevision(ci, Date.now()); if (!ed) return;
    const { title, body, figures } = loadsheetMsg(ci, ci.w, Date.now(), T, ed);
    Object.assign(ci, { lsEd: ed, lsFig: lsFigOf(figures), lsRev: Date.now() });
    this.sql.exec('UPDATE ci SET data = ? WHERE u = ?', JSON.stringify(ci), u);
    const cs = String(ci.callsign || ci.flight || '').replace(/\s+/g, '').toUpperCase();
    const to = /^[A-Z0-9]{2,10}$/.test(cs) ? { crew: 1, cs, m: [{ pilot: u, cid: '', name: '' }] } : { pilot: u, cid: '', name: '' };
    await aocSend(this.env, { title, body, to, push: true, by: 'AUTO', auto: 'ls' }, (t, c, p) => this.enqueue(t, c, p));
  }
  /* off blocks, as GSX Pro has seen it since the check-in (since: its time; gsxSet keeps what the simulator PC sends):
     pushback started, or the OUT or OFF time stamped */
  offBlocks(u, since) {
    const row = this.one('SELECT v FROM kv WHERE k = ?', 'gsx:' + u), g = row ? JSON.parse(row.v) : null;
    if (!g || !(g.at >= since)) return false;
    if ((Array.isArray(g.log) ? g.log : []).some((e) => e && e.k === 'dep' && e.s >= 5 && e.t >= since)) return true;
    return !!(g.oo && (g.oo.OUT || g.oo.OFF));
  }
  /* The alarms of one pilot, the same on every device. Each alarm is kept with the time of its latest change (t); a
     delete is kept as a tombstone (dead = 1) for AL_DEAD_MS, so a device that has not heard of it cannot bring the
     alarm back. A post merges by id: the newer version of each alarm wins, and one no newer than what is kept is
     ignored for that id (a delete made at the same moment as a change wins). Nothing is deleted because a post
     lacks it. The running timer and snoozes belong to the device that has them (aleph, by device id): a post
     replaces only that device's.
       a: { alarms: [{ id, hm, rep, label, on, snooze, upd, tz, at }], dead: [{ id, del }], eph: [...] | absent, dev }
     An EFB from before this change posts { list } instead: only its switched-on alarms (and its snoozes and timer),
     with no times and no device id. Such an alarm counts as changed now, but only when it differs from what an old
     EFB posted for it last time (lg), and never over a tombstone; one it no longer lists is switched off (never
     deleted), and only when an old EFB made its latest version (lg is kept on a new EFB's version, so the old one's
     stale copy, listed again later, still counts as unchanged). Each alarm keeps the zone (tz) its hh:mm is in: the
     zone of the device that last set its time. Returns the merged list, for the EFB to adopt. */
  alarmSync(u, a) {
    if (!u) throw new CrewError(400, 'No pilot');
    a = a || {};
    const now = Date.now(), have = new Map(this.rows('SELECT * FROM al WHERE u = ?', u).map((r) => [r.id, r]));
    const put = (id, t, dead, old, lg, data) => {
      const r = { u, id, t, dead, old, lg, data: JSON.stringify(data) }; have.set(id, r);
      this.sql.exec('INSERT OR REPLACE INTO al (u, id, t, dead, old, lg, data) VALUES (?, ?, ?, ?, ?, ?, ?)', u, id, t, dead, old, lg, r.data);
    };
    const alive = () => { let n = 0; for (const r of have.values()) if (!r.dead) n++; return n; };
    let eph = null, dev = '';
    if (Array.isArray(a.alarms)) {
      for (const x of a.alarms.slice(0, AL_MAX)) {
        const d = alClean(x, !!(x && x.on)); if (!d) continue;
        const id = alId(x.id), r = have.get(id); let t = alTime(x.upd, now);
        /* no time: the alarm was made before this EFB kept times, so on this very device; that beats what an old EFB
           (this one, before it updated) could send about it */
        if (r && !t && r.old && !r.dead) t = Math.max(now, r.t + 1);
        if (r ? t <= r.t : alive() >= AL_MAX) continue;
        put(id, t, 0, 0, r ? r.lg : '', d);
      }
      for (const x of (Array.isArray(a.dead) ? a.dead : []).slice(0, AL_DEAD_MAX)) {
        const id = alId(x && x.id), t = alTime(x && x.del, now); if (!id || !t || now - t > AL_DEAD_MS) continue;
        const r = have.get(id); if (r && (r.dead ? t <= r.t : t < r.t)) continue;
        put(id, t, 1, 0, '', {});
      }
      if (Array.isArray(a.eph)) {
        eph = a.eph; dev = alId(a.dev) || 'x';
        /* this device is now this pilot's: a timer or snooze the pilot before left running on it stops */
        if (dev !== 'x') for (const r of this.rows('SELECT u FROM aleph WHERE dev = ? AND u != ?', dev, u)) { this.sql.exec('DELETE FROM aleph WHERE u = ? AND dev = ?', r.u, dev); this.alarmJobs(r.u); }
      }
    } else {
      const seen = new Set(), list = (Array.isArray(a.list) ? a.list : []).slice(0, 30); eph = [];
      /* an old EFB names its zone only on repeating alarms: a one-off in the same post is in that zone too */
      const zone = list.map((x) => alTz(x && x.tz)).find(Boolean) || '';
      for (const x of list) {
        const id = alId(x && x.id); if (!id) continue;
        if (id === 'timer' || x.kind === 'timer' || /^z/.test(id)) { eph.push(x); continue; }   // its timer and snoozes
        const d = alClean({ ...x, snooze: true }, true); if (!d) continue;
        if (!d.tz) d.tz = zone;
        seen.add(id);
        const r = have.get(id), fp = JSON.stringify([d.hm, d.rep, d.label]);
        if (r && (r.dead || r.lg === fp)) continue;   // deleted on another device, or not changed on the old EFB
        put(id, Math.max(now, r ? r.t + 1 : 0), 0, 1, fp, d);
      }
      for (const r of [...have.values()]) {
        if (r.dead || !r.lg || seen.has(r.id)) continue;
        const d = JSON.parse(r.data);
        if (r.old && d.on) { d.on = false; put(r.id, Math.max(now, r.t + 1), 0, 1, '', d); }
        else if (r.old) { r.lg = ''; this.sql.exec("UPDATE al SET lg = '' WHERE u = ? AND id = ?", u, r.id); }
        /* a new EFB made its latest version: lg stays, so the old EFB's stale copy, when it lists it again, is still
           seen as unchanged and does not undo that */
      }
    }
    if (eph) {
      const E = eph.slice(0, 20).map((x) => alEph(x, now)).filter(Boolean);
      if (E.length) this.sql.exec('INSERT OR REPLACE INTO aleph (u, dev, at, list) VALUES (?, ?, ?, ?)', u, dev, now, JSON.stringify(E));
      else this.sql.exec('DELETE FROM aleph WHERE u = ? AND dev = ?', u, dev);
      for (const r of this.rows('SELECT dev FROM aleph WHERE u = ? ORDER BY at DESC', u).slice(AL_DEV_MAX)) this.sql.exec('DELETE FROM aleph WHERE u = ? AND dev = ?', u, r.dev);
    }
    /* tombstones: a month, and at most AL_DEAD_MAX a pilot */
    this.sql.exec('DELETE FROM al WHERE u = ? AND dead = 1 AND t < ?', u, now - AL_DEAD_MS);
    for (const r of this.rows('SELECT id FROM al WHERE u = ? AND dead = 1 ORDER BY t DESC', u).slice(AL_DEAD_MAX)) this.sql.exec('DELETE FROM al WHERE u = ? AND id = ?', u, r.id);
    return { ok: true, n: this.alarmJobs(u), ...this.alarmOut(u) };
  }
  /* the pushes of one pilot's alarms: the switched-on alarms of the list, and every device's timer and snoozes. A push
     already due but not yet sent (the object's alarm runs a moment late) is left to ring once; the rest is booked again. */
  alarmJobs(u) {
    const now = Date.now(), due = new Set(this.rows("SELECT id FROM jobs WHERE u = ? AND kind = 'alarm' AND at <= ?", u, now).map((j) => j.id));
    this.sql.exec("DELETE FROM jobs WHERE u = ? AND kind = 'alarm' AND at > ?", u, now);
    let n = due.size;
    const at = (jid, d) => { if (due.has(jid)) return; const t = alarmNext(d, now); if (!t || t > now + 8 * DAY) return; this.job(jid, t, 'alarm', u, d); n++; };
    for (const r of this.rows('SELECT id, data FROM al WHERE u = ? AND dead = 0', u)) {
      const x = JSON.parse(r.data); if (x.on) at('alarm:' + u + ':' + r.id, alJob(r.id, x));
    }
    /* a timer or snooze is booked only while it is still to come: one that rang has left its device's list (runJob) */
    for (const e of this.rows('SELECT dev, list FROM aleph WHERE u = ?', u)) {
      const L = JSON.parse(e.list).filter((x) => x.at > now || due.has('alarm:' + u + ':' + e.dev + ':' + x.id));
      if (!L.length) { this.sql.exec('DELETE FROM aleph WHERE u = ? AND dev = ?', u, e.dev); continue; }
      for (const x of L) { const jid = 'alarm:' + u + ':' + e.dev + ':' + x.id; if (x.at > now && !due.has(jid)) { this.job(jid, x.at, 'alarm', u, { ...x, dev: e.dev }); n++; } }
    }
    return n;
  }
  /* the list as the EFB keeps it: alarms (upd: the time of the latest change) and tombstones (del) */
  alarmOut(u) {
    const alarms = [], dead = [];
    for (const r of this.rows('SELECT id, t, dead, data FROM al WHERE u = ? ORDER BY t', u)) {
      if (r.dead) { dead.push({ id: r.id, del: r.t }); continue; }
      const x = JSON.parse(r.data), rep = x.rep || [];
      /* a repeating alarm with no zone rings at UTC's hh:mm, here and on every device; a one-off with none, at its instant */
      alarms.push({ id: r.id, hm: x.hm, rep, label: x.label || '', on: !!x.on, snooze: x.snooze !== false, tz: x.tz || (rep.length ? 'UTC' : ''), ...(rep.length ? {} : { at: x.at || 0 }), upd: r.t });
    }
    return { alarms, dead };
  }
  async trail(u, d) {
    const t = this.one('SELECT * FROM trk WHERE bid = ?', d.bid); if (!t) return;
    const again = () => { if (Date.now() < d.until) this.job('trail:' + u, Date.now() + TRAIL_EVERY, 'trail', u, d); };
    let j; try { j = await opsGet(this.env, '/flight-map'); } catch (e) { again(); return; }
    const f = (j.data || []).find((x) => String(x.bookingId ?? (x.booking && x.booking.id) ?? '') === String(d.bid)) || (j.data || []).find((x) => x.pilot && String(x.pilot.username || '').toUpperCase() === u);
    if (!f) { if (t.seen) return; again(); return; }   // seen and now gone: the PIREP is filed, the track is complete
    const pr = f.progress || {}, reps = (Array.isArray(pr.posreps) ? pr.posreps : []).map(posrep).filter(Boolean);
    const cur = posrep({ latitude: pr.latitude ?? (pr.location && pr.location.lat), longitude: pr.longitude ?? (pr.location && pr.location.lon), altitude: pr.altitude, groundSpeed: pr.groundSpeed, created_at: new Date().toISOString() });
    let pts = JSON.parse(t.pts || '[]');
    if (reps.length >= pts.length) pts = reps;
    if (cur) { const l = pts[pts.length - 1]; if (!l || l[0] !== cur[0] || l[1] !== cur[1]) pts.push(cur); }
    pts = downsample(pts, TRAIL_MAX);
    this.sql.exec('UPDATE trk SET pts = ?, t1 = ?, seen = 1 WHERE bid = ?', JSON.stringify(pts), Date.now(), d.bid);
    again();
  }
  async sendBatch() {
    let L = this.rows('SELECT o.*, s.p256dh, s.auth, s.u, s.cid, s.dnd, s.dndf FROM outbox o LEFT JOIN subs s ON s.ep = o.ep ORDER BY o.id LIMIT ?', BATCH);
    if (!L.length) return;
    /* Do Not Disturb: mail waits (briefings and the held-mail summary itself go out) */
    const keep = [];
    for (const o of L) {
      let cat = ''; try { const p = JSON.parse(o.payload); cat = p.cat === 'mail' && p.tag !== 'held' ? 'mail' : ''; } catch (e) {}
      if (cat === 'mail' && o.p256dh && (await this.dndNow(o))) { this.sql.exec('INSERT INTO held (ep, payload, at) VALUES (?, ?, ?)', o.ep, o.payload, Date.now()); this.sql.exec('DELETE FROM outbox WHERE id = ?', o.id); }
      else keep.push(o);
    }
    L = keep; if (!L.length) return;
    const keys = await this.vapid();
    await Promise.all(L.map(async (o) => {
      if (!o.p256dh || Date.now() - o.at > o.ttl * 1000) { this.sql.exec('DELETE FROM outbox WHERE id = ?', o.id); return; }
      let st = 0;
      try {
        const body = await pushEncrypt(o.payload, o.p256dh, o.auth);
        const r = await fetch(o.ep, { method: 'POST', body, headers: { Authorization: await vapidHeader(o.ep, keys), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(o.ttl), Urgency: 'normal' } });
        st = r.status;
      } catch (e) { st = 0; }
      if (st >= 200 && st < 300) { this.sql.exec('DELETE FROM outbox WHERE id = ?', o.id); this.sql.exec('UPDATE subs SET ok = ?, fails = 0 WHERE ep = ?', Date.now(), o.ep); }
      else if (st === 404 || st === 410 || st === 403) { this.sql.exec('DELETE FROM outbox WHERE ep = ?', o.ep); this.sql.exec('DELETE FROM subs WHERE ep = ?', o.ep); }   // the device unsubscribed, or the key no longer matches
      else if (o.tries >= 3) { this.sql.exec('DELETE FROM outbox WHERE id = ?', o.id); this.sql.exec('UPDATE subs SET fails = fails + 1 WHERE ep = ?', o.ep); }
      else this.sql.exec('UPDATE outbox SET tries = tries + 1 WHERE id = ?', o.id);
    }));
  }
}

/* who a notice goes to, and what the notification says */
export function mailTo(m) {
  if (!m.to) return { all: true };
  if (m.to.crew || m.to.list) return { many: (m.to.m || []).map((x) => (x.pilot ? { u: x.pilot } : { cid: x.cid })) };
  return { u: m.to.pilot || '', cid: m.to.cid || '' };
}
/* a message (Mail or AOC) to a flight's crew: its callsign and the pilots in it, one or both seats of a two-pilot crew.
   It reaches every pilot listed, and any EFB flying that callsign for 18 hours after it went out (so a second pilot
   nobody listed still sees it, but whoever flies the callsign next week does not). */
export const CREW_CS_MS = 18 * 3600_000, CREW_MAX = 4;
export function crewTo(raw) {
  const up = (v, n) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, n);
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  const cs = up(raw && raw.cs, 8); if (!/^[A-Z0-9]{2,8}$/.test(cs)) throw bad("Add the flight's callsign (for example PAW123)");
  const m = [], seen = new Set();
  for (const x of Array.isArray(raw.m) ? raw.m : []) {
    const p = up(x && x.pilot, 12), c = String((x && x.cid) || '').replace(/\D/g, '').slice(0, 9), k = p || 'c' + c;
    if ((!p && !c) || seen.has(k)) continue; seen.add(k);
    m.push({ pilot: p, cid: c, name: String((x && x.name) || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60) });
  }
  if (m.length > CREW_MAX) throw bad('At most ' + CREW_MAX + ' pilots in a crew');
  return { crew: 1, cs, m };
}
/* ---- the company calendar (cal.js): an entry, once or every week; its audience is everyone, some pilots (to.list) or a
   flight's crew (to.crew) ---- */
const WEEK = 7 * 86400_000;
/* the start of the entry's first occurrence whose reminder (remind minutes before) is still to come after "after" */
export function calNext(v, after) {
  const s0 = +v.s, lead = (+v.remind || 0) * 60_000; if (!s0) return null;
  if (v.rep !== 'weekly') return s0 - lead > after ? s0 : null;
  const k = Math.max(0, Math.ceil((after + lead - s0 + 1) / WEEK)), t = s0 + k * WEEK;
  return v.until && t > +v.until ? null : t;
}
/* the occurrence of an entry nearest to "at" (for a weekly entry), and whether "at" is one of its occurrences */
export function calOccNear(v, at) {
  const s0 = +v.s; if (v.rep !== 'weekly') return s0;
  const k = Math.max(0, Math.round((at - s0) / WEEK)), t = s0 + k * WEEK;
  return v.until && t > +v.until ? s0 + Math.max(0, Math.floor((+v.until - s0) / WEEK)) * WEEK : t;
}
/* is a calendar entry for the signed-in pilot (whose EFB flies callsign cs)? A crew's entry also reaches any EFB flying its
   callsign from a day before an occurrence to six hours after it ends */
export function calFor(v, sess, cs, now) {
  const to = v.to; if (!to) return true;
  const me = (x) => (x.pilot && x.pilot === sess.u) || (x.cid && sess.c && String(x.cid) === String(sess.c));
  if ((to.m || []).some(me)) return true;
  if (to.crew && cs && cs === to.cs) { const t = calOccNear(v, now), dur = Math.max(0, (+v.e || +v.s) - +v.s); return now >= t - 86400_000 && now <= t + dur + 6 * 3600_000; }
  return false;
}
/* Is callsign cs this pilot's? Only then does a crew's mail, AOC or calendar entry for that callsign reach them (the
   EFB names its callsign in ?cs=, and anyone could name another flight's). Theirs: the flight they checked in for, or
   their own flight on vAMSYS's live map (vaLive() -> { flights: [{ callsign, pilot }] }). Kept a minute per isolate
   (20 s when not theirs); not kept when neither could be asked, and dropped when the pilot checks in or out. */
const CS_MINE = new Map();
const csForget = (u) => { for (const k of CS_MINE.keys()) if (k.startsWith(u + ':')) CS_MINE.delete(k); };
const csNorm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export async function csMine(env, sess, cs, vaLive) {
  cs = csNorm(cs); if (!cs || !sess || !sess.u) return false;
  const k = sess.u + ':' + cs, now = Date.now(), c = CS_MINE.get(k);
  if (c && now - c.at < (c.ok ? 60_000 : 20_000)) return c.ok;
  let ok = false, asked = 0;
  try { const ci = (await crew(env, { op: 'ciGet', u: sess.u })).checkin; asked++; ok = !!ci && [ci.callsign, ci.flight].some((x) => csNorm(x) === cs); } catch (e) { /* the crew object is away: try the live map */ }
  if (!ok && vaLive) try { const va = await vaLive(), me = String(sess.u).toUpperCase(); asked++; ok = ((va && va.flights) || []).some((f) => csNorm(f.callsign) === cs && f.pilot && String(f.pilot).toUpperCase() === me); } catch (e) { /* vAMSYS slow */ }
  if (CS_MINE.size > 2000) CS_MINE.clear();
  if (ok || asked) CS_MINE.set(k, { ok, at: now });
  return ok;
}
/* is a message to "to", sent at "at", for the signed-in pilot (sess) whose EFB flies callsign cs (cs: checked with csMine)? */
export function toMatch(to, at, sess, cs, now) {
  if (!to) return true;
  const me = (p, c) => (p && p === sess.u) || (c && sess.c && String(c) === String(sess.c));
  if (to.crew) return (to.m || []).some((x) => me(x.pilot, x.cid)) || (!!cs && cs === to.cs && now - at < CREW_CS_MS && now >= at);
  return me(to.pilot, to.cid);
}
export function mailPayload(m) {
  const plain = String(m.body || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*#•]|^\s*-\s+/gm, '').replace(/\s+/g, ' ').trim();
  return { title: (m.from || 'Polaris Airways') + ' · ' + (m.subject || ''), body: plain.slice(0, 180), url: '#mail', tag: 'mail-' + m.id };
}

/* ---------- Worker side ---------- */
export async function crew(env, a) {
  if (!env || !env.CREW) throw new CrewError(503, 'Not set up on the server yet');
  const r = await env.CREW.get(env.CREW.idFromName('crew')).fetch('https://crew/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new CrewError(r.status, j.error || 'Not available right now');
  return j;
}
/* fire and forget, for notifications sent while answering another request */
/* when an alarm next rings: a one-off at its time; a repeating one at hh:mm in its time zone on its weekdays (0 = Sunday) */
function tzWall(t, tz) { try { const o = {}; new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }).formatToParts(new Date(t)).forEach((p) => (o[p.type] = p.value)); return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, m: +o.minute, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday) }; } catch (e) { return null; } }
function hhmmTz(t, tz) { const w = tzWall(t, tz || 'UTC'); return w ? String(w.h).padStart(2, '0') + ':' + String(w.m).padStart(2, '0') : ''; }
/* Clock alarms (alarmSync): tombstones kept a month; at most so many alarms, tombstones and devices with a timer per pilot */
const AL_DEAD_MS = 30 * DAY, AL_MAX = 50, AL_DEAD_MAX = 200, AL_DEV_MAX = 6;
const alId = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 24);
const alRep = (r) => (Array.isArray(r) ? [...new Set(r.filter((k) => Number.isInteger(k) && k >= 0 && k <= 6))].sort().slice(0, 7) : []);
/* a time an EFB sent, kept no later than a minute from now: a device whose clock runs ahead cannot win every merge */
const alTime = (v, now) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, now + 60_000) : 0; };
function alClean(x, on) {
  if (!x || typeof x !== 'object') return null;
  const id = alId(x.id), hm = /^\d{2}:\d{2}$/.test(x.hm || '') ? x.hm : ''; if (!id || !hm) return null;
  return { hm, rep: alRep(x.rep), label: String(x.label || '').slice(0, 60), on: !!on, snooze: x.snooze !== false, tz: alTz(x.tz), at: Number(x.at) || 0 };
}
/* the push of an alarm in the list: a repeating one at hh:mm in its zone (UTC when it has none, as the EFB reads it), a
   one-off at its instant */
function alJob(id, x) {
  const rep = x.rep || [];
  return { id, kind: 'alarm', label: x.label || '', hm: x.hm, tz: x.tz || 'UTC', rep, at: rep.length ? 0 : x.at || 0 };
}
/* the time zone an alarm's hh:mm is in: the zone of the device that last set its time. '' when not known (an old
   EFB's one-off): each device then reads it in its own zone, and its push goes at the time the EFB sent */
function alTz(v) { const z = String(v || '').slice(0, 40); if (!z) return ''; try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch (e) { return ''; } }
/* a device's running timer or snooze: it rings once, at its time (one already past is not taken) */
function alEph(x, now) {
  if (!x || typeof x !== 'object') return null;
  const id = alId(x.id), at = Number(x.at) || 0; if (!id || !(at > now)) return null;
  return { id, kind: x.kind === 'timer' || id === 'timer' ? 'timer' : 'alarm', label: String(x.label || '').slice(0, 60), hm: /^\d{2}:\d{2}$/.test(x.hm || '') ? x.hm : '', tz: String(x.tz || 'UTC').slice(0, 40), rep: [], at };
}
export function alarmNext(d, after) {
  if (!d.rep || !d.rep.length) return d.at && d.at > after - 60_000 ? d.at : null;
  const [hh, mm] = (d.hm || '').split(':').map(Number); if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  for (let k = 0; k <= 8; k++) {
    const w = tzWall(after + k * 86400_000, d.tz); if (!w) return null;
    const base = Date.UTC(w.y, w.mo - 1, w.d, hh, mm); let t = base;   // that wall time, read as UTC, then moved by the zone's offset
    for (let i = 0; i < 2; i++) { const v = tzWall(t, d.tz); t = base - (Date.UTC(v.y, v.mo - 1, v.d, v.h, v.m) - Math.floor(t / 60000) * 60000); }
    const v = tzWall(t, d.tz);
    if (t > after && v && d.rep.includes(v.wd)) return t;
  }
  return null;
}
export function crewSoon(env, ctx, a) { const p = crew(env, a).catch((e) => console.warn('[crew]', a.op, e && e.message)); if (ctx && ctx.waitUntil) ctx.waitUntil(p); return p; }

/* ---------- the SimBrief ID and plan follow the pilot ----------
   GET /api/efb/crew/sync -> { sync: { sb, sbAt, ofp: { at, key, id, gen, flight, from, to } | { at, cleared } | null } }
   GET /api/efb/crew/sync/ofp -> the plan's SimBrief JSON
   POST /api/efb/crew/sync { sb, sbAt } | { ofp, at } | { clear: at } -> { ok, took, sync } */
const syncAt = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), Date.now() + 60_000) : Date.now(); };
const syncOut = (v) => { const o = v && v.ofp ? { ...v.ofp } : null; if (o) delete o.blob; return { sb: (v && v.sb) || '', sbAt: (v && v.sbAt) || 0, ofp: o }; };
async function gzip(text) { return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(); }
async function gunzip(buf) { return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); }
export function ofpKey(o) { const p = (o && o.params) || {}; return [p.request_id, p.time_generated, o && o.origin && o.origin.icao_code, o && o.destination && o.destination.icao_code].map((x) => String(x == null ? '' : x).trim()).join('|'); }
async function syncPost(env, me, b) {
  const u = me.u;
  if (b.sb != null) {
    if (typeof b.sb !== 'string' || b.sb.length > 64) throw new CrewError(400, 'Bad SimBrief ID');
    const r = await crew(env, { op: 'syncSet', u, sb: b.sb, sbAt: syncAt(b.sbAt) }); return { ok: true, took: r.took, sync: syncOut(r.sync) };
  }
  let meta;
  if (b.clear != null) meta = { at: syncAt(b.clear), cleared: true };
  else {
    const o = b.ofp; if (!o || typeof o !== 'object' || !o.origin || !o.destination) throw new CrewError(400, 'That isn’t a SimBrief plan');
    const text = JSON.stringify(o); if (text.length > 8_000_000) throw new CrewError(413, 'That plan is too big to keep');
    const at = syncAt(b.at), g = o.general || {}, p = o.params || {};
    meta = { at, key: ofpKey(o), id: String(p.request_id || '').slice(0, 40), gen: Number(p.time_generated) || 0, flight: (String(g.icao_airline || '') + String(g.flight_number || '')).slice(0, 12),
      from: String(o.origin.icao_code || '').slice(0, 4), to: String(o.destination.icao_code || '').slice(0, 4), blob: 'sync:ofp:' + u + ':' + at + ':' + crypto.randomUUID().slice(0, 8) };
    const was = (await crew(env, { op: 'syncGet', u })).sync || {}, kept = was.ofp;
    const fresh = kept && !kept.cleared && kept.blob && kept.key === meta.key && Date.now() - (+String(kept.blob).split(':').slice(-2)[0] || 0) < 30 * 86400_000;   // the copy was written at the time in its key
    if (fresh) { if (!(at > (kept.at || 0))) return { ok: true, took: false, sync: syncOut(was) }; meta.blob = kept.blob; }
    else await env.STORE.put(meta.blob, await gzip(text), { expirationTtl: 60 * 86400 });
  }
  const r = await crew(env, { op: 'syncSet', u, ofp: meta });
  if (r.drop) await env.STORE.delete(r.drop).catch(() => {});
  return { ok: true, took: r.took, sync: syncOut(r.sync) };
}
async function syncOfpGet(env, h, me) {
  const v = (await crew(env, { op: 'syncGet', u: me.u })).sync, o = v && v.ofp;
  if (!o || o.cleared || !o.blob) throw new CrewError(404, 'No plan kept');
  const buf = await env.STORE.get(o.blob, 'arrayBuffer');
  if (!buf) throw new CrewError(409, 'The plan isn’t ready yet. Try again in a minute.');
  return new Response(await gunzip(buf), { headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

/** EFB routes: /api/efb/push/*, /api/efb/crew/*. deps: { bookings(u) -> {bookings} } */
export async function crewPublic(req, url, env, h, me, deps) {
  const res = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  try {
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/api/efb/push/key') return res(await crew(env, { op: 'key' }));
    if (!me) throw new CrewError(401, 'Sign in first');
    if (req.method === 'GET' && path === '/api/efb/crew') return res(await crew(env, { op: 'ciGet', u: me.u }));
    if (req.method === 'GET' && path === '/api/efb/gsx') return res(await crew(env, { op: 'gsxGet', u: me.u }));
    if (req.method === 'GET' && path === '/api/efb/crew/sync') return res({ sync: syncOut((await crew(env, { op: 'syncGet', u: me.u })).sync) });
    if (req.method === 'GET' && path === '/api/efb/crew/sync/ofp') return await syncOfpGet(env, h, me);
    if (req.method === 'GET' && path === '/api/efb/crew/alarms') return res(await crew(env, { op: 'alarmGet', u: me.u }));
    if (req.method !== 'POST') throw new CrewError(405, 'Method not allowed');
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new CrewError(415, 'Send JSON');
    let b; try { b = await req.json(); } catch (e) { throw new CrewError(400, 'Bad body'); }
    switch (path) {
      case '/api/efb/push/sub': return res(await crew(env, { op: 'sub', u: me.u, cid: me.c ? String(me.c) : '', sub: b.sub, cats: b.cats, dnd: b.dnd, dndFlight: b.dndFlight }));
      case '/api/efb/push/dnd': return res(await crew(env, { op: 'dnd', u: me.u, endpoint: b.endpoint, dnd: !!b.dnd, dndFlight: b.dndFlight !== false }));
      case '/api/efb/push/unsub': return res(await crew(env, { op: 'unsub', u: me.u, endpoint: b.endpoint }));
      case '/api/efb/push/state': return res(await crew(env, { op: 'subGet', u: me.u, endpoint: b.endpoint }));
      case '/api/efb/push/test': return res(await crew(env, { op: 'notify', to: { u: me.u }, cat: b.cat === 'brief' ? 'brief' : 'mail', payload: { title: 'Polaris EFB', body: 'Push notifications are working on this device.', url: '#prefs', tag: 'test' } }));
      case '/api/efb/crew/checkin': { csForget(me.u);
        const L = ((await deps.bookings(me.u)) || {}).bookings || [], bk = L.find((x) => String(x.id) === String(b.bookingId));
        if (!bk) throw new CrewError(404, 'That booking is no longer in your vAMSYS bookings');
        const std = Date.parse(bk.departureTime || ''), now = Date.now();
        if (std && std - now > 12 * 3600_000) throw new CrewError(409, 'Check-in opens 12 hours before departure (' + new Date(std - 12 * 3600_000).toISOString().slice(11, 16) + 'Z).');
        const r = await crew(env, { op: 'checkin', u: me.u, booking: bk, altn: String(b.altn || '').toUpperCase() });
        if (deps.checkedIn) deps.checkedIn(me, bk); // the departure gate, when staff have it on (stands.js)
        return res(r);
      }
      case '/api/efb/gsx': return res(await crew(env, { op: 'gsxSet', u: me.u, v: b.v, ac: b.ac, fid: b.fid, oo: b.oo, log: b.log }));
      case '/api/efb/crew/ofp': return res(await crew(env, { op: 'ciOfp', u: me.u, bookingId: String(b.bookingId || ''), w: b.w ? cleanWeights(b.w) : null, p: cleanPlan(b.p), recheck: b.recheck === true }));
      case '/api/efb/crew/release': return res(await crew(env, { op: 'dispCapt', u: me.u, bookingId: String(b.bookingId || ''), reason: b.reason, keys: Array.isArray(b.keys) ? b.keys : undefined }));
      case '/api/efb/crew/checkout': csForget(me.u); return res(await crew(env, { op: 'checkout', u: me.u }));
      case '/api/efb/crew/sync': return res(await syncPost(env, me, b));
      case '/api/efb/crew/alarms': return res(await crew(env, { op: 'alarmSync', u: me.u, list: b.list, alarms: b.alarms, dead: b.dead, eph: b.eph, dev: b.dev }));
    }
    throw new CrewError(404, 'Not found');
  } catch (e) { return res({ error: e.message || 'Error' }, e.status || 500); }
}

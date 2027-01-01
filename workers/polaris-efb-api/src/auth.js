/* ---------- Pilot sign-in: "Login with vAMSYS" (Pilot API, OAuth 2.0 Authorization Code + PKCE) ----------
   The EFB sends the pilot to /auth/start; vAMSYS signs them in and returns to /auth/callback, where this Worker reads
   who they are, confirms they are a Polaris pilot, and gives the EFB its own 30-day sign-in token. The vAMSYS access
   token is used once here and thrown away; no vAMSYS token, password or email address is stored (see /privacy).

     GET  /auth/start?return=<EFB address>&n=<nonce>  -> redirect to vamsys.io/oauth/authorize (n: optional, the EFB's
                                                one-time nonce, [A-Za-z0-9_-]{16,64}; kept in the signed sign-in cookie)
     GET  /auth/callback?code=&state=        -> back to the EFB with #auth=<token>&n=<nonce> (#auth=<token> when the
                                                start had no n), or an error page
     GET  /auth/start?return=&pair=&pc=      -> the same, for an EFB opened from the home screen, which waits for the
                                                sign-in (pair: its waiting id; pc: SHA-256 hex of "<pair>:<code>")
     POST /auth/confirm  code=               -> the code the waiting EFB shows, typed in the browser that signed in
     GET  /auth/pair?id=                     -> { token } once confirmed, else 202 { waiting }
     GET  /auth/me       (Bearer token)      -> { pilot: { username, name, rank, vatsim }, exp }
     POST /auth/logout   (Bearer token)      -> ends this device's sign-in, closes its backup PFD sockets and, given
                         { endpoint }           its push subscription, takes that device off push (P1, Dec 2026);
                                                the record not written (KV failing): those two still, then 503 (P2)
     POST /auth/m5/exchange { code }         -> MEDIUM5 pilots (Jan 2027): the OneAOC "EFB one-time code" for the same
                                                30-day token (see oneaoc.js; index.js routes it there, this file keeps
                                                the record and signs the token: m5SignIn)

   Token: v1.<payload>.<HMAC-SHA256>, payload { u, pid, n, r, c, sid, iat, exp } (+ src: 'm5' for a MEDIUM5
   pilot: see M5_USER; a vAMSYS token has no src, as before). It is only good while the pilot's record still lists its
   sid, so signing out (here or by staff on /admin) ends it at once. A token whose src and u disagree (src 'm5' on a
   vAMSYS username, or an M5- username without it), or a MEDIUM5 token whose pid is not the record's, is no sign-in.
   Signing key: the SESSION_KEY secret, or else derived from VAMSYS_CLIENT_SECRET.
   KV (STORE):  auth:p:<USERNAME>   -> { u, pid, name, rank, cid, first, last, s: [{ sid, t, exp }], nk: [...] } (a sign-in
                                       rewrites only its own fields: nk, Polaris Navdata's keys, and any other field stay)
                auth:m5:<NUMBER>    -> a MEDIUM5 pilot's record { u: "M5-<NUMBER>", src: 'm5', pid (OneAOC id),
                                       name, rank, cid, base, first, last, s, ck }: its
                                       own prefix, so /admin (signedInPilots lists auth:p:) never shows MEDIUM5 pilots.
                                       ck { v, t, exp } is the pilot's OneAOC credential, sealed (AES-256-GCM, oneaoc.js),
                                       in the record sessionOf reads, so a sign-in and its credential are read and
                                       written together; it goes with the pilot's last sign-in (signing out on the last
                                       device, or OneAOC saying the key is no longer good: m5EndAll). The record itself
                                       runs out 30 days after the last sign-in in it does (M5_KEEP_MS).
                auth:nkl:<kid>      -> when that Navdata key was last used (ms), to the hour; its own key, so using it
                                       never rewrites the pilot's record
                auth:wnu:<n>        -> a Navdata WebSocket ticket already used (2 minutes)
                auth:pend:<nonce>   -> { p, pc, token, tries } for 5 minutes, until the code is typed (the nonce is
                                       a cookie in the browser that signed in, so only that browser can confirm)
                auth:pair:<pair>    -> the token, for 5 minutes, until the waiting EFB takes it
   Why the code: the pair id travels in the /auth/start link, so a link someone else made could carry their own id;
   the token goes to a waiting EFB only after the code that EFB shows is typed in the browser that signed in.
   Vars:        VAMSYS_PILOT_CLIENT_ID (the Pilot API client in Orwell > API), EFB_URL (default place to return to) */

const AUTHORIZE = 'https://vamsys.io/oauth/authorize', TOKEN = 'https://vamsys.io/oauth/token', PILOT_API = 'https://vamsys.io/api/v3/pilot';
const SCOPES = 'identity:basic identity:networks pilot:read flights:read';
const SESSION_MS = 30 * 86400_000, MAX_DEVICES = 8;

const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = (bytes) => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const rand = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));

let keyMem = null; // { raw, key }
/* The signing key: the SESSION_KEY secret if set; otherwise derived from the vAMSYS client secret, which every copy of
   this Worker already has (so all of them agree, with nothing more to set up). Changing it signs every pilot out. */
async function signKey(env) {
  let raw = String(env.SESSION_KEY || '');
  if (!raw && env.VAMSYS_CLIENT_SECRET) raw = b64u(await crypto.subtle.digest('SHA-256', enc.encode('polaris-efb-session:' + env.VAMSYS_CLIENT_SECRET)));
  if (!raw) {
    if (keyMem && keyMem.kv) return keyMem.key;
    raw = (await env.STORE.get('auth:key')) || '';
    if (!raw) { raw = rand(32); await env.STORE.put('auth:key', raw); }
  }
  if (keyMem && keyMem.raw === raw) return keyMem.key;
  const key = await crypto.subtle.importKey('raw', enc.encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  keyMem = { raw, key, kv: !env.SESSION_KEY && !env.VAMSYS_CLIENT_SECRET };
  return key;
}
async function sign(env, kind, obj) {
  const body = b64u(enc.encode(JSON.stringify(obj)));
  return kind + '.' + body + '.' + b64u(await crypto.subtle.sign('HMAC', await signKey(env), enc.encode(kind + '.' + body)));
}
async function unsign(env, kind, tok) {
  const p = String(tok || '').split('.');
  if (p.length !== 3 || p[0] !== kind) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await signKey(env), unb64u(p[2]), enc.encode(p[0] + '.' + p[1])); } catch (e) { return null; }
  if (!ok) return null;
  try { const o = JSON.parse(dec.decode(unb64u(p[1]))); return o && o.exp && o.exp > Date.now() ? o : null; } catch (e) { return null; }
}
/** a ticket for one WebSocket connection (browsers cannot send the Authorization header with one): pilot u, 60 s.
   s: the sign-in it was bought with ({ sid, exp } from sessionOf), so a relay can close the socket when that sign-in
   ends (signed out on that device, or by staff) or runs out (see pfd.js). */
export async function wsTicket(env, u, s) { return sign(env, 'wt', { u, ...(s && s.sid ? { sid: String(s.sid), sx: +s.exp || 0 } : {}), n: rand(12), exp: Date.now() + 60_000 }); }
/** a ticket's { u, sid, sx } (sid '' and sx 0 for one bought without them), or null */
export async function wsTicketInfo(env, t) { const o = await unsign(env, 'wt', t); return o && o.u ? { u: String(o.u), sid: o.sid ? String(o.sid) : '', sx: +o.sx || 0 } : null; }
/** the same with what makes it good for one connection (P2, Dec 2026): { ..., id, exp }. id: its nonce (n), or for a
   ticket made before there was one its signature. The pilot's PfdRelay keeps the ids it has let in (in memory, past
   the ticket's 60 s) and refuses one seen before: no KV write for it (see pfd.js). */
export async function wsTicketOnce(env, t) {
  const o = await unsign(env, 'wt', t); if (!o || !o.u) return null;
  const id = o.n ? String(o.n).slice(0, 40) : String(t).split('.')[2].slice(0, 43);
  return { u: String(o.u), sid: o.sid ? String(o.sid) : '', sx: +o.sx || 0, id, exp: +o.exp || 0 };
}
export async function wsTicketUser(env, t) { const o = await wsTicketInfo(env, t); return o ? o.u : null; }
/** the same for Polaris Navdata on the pilot's simulator PC (not a browser: no Origin to check, so its own kind).
   Good for one connection: its id is noted once used (in KV, for 2 minutes; KV is only eventually consistent across
   Cloudflare's locations, so this is best effort against a ticket replayed elsewhere within its 60 s, not a guarantee). */
export async function navWsTicket(env, u, kid) { return sign(env, 'wn', { u, ...(kid ? { kid: String(kid) } : {}), n: rand(12), exp: Date.now() + 60_000 }); }
/** a Navdata ticket, used up: { u, kid } (kid: the Navdata key it was bought with; '' for a ticket from before), or null */
export async function navWsTicketInfo(env, t) {
  const o = await unsign(env, 'wn', t); if (!o || !o.u) return null;
  if (o.n && env && env.STORE) {
    const k = 'auth:wnu:' + String(o.n).slice(0, 40);
    let used = null; try { used = await env.STORE.get(k); } catch (e) { used = null; /* the store away: the signature and the 60 s still hold */ }
    if (used) return null;
    try { await env.STORE.put(k, '1', { expirationTtl: 120 }); } catch (e) { /* as above */ }
  }
  return { u: String(o.u), kid: o.kid ? String(o.kid) : '' };
}
export async function navWsTicketUser(env, t) { const o = await navWsTicketInfo(env, t); return o ? o.u : null; }
/** short signature for a link that must work without the sign-in header (a mail attachment opened in a new tab) */
export async function linkSig(env, text) {
  return b64u(await crypto.subtle.sign('HMAC', await signKey(env), enc.encode('link.' + text))).slice(0, 32);
}

/* ---- pilot records ---- */
/* The displayed username is M5- and the Dimensionet number. A number can be reassigned, so a sign-in must
   also match the record's OneAOC pilot id. Private data and relays use both (privateSession). */
export const M5_USER = /^M5-[A-Z0-9]{1,16}$/;
export const isM5 = (u) => M5_USER.test(String(u == null ? '' : u).toUpperCase());
const recKey = (u) => { const k = String(u).toUpperCase(); return isM5(k) ? 'auth:m5:' + k.slice(3) : 'auth:p:' + k; };
/** how long a MEDIUM5 pilot's record is kept after the last sign-in in it runs out (or after the last one ends) */
export const M5_KEEP_MS = 30 * 86400_000;
const recMem = new Map(); // username -> { at, rec }
/** the store could not be read just now (not the same as no record): the caller answers 503, and nothing is decided.
   status 503: a route that answers an error with its status answers this one so (index.js answers it so for all). */
export class RecUnavailable extends Error { constructor(e) { super('The pilot record could not be read just now' + (e && e.message ? ' (' + e.message + ')' : '')); this.unavailable = true; this.status = 503; } }
/* the pilot's record, or null when there is none; throws RecUnavailable when KV fails (a failure is never kept) */
async function loadRec(env, u, fresh) {
  const k = String(u).toUpperCase(), hit = recMem.get(k);
  if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.rec;
  let rec;
  try { rec = await env.STORE.get(recKey(k), 'json'); } catch (e) { throw new RecUnavailable(e); }
  recMem.set(k, { at: Date.now(), rec });
  return rec;
}
async function writeRec(env, rec) {
  rec.s = (rec.s || []).filter((x) => x.exp > Date.now());
  if (isM5(rec.u)) {
    /* a MEDIUM5 record (Jan 2027): no sign-in left, no OneAOC credential; the record goes 30 days after its last
       sign-in runs out, or 30 days after the last one ended */
    if (!rec.s.length) delete rec.ck;
    const until = Math.max(Date.now(), ...rec.s.map((x) => +x.exp || 0)) + M5_KEEP_MS;
    await env.STORE.put(recKey(rec.u), JSON.stringify(rec), { expirationTtl: Math.ceil((until - Date.now()) / 1000) });
  } else await env.STORE.put(recKey(rec.u), JSON.stringify(rec));
  recMem.set(String(rec.u).toUpperCase(), { at: Date.now(), rec });
}

/* ---- Polaris Navdata on the pilot's simulator PC (see nav.js) ----
   A key the pilot's EFB asks for and hands to Navdata on that PC. It is good only for /api/nav/* (the simulator's
   values in, the pilot's current flight out), and only while the pilot's record lists it: the pilot removes it on the
   EFB, and staff signing the pilot out removes them all. Record: nk: [{ kid, name, t }], 4 at most; when each was
   last used is under its own key (auth:nkl:<kid>), so using a key never rewrites the record (a read-modify-write
   there could bring back a key just removed, or drop a sign-in just added, on another device).
   These throw RecUnavailable when the record cannot be read (the caller answers 503). */
const NAV_MS = 2 * 365 * 86400_000, NAV_FRESH_MS = 120_000;
const nklKey = (kid) => 'auth:nkl:' + kid;
const nklMem = new Map(); // kid -> when it was last noted (written, or read back) by this copy of the Worker
export async function navPair(env, u, name) {
  const rec = await loadRec(env, u, true); if (!rec) return null;
  const kid = rand(9), now = Date.now();
  const all = [{ kid, name: String(name || 'Simulator PC').slice(0, 40), t: now }, ...(rec.nk || [])];
  rec.nk = all.slice(0, 4);
  await writeRec(env, rec);
  /* a fifth PC pushes out the oldest: its last use and its Polaris Cam and backup PFD sockets go with it (best effort) */
  for (const x of all.slice(4)) { if (!x || !x.kid) continue; nklMem.delete(x.kid); await env.STORE.delete(nklKey(x.kid)).catch(() => {}); await camNavRevoke(env, rec.u, x.kid); await pfdRevoke(env, rec.u, { kid: x.kid }); }
  return { kid, key: await sign(env, 'nk', { u: rec.u, kid, iat: now, exp: now + NAV_MS }) };
}
export async function navList(env, u) {
  const rec = await loadRec(env, u, true), nk = (rec && rec.nk) || [];
  const lasts = await Promise.all(nk.map((x) => env.STORE.get(nklKey(x.kid)).catch(() => null)));
  /* (x.last: where records from before auth:nkl kept it) */
  return nk.map((x, i) => ({ kid: x.kid, name: x.name, t: x.t, last: Math.max(+lasts[i] || 0, x.last || 0) }));
}
export async function navUnpair(env, u, kid) {
  const rec = await loadRec(env, u, true); if (!rec) return false;
  const n = (rec.nk || []).length; rec.nk = (rec.nk || []).filter((x) => x.kid !== kid);
  if (rec.nk.length !== n) { await writeRec(env, rec); nklMem.delete(kid); await env.STORE.delete(nklKey(kid)).catch(() => {}); await camNavRevoke(env, rec.u, kid); await pfdRevoke(env, rec.u, { kid }); }
  return rec.nk.length !== n;
}
/* Polaris Cam sockets opened with a ticket from a Navdata key that is gone are closed on the pilot's Cam channel
   (CamRelay in cam.js; kid left out: every such socket of the pilot). Best effort: an error there never fails the
   unpairing or the sign-out (the ticket itself lasts 60 s; a socket already open is what this closes).
   (env.CAM directly, not through cam.js, which imports this file.)
   The call is cam.js's POST https://cam/revoke-pub?pilot=PILOT { pilot, kid? } on the pilot's channel
   env.CAM.get(env.CAM.idFromName('pilot:' + PILOT)) (see cam.js camRevokePub; made here rather than imported, as cam.js
   imports auth.js). Its own /revoke is the staff-roles one ({ emails, keep }). */
async function camNavRevoke(env, pilot, kid) {
  try {
    const C = env && env.CAM; if (!C || typeof C.idFromName !== 'function' || typeof C.get !== 'function') return;
    const p = String(pilot == null ? '' : pilot).trim().toUpperCase(); if (!/^[A-Z0-9]{2,16}$/.test(p)) return;
    await C.get(C.idFromName('pilot:' + p)).fetch('https://cam/revoke-pub?pilot=' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(kid ? { pilot: p, kid } : { pilot: p }) });
  } catch (e) { console.warn('[auth] Polaris Cam revoke', e && e.message); }
}
/* The same for the backup PFD relay (PfdRelay in pfd.js, one per pilot: env.PFD.idFromName(PILOT)), its POST
   https://pfd/revoke with what ended: { sid } one device's sign-in (its sockets), { kid } a Navdata key (the sockets
   Navdata opened with it), { all: true } every sign-in and key of the pilot (staff signing the pilot out). The sockets
   are closed 4401. Best effort, as above: the relay also checks the pilot's record itself (pfd.js, recheck).
   (env.PFD directly, as pfd.js imports this file.) */
async function pfdRevoke(env, pilot, what) {
  try {
    const P = env && env.PFD; if (!P || typeof P.idFromName !== 'function' || typeof P.get !== 'function') return;
    const p = String(pilot == null ? '' : pilot).trim().toUpperCase(); if (!/^[A-Z0-9]{2,16}$/.test(p) && !isM5(p) && !/^M5-[A-Z0-9]{1,16}\.[A-Z0-9_-]{1,64}$/.test(p)) return;
    await P.get(P.idFromName(p)).fetch('https://pfd/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(what || {}) });
  } catch (e) { console.warn('[auth] PFD revoke', e && e.message); }
}
/** Which pilot's Navdata sent this request: { u, kid }, or null when its key is no good for good (not one, not
   signed with this server's key, expired, or no longer in the pilot's record). Throws RecUnavailable when that
   cannot be told just now (the store failed): never to be taken for a key that was removed. */
export async function navUser(req, env) {
  if (!env || !env.STORE) throw new RecUnavailable();
  const m = (req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return null;
  /* (the signing key first, outside unsign, which takes any failure for a bad signature) */
  try { await signKey(env); } catch (e) { throw new RecUnavailable(e); }
  const t = await unsign(env, 'nk', m[1]);
  if (!t || !t.u || !t.kid) return null;
  const has = (r) => !!r && (r.nk || []).some((x) => x.kid === t.kid);
  let rec = await loadRec(env, t.u);
  /* not in the record as kept here (up to 30 s old): read afresh before saying it is gone */
  if (!has(rec)) rec = await loadRec(env, t.u, true);
  if (!has(rec)) {
    /* a key made in the last 2 minutes may not have reached this copy of KV yet (its edge copy lags up to ~60 s):
       ask again later, never "unpaired" */
    const made = +t.iat || (+t.exp - NAV_MS);
    if (Date.now() - made < NAV_FRESH_MS) throw new RecUnavailable(new Error('a key just made, not in the record here yet'));
    return null;
  }
  await navTouch(env, t.kid);
  return { u: String(rec.u), kid: t.kid };
}
/* when a key was last used, to the hour, under its own key (not noting it is no failure of the request) */
async function navTouch(env, kid) {
  const now = Date.now();
  if (!nklMem.has(kid)) { let v; try { v = +(await env.STORE.get(nklKey(kid))) || 0; } catch (e) { return; } nklMem.set(kid, v); }
  if (now - nklMem.get(kid) <= 3600_000) return;
  nklMem.set(kid, now);
  try { await env.STORE.put(nklKey(kid), String(now), { expirationTtl: Math.round(NAV_MS / 1000) }); } catch (e) { /* next time */ }
}

/** Who is signed in on this request: { u, pid, n, r, c, sid, exp }, or null when nobody is (no token, one that is not
   signed here or has run out, or a sign-in that has ended: signed out, or by staff). Throws RecUnavailable when that
   cannot be told just now, the store failing (P1, Dec 2026): never null for it, as the caller would answer 401 and the
   EFB takes a 401 for a sign-in that has ended, signing the pilot out and dropping what is kept on the device for them.
   index.js answers RecUnavailable 503 (no-store) wherever it comes from. */
export async function sessionOf(req, env, fresh) {
  if (!env || !env.STORE) return null;
  const m = (req.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return null;
  /* (the signing key first, outside unsign, which takes any failure for a bad signature: see navUser) */
  try { await signKey(env); } catch (e) { throw new RecUnavailable(e); }
  const t = await unsign(env, 'v1', m[1]);
  if (!t || !t.u || !t.sid) return null;
  /* MEDIUM5 (Jan 2027): src 'm5' and an M5- username go together, or it is no sign-in */
  if ((t.src === 'm5') !== isM5(t.u)) return null;
  const rec = await loadRec(env, t.u, fresh || t.src === 'm5');
  /* Allow a new record to reach this location. An older sign-in with no record has ended. */
  if (!rec && t.src === 'm5' && Date.now() - t.iat < 5 * 60_000) throw new RecUnavailable();
  if (!rec || !(rec.s || []).some((x) => x.sid === t.sid && x.exp > Date.now())) return null;
  /* and a MEDIUM5 sign-in is the OneAOC pilot's the record is now (their pid), never another's */
  if (t.src === 'm5' && (!t.pid || String(rec.pid || '') !== String(t.pid))) return null;
  if (t.src === 'm5') credentials.set(t, rec.ck);
  return t;
}
/* Keep the sealed credential with this request only, out of every serialisable session field. */
const credentials = new WeakMap();
export const m5Cred = (me) => credentials.get(me);
const privateUser = (s) => s.src === 'm5' && s.pid ? s.u + '.' + String(s.pid).toUpperCase() : s.u;
export async function privateSession(req, env, fresh) {
  const s = await sessionOf(req, env, fresh);
  return s && s.src === 'm5' ? { ...s, u: privateUser(s) } : s;
}
/** What the Bearer token on this request says it is, from its signature alone (no KV read): { u, src } (src 'm5' or
   'vamsys'), or null (no token, or not one signed here). Only for telling a MEDIUM5 EFB's request apart before the
   sign-in is checked (sessionOf decides whether it is still good). */
export async function bearerInfo(req, env) {
  const m = ((req && req.headers && req.headers.get('Authorization')) || '').match(/^Bearer\s+(\S+)$/i);
  if (!m || !env) return null;
  try { await signKey(env); } catch (e) { throw new RecUnavailable(e); }
  const t = await unsign(env, 'v1', m[1]);
  return t && t.u ? { u: String(t.u), src: t.src === 'm5' ? 'm5' : 'vamsys' } : null;
}

/* ---- MEDIUM5 pilots (Jan 2027; see oneaoc.js, which checks the pilot with OneAOC first) ---- */
/** A MEDIUM5 pilot's sign-in on this device: their record (auth:m5:) gets this sign-in, who they are now and the
   newest sealed OneAOC credential (ck, one write with the sign-in), the rest stays (their other devices' sign-ins),
   and the EFB's own token comes back, as after Login with vAMSYS. A record of another OneAOC pilot under the same
   name (pid not theirs) is not taken over: it is replaced, with none of its sign-ins, and its sockets are closed.
   who: { u: "M5-<NUMBER>", pid, name, rank, cid, base, ck: { v, t, exp } }. Throws RecUnavailable when the record
   cannot be read. */
export async function m5SignIn(env, who) {
  const u = String(who && who.u || '').toUpperCase(); if (!isM5(u)) throw new Error('not a MEDIUM5 username');
  const pid = String(who.pid || ''); if (!/^[A-Za-z0-9_-]{1,64}$/.test(pid)) throw new Error('no OneAOC pilot id');
  const now = Date.now(); let old = await loadRec(env, u, true);
  if (old && typeof old === 'object' && String(old.pid || '') !== pid) {
    await pfdRevoke(env, privateUser(old), { all: true });
    old = null;
  }
  const sid = rand(12), exp = now + SESSION_MS;
  const rec = { ...(old && typeof old === 'object' ? old : {}), u, src: 'm5', pid, name: String(who.name || '').slice(0, 40), rank: String(who.rank || '').slice(0, 40),
    cid: String(who.cid || ''), base: String(who.base || '').slice(0, 4), first: (old && old.first) || now, last: now,
    s: [{ sid, t: now, exp }, ...((old && old.s) || [])].slice(0, MAX_DEVICES), ck: who.ck && typeof who.ck === 'object' ? who.ck : undefined };
  if (!rec.ck) delete rec.ck;
  delete rec.nk;   // Polaris Navdata is for Polaris pilots only
  await writeRec(env, rec);
  return { token: await sign(env, 'v1', { u, pid, n: rec.name, r: rec.rank, c: rec.cid, sid, iat: now, exp, src: 'm5' }), exp };
}
/** OneAOC says the pilot's key is no longer good (API_KEY_INVALID: they removed the authorization there), or the
   sealed credential cannot be opened: every MEDIUM5 sign-in of theirs ends and the credential goes with them (the
   record's ck). Best effort on the sockets, as signOutPilot. */
export async function m5EndAll(env, me) {
  if (!isM5(me.u)) return false;
  const rec = await loadRec(env, me.u, true);
  /* A late failure of an earlier credential must not revoke a newer exchange. */
  if (!rec || rec.pid !== me.pid || !rec.ck || rec.ck.v !== m5Cred(me)?.v) return false;
  await writeRec(env, { ...rec, s: [] });
  await pfdRevoke(env, privateUser(me), { all: true });
  return true;
}
/** For a relay that keeps the pilot's sockets open (pfd.js): which of the pilot's sign-ins (sid) and Polaris Navdata
   keys (kid) are good now, read afresh: { sids, kids } (Sets; both empty when the pilot has no record). Throws
   RecUnavailable when the store fails: a socket is then left open, never closed for it. */
export async function pilotLive(env, u) {
  const [name, pid] = String(u).split('.');
  const rec = await loadRec(env, name, true), now = Date.now();
  if (pid && String(rec?.pid).toUpperCase() !== pid) return { sids: new Set(), kids: new Set() };
  return { sids: new Set(((rec && rec.s) || []).filter((x) => x && x.sid && x.exp > now).map((x) => String(x.sid))),
    kids: new Set(((rec && rec.nk) || []).filter((x) => x && x.kid).map((x) => String(x.kid))) };
}

/* ---- pages ---- */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(title, text, back, status) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121213;color:#E8E8E9;font:16px/1.6 "Avenir Next","Segoe UI",system-ui,sans-serif}
main{max-width:440px;margin:24px;padding:28px;background:#1A1A1C;border:1px solid #2E2E32;border-radius:10px}h1{font:400 24px Georgia,serif;margin:0 0 10px;color:#7CC2C9}p{margin:0 0 18px;color:#C9C9CD}
a{display:inline-block;background:#1A6772;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:500}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>${back ? `<a href="${esc(back)}">Back to the EFB</a>` : ''}</main></body></html>`,
  { status: status || 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

function allowedReturn(env, ret) {
  const origins = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter((s) => /^https:\/\//.test(s));
  const fallback = String(env.EFB_URL || '') || (origins[0] ? origins[0] + '/efb/' : '');
  let efbPath = '/efb/'; try { if (env.EFB_URL) efbPath = new URL(String(env.EFB_URL)).pathname || '/efb/'; } catch (e) { /* the default */ }
  try { const u = new URL(ret); if (u.protocol === 'https:' && origins.includes(u.origin) && (u.pathname === efbPath || u.pathname.startsWith(efbPath))) return u.origin + u.pathname; } catch (e) { /* use the default */ }
  return fallback;
}
const cookieOf = (req, name) => { const m = (req.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)')); return m ? m[1] : ''; };
const FLOW = '__Host-pefb_login', PEND = '__Host-pefb_pend';
const NONCE_RE = /^[a-zA-Z0-9_-]{16,64}$/;
const sha256hex = async (t) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');
/* the page that asks for the waiting EFB's code */
function codePage(msg, status) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Enter the code from your EFB</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121213;color:#E8E8E9;font:16px/1.6 "Avenir Next","Segoe UI",system-ui,sans-serif}
main{max-width:440px;margin:24px;padding:28px;background:#1A1A1C;border:1px solid #2E2E32;border-radius:10px}h1{font:400 24px Georgia,serif;margin:0 0 10px;color:#7CC2C9}p{margin:0 0 18px;color:#C9C9CD}
input{width:100%;box-sizing:border-box;font:600 28px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.3em;text-align:center;padding:12px;border-radius:8px;border:1px solid #3A3A40;background:#0E0E10;color:#fff;margin:0 0 14px}
button{background:#1A6772;color:#fff;border:0;padding:12px 18px;border-radius:6px;font:500 16px inherit;width:100%}.err{color:#F06A6A}</style></head>
<body><main><h1>Enter the code from your EFB</h1><p>Your Polaris EFB is waiting for this sign-in and shows a 6-digit code. Type it here to finish. If you didn’t start a sign-in on your EFB, close this page: nothing is shared.</p>
${msg ? `<p class="err">${esc(msg)}</p>` : ''}<form method="post" action="/auth/confirm"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="9" required autofocus aria-label="Code"><button type="submit">Finish signing in</button></form></main></body></html>`,
  { status: status || 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
}

/** deps: { cors(req, env), json(body, status, headers), display(env, username) -> { name, rank },
   unsub(username, endpoint) (optional): takes that push subscription off the pilot's devices (crew.js) }
   The store failing on /auth/me or /auth/logout throws RecUnavailable (the caller answers 503: see sessionOf). */
export async function authRoute(req, url, env, deps) {
  const path = url.pathname.replace(/\/+$/, ''), clientId = String(env.VAMSYS_PILOT_CLIENT_ID || '').trim();
  const redirectUri = url.origin + '/auth/callback';
  if (!env.STORE) return page('Sign-in is not available', 'Storage is not set up on the EFB server.', '', 503);

  if (path === '/auth/start' && req.method === 'GET') {
    const ret = allowedReturn(env, url.searchParams.get('return') || '');
    /* a home-screen EFB signs in through the browser and waits: the token is left for it under this pairing id */
    const pair = /^[\w-]{24,64}$/.test(url.searchParams.get('pair') || '') ? url.searchParams.get('pair') : '';
    const pc = /^[0-9a-f]{64}$/.test(url.searchParams.get('pc') || '') ? url.searchParams.get('pc') : '';
    /* the EFB's one-time nonce (kept in the tab that started the sign-in): it comes back after the token, so that EFB
       takes only the sign-in it started, never a #auth= link someone else made. Optional: an EFB from before sends none */
    const n = NONCE_RE.test(url.searchParams.get('n') || '') ? url.searchParams.get('n') : '';
    /* a waiting EFB from before the code: it is updated before it signs in this way */
    if (pair && !pc) return page('Update the EFB first', 'This copy of the Polaris EFB is out of date. Close it completely and open it again to update, then sign in.', ret, 400);
    if (!clientId) return page('Sign-in is not set up yet', 'The vAMSYS Pilot API client is missing on the EFB server (VAMSYS_PILOT_CLIENT_ID).', ret, 503);
    const verifier = rand(48), state = rand(18);
    const challenge = b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
    /* the verifier stays in this browser (signed, HTTP-only), so the answer only works where the sign-in started */
    const flow = await sign(env, 'f1', { v: verifier, s: state, r: ret, p: pair, pc, ...(n ? { n } : {}), exp: Date.now() + 600_000 });
    const to = new URL(AUTHORIZE);
    to.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    return new Response(null, { status: 302, headers: { Location: to.toString(), 'Set-Cookie': `${FLOW}=${flow}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`, 'Cache-Control': 'no-store' } });
  }

  if (path === '/auth/callback' && req.method === 'GET') {
    const clear = `${FLOW}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    const flow = await unsign(env, 'f1', cookieOf(req, FLOW));
    const ret = (flow && flow.r) || allowedReturn(env, '');
    const fail = (title, text, status) => { const r = page(title, text, ret, status); r.headers.append('Set-Cookie', clear); return r; };
    if (url.searchParams.get('error')) return fail('Sign-in was cancelled', url.searchParams.get('error') === 'access_denied' ? 'You did not allow the Polaris EFB to use your vAMSYS account. Nothing was shared.' : 'vAMSYS did not complete the sign-in. Please try again.');
    const code = url.searchParams.get('code') || '';
    if (!flow || !code || url.searchParams.get('state') !== flow.s) return fail('Sign-in expired', 'This sign-in took too long or was started in another browser. Please start again from the EFB.');
    let user;
    try {
      const tr = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: flow.v }) });
      if (!tr.ok) throw new Error('token HTTP ' + tr.status);
      const tok = await tr.json();
      const ur = await fetch(PILOT_API + '/user', { headers: { Authorization: 'Bearer ' + tok.access_token, Accept: 'application/json' } });
      if (!ur.ok) throw new Error('user HTTP ' + ur.status);
      user = (await ur.json()).data || {};
      /* the vAMSYS tokens are not kept: they go out of scope here */
    } catch (e) {
      console.warn('[auth]', e && e.message);
      return fail('Sign-in failed', 'vAMSYS could not confirm your account just now. Please try again in a moment.', 502);
    }
    const p = user.pilot;
    if (!p || !p.username) return fail('Not a Polaris pilot', 'This vAMSYS account has no pilot profile at Polaris Airways. Join Polaris in vAMSYS first, then sign in again.', 403);
    if (p.banned) return fail('Sign-in refused', 'This pilot account cannot use the Polaris EFB. Contact Polaris staff if you think this is a mistake.', 403);
    const u = String(p.username).toUpperCase(), now = Date.now();
    /* the name and rank Polaris shows for this pilot (the pilot's chosen display name, not the full legal name) */
    let shown = { name: '', rank: '' };
    try { shown = (await deps.display(env, u)) || shown; } catch (e) { /* first name only */ }
    const cid = user.networks && user.networks.vatsim_id ? String(user.networks.vatsim_id) : '';
    /* the record as it is (a store that fails here must not be taken for no record: that would drop the pilot's other
       sign-ins and Polaris Navdata's keys); a sign-in sets only its own fields, the rest (nk, ...) stay */
    let old;
    try { old = await loadRec(env, u, true); } catch (e) { console.warn('[auth]', e.message); return fail('Sign-in failed', 'The EFB server could not read your sign-in record just now. Please try again in a moment.', 503); }
    const sid = rand(12), exp = now + SESSION_MS;
    const rec = { ...(old && typeof old === 'object' ? old : {}), u, pid: p.id, name: shown.name || String(user.first_name || '').slice(0, 40), rank: shown.rank || '', cid, first: (old && old.first) || now, last: now,
      s: [{ sid, t: now, exp }, ...((old && old.s) || [])].slice(0, MAX_DEVICES) };
    await writeRec(env, rec);
    const token = await sign(env, 'v1', { u, pid: p.id, n: rec.name, r: rec.rank, c: cid, sid, iat: now, exp });
    if (flow.p) {
      /* for a waiting EFB: kept here until the code it shows is typed in this browser */
      if (!flow.pc) return fail('Update the EFB first', 'This copy of the Polaris EFB is out of date. Close it completely and open it again to update, then sign in.');
      const nonce = rand(24);
      await env.STORE.put('auth:pend:' + nonce, JSON.stringify({ p: flow.p, pc: flow.pc, token, tries: 0 }), { expirationTtl: 300 });
      const ask = codePage('');
      ask.headers.append('Set-Cookie', clear);
      ask.headers.append('Set-Cookie', `${PEND}=${nonce}; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax`);
      return ask;
    }
    const back = ret + '#auth=' + token + (flow.n && NONCE_RE.test(flow.n) ? '&n=' + flow.n : '');
    return new Response(null, { status: 302, headers: { Location: back, 'Set-Cookie': clear, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }

  /* the code from the waiting EFB, typed in the browser that signed in (its cookie names the sign-in waiting here) */
  if (path === '/auth/confirm' && req.method === 'POST') {
    const clearPend = `${PEND}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    const nonce = cookieOf(req, PEND), key = 'auth:pend:' + nonce;
    const pend = /^[\w-]{20,64}$/.test(nonce) ? await env.STORE.get(key, 'json').catch(() => null) : null;
    if (!pend) { const r = page('Sign-in expired', 'This sign-in took too long or was finished already. Start again from the EFB.', '', 400); r.headers.append('Set-Cookie', clearPend); return r; }
    let code = '';
    try { code = String((await req.formData()).get('code') || '').replace(/\D/g, ''); } catch (e) { code = ''; }
    if (code.length === 6 && (await sha256hex(pend.p + ':' + code)) === pend.pc) {
      await env.STORE.put('auth:pair:' + pend.p, pend.token, { expirationTtl: 300 });
      await env.STORE.delete(key);
      const ok = page('You’re signed in', 'Close this page and go back to the Polaris EFB; it finishes signing in by itself.', '', 200);
      ok.headers.append('Set-Cookie', clearPend);
      return ok;
    }
    /* five tries, then the sign-in is dropped */
    pend.tries = (pend.tries || 0) + 1;
    if (pend.tries >= 5) { await env.STORE.delete(key); const r = page('Sign-in stopped', 'The code was wrong too many times. Start again from the EFB.', '', 400); r.headers.append('Set-Cookie', clearPend); return r; }
    await env.STORE.put(key, JSON.stringify(pend), { expirationTtl: 300 });
    return codePage('That code doesn’t match the one on your EFB. Try again.', 400);
  }

  const h = { ...deps.cors(req, env), 'Access-Control-Allow-Headers': 'Accept, Authorization, Content-Type', 'Access-Control-Max-Age': '86400' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (path === '/auth/pair' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!/^[\w-]{24,64}$/.test(id)) return deps.json({ error: 'Bad id' }, 400, h);
    const t = await env.STORE.get('auth:pair:' + id);
    if (!t) return deps.json({ waiting: true }, 202, h);
    await env.STORE.delete('auth:pair:' + id);
    return deps.json({ token: t }, 200, h);
  }
  if (path === '/auth/me' && req.method === 'GET') {
    const s = await sessionOf(req, env, true);
    if (!s) return deps.json({ error: 'Not signed in' }, 401, h);
    /* source (Jan 2027): where the pilot signed in, vAMSYS (Polaris) or OneAOC (MEDIUM5) */
    return deps.json({ pilot: { username: s.u, name: s.n || '', rank: s.r || '', vatsim: s.c || '' }, exp: s.exp, source: s.src === 'm5' ? 'oneaoc' : 'vamsys' }, 200, h);
  }
  if (path === '/auth/logout' && req.method === 'POST') {
    /* the store failing: RecUnavailable (503), never an "ok" for a sign-in left as it was */
    const s = await sessionOf(req, env, true);
    if (s) {
      /* the record not written (KV failing after the sign-in was checked): this device's sockets and push are still
         ended below (P2, Dec 2026), then RecUnavailable (503 with retry), so the EFB tries the sign-out again */
      let failed = null;
      try {
        const rec = await loadRec(env, s.u, true);
        /* (a MEDIUM5 pilot's last sign-in gone: the sealed OneAOC credential goes with it, in writeRec: Jan 2027) */
        if (rec && (s.src !== 'm5' || rec.pid === s.pid)) { rec.s = (rec.s || []).filter((x) => x.sid !== s.sid); await writeRec(env, rec); }
      } catch (e) { failed = e; }
      /* what this device had open goes with its sign-in (P1, Dec 2026): its backup PFD sockets, and its push
         subscription when the EFB names it ({ endpoint }; only one of this pilot's: see crew.js unsub). Best effort:
         the sign-in has ended whatever they answer. */
      await pfdRevoke(env, privateUser(s), { sid: s.sid });
      const ep = await logoutEndpoint(req);
      if (ep && deps.unsub) { try { await deps.unsub(s.u, ep); } catch (e) { console.warn('[auth] push unsub', e && e.message); } }
      if (failed) throw failed instanceof RecUnavailable ? failed : new RecUnavailable(failed);
    }
    return deps.json({ ok: true }, 200, h);
  }
  return deps.json({ error: 'Not found' }, 404, h);
}

/* the push subscription an EFB names when it signs out ({ endpoint } as JSON; any type, as it is read only as
   text: an EFB from before sends no body), or '' */
async function logoutEndpoint(req) {
  let t = ''; try { t = await req.text(); } catch (e) { return ''; }
  if (!t || t.length > 4000) return '';
  let b; try { b = JSON.parse(t); } catch (e) { return ''; }
  const ep = b && typeof b.endpoint === 'string' ? b.endpoint : '';
  return /^https:\/\/[^\s]+$/.test(ep) && ep.length <= 1000 ? ep : '';
}

/* ---- staff admin (Pilots tab) ---- */
/** Every pilot who has signed in to the EFB. */
export async function signedInPilots(env) {
  const out = []; let cursor;
  do {
    const l = await env.STORE.list({ prefix: 'auth:p:', cursor });
    const recs = await Promise.all(l.keys.map((k) => env.STORE.get(k.name, 'json').catch(() => null)));
    for (const r of recs) if (r && r.u) out.push({ u: r.u, name: r.name || '', rank: r.rank || '', cid: r.cid || '', first: r.first || 0, last: r.last || 0, devices: (r.s || []).filter((x) => x.exp > Date.now()).length });
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  return out;
}
/** Ends every sign-in of one pilot (they can sign in again with vAMSYS): false when the pilot has no record. Throws
   RecUnavailable when the store fails (503), never "has not signed in". Their Polaris Cam ticket sockets and every
   backup PFD socket are closed (best effort); the caller takes their devices off push (index.js, unsubAll). */
export async function signOutPilot(env, username) {
  const rec = await loadRec(env, username, true);
  if (!rec) return false;
  const kids = (rec.nk || []).map((x) => x.kid);
  rec.s = []; rec.nk = [];
  await writeRec(env, rec);
  for (const kid of kids) { nklMem.delete(kid); await env.STORE.delete(nklKey(kid)).catch(() => {}); }
  await camNavRevoke(env, rec.u || username);
  await pfdRevoke(env, rec.u || username, { all: true });
  return true;
}

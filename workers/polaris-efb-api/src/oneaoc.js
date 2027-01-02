/* ---------- MEDIUM5 pilots: OneAOC (Dimensionet) for the EFB (Jan 2027) ----------
   A MEDIUM5 pilot picks MEDIUM5 on the EFB's sign-in screen, makes an "EFB one-time code" in OneAOC (API 密钥 › EFB
   一次性授权码) and pastes it into the EFB. This Worker trades the code with OneAOC for the pilot's own key, checks the
   pilot with OneAOC, keeps the key sealed (AES-256-GCM, ONEAOC_SEAL_KEY) and gives the EFB the same 30-day sign-in
   token as Login with vAMSYS, with src: 'm5' (auth.js m5SignIn). The device keeps only that token.

   This file only asks OneAOC (GET, with the pilot's own key; the one POST is the code's exchange) and turns its
   answers into what the EFB already reads for vAMSYS, so most of the EFB stays as it is. Nothing from OneAOC is
   written anywhere /admin reads: the answers are kept in this Worker's memory only (m5: keys), the live map shared by
   every MEDIUM5 pilot (one copy per Cloudflare location, at most every 30 s or OneAOC's min_poll_seconds), the rest per pilot.

     POST /auth/m5/exchange {code}   -> { token, source: 'oneaoc' } (400 not a code or one OneAOC refused, 403 not an
                                        active MEDIUM5 pilot, 503 OneAOC away or ONEAOC_SEAL_KEY not set)
   For a MEDIUM5 sign-in, index.js answers these from here (Polaris pilots: vAMSYS, as before):
     GET /api/efb/pilot      -> auth/me, me/wallet, reports (the stats worked out from the reports), flights
     GET /api/efb/bookings   -> the flights still to fly (flights?status=SCHEDULED|DISPATCHED|IN_FLIGHT) and the
                                current roster with each leg flown or not; ids "m5:<OneAOC id>"
     GET /api/efb/pirep?id=m5:<report id> -> reports/{id}, reports/{id}/track (the track as [lat, lon, ft, kt, ms])
     GET /api/efb/live       -> map/live: MEDIUM5 flights only; the pilot's own carries their username, others only
                                their callsign
     GET /api/efb/fleet      -> aircraft and brands, grouped by brand and type
     GET /api/efb/cal        -> upcoming and past events (where supported), read only (no Polaris entries, no vAMSYS events)
   OneAOC away: the last answer (up to 10 minutes old) with stale: true, else 503 { error, source: 'oneaoc' }, so the
   EFB keeps what it has. OneAOC saying the key is no longer good (API_KEY_INVALID: the pilot removed the authorization
   in OneAOC) ends every MEDIUM5 sign-in of that pilot (auth.js m5EndAll) and is answered 401.
   The key never appears in a log, an error or an answer.

   Vars:    ONEAOC_BASE (default https://fly.medium5va.org; local dev points it at a fixture server)
   Secrets: ONEAOC_SEAL_KEY (32 random bytes, base64 or base64url; other text is hashed to 32 bytes). Without it a
            MEDIUM5 sign-in is refused before the code is spent.
   KV:      auth:m5:<NUMBER> (the record including the sealed key, in auth.js) */
import { m5SignIn, m5EndAll, m5Cred, RecUnavailable } from './auth.js';

export const M5_CODE = /^oaoc_e_[A-Za-z0-9_-]{43}$/;
export const m5CodeOk = (c) => typeof c === 'string' && M5_CODE.test(c);
const API = '/api/v1/integrations', TIMEOUT_MS = 12_000;
const base = (env) => String((env && env.ONEAOC_BASE) || 'https://fly.medium5va.org').replace(/\/+$/, '');
const TTL = { lookup: 3600_000, events: 300_000, pilot: 60_000, flights: 60_000, reports: 60_000, live: 30_000 };
const KEEP_MS = 10 * 60_000;   // how old a last answer may be to show while OneAOC is away
/* the codes OneAOC gives for a key that is no longer good (API_KEY_INVALID; the other two in case it words it so) */
const KEY_GONE = new Set(['API_KEY_INVALID', 'API_KEY_REVOKED', 'API_KEY_EXPIRED']);

/** status: what the EFB is answered (503 OneAOC away, 502 an answer not understood, 401 the key gone, 400/403/404 as
   said); code: OneAOC's own error code when it gave one; upstream: OneAOC's HTTP status */
export class OneAocError extends Error {
  constructor(status, msg, code, upstream) { super(msg); this.status = status; this.code = code || ''; this.upstream = upstream || 0; this.source = 'oneaoc'; }
  get keyGone() { return this.status === 401 && (KEY_GONE.has(this.code) || this.code === 'UNAUTHORIZED'); }
}
/** OneAOC's error code in an error answer, wherever it puts it ({detail: {code}}, {detail: "CODE"}, {code}, {error:
   {code}}, {error: "CODE"}, {error_code}), or '' */
export function oaCode(j) {
  if (!j || typeof j !== 'object') return '';
  const pick = (v) => (typeof v === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(v) ? v : '');
  const d = j.detail, e = j.error;
  return pick(d && typeof d === 'object' && !Array.isArray(d) ? d.code : d) || pick(j.code) || pick(e && typeof e === 'object' ? e.code : e) || pick(j.error_code) || '';
}

/* ---- OneAOC ---- */
async function oaFetch(env, path, { key, method = 'GET', body, params } = {}) {
  const url = new URL(base(env) + API + path);
  for (const [k, v] of Object.entries(params || {})) { if (v == null || v === '') continue; for (const x of [].concat(v)) url.searchParams.append(k, String(x)); }
  const headers = { Accept: 'application/json', 'User-Agent': 'PolarisEFB/1.0 (MEDIUM5 EFB; read only)' };
  if (key) headers['X-API-Key'] = key;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let r, text = '';
  try { r = await fetch(url.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal }); text = await r.text(); }
  catch (e) { throw new OneAocError(503, 'MEDIUM5 (OneAOC) did not answer just now'); }
  finally { clearTimeout(tm); }
  let j = null; try { j = text ? JSON.parse(text) : null; } catch (e) { j = null; }
  if (!r.ok) {
    const code = oaCode(j);
    if (key && (r.status === 401 && code === 'UNAUTHORIZED' || [400, 401].includes(r.status) && KEY_GONE.has(code))) throw new OneAocError(401, 'Your MEDIUM5 sign-in has ended (the authorization was removed in OneAOC). Sign in again with a new EFB code.', code, r.status);
    if (r.status === 429 || r.status >= 500) throw new OneAocError(503, 'MEDIUM5 (OneAOC) is not available just now', code, r.status);
    if (r.status === 404) throw new OneAocError(404, 'Not found on MEDIUM5 (OneAOC)', code, r.status);
    throw new OneAocError(502, 'MEDIUM5 (OneAOC) refused the request (HTTP ' + r.status + (code ? ' ' + code : '') + ')', code, r.status);
  }
  if (j == null) throw new OneAocError(502, 'MEDIUM5 (OneAOC) sent an answer the EFB server could not read');
  return j;
}
/* every item of a list OneAOC pages with limit / offset / next_offset (a bare array is the whole list) */
async function oaAll(env, key, path, params, maxPages = 5, pageInfo) {
  const out = []; let offset = 0;
  for (let i = 0; i < maxPages; i++) {
    const j = await oaFetch(env, path, { key, params: { ...(params || {}), limit: 200, offset: offset || undefined } });
    const items = listOf(j); out.push(...items);
    const next = j && !Array.isArray(j) ? j.next_offset : null;
    if (next == null || !items.length || +next <= offset) break;
    if (pageInfo && i + 1 === maxPages) pageInfo.cut = true;
    offset = +next;
  }
  return out;
}
const listOf = (j) => (Array.isArray(j) ? j : j && Array.isArray(j.items) ? j.items : j && Array.isArray(j.data) ? j.data : []);

/* ---- answers kept in memory (m5: keys only), with the last one kept for while OneAOC is away ---- */
const mem = new Map(); // key -> { at, v }
const MEM_MAX = 600;
async function kept(key, ttl, fn, keepMs = KEEP_MS) {
  const hit = mem.get(key), now = Date.now();
  if (hit && now - hit.at < ttl) return hit.v;
  try {
    const v = await fn();
    mem.delete(key); mem.set(key, { at: Date.now(), v });
    while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
    return v;
  } catch (e) {
    /* away (503), not the key gone nor a wrong request: the last answer, marked, when it is recent enough */
    if (e instanceof OneAocError && e.status === 503 && hit && now - hit.at < keepMs) return { ...hit.v, stale: true, staleSince: new Date(hit.at).toISOString() };
    throw e;
  }
}
/* the shared live map is also kept in this Cloudflare location's cache (caches.default, under a name no request can
   have), so every copy of the Worker there shares one answer: OneAOC is asked at most once per ttl per location */
async function edgeKept(name, fn) {
  const C = typeof caches !== 'undefined' && caches && caches.default; if (!C) return fn();
  const k = new Request('https://m5-cache.invalid/' + name);
  try { const r = await C.match(k); if (r) return await r.json(); } catch (e) { /* asked afresh */ }
  const v = await fn();
  try { await C.put(k, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + v.poll } })); } catch (e) { /* memory still has it */ }
  return v;
}
/** for tests: forget every kept answer */
export function m5Forget() { mem.clear(); pending.clear(); pastRetryAt = 0; }

/* ---- the sealed key ---- */
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (bytes) => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
let sealMem = null; // { raw, key }
async function sealKey(env) {
  const raw = String((env && env.ONEAOC_SEAL_KEY) || '').trim();
  if (raw.length < 16) throw new OneAocError(503, 'MEDIUM5 sign-in is not set up on the EFB server yet');
  if (sealMem && sealMem.raw === raw) return sealMem.key;
  let bytes = null;
  try { const b = unb64u(raw); if (b.length === 32) bytes = b; } catch (e) { bytes = null; }
  if (!bytes) bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode('polaris-efb-m5-seal:' + raw)));
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  sealMem = { raw, key };
  return key;
}
/** plain sealed for the pilot u: "g1.<iv>.<ciphertext>"; the username and pilot id are the additional data, so a sealed key moved
   to another pilot's place does not open */
export async function m5Seal(env, u, plain, pid) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode('m5:' + String(u).toUpperCase() + ':' + pid) }, await sealKey(env), te.encode(plain));
  return 'g1.' + b64u(iv) + '.' + b64u(ct);
}
/** the plain text, or null when it does not open (another key, another pilot, changed) */
export async function m5Unseal(env, u, sealed, pid) {
  const p = String(sealed || '').split('.'); if (p.length !== 3 || p[0] !== 'g1') return null;
  const key = await sealKey(env);
  try { return td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(p[1]), additionalData: te.encode('m5:' + String(u).toUpperCase() + ':' + pid) }, key, unb64u(p[2]))); }
  catch (e) { return null; }
}
/* sessionOf has already read this sign-in and its sealed credential together. A miss is retryable. */
async function credOf(env, me) {
  const ck = m5Cred(me);
  if (!ck || !ck.v) throw new OneAocError(503, 'The OneAOC credential is not available yet');
  const key = await m5Unseal(env, me.u, ck.v, me.pid);
  if (!key) throw new OneAocError(401, 'Your MEDIUM5 sign-in has ended. Sign in again with a new EFB code.', 'UNREADABLE');
  return key;
}

/* ---- the code's exchange ---- */
/* Jan 2027: the observed exchange returns api_key at the top level. Other shapes are a fallback only. */
const KEY_NAMES = ['api_key', 'apiKey', 'key', 'token', 'access_token', 'accessToken', 'secret', 'value', 'unmasked_key'];
const EXP_NAMES = ['expires_at', 'expiresAt', 'expires', 'expiry', 'valid_until', 'expires_in'];
const fieldName = (n) => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(n) && !/^oaoc_/i.test(n) ? n : '[other]';
const notKeyName = (n) => /refresh|previous|prefix|hash|hint/i.test(n) || (n !== 'unmasked_key' && /mask/i.test(n)) || /(^|_)id$/i.test(n) || /[a-z]I[dD]$/.test(n);
export function exchangeKey(j, submitted, used) {
  const okKey = (v) => typeof v === 'string' && v !== submitted && v.length >= 16 && v.length <= 512 &&
    /^oaoc_[a-z]_[A-Za-z0-9_.=+/-]+$/.test(v) && !v.startsWith('oaoc_e_');
  const expOf = (o) => {
    for (const n of EXP_NAMES) {
      const v = o && o[n]; if (v == null || v === '') continue;
      if (n === 'expires_in') { const s = +v; if (Number.isFinite(s) && s > 0) return Date.now() + s * 1000; continue; }
      const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(String(v));
      if (Number.isFinite(t) && t > 0) return t;
    }
    return 0;
  };
  const found = (key, exp, name) => { if (used) used(fieldName(name)); return { key, exp }; };
  if (j && okKey(j.api_key)) return found(j.api_key, expOf(j), 'api_key');
  /* Only compare credential candidates. Prefer the longer complete value, then a familiar field on a tie. */
  let best;
  const queue = [[{ response: j }, 0]], uncertain = [];
  for (const [o, parentExp] of queue) {
    const exp = expOf(o) || parentExp;
    for (const [n, v] of Object.entries(o)) {
      if (notKeyName(n)) continue; // refresh.token and previous.api_key describe a different credential
      if (v && typeof v === 'object') { queue.push([v, exp]); continue; }
      if (!okKey(v)) continue;
      if (!KEY_NAMES.includes(n) && (v.length < 32 || /[.=+/]/.test(v))) { uncertain.push(v); continue; }
      if (!best || v.length > best.key.length ||
          (v.length === best.key.length && KEY_NAMES.includes(n) && !KEY_NAMES.includes(best.name))) {
        best = { key: v, exp, name: n };
      }
    }
  }
  /* An unfamiliar field can still show that the chosen value is only a prefix. */
  if (!best || uncertain.some((v) => v.length > best.key.length && v.startsWith(best.key))) return null;
  return found(best.key, best.exp, best.name);
}
/** the names (not the values) at the top of an answer, for the log when the key is not found in it */
const shapeOf = (j) => (j && typeof j === 'object' ? Object.keys(j).slice(0, 20).map((k) => fieldName(k) + ':' + (Array.isArray(j[k]) ? 'array' : j[k] === null ? 'null' : typeof j[k])).join(',') : typeof j);
/** an active pilot (auth/me status): kept in one place, to change once OneAOC's own words are known */
export const m5Active = (status) => /^(active|enabled|normal|ok|在职|在職|正常)$/i.test(String(status == null ? '' : status).trim());
/** the EFB username of a OneAOC pilot: M5- and the Dimensionet number (letters and digits only), else the start of
   their OneAOC id */
export function m5User(me) {
  const clean = (v) => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  const n = clean(me && me.dimensionet_number) || clean(me && me.id).slice(0, 12);
  return n ? 'M5-' + n : '';
}
const tries = new Map(); // client -> [times]: 10 codes in 10 minutes per client
function tooMany(ip) {
  const now = Date.now(), L = (tries.get(ip) || []).filter((t) => now - t < 600_000);
  L.push(now); tries.set(ip, L); if (tries.size > 2000) tries.delete(tries.keys().next().value);
  return L.length > 10;
}
/** POST /auth/m5/exchange {code}. deps: { json(body, status, headers), cors(req, env) } */
export async function m5Exchange(req, env, deps) {
  const h = { ...deps.cors(req, env), 'Cache-Control': 'no-store' };
  const out = (b, s) => deps.json({ ...b, source: 'oneaoc' }, s, h);
  let exchanged = false; // after a successful exchange, a retry needs a new one-time code
  try {
    if (!env || !env.STORE) return out({ error: 'Sign-in is not available on the EFB server', retry: true }, 503);
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return out({ error: 'Send JSON' }, 415);
    const raw = await req.text(); if (raw.length > 2000) return out({ error: 'Too large' }, 413);
    let b; try { b = JSON.parse(raw); } catch (e) { return out({ error: 'Bad body' }, 400); }
    const code = String((b && b.code) || '').trim();
    if (!m5CodeOk(code)) return out({ error: 'That isn’t an EFB one-time code. In OneAOC open API 密钥 › EFB 一次性授权码 and copy the whole code (it starts with oaoc_e_).' }, 400);
    /* the seal key first: a code is good once, so it is never spent when the key could not be kept */
    await sealKey(env);
    if (tooMany(req.headers.get('CF-Connecting-IP') || 'local')) return out({ error: 'Too many tries. Wait a few minutes and make a new code.' }, 429);
    let x;
    try { x = await oaFetch(env, '/auth/exchange', { method: 'POST', body: { code } }); }
    catch (e) {
      if (e instanceof OneAocError && e.status !== 503) return out({ error: 'That code didn’t work: it may have been used already or run out (a code lasts 5 minutes). Make a new one in OneAOC and paste it here.' }, 400);
      throw e;
    }
    exchanged = true;
    let field;
    const got = exchangeKey(x, code, (name) => { field = name; });
    if (!got) { console.warn('[m5 exchange] no key in the answer:', shapeOf(x)); return out({ error: 'MEDIUM5 answered in a way the EFB server does not understand yet. Please tell Polaris staff.' }, 502); }
    let me;
    try { me = await oaFetch(env, '/auth/me', { key: got.key }); }
    catch (e) {
      if (!(e instanceof OneAocError) || e.status === 503 || e.upstream < 400 || e.upstream >= 500) throw e;
      const reason = 'HTTP ' + e.upstream + (e.code ? ' ' + e.code : '');
      console.warn('[m5 exchange] auth/me refused credential field', field, reason);
      if (e.upstream === 401 || KEY_GONE.has(e.code) || e.code === 'UNAUTHORIZED' ||
          ([400, 422].includes(e.upstream) && (!e.code || e.code === 'VALIDATION_ERROR')))
        return out({ error: 'The key OneAOC issued could not be used. Make a new EFB code and tell Polaris staff.' }, 400);
      const help = e.upstream === 403 && e.code === 'API_SCOPE_REQUIRED' ? 'Tell Polaris staff.' : 'Contact MEDIUM5 or Polaris staff.';
      return out({ error: 'OneAOC refused sign-in (' + reason + '). ' + help }, e.status);
    }
    console.log('[m5 exchange] credential field', field);
    const u = m5User(me);
    if (!u || !me.id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(me.id))) return out({ error: 'OneAOC did not identify your pilot account. This EFB code has been used. Please contact Polaris staff.' }, 502);
    if (!m5Active(me.status)) return out({ error: 'Your MEDIUM5 pilot account is not active, so it cannot use the EFB. Contact MEDIUM5 staff if you think this is a mistake.' }, 403);
    const rank = me.rank && typeof me.rank === 'object' ? me.rank : {};
    const who = { u, pid: String(me.id), name: String(me.display_name || '').slice(0, 40), rank: String(rank.name || rank.code || ''), cid: String(me.vatsim_cid || '').replace(/\D/g, '').slice(0, 9), base: String(me.base_icao || '').toUpperCase().slice(0, 4) };
    who.ck = { v: await m5Seal(env, u, got.key, who.pid), t: Date.now(), exp: got.exp || 0 };
    const tok = await m5SignIn(env, who);
    return out({ token: tok.token }, 200);
  } catch (e) {
    if (exchanged && (e instanceof RecUnavailable || (e instanceof OneAocError && e.status === 503)))
      return out({ error: 'Sign-in is temporarily unavailable. Wait a minute, then make a new EFB code in OneAOC.' }, 503);
    if (e instanceof OneAocError) return out({ error: e.message, ...(e.status === 503 ? { retry: true } : {}) }, e.status === 401 ? 400 : e.status);
    console.warn('[m5 exchange] failed');
    return out({ error: 'MEDIUM5 sign-in is not available right now' }, 500);
  }
}

/* ---- what the EFB reads, as it reads it for vAMSYS ---- */
const str = (v) => (v == null ? '' : String(v));
const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const icao = (v) => (/^[A-Z0-9]{3,4}$/.test(str(v).toUpperCase()) ? str(v).toUpperCase() : '');
const iso = (v) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
/** an id of OneAOC's on its way to the EFB: "m5:" in front, so it can never be taken for a vAMSYS id (numbers) */
export const m5Id = (id) => 'm5:' + str(id);
/** the OneAOC id in an EFB id ("m5:<id>"), or '' for any other (a vAMSYS id) */
export const m5Of = (id) => { const m = /^m5:([A-Za-z0-9_-]{1,64})$/.exec(str(id)); return m ? m[1] : ''; };
/** a report's review, in the words the EFB shows (its colours: accepted green, rejected or returned red, else amber) */
export function m5Review(s) {
  const k = str(s).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!k) return '';
  if (/^(APPROVED|ACCEPTED|PASSED|OK)$/.test(k)) return 'Accepted';
  if (/^(REJECTED|DENIED|FAILED)$/.test(k)) return 'Rejected';
  if (/^(RETURNED|SENT_BACK|CHANGES_REQUESTED|NEEDS_CHANGES)$/.test(k)) return 'Returned';
  if (/EVIDENCE/.test(k)) return 'Awaiting evidence';
  if (/^(PENDING|IN_REVIEW|REVIEWING|SUBMITTED|QUEUED|PENDING_REVIEW)$/.test(k)) return 'Pending review';
  return k.charAt(0) + k.slice(1).toLowerCase().replace(/_/g, ' ');
}

const recentReports = (reports) => (reports || []).slice().sort((a, b) => (Date.parse(str(b.in_utc || b.on_utc || b.created_at)) || 0) - (Date.parse(str(a.in_utc || a.on_utc || a.created_at)) || 0));
/** /api/efb/pilot from auth/me, me/wallet, the reports (newest first) and the flights they were */
export function adaptPilot(me, wallet, reports, flights, u) {
  me = me || {}; const rank = me.rank && typeof me.rank === 'object' ? me.rank : {}, fl = new Map((flights || []).map((f) => [str(f.id), f]));
  const R = recentReports(reports);
  const lr = R.map((r) => num(r.landing_rate_fpm)).filter((v) => v != null), secs = R.reduce((s, r) => s + (num(r.airborne_seconds) || 0), 0);
  const w = wallet || {}, pts = num(w.points_num) ?? num(w.balance_points_num) ?? num(w.points);
  return {
    pilot: { id: str(me.id), username: u || m5User(me), name: str(me.display_name) || null, rank: str(rank.name) || null, rankAbbr: str(rank.code) || null, since: null, base: icao(me.base_icao) },
    stats: { pireps: R.length, accepted: R.filter((r) => m5Review(r.review_status) === 'Accepted').length,
      avgLandingRate: lr.length ? Math.round(lr.reduce((s, v) => s + v, 0) / lr.length) : null, avgLandingG: null,
      flightSeconds: secs || null, flightTime: secs ? Math.floor(secs / 3600) + ':' + String(Math.floor((secs % 3600) / 60)).padStart(2, '0') : null,
      points: pts, distanceNm: null, passengers: null, fuelUsed: R.reduce((s, r) => s + (num(r.fuel_used_kg) || 0), 0) || null },
    pireps: R.slice(0, 30).map((r) => m5Row(r, fl.get(str(r.flight_id)))),
    source: 'oneaoc',
  };
}
function m5Row(r, f) {
  f = f || {};
  return { id: m5Id(r.id), date: iso(r.in_utc || r.on_utc || r.created_at), flight: str(f.flight_number || f.callsign), callsign: str(f.callsign),
    from: icao(f.dep_icao), to: icao(f.actual_arr_icao) || icao(f.arr_icao), registration: str(f.registration), type: str(f.aircraft_type_icao),
    blockMinutes: num(r.block_minutes), flightMinutes: num(r.airborne_seconds) != null ? Math.round(num(r.airborne_seconds) / 60) : null,
    landingRate: num(r.landing_rate_fpm), landingG: null, fuelUsed: num(r.fuel_used_kg), distanceNm: null, points: null, score: num(r.score),
    status: m5Review(r.review_status), reviewStatus: str(r.review_status), network: null };
}
/* still to fly: OneAOC's flight statuses SCHEDULED, DISPATCHED, IN_FLIGHT (COMPLETED and CANCELLED are done) */
const M5_OPEN = ['SCHEDULED', 'DISPATCHED', 'IN_FLIGHT'];
/** /api/efb/bookings from the pilot's open flights and the current roster */
export function adaptBookings(flights, roster, pid) {
  const mine = (flights || []).filter((f) => f && (!pid || !f.pilot_id || str(f.pilot_id) === str(pid)) && M5_OPEN.includes(str(f.status).toUpperCase()));
  mine.sort((a, b) => (Date.parse(str(a.scheduled_dep_utc)) || 0) - (Date.parse(str(b.scheduled_dep_utc)) || 0));
  const ro = roster && roster.roster && typeof roster.roster === 'object' ? roster.roster : null;
  return {
    bookings: mine.map((f) => ({ id: m5Id(f.id), flight: str(f.flight_number), callsign: str(f.callsign), from: icao(f.dep_icao), to: icao(f.arr_icao), fromName: '', toName: '',
      registration: str(f.registration), type: str(f.aircraft_type_icao), departureTime: iso(f.scheduled_dep_utc), arrivalTime: iso(f.scheduled_arr_utc),
      altitude: null, costIndex: null, route: str(f.route_string) || null, passengers: null, cargo: null, network: null, validTo: null,
      simbriefOfpId: str(f.simbrief_ofp_id) || null, status: str(f.status).toUpperCase(), dispatch: str(f.dispatch_mode), src: 'oneaoc' })),
    roster: ro ? { id: m5Id(ro.id), mode: str(ro.mode), status: str(ro.status), expiresAt: iso(ro.expires_at),
      legs: (Array.isArray(ro.legs) ? ro.legs : []).slice().sort((a, b) => (num(a.sequence) || 0) - (num(b.sequence) || 0)).map((l) => ({ id: m5Id(l.id), seq: num(l.sequence), flight: str(l.flight_number),
        from: icao(l.dep_icao), to: icao(l.arr_icao), departureTime: iso(l.scheduled_dep_utc), arrivalTime: iso(l.scheduled_arr_utc), status: str(l.leg_status), completed: l.completed === true })) } : null,
    source: 'oneaoc',
  };
}
const down = (a, n) => { if (a.length <= n) return a; const out = [], step = (a.length - 1) / (n - 1); for (let i = 0; i < n; i++) out.push(a[Math.round(i * step)]); return out; };
/** /api/efb/pirep from a report, its track and its flight: the track as the EFB draws it ([lat, lon, ft, kt, ms]) */
export function adaptPirep(r, trk, f) {
  r = r || {}; f = f || {}; const row = m5Row(r, f);
  const pts = (trk && Array.isArray(trk.sampled) ? trk.sampled : []).map((p) => {
    const la = num(p && p.lat), lo = num(p && p.lon); if (la == null || lo == null || Math.abs(la) > 90 || Math.abs(lo) > 180) return null;
    return [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5, Math.round(num(p.alt_ft) ?? 0), Math.round(num(p.gs_kt) ?? 0) || null, Date.parse(str(p.utc)) || null];
  }).filter(Boolean);
  const apr = (trk && Array.isArray(trk.approach_segment) ? trk.approach_segment : []).map((p) => [num(p.nm_to_threshold), num(p.alt_ft), num(p.gs_kt)]).filter((p) => p[0] != null && p[1] != null);
  return {
    pirep: { ...row, route: str(f.route_string) || null, departedAt: iso(r.off_utc || r.out_utc), landedAt: iso(r.on_utc),
      out: iso(r.out_utc), off: iso(r.off_utc), on: iso(r.on_utc), in: iso(r.in_utc), anomalies: Array.isArray(r.anomalies) ? r.anomalies.length : 0 },
    track: pts.length > 1 ? { pts: down(pts, 1500), src: 'OneAOC' } : null,
    approach: apr.length > 1 ? down(apr, 300) : null,
    source: 'oneaoc',
  };
}
/** /api/efb/live from map/live: MEDIUM5 flights only. The signed-in pilot's own flight carries their username (so the
   EFB finds it as it does on vAMSYS); the others carry no pilot, no OneAOC or VATSIM id: only the callsign */
export function adaptLive(j, me) {
  const pid = str(me && me.pid);
  return { flights: listOf(j && j.flights ? j.flights : []).flatMap((f) => {
    const lat = num(f && f.lat), lon = num(f && f.lon); if (lat == null || lon == null) return [];
    const mine = !!pid && str(f.pilot_id) === pid;
    return [{ callsign: str(f.callsign || f.flight_number) || 'MEDIUM5', flight: str(f.flight_number), bookingId: mine ? m5Id(f.flight_id) : null, pilot: mine ? str(me.u) : '',
      network: null, type: '', registration: '', from: '', to: '', lat, lon, altitude: num(f.alt_ft) ?? 0, groundspeed: num(f.gs_kt) ?? 0,
      heading: num(f.hdg_true) ?? 0, phase: str(f.phase), distanceRemaining: null, src: 'oneaoc' }];
  }), source: 'oneaoc' };
}
/** /api/efb/fleet from aircraft and brands: one group per brand and type */
export function adaptFleet(aircraft, brands) {
  const B = new Map((brands || []).map((b) => [str(b.code), b])), g = new Map();
  for (const a of aircraft || []) {
    const t = str(a.aircraft_type_icao).toUpperCase() || 'OTHER', bc = str(a.brand_code), k = bc + ':' + t, b = B.get(bc) || {};
    if (!g.has(k)) g.set(k, { id: m5Id(k), code: t, name: ((str(b.name_en) || str(b.name) || bc) + ' ' + t).trim(), brand: bc, maxPax: null, aircraft: [] });
    g.get(k).aircraft.push({ id: m5Id(a.id), registration: str(a.registration), name: t, selcal: null, base: icao(a.base_icao), at: icao(a.current_icao), status: str(a.status) });
  }
  return { fleet: [...g.values()].sort((x, y) => x.name.localeCompare(y.name)), source: 'oneaoc' };
}
/** /api/efb/cal from OneAOC's events, as the company calendar's own entries (read only: no reminders, no crews).
   OneAOC documents an event only as "an object" and none has been seen yet, so the usual names are tried. */
export function adaptEvents(j) {
  const L = Array.isArray(j) ? j : listOf(j).length ? listOf(j) : (j && Array.isArray(j.events) ? j.events : []);
  const ms = (...v) => { for (const x of v) { if (x == null || x === '') continue; const t = typeof x === 'number' ? (x < 1e12 ? x * 1000 : x) : Date.parse(String(x)); if (Number.isFinite(t)) return t; } return 0; };
  const line = (s, n) => str(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const text = (s, n) => str(s).replace(/<[^>]*>/g, ' ').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, n);
  return L.flatMap((e) => {
    if (!e || typeof e !== 'object') return [];
    const title = line(e.title || e.name || e.title_en || e.name_en || e.title_zh || e.name_zh, 100), s = ms(e.start_utc, e.starts_at, e.start_at, e.start_time, e.start, e.begin_utc, e.date);
    if (!title || !s) return [];
    const end = ms(e.end_utc, e.ends_at, e.end_at, e.end_time, e.end);
    const apts = [e.dep_icao, e.arr_icao, e.airport_icao, e.icao].map(icao).filter(Boolean);
    return [{ id: m5Id(str(e.id ?? e.event_id ?? e.uuid ?? s)), title, type: 'event', s, e: end > s ? end : 0, allDay: e.all_day === true, rep: '', until: 0,
      loc: line(e.location || e.venue || apts.join(' → '), 80), body: text(e.description || e.summary || e.body || e.content, 4000), remind: 0, to: null, src: 'oneaoc' }];
  }).sort((a, b) => a.s - b.s).slice(0, 200);
}

/* ---- the routes (index.js calls these for a MEDIUM5 sign-in: me.src === 'm5') ---- */
/* Only share a successful result. Another pilot's 401 must never revoke the waiting pilot's key. */
const pending = new Map();
async function shared(name, me, load) {
  const hit = pending.get(name);
  if (hit) {
    try { return await hit.promise; }
    catch (e) {
      if (!e.keyGone || hit.owner === m5Cred(me).v) throw e;
      return shared(name, me, load);
    }
  }
  const promise = load();
  pending.set(name, { promise, owner: m5Cred(me).v });
  try { return await promise; } finally { pending.delete(name); }
}
const pilotKey = (me, k) => 'm5:' + k + ':' + String(me.u).toUpperCase() + ':' + me.pid;
/** the pilot's profile, stats and latest reports */
export async function m5Pilot(env, me) {
  const key = await credOf(env, me);
  return kept(pilotKey(me, 'pilot'), TTL.pilot, async () => {
    const page = {};
    const [who, wallet, reports, flights] = await Promise.all([oaFetch(env, '/auth/me', { key }), oaFetch(env, '/me/wallet', { key }).catch((e) => { if (e.keyGone) throw e; return null; }),
      oaAll(env, key, '/reports', {}, 5, page), oaAll(env, key, '/flights', {}, 3).catch((e) => { if (e.keyGone) throw e; return []; })]);
    const indexed = new Map(flights.map((f) => [str(f.id), f]));
    const missing = recentReports(reports).slice(0, 30).map((r) => str(r.flight_id)).filter((id) => {
      const f = indexed.get(id);
      return /^[A-Za-z0-9_-]{1,64}$/.test(id) && (!icao(f?.dep_icao) || !(icao(f?.actual_arr_icao) || icao(f?.arr_icao)));
    });
    await Promise.all([...new Set(missing)].slice(0, 10).map(async (id) => {
      const f = await flightOf(env, me, key, id);
      if (f) flights.push({ ...indexed.get(id), ...f });
    }));
    const result = adaptPilot(who, wallet, reports, flights, me.u);
    if (page.cut) result.stats.atLeast = true;
    return result;
  });
}
export async function m5Bookings(env, me) {
  const key = await credOf(env, me);
  return kept(pilotKey(me, 'bookings'), TTL.flights, async () => {
    const [flights, roster] = await Promise.all([oaAll(env, key, '/flights', { status: M5_OPEN }, 2), oaFetch(env, '/roster/current', { key }).catch((e) => { if (e.keyGone) throw e; return null; })]);
    return adaptBookings(flights, roster, me.pid);
  });
}
/* The report list and individual report share each pilot's flight lookups. */
async function flightOf(env, me, key, id) {
  try {
    return await kept(pilotKey(me, 'flight:' + id), TTL.lookup, async () => {
      const f = await oaFetch(env, '/flights/' + encodeURIComponent(id), { key }).catch((e) => {
        if (e.status === 404) return null;
        throw e;
      });
      return f && str(f.id) === id && (!f.pilot_id || str(f.pilot_id) === str(me.pid)) ? f : null;
    });
  } catch (e) { if (e.keyGone) throw e; return null; }
}
export async function m5Pirep(env, me, idRaw) {
  const id = m5Of(idRaw); if (!id) throw new OneAocError(404, 'That is not one of your MEDIUM5 reports');
  const key = await credOf(env, me);
  return kept(pilotKey(me, 'pirep:' + id), TTL.reports, async () => {
    const r = await oaFetch(env, '/reports/' + encodeURIComponent(id), { key });
    if (me.pid && r && r.pilot_id && str(r.pilot_id) !== str(me.pid)) throw new OneAocError(404, 'That is not one of your MEDIUM5 reports');
    const [trk, f] = await Promise.all([oaFetch(env, '/reports/' + encodeURIComponent(id) + '/track', { key }).catch((e) => { if (e.keyGone) throw e; return null; }),
      r && r.flight_id ? flightOf(env, me, key, str(r.flight_id)) : null]);
    return adaptPirep(r, trk, f);
  });
}
/* the live map: one copy for every MEDIUM5 pilot, asked for at most every 30 s (or OneAOC's min_poll_seconds) */
export async function m5Live(env, me) {
  const key = await credOf(env, me);
  const hit = mem.get('m5:live'), ttl = hit ? hit.v.until - hit.at : TTL.live;
  const j = await shared('live', me, () => kept('m5:live', ttl, () => edgeKept('map-live', async () => {
    const v = await oaFetch(env, '/map/live', { key });
    const poll = Math.min(300, Math.max(TTL.live / 1000, Math.ceil(num(v.min_poll_seconds) || 0)));
    return { flights: listOf(v.flights), at: str(v.server_time), poll, until: Date.now() + poll * 1000 };
  }), 120_000));
  return { ...adaptLive(j, me), ...(j.stale ? { stale: true, staleSince: j.staleSince } : {}) };
}
export async function m5Fleet(env, me) {
  const key = await credOf(env, me);
  return kept('m5:fleet', TTL.lookup, async () => {
    const [ac, br] = await Promise.all([oaAll(env, key, '/aircraft', {}, 5), oaFetch(env, '/brands', { key }).then(listOf).catch((e) => { if (e.keyGone) throw e; return []; })]);
    return adaptFleet(ac, br);
  });
}
/* Past events are optional. Do not keep asking for an unsupported scope on every calendar refresh. */
let pastRetryAt = 0;
export async function m5Cal(env, me) {
  const key = await credOf(env, me);
  const j = await shared('events', me, () => kept('m5:events', TTL.events, async () => {
    const events = (scope) => oaFetch(env, '/events', { key, params: { scope, limit: 200 } }).then(adaptEvents);
    const upcoming = await events('upcoming');
    const past = Date.now() < pastRetryAt ? [] : await events('past').catch((e) => {
      if (e.keyGone) throw e;
      if (e.upstream >= 400 || e.status === 503) pastRetryAt = Date.now() + 3600_000;
      return [];
    });
    const unique = new Map([...past, ...upcoming].map((item) => [item.id, item]));
    return { items: [...unique.values()].sort((a, b) => a.s - b.s) };
  }));
  return { items: j.items, vamsys: [], source: 'oneaoc', at: new Date().toISOString(), ...(j.stale ? { stale: true } : {}) };
}
/** index.js: one of the routes above for a MEDIUM5 sign-in, answered as JSON. The key no longer good: every sign-in
   of the pilot has ended (401, so the EFB signs out); OneAOC away with nothing kept: 503 { error, source } */
export async function m5Answer(env, me, fn, h, json) {
  try { return json({ ...(await fn()), updatedAt: new Date().toISOString() }, 200, h); }
  catch (e) {
    if (e instanceof RecUnavailable) throw e;
    if (e instanceof OneAocError) {
      if (e.status === 401) {
        if (e.keyGone || e.code === 'UNREADABLE') {
          try { await m5EndAll(env, me); } catch (x) { console.warn('[m5] sign-out failed'); }
        }
        return json({ error: e.message, source: 'oneaoc', signedOut: true }, 401, h);
      }
      return json({ error: e.status === 503 ? 'MEDIUM5 is temporarily unavailable. What was loaded before stays on the EFB.' : e.message, source: 'oneaoc', ...(e.status === 503 ? { retry: true } : {}) }, e.status, { ...h, ...(e.status === 503 ? { 'Retry-After': '30' } : {}) });
    }
    console.warn('[m5] request failed');
    return json({ error: 'MEDIUM5 is temporarily unavailable', source: 'oneaoc', retry: true }, 503, h);
  }
}

/* ---------- Polaris Mail ----------
   Notices from Polaris staff to the pilots' EFB Mail app. Staff write them on /admin, which Cloudflare Access protects
   (email one-time PIN); every admin request is checked again here against Access's signed token, so the admin stays
   shut if Access is missing or set up wrongly. A mail goes to all pilots, or to one pilot (to: { pilot, cid, cs, name },
   picked on the Live tab or typed in), or to a flight's crew (to: { crew: 1, cs, m: [{ pilot, cid, name }] }, see crewTo in
   crew.js). Pilots read mail signed in (Login with vAMSYS, auth.js): everyone gets the
   mails to all pilots; a mail to one pilot goes only to the session whose pilot ID or VATSIM CID matches. Attachment
   links carry a short signature that lasts 6 to 12 hours, because a link opened in a new tab cannot send the sign-in.

   KV (STORE):  mail:v1:index          -> [{ id, t, sendAt, from, subject, body, att:[{ name, type, size, k }], to, by, edited }]
                mail:v1:att:<id>:<k>   -> attachment bytes, under the attachment's own key k (Dec 2026: an attachment kept
                                          when the mail is edited keeps its key, so a change made at the same time never
                                          keeps or drops the wrong file). One saved before keys has no k: its key is
                                          the place it had then (keyOf), and the next edit writes that down as its k
                mail:v1:tmp:<id>       -> an attachment uploaded for a mail being written (an hour; metadata { name, type, size, by })
                mail:v1:tmpby:<email>  -> [{ id, size, at }] what that person uploaded and has not sent yet (an hour)
   The index is kept in the ops ledger (ledger.js, document "mail"; KV keeps the copy the pilots read), and so is the
   From names and AOC templates record (document "settings"). Each mail, and that record, has a version (ver: when it
   last changed); a save that says what it was made from (base) is refused (409, with the record as it is now) when
   someone else changed it since.
   Vars:        ACCESS_TEAM_DOMAIN (e.g. polaris.cloudflareaccess.com), ACCESS_AUD (the Access application's AUD tag),
                ADMIN_EMAILS (optional extra allow list, comma separated),
                ADMIN_OWNERS (optional secret, comma separated: the break-glass, always administrators once through
                Cloudflare Access whatever the roles say; set only in the dashboard, see isOwner) */
import { ADMIN_HTML } from './admin.js';
import { deskAdmin, deskRevoke } from './desk.js';
import { camAdmin, camRevoke } from './cam.js';
import { cabinAdmin } from './cabin.js';
import { LIVE_JS } from './live-bundle.js';
import { pmAdmin } from './pm.js';
import { crew, mailTo, mailPayload, crewTo, toMatch } from './crew.js';
import { docsAdmin } from './docs.js';
import { aocAdmin } from './aoc.js';
import { standsAdmin } from './stands.js';
import { aocTplAdmin } from './aoctpl.js';
import { dispatchAdmin } from './dispatch.js';
import { calAdmin } from './cal.js';
import { oooAdmin } from './ooo.js';
import { tasksAdmin } from './tasks.js';
import { photosAdmin } from './photos.js';
import { reelsAdmin } from './reel.js';
import { taskMailReady } from './taskmail.js';
import { kvJson, plainObj, queue } from './kvread.js';
import { docEdit, docRead, hasLedger, DOCS, kvRetire } from './ledger.js';

/* extra: more of the answer that goes with the error (a 409's current record) */
class MailError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; if (extra) this.extra = extra; } }
const MAIL_MAX = 300, BODY_MAX = 20000, ATT_MAX = 5 * 1024 * 1024, ATT_COUNT = 5;
/* attachments: uploaded one by one as they are (POST /admin/api/mail/att), kept an hour for the mail they go with;
   base64 in the mail's JSON only for a small one (a page from before Nov 2026): decoding it costs CPU byte by byte */
const TMP = 'mail:v1:tmp:', TMP_TTL = 3600, B64_MAX = 64 * 1024;
const ATT_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'text/plain'];
/* what one person may have uploaded and not sent yet, within the hour (attStage): two full mails' worth, not a way to
   fill KV */
const TMP_BY = 'mail:v1:tmpby:', TMP_N = 10, TMP_BYTES = 25 * 1024 * 1024;
/* the index, kept whole in one part of the ledger (2 MB at most, ledger.js): past MAIL_BYTES the oldest mails go, as
   past MAIL_MAX */
const MIDX = 'mail:v1:index', MAIL_BYTES = 1_500_000, MAIL_DOWN = 'Polaris Mail is temporarily unavailable; please try again';
/* an attachment's key in storage: its own (k), or for one saved before keys, the place it had then */
const keyOf = (a, i) => String((a && a.k) || i);
const attKey = (id, a, i) => 'mail:v1:att:' + id + ':' + keyOf(a, i);
const newKey = () => 'a' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
/* a 409: someone else changed it since the page read it; nothing was changed */
const STALE_MSG = (what, by) => (by ? String(by).split('@')[0] : 'Someone else') + ' changed ' + what + ' after you opened it, so yours was not saved.';
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

/* ---- Cloudflare Access: who is signed in on /admin ---- */
let certs = null; // { at, keys }
const b64urlBytes = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
async function accessKeys(team, fresh) {
  if (!fresh && certs && Date.now() - certs.at < 3600_000) return certs.keys;
  const r = await fetch('https://' + team + '/cdn-cgi/access/certs');
  if (!r.ok) throw new MailError(502, 'Could not read the Cloudflare Access keys');
  const j = await r.json(); certs = { at: Date.now(), keys: j.keys || [] }; return certs.keys;
}
/* who is signed in, and until when (P2, Nov 2026): { email, exp } (exp: the Access token's, in seconds). The admin's
   WebSockets keep exp with the socket and are closed once it has passed (desk.js, cam.js) */
export async function accessSession(req, env) {
  const team = String(env.ACCESS_TEAM_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''), aud = String(env.ACCESS_AUD || '').trim();
  if (!team || !aud) throw new MailError(503, 'The admin is not set up yet: ACCESS_TEAM_DOMAIN and ACCESS_AUD are missing in wrangler.toml');
  const cookie = (req.headers.get('Cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  const tok = req.headers.get('Cf-Access-Jwt-Assertion') || (cookie && cookie[1]);
  if (!tok) throw new MailError(401, 'Not signed in through Cloudflare Access');
  const parts = tok.split('.'); if (parts.length !== 3) throw new MailError(401, 'Bad sign-in token');
  let head, pay; try { head = b64urlJson(parts[0]); pay = b64urlJson(parts[1]); } catch (e) { throw new MailError(401, 'Bad sign-in token'); }
  if (head.alg !== 'RS256') throw new MailError(401, 'Bad sign-in token');
  let jwk = (await accessKeys(team)).find((k) => k.kid === head.kid);
  if (!jwk) jwk = (await accessKeys(team, true)).find((k) => k.kid === head.kid); // keys rotate
  if (!jwk) throw new MailError(401, 'Unknown sign-in key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new MailError(401, 'Sign-in token signature does not match');
  const auds = Array.isArray(pay.aud) ? pay.aud : [pay.aud];
  if (!auds.includes(aud)) throw new MailError(403, 'Sign-in token is for another application');
  if (pay.iss && pay.iss !== 'https://' + team) throw new MailError(403, 'Sign-in token is from another team');
  if (!pay.exp || pay.exp * 1000 < Date.now()) throw new MailError(401, 'Sign-in has expired; reload the page');
  const email = String(pay.email || '').toLowerCase();
  const extra = String(env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (extra.length && !extra.includes(email) && !isOwner(env, email)) throw new MailError(403, 'This email is not on the admin list');
  return { email: email || 'unknown', exp: +pay.exp || 0 };
}
export async function accessUser(req, env) { return (await accessSession(req, env)).email; }

/* ---- storage ---- */
let memIdx = null; // { at, list } short cache for the public list
/* no index yet is no mail; a storage error (or an index that is not a list) is an error (503), never an empty list:
   the next mail saved would write that empty list back over every mail kept (see kvread.js) */
/* What this isolate saved or deleted in the last two minutes is put right in what it reads (P2, Nov 2026, as aoc.js
   does), should KV still answer with the list from before its own write: a save a moment ago is never lost by the next
   one, and a mail deleted (or let go past MAIL_MAX) does not come back. Per KV binding: add id -> { at, m }, del id -> at */
const MINE_MS = 120_000, MINE = new WeakMap();
const mineOf = (kv) => { let x = MINE.get(kv); if (!x) MINE.set(kv, (x = { add: new Map(), del: new Map() })); return x; };
const mailV = (m) => (m && (m.edited || m.t)) || 0;
async function readIndex(kv) {
  const list = (await kvJson(kv, MIDX, { shape: 'array', msg: 'Polaris Mail is temporarily unavailable; please try again', Err: MailError })) || [], now = Date.now(), mine = mineOf(kv);
  for (const [id, x] of mine.add) if (now - x.at > MINE_MS) mine.add.delete(id);
  for (const [id, at] of mine.del) if (now - at > MINE_MS) mine.del.delete(id);
  if (!mine.add.size && !mine.del.size) return list;
  const out = [], ids = new Set();
  for (const m of list) {
    if (!m || mine.del.has(m.id)) continue;
    const x = mine.add.get(m.id); out.push(x && mailV(x.m) > mailV(m) ? x.m : m); ids.add(m.id);   /* the newer of the two (an edit) */
  }
  for (const [id, x] of mine.add) if (!ids.has(id) && !mine.del.has(id)) out.push(x.m);
  /* newest first, as the index is kept: a mail just sent is never past the pilots' first 100 (mailPublic) */
  return out.sort((a, b) => (b.sendAt || b.t) - (a.sendAt || a.t));
}
/* the index, newest first: MAIL_MAX mails at most, and MAIL_BYTES (the newest is always kept). -> { keep, gone }.
   Counted in UTF-8 bytes, as the ledger counts what it keeps: a notice in Chinese or Japanese is up to three bytes a
   character, so counting characters let the index pass the ledger's 1.9 MB while nothing was trimmed (every save 503) */
const newest = (a, b) => (b.sendAt || b.t) - (a.sendAt || a.t);
const ENC = new TextEncoder(), utf8 = (x) => ENC.encode(JSON.stringify(x)).length;
export function trimIndex(list) {
  list.sort(newest);
  let n = 2, i = 0;
  for (; i < list.length && i < MAIL_MAX; i++) { n += utf8(list[i]) + 1; if (i && n > MAIL_BYTES) break; }
  return { keep: list.slice(0, i), gone: list.slice(i) };
}
/* the index's document in the ops ledger (ledger.js DOCS): registered here, as only this module writes it */
/* (ledger.js lists it as "mail"; given here too only where it does not, so this module works on its own) */
if (!DOCS.mail) DOCS.mail = { [MIDX]: { id: (x) => x.id, sort: newest } };
/* A change to the index. fn(list) only works out the change (through the ledger it is made again on the newer list
   when another change beat it there, so it writes nothing) and returns { next: the whole new list, ... }, or no next
   for nothing to change; it may throw (404, 409). The list is trimmed (trimIndex) and kept: through the ops ledger,
   one change after another from every isolate (KV's copy is written after), or without one in KV, one change after
   another in this isolate (kvread.js queue), on the index read with what this isolate saved lately (readIndex), never
   on memIdx, the pilots' 20-second copy. The mails let go take their attachments with them.
   -> what fn returned, with keep (the index kept) and gone */
const mailChange = queue();
async function mailEdit(env, kv, fn) {
  const run = async (list) => { const r = await fn(list); if (!r || !r.next) return r; const t = trimIndex(r.next); return { ...r, ...t, put: { [MIDX]: t.keep } }; };
  const r = hasLedger(env)
    ? await docEdit(env, 'mail', (v) => { if (v[MIDX] != null && !Array.isArray(v[MIDX])) throw new MailError(503, MAIL_DOWN); return run(v[MIDX] || []); }, { Err: MailError, msg: MAIL_DOWN })
    : await mailChange(async () => { const x = await run(await readIndex(kv)); if (x && x.put) await kv.put(MIDX, JSON.stringify(x.keep)); return x; });
  if (r && r.put) {
    memIdx = null;
    const mine = mineOf(kv), now = Date.now();
    for (const m of r.gone) {
      if (!m || !m.id) continue;
      mine.add.delete(m.id); mine.del.set(m.id, now);
      await dropAtt(kv, r, (m.att || []).map((a, i) => attKey(m.id, a, i)));
    }
  }
  return r;
}
/* attachments the index no longer names: deleted now once KV's copy of the index has the change (r.kvSynced, ledger.js
   docEdit); while it has not, pilots reading it may still open them, so KV lets them go by itself in an hour (kvRetire) */
async function dropAtt(kv, r, keys) {
  if (!keys.length) return;
  if (r && r.kvSynced === false) { await kvRetire(kv, keys); return; }
  for (const k of keys) { try { await kv.delete(k); } catch (e) { /* best effort: KV error */ } }
}
/* the index as it is kept now, for staff: the ledger's (KV's copy can be a minute behind it), KV's without one */
async function adminIndex(env, kv) {
  if (!hasLedger(env)) return readIndex(kv);
  let v; try { v = (await docRead(env, 'mail')).v[MIDX]; } catch (e) { console.warn('[mail] from the ledger:', e && e.message); throw new MailError(503, MAIL_DOWN); }
  if (v != null && !Array.isArray(v)) throw new MailError(503, MAIL_DOWN);
  return (v || []).filter(Boolean).sort(newest);
}
const pub = (m) => ({ id: m.id, t: m.sendAt || m.t, from: m.from, subject: m.subject, body: m.body, att: (m.att || []).map((a, i) => ({ n: i, name: a.name, type: a.type, size: a.size })), to: m.to ? (m.to.crew ? { cs: m.to.cs || '', crew: 1 } : { cs: m.to.cs || '', pilot: m.to.pilot || '' }) : null, edited: m.edited || 0 });
/* a mail as staff see it: its version (ver, which a save sends back as base) and each attachment's key (keepAtt) */
const staffView = (m) => ({ ...pub(m), att: (m.att || []).map((a, i) => ({ n: i, key: keyOf(a, i), name: a.name, type: a.type, size: a.size })), to: m.to || null, sendAt: m.sendAt || m.t, created: m.t, by: m.by || '', ver: mailV(m) });
const LINK_MS = 6 * 3600_000;

/* GET /api/efb/mail: what the pilots' Mail app shows (sent, not scheduled for later) */
export async function mailPublic(req, env, h, sess, linkSig, csOk) {
  const kv = env && env.STORE; if (!kv) throw new MailError(503, 'Storage is not set up');
  if (!sess) throw new MailError(401, 'Sign in to read Polaris Mail');
  if (!memIdx || Date.now() - memIdx.at > 20000) memIdx = { at: Date.now(), list: await readIndex(kv) };
  /* ?cs=: the callsign this EFB flies, for mail to a flight's crew */
  let cs = String(new URL(req.url).searchParams.get('cs') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cs && !(csOk && (await csOk(sess, cs)))) cs = '';   // only a callsign that is this pilot's
  const now = Date.now(), list = memIdx.list.filter((m) => (m.sendAt || m.t) <= now && toMatch(m.to, m.sendAt || m.t, sess, cs, now)).slice(0, 100).map(pub);
  /* attachment links: good until the end of the next 6-hour block, so they stay the same between checks */
  const e = (Math.floor(now / LINK_MS) + 2) * LINK_MS;
  for (const m of list) for (const a of m.att) { a.e = e; a.k = await linkSig(env, m.id + ':' + a.n + ':' + e); }
  let hsh = 2166136261; const raw = JSON.stringify(list); for (let i = 0; i < raw.length; i++) { hsh ^= raw.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0; }
  const tag = '"m-' + hsh.toString(36) + '"';
  if ((req.headers.get('If-None-Match') || '') === tag) return new Response(null, { status: 304, headers: { ...h, ETag: tag, 'Cache-Control': 'no-cache' } });
  return new Response(JSON.stringify({ mails: list, at: new Date().toISOString() }), { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag } });
}
/* GET /api/efb/mail-att?id=&n=: one attachment of a sent mail */
export async function mailAttachment(url, env, h, linkSig) {
  const kv = env && env.STORE; if (!kv) throw new MailError(503, 'Storage is not set up');
  const id = String(url.searchParams.get('id') || ''), n = +url.searchParams.get('n') || 0, e = +url.searchParams.get('e') || 0, k = String(url.searchParams.get('k') || '');
  if (!(e > Date.now()) || !k || k !== await linkSig(env, id + ':' + n + ':' + e)) throw new MailError(401, 'This attachment link has expired. Open the message in the EFB again.');
  const m = (await readIndex(kv)).find((x) => x.id === id);
  if (!m || (m.sendAt || m.t) > Date.now() || !m.att || !m.att[n]) throw new MailError(404, 'No such attachment');
  const a = m.att[n], body = await kv.get(attKey(id, a, n), 'arrayBuffer');
  if (!body) throw new MailError(404, 'No such attachment');
  return new Response(body, { status: 200, headers: { ...h, 'Content-Type': a.type, 'Content-Disposition': 'inline; filename="' + a.name.replace(/[^\w.\- ]+/g, '_') + '"', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
}

/* ---- Settings: the From names and the AOC templates the admin's composers offer ----
   KV (STORE): admin:v1:settings -> { froms: [name], tpl: [{ title, body }], at, by }. A template's {CS}, {DEP} and {ARR}
   are filled in from the flight, and ___ marks what staff must still write. */
const SETTINGS = 'admin:v1:settings';
export const SET_DEF = {
  froms: ['Crew Management', 'Flight Operations', 'Training', 'Polaris News', 'Fleet'],
  tpl: [
    { title: 'CREW MESSAGE', body: '' },
    { title: 'GATE CHANGE', body: '{CS} {DEP}-{ARR}\nNEW GATE ___\nIF ATC ASSIGNS ANOTHER GATE, FOLLOW ATC' },
    { title: 'WX ADVISORY', body: '{CS} {DEP}-{ARR}\nWX AT {ARR}: ___\nPLAN EXTRA FUEL AS REQUIRED' },
    { title: 'SLOT', body: '{CS} {DEP}-{ARR}\nNEW CTOT ___Z\nADVISE IF UNABLE' },
    { title: 'DELAY', body: '{CS} {DEP}-{ARR}\nEXPECT DELAY ___ MIN\nNEW ETD ___Z' },
    { title: 'DIVERSION', body: '{CS}\nOPS CONFIRMS DIVERSION TO ___\nADVISE ETA AND FUEL ON ARRIVAL' },
    { title: 'MAINTENANCE', body: '{CS}\nMX: ___\nCONTACT MAINTENANCE CONTROL BEFORE DEPARTURE' },
    { title: 'OPS NOTICE', body: '' },
  ],
};
/* the record as kept (null: never saved): the ledger's (document "settings"), KV's without one. A read that fails is
   an error (503), never the defaults: a save is never made on them, nor a From name refused by them */
if (!DOCS.settings) DOCS.settings = { [SETTINGS]: {} };
const SET_DOWN = 'The From names and templates are temporarily unavailable; please try again';
async function savedSettings(env) {
  if (!hasLedger(env)) return kvJson(env.STORE, SETTINGS, { shape: 'object', msg: SET_DOWN, Err: MailError });
  let v; try { v = (await docRead(env, 'settings')).v[SETTINGS]; } catch (e) { console.warn('[settings] from the ledger:', e && e.message); throw new MailError(503, SET_DOWN); }
  if (v != null && !plainObj(v)) throw new MailError(503, SET_DOWN);
  return v || null;
}
/* the record's version: when it was last saved (0: never) */
const setVer = (v) => (v && +v.at) || 0;
const setView = (v) => ({ ...SET_DEF, ...(plainObj(v) ? v : {}), ver: setVer(v) });
async function readSettings(env) { return setView(await savedSettings(env)); }
/* The From names are binding once staff have saved a list (Messages › From names and templates): a notice goes out
   only from a name on it, or, edited, from the name it already had. Until a list is saved (or with one saved without
   names, which the editor does not allow) any name goes, as the composer's names are then only suggestions. */
function fromAllowed(saved, from, old) {
  const list = saved && Array.isArray(saved.froms) ? saved.froms.map((x) => String(x).replace(/\s+/g, ' ').trim()) : [];
  const f = String(from).replace(/\s+/g, ' ').trim();
  return !list.length || list.includes(f) || (!!old && String(old.from).replace(/\s+/g, ' ').trim() === f);
}
function cleanSettings(b) {
  const one = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const froms = [...new Set((Array.isArray(b.froms) ? b.froms : []).map((x) => one(x, 60)).filter(Boolean))].slice(0, 20);
  if (!froms.length) throw new MailError(400, 'Keep at least one From name');
  const tpl = (Array.isArray(b.tpl) ? b.tpl : []).map((t) => ({ title: one(t && t.title, 40).toUpperCase(), body: String((t && t.body) || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000).toUpperCase() })).filter((t) => t.title).slice(0, 30);
  return { froms, tpl };
}

/* ---- roles (Nov 2026) ----
   Who may open /admin at all is Cloudflare Access (and ADMIN_EMAILS). Inside, each email has a role. Administrator
   is built in: everything, the roles themselves and staff diagnostics. Other roles are made and edited by
   administrators under Settings > Roles: which pages they see, and what they may change. Kept in KV
   (admin:v1:roles): { people: { email: { role } }, roles: { id: { name, pages, can } } }. Until the first person is
   added roles are off and everyone signed in is an administrator, as before; turning them on adds the person doing
   it as an administrator, and the last administrator cannot be removed or changed. With roles on, an email without
   one is turned away. Every request is checked here: reading by the pages a role sees (READS: what each page shows;
   Home shows the parts of those pages, so it has none of its own), changing things by what it may change.
   The owners (ADMIN_OWNERS, see isOwner) are administrators whatever the roles record says: the way back in. */
const ROLES = 'admin:v1:roles';
export const ROLE_PAGES = ['fw', 'bc', 'gates', 'reports', 'navdata', 'pilots', 'cal', 'photos', 'comms', 'docs', 'settings'];
export const ROLE_ACTS = ['msg', 'gates', 'delay', 'cal', 'docs', 'docsdel', 'pilots', 'photos', 'navdata', 'settings', 'tasks', 'live'];
const ACT_NAME = { msg: 'send messages', gates: 'change gates', delay: 'give delay reasons', cal: 'edit the calendar', docs: 'upload or edit documents', docsdel: 'delete documents', pilots: 'sign pilots out', photos: 'take photos down', navdata: 'run Nav Data checks or uploads', settings: 'change automatic messages or the message templates', tasks: 'publish tasks', live: 'direct the live broadcast' };
/* the role there was before roles could be edited, kept until an administrator changes or deletes it */
const DEFAULT_ROLES = { ops: { name: 'Operations', pages: ROLE_PAGES.filter((p) => p !== 'settings'), can: ['msg', 'gates', 'delay', 'cal'] } };
let ROLES_MEM = { at: 0, v: null };
const ROLES_DOWN = 'Roles are temporarily unavailable; please try again';
/* Fails closed. Only a key that is not there means roles are off (everyone signed in is an administrator); a KV error
   or a stored value that is not a roles record throws MailError 503, and is never kept in ROLES_MEM, so a storage
   hiccup can never make everyone an administrator, nor let a change write roles back from an empty read.
   fresh: not the 10-second copy (a WebSocket opening, the roles page).
   With the ops ledger (ledger.js, Dec 2026) the roles are kept and changed in its "doc:roles" object, and read from
   there, so a change (a person removed, a role given fewer pages) holds in every isolate within the 10-second copy,
   not once KV's copy has reached every location (a minute or more). A ledger that does not answer is 503 too, never
   KV's copy instead: that copy can be behind (for 90 s after the ledger's first use, or longer while copies fail),
   and a removed person must not get back in through it. The owners (ADMIN_OWNERS, below) need no roles record, so
   /admin stays open to them meanwhile. */
async function readRoles(env, fresh = false) {
  if (!fresh && ROLES_MEM.v && Date.now() - ROLES_MEM.at < 10000) return ROLES_MEM.v;
  let raw;
  if (hasLedger(env)) {
    try { raw = (await docRead(env, 'roles')).v[ROLES]; } catch (e) { console.warn('[roles] from the ledger:', e && e.message); throw new MailError(503, ROLES_DOWN); }
    if (raw === undefined) throw new MailError(503, ROLES_DOWN);
  } else raw = await kvJson(env && env.STORE, ROLES, { shape: 'object', msg: ROLES_DOWN, Err: MailError });
  const v = rolesOf(raw); ROLES_MEM = { at: Date.now(), v }; return v;
}
/* The owners (Dec 2026): the break-glass for administrators. ADMIN_OWNERS, an optional Worker secret or variable
   (comma-separated emails, set in Cloudflare › Workers › polaris-efb-api › Settings › Variables and Secrets, never in
   this repo). Anyone listed there who passes Cloudflare Access is always an administrator, whatever the roles say or
   whether they can be read at all: the roles are kept in the ops ledger, where editing KV in the dashboard no longer
   changes them, so this is how an administrator gets back in when the last one cannot. On the roles page an owner is
   shown as one and cannot be removed or given another role (only taken out of ADMIN_OWNERS). Empty or not set:
   no one, and nothing changes. It never opens /admin to anyone Access (and ADMIN_EMAILS, which owners pass) does
   not let in. */
const ownersOf = (env) => new Set(String((env && env.ADMIN_OWNERS) || '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/.test(x)));
export const isOwner = (env, email) => !!email && ownersOf(env).has(String(email).toLowerCase());
/* the roles from what is kept: null (nothing kept) is roles off; anything but a roles record throws 503 */
function rolesOf(raw) {
  let v;
  if (raw === null) v = { people: {}, roles: JSON.parse(JSON.stringify(DEFAULT_ROLES)) };
  else {
    /* every roles record written here has its people (an empty list while roles are off); without them it is not one */
    if (!plainObj(raw) || !plainObj(raw.people) || (raw.roles != null && !plainObj(raw.roles))) { console.warn('[roles] the stored roles are not a roles record'); throw new MailError(503, ROLES_DOWN); }
    v = { ...raw, roles: raw.roles || JSON.parse(JSON.stringify(DEFAULT_ROLES)) };
  }
  return v;
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const roleOf = (R, email) => { if (!Object.keys(R.people).length) return 'admin'; const p = own(R.people, email) ? R.people[email] : null; if (!p) return null; return p.role === 'admin' || own(R.roles, p.role) ? p.role : null; };
const roleName = (R, id) => id === 'admin' ? 'Administrator' : (own(R.roles, id) && R.roles[id].name) || id;
/* what each change is made from (P2, Nov 2026): a role may make it only while it also sees one of these pages (as the
   admin page's role editor ties them, RL_ACTS in admin.js), so "send messages" without Messages or Flight Watch, say,
   lets nothing through. "settings" ("change automatic messages") is two things, each tied to its own page (Dec 2026):
   the automatic messages themselves (their wording, /admin/api/aoctpl; the dispatch release's policy,
   /admin/api/dispatch; and their on/off switches and timing in the gate plan) want the Automatic messages page, and
   the From names and AOC templates (/admin/api/settings, edited in Messages) want Messages (roleNeeds: 'auto' and
   'settings'). So "settings" with Messages alone changes the From names and templates only, and with Gates alone
   nothing (it once let a role that sees only Gates or Messages reword the automatic messages and switch them).
   Broadcast's own desk (/admin/api/desk, its channel on /admin/api/cam, and its window seats on /admin/api/cabin)
   wants Broadcast itself.
   Publishing tasks is from Tasks, which every role sees. Administrators (and the owners) see every page, so may do
   everything. */
export const ACT_PAGES = { live: ['bc', 'fw'], msg: ['comms', 'fw'], gates: ['gates', 'fw'], delay: ['fw', 'reports'], docs: ['docs'], docsdel: ['docs'], cal: ['cal'], navdata: ['navdata'], pilots: ['pilots'], photos: ['photos'], settings: ['settings', 'comms'] };
/* the page each half of "settings" is made from (above) */
const SETTINGS_PAGE = { auto: 'settings', settings: 'comms' };
const actOk = (a, pages) => !ACT_PAGES[a] || ACT_PAGES[a].some((p) => pages.includes(p));
function permsOf(R, id) {
  if (id === 'admin') return { pages: ['home', 'tasks', ...ROLE_PAGES], can: [...ROLE_ACTS, 'roles', 'diag'] };
  const r = own(R.roles, id) ? R.roles[id] : {}, pages = ROLE_PAGES.filter((p) => (r.pages || []).includes(p));
  return { pages: ['home', 'tasks', ...pages], can: ROLE_ACTS.filter((a) => (r.can || []).includes(a) && actOk(a, pages)) };
}
/* who may update Nav Data (the AIRAC reminders, airacmail.js): Administrators and the roles allowed 'navdata'; while
   roles are off (everyone signed in is an administrator), the ADMIN_EMAILS list, as no one else is known by name */
export async function navRecipients(env) {
  const kv = env && env.STORE; if (!kv) return { list: [] };
  const R = await readRoles(env), people = Object.keys(R.people);
  if (!people.length) return { rolesOff: true, list: [...new Set(String((env && env.ADMIN_EMAILS) || '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)))] };
  return { list: people.filter((e) => { const id = roleOf(R, e); return !!id && permsOf(R, id).can.includes('navdata'); }) };
}
/* navRecipients, staffOfPilot and taskStaff only read the roles, and throw (503) when they cannot be read, rather than
   answer "no staff": the AIRAC reminder and the task emails then wait for the next cron (nothing is marked sent), and
   the EFB's Calendar keeps the tasks it showed (cal.js) */
/* the staff member a pilot ID is linked to (Settings › People), for the EFB's Calendar: { email, role, roleName,
   names: { role id: name } }, or null */
export async function staffOfPilot(env, pilot) {
  const kv = env && env.STORE, P = String(pilot || '').toUpperCase(); if (!kv || !P) return null;
  const R = await readRoles(env);
  for (const [email, p] of Object.entries(R.people)) {
    if (!p || p.pilot !== P || !(p.role === 'admin' || own(R.roles, p.role))) continue;
    const names = { admin: 'Administrator', ...Object.fromEntries(Object.entries(R.roles).map(([id, r]) => [id, (r && r.name) || id])) };
    return { email, role: p.role, roleName: names[p.role] || p.role, names };
  }
  return null;
}
/* the staff in each department (a role), and the departments' names, for the task emails (taskmail.js) */
export async function taskStaff(env) {
  const kv = env && env.STORE; if (!kv) return { ppl: {}, names: {} };
  const R = await readRoles(env), ppl = {};
  for (const [e, p] of Object.entries(R.people)) if (p && (p.role === 'admin' || own(R.roles, p.role))) ppl[e] = p.role;
  return { ppl, names: { admin: 'Administrator', ...Object.fromEntries(Object.entries(R.roles).map(([id, r]) => [id, (r && r.name) || id])) } };
}
const PAGE_NAME = { fw: 'Flight Watch', bc: 'Broadcast', gates: 'Gates', reports: 'Reports', navdata: 'Nav Data', pilots: 'Pilots', cal: 'Calendar', photos: 'Photos', comms: 'Messages', docs: 'Documents', settings: 'Automatic messages' };
/* who may read what: the pages it is shown on, any one of them (none listed: every role). The Messages composer
   (also opened from Flight Watch) needs the From names and templates; the pilot list picks recipients (Messages,
   Calendar) and shows who confirmed a document; a pilot's profile shows their flight and recent flights.
   A read not listed here is for administrators only. */
const READS = [
  [/^\/admin\/api\/me$/, []],
  [/^\/admin\/api\/tasks$/, []],
  [/^\/admin\/api\/live$/, ['fw', 'pilots']],
  [/^\/admin\/api\/ooo(\/|$)/, ['fw', 'reports', 'pilots']],
  [/^\/admin\/api\/stands\/try$/, ['gates', 'fw']],
  [/^\/admin\/api\/stands(\/|$)/, ['gates', 'settings', 'fw']],
  [/^\/admin\/api\/aoctpl(\/|$)/, ['gates', 'settings']],
  [/^\/admin\/api\/dispatch$/, ['settings', 'fw']],
  [/^\/admin\/api\/aoc$/, ['comms', 'fw']],
  [/^\/admin\/api\/(mail|inbox)(\/|$)/, ['comms']],
  [/^\/admin\/api\/settings$/, ['settings', 'comms', 'fw']],
  [/^\/admin\/api\/pilots$/, ['pilots', 'comms', 'docs', 'cal']],
  [/^\/admin\/api\/checkins$/, ['pilots']],
  [/^\/admin\/api\/docs(\/|$)/, ['docs']],
  [/^\/admin\/api\/cal(\/|$)/, ['cal']],
  [/^\/admin\/api\/photos$/, ['photos']],
  [/^\/admin\/api\/watch$/, ['fw']],
  [/^\/admin\/api\/navdata(\/|$)/, ['navdata']],
  [/^\/admin\/api\/desk(\/|$)/, ['bc']],
  /* Polaris Cam: Broadcast's own channel is for Broadcast (checked again in cam.js), the pilots' for Flight Watch too */
  [/^\/admin\/api\/cam(\/|$)/, ['bc', 'fw']],
  /* Cabin Window Seats (cabin.js): Broadcast's own */
  [/^\/admin\/api\/cabin$/, ['bc']],
  /* Black Box Theater's replays (reel.js): seen from Flight Watch and Reports (deleting one: administrators, roleNeeds) */
  [/^\/admin\/api\/reels(\/|$)/, ['fw', 'reports']],
];
const readPages = (path) => { for (const [re, p] of READS) if (re.test(path)) return p; return null; };
/* the classes the admin page hides what a role does not see or may not change by (Settings › Roles) */
const permClass = (perm) => [...ROLE_PAGES.filter((p) => !perm.pages.includes(p)).map((p) => 'no-p-' + p), ...[...ROLE_ACTS, 'roles'].filter((a) => !perm.can.includes(a)).map((a) => 'no-a-' + a)].join(' ');
/* what a request needs: 'read' (READS), 'admin' (the roles, staff diagnostics), or one of ROLE_ACTS;
   the gate plan is saved for gates and for the automatic-message switches (Settings): 'stands' */
function roleNeeds(method, path) {
  if (/^\/admin\/api\/(roles|pirep-probe|bookings-probe|ops-probe|eaip-probe|chart-pdf|chart-fixes|chart-list)(\/|$)/.test(path)) return 'admin';
  /* a replay (reel.js) is deleted by administrators only */
  if (/^\/admin\/api\/reels(\/|$)/.test(path) && method !== 'GET' && method !== 'HEAD') return 'admin';
  if (method === 'GET' || method === 'HEAD' || path === '/admin/api/aoctpl/preview' || path === '/admin/api/aoctpl/convert' || path === '/admin/api/stands/try') return 'read';
  if (path === '/admin/api/desk') return 'live';
  if (path === '/admin/api/cam') return 'live';
  if (path === '/admin/api/cabin') return 'live';
  if (/^\/admin\/api\/(mail|aoc|inbox)(\/|$)/.test(path)) return 'msg';
  if (path === '/admin/api/stands') return 'stands';
  if (/^\/admin\/api\/stands\//.test(path)) return 'gates';
  if (path === '/admin/api/ooo/reason') return 'delay';
  if (/^\/admin\/api\/cal(\/|$)/.test(path)) return 'cal';
  if (/^\/admin\/api\/docs(\/|$)/.test(path)) return method === 'DELETE' ? 'docsdel' : 'docs';
  if (path === '/admin/api/pilots/signout') return 'pilots';
  if (/^\/admin\/api\/photos(\/|$)/.test(path)) return 'photos';
  if (/^\/admin\/api\/navdata(\/|$)/.test(path)) return 'navdata';
  if (path === '/admin/api/aoctpl' || path === '/admin/api/dispatch') return 'auto';
  if (path === '/admin/api/settings') return 'settings';
  if (path === '/admin/api/tasks') return 'task';   /* checked in tasks.js: publishers, and a department's own people */
  return 'admin';
}
/* when each person last opened the admin (Settings › People): kept in KV admin:v1:seen { email: ms }, written at
   most every half hour a person */
const SEEN = 'admin:v1:seen';
let SEEN_MEM = { at: 0, v: null };
/* a storage error throws (and is not kept): markSeen then writes nothing, rather than one person over everyone's times */
async function readSeen(kv) {
  if (SEEN_MEM.v && Date.now() - SEEN_MEM.at < 60_000) return SEEN_MEM.v;
  const v = await kv.get(SEEN, 'json');
  SEEN_MEM = { at: Date.now(), v: plainObj(v) ? v : {} }; return SEEN_MEM.v;
}
async function markSeen(kv, who) {
  if (!kv || !who || who === 'unknown') return;
  try {
    const v = await readSeen(kv), now = Date.now(); if (now - (v[who] || 0) < 30 * 60_000) return;
    v[who] = now; for (const [e, t] of Object.entries(v)) if (now - t > 400 * 86400_000) delete v[e];
    await kv.put(SEEN, JSON.stringify(v));
  } catch (e) { /* only a convenience */ }
}
const lineR = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
/* one change to the roles R (POST /admin/api/roles, body b) by who, an administrator under R: the new roles record, or
   the error to answer (MailError). An owner (ADMIN_OWNERS) is an administrator here too, cannot be removed or given
   another role (only a pilot ID), and counts as the administrator kept */
const OWNER_SET = 'Owners are set in Cloudflare › Workers › polaris-efb-api › Settings › Variables and Secrets';
function rolesChange(R, b, who, env) {
  if (!isOwner(env, who) && roleOf(R, who) !== 'admin') throw new MailError(403, 'Only an administrator can see or change roles');
  const now = Date.now(), P = { ...R.people }, RS = JSON.parse(JSON.stringify(R.roles));
  if (b.op === 'role') {
    /* a new role, or an existing one renamed or given other pages and permissions */
    const name = lineR(b.name, 40); if (!name) throw new MailError(400, 'Give the role a name');
    const id = b.id ? String(b.id) : '';
    if (id && (id === 'admin' || !own(RS, id))) throw new MailError(id === 'admin' ? 403 : 404, id === 'admin' ? 'Administrator is built in and cannot be changed' : 'That role no longer exists');
    if (name.toLowerCase() === 'administrator' || Object.entries(RS).some(([k, r]) => k !== id && String(r.name).toLowerCase() === name.toLowerCase())) throw new MailError(409, 'There is already a role called ' + name);
    if (!id && Object.keys(RS).length >= 20) throw new MailError(409, 'Twenty roles at most');
    const pages = ROLE_PAGES.filter((x) => (Array.isArray(b.pages) ? b.pages : []).includes(x)), can = ROLE_ACTS.filter((x) => (Array.isArray(b.can) ? b.can : []).includes(x));
    let rid = id;
    if (!rid) { const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'role'; for (let i = 0; !rid || rid === 'admin' || own(RS, rid); i++) rid = base + '-' + (now + i).toString(36).slice(-4); }
    RS[rid] = { name, pages, can, by: who, at: now };
  } else if (b.op === 'delrole') {
    const id = String(b.id || '');
    if (id === 'admin') throw new MailError(403, 'Administrator is built in and cannot be deleted');
    if (!own(RS, id)) throw new MailError(404, 'That role no longer exists');
    const n = Object.values(P).filter((p) => p.role === id).length;
    if (n) throw new MailError(409, n + (n === 1 ? ' person has' : ' people have') + ' this role. Give ' + (n === 1 ? 'them' : 'each of them') + ' another role first');
    delete RS[id];
  } else {
    /* a person: given a role, given another, or their role taken away */
    const email = String(b.email || '').trim().toLowerCase(), role = b.role == null || b.role === '' ? null : String(b.role);
    if (!/^[^@\s<>"]{1,64}@[^@\s<>"]{1,100}\.[a-z]{2,24}$/.test(email)) throw new MailError(400, 'That is not an email address');
    if (isOwner(env, email) && role !== 'admin') throw new MailError(409, email + ' is an owner (ADMIN_OWNERS), always an administrator: not changed here. ' + OWNER_SET + '.');
    if (role && role !== 'admin' && !own(RS, role)) throw new MailError(404, 'That role no longer exists');
    if (!role && !own(P, email)) throw new MailError(404, email + ' has no role');
    /* their pilot ID (PAW0006): the EFB signed in as that pilot shows their tasks in its Calendar. Kept when only the
       role changes; '' takes it away */
    let pilot = (P[email] && P[email].pilot) || '';
    if (b.pilot !== undefined) {
      pilot = String(b.pilot || '').toUpperCase().replace(/\s+/g, '');
      if (pilot && !/^[A-Z]{2,4}[0-9]{1,6}$/.test(pilot)) throw new MailError(400, 'A pilot ID looks like PAW0006');
      const other = pilot && Object.entries(P).find(([e, p]) => e !== email && p && p.pilot === pilot);
      if (other) throw new MailError(409, pilot + ' is already linked to ' + other[0]);
    }
    if (!Object.keys(P).length && who && who !== 'unknown') P[who] = { role: 'admin', by: who, at: now };
    if (role) P[email] = { role, by: who, at: now, ...(pilot ? { pilot } : {}) }; else delete P[email];
    if (!Object.values(P).some((p) => p.role === 'admin') && !ownersOf(env).size) throw new MailError(409, 'Keep at least one administrator');
  }
  return { people: P, roles: RS, at: now, by: who };
}
async function rolesApi(req, kv, who, env) {
  /* the roles as they are now (the ledger; KV without one), never the 10-second copy; a read that fails is 503, for
     owners too: the roles are changed only on what can be read */
  let R = await readRoles(env, true);
  /* the request was let in by the roles as read a moment ago (mailAdmin); it must still be an administrator's */
  if (!isOwner(env, who) && roleOf(R, who) !== 'admin') throw new MailError(403, 'Only an administrator can see or change roles');
  const seen = await readSeen(kv).catch(() => ({}));
  /* the people as the roles have them, and the owners (ADMIN_OWNERS) as administrators marked owner, listed or not */
  const people = () => {
    const owners = ownersOf(env), m = new Map();
    for (const [email, p] of Object.entries(R.people)) if (p.role === 'admin' || own(R.roles, p.role) || owners.has(email)) m.set(email, { email, role: owners.has(email) ? 'admin' : p.role, pilot: p.pilot || '', by: p.by || '', at: p.at || 0, seen: seen[email] || 0, ...(owners.has(email) ? { owner: true, note: OWNER_SET } : {}) });
    for (const email of owners) if (!m.has(email)) m.set(email, { email, role: 'admin', pilot: '', by: '', at: 0, seen: seen[email] || 0, owner: true, note: OWNER_SET });
    return [...m.values()];
  };
  const list = () => {
    const ppl = people(), n = {}; for (const p of ppl) n[p.role] = (n[p.role] || 0) + 1;
    return { on: Object.keys(R.people).length > 0, me: who, mail: { ready: taskMailReady(env), from: String((env && env.MAIL_FROM) || '') },
      people: ppl
        .sort((a, b) => (a.role === b.role ? a.email.localeCompare(b.email) : a.role === 'admin' ? -1 : b.role === 'admin' ? 1 : roleName(R, a.role).localeCompare(roleName(R, b.role)))),
      roles: [{ id: 'admin', name: 'Administrator', builtin: true, ...permsOf(R, 'admin'), n: n.admin || 0 },
        ...Object.entries(R.roles).map(([id, r]) => ({ id, name: r.name, builtin: false, ...permsOf(R, id), n: n[id] || 0, by: r.by || '', at: r.at || 0 })).sort((a, b) => a.name.localeCompare(b.name))] };
  };
  if (req.method === 'GET') return jsonRes(list());
  if (req.method !== 'POST') throw new MailError(405, 'Method not allowed');
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new MailError(415, 'Send JSON');
  let b; try { b = await req.json(); } catch (e) { throw new MailError(400, 'Bad body'); }
  /* the change, made on the roles as they are kept (rolesChange): through the ops ledger (ledger.js docEdit, Dec 2026)
     one after another from every isolate, and made again, checks and all, on the newer roles when another change beat
     it there, so a role change or a removed person never comes back with a save made on what it read before. A read
     that fails refuses the change (503): never made on nothing */
  const out = await docEdit(env, 'roles', (d) => { const R = rolesOf(d[ROLES]), v = rolesChange(R, b, who, env); return { R, v, put: { [ROLES]: v } }; }, { Err: MailError, msg: ROLES_DOWN });
  R = out.R; const { v } = out, P = v.people, RS = v.roles; ROLES_MEM = { at: Date.now(), v };
  /* whose access changed: their Broadcast and camera WebSockets close now (they connect again, as their role has it
     now), not when they next reload. A role given other pages or permissions: its people; a person given another role
     or none: them; roles turned on: everyone not listed. Best effort: the change is saved whatever happens here */
  let emails = [], keep = null;
  const acc = (r) => JSON.stringify([[...((r && r.pages) || [])].sort(), [...((r && r.can) || [])].sort()]);
  if (b.op === 'role' && b.id && acc(R.roles[String(b.id)]) !== acc(RS[String(b.id)])) emails = Object.entries(P).filter(([, p]) => p && p.role === String(b.id)).map(([e]) => e);
  else if (b.op !== 'role' && b.op !== 'delrole') {
    const email = String(b.email || '').trim().toLowerCase(), was = own(R.people, email) ? R.people[email] : null, is = own(P, email) ? P[email] : null;
    if (!Object.keys(R.people).length) keep = [...Object.keys(P), ...ownersOf(env)];
    if (was && (!is || is.role !== was.role)) emails.push(email);
  }
  if (emails.length || keep) await revokeWs(env, emails, keep);
  Object.assign(R, v); return jsonRes({ ok: true, ...list() });
}
/* closes the admin WebSockets of these emails (and, with keep, of every email not in it) on the broadcast desk and on
   Polaris Cam: never in the way of what asked for it */
export async function revokeWs(env, emails, keep) {
  const r = await Promise.allSettled([deskRevoke(env, emails, keep), camRevoke(env, emails, keep)]);
  for (const x of r) if (x.status === 'rejected') console.warn('[roles] could not close a WebSocket:', x.reason && x.reason.message);
}

/* ---- /admin ---- */
/* the EFB's Admin app shows this page inside the EFB (koz8738.com), and no other site may frame it; no plugins, no
   <base> to move the page's links, no form posted elsewhere (P2, Nov 2026). Scripts are not limited here: the page's
   own are inline, and pdf.js comes from cdnjs */
const ADMIN_FRAME = "frame-ancestors 'self' https://koz8738.com https://www.koz8738.com; object-src 'none'; base-uri 'none'; form-action 'self'";
/* an error's message for the admin: one of ours (with a status) as it is, its first line; anything else (a bug, a
   library's TypeError) is logged and said in plain words, never its insides (P2, Nov 2026) */
const brief = (e) => String((e && e.message) || e || '').split('\n')[0].replace(/\s+at\s.*$/, '').slice(0, 200);
export const adminErr = (e) => { if (e && e.status && e.message) return brief(e); console.warn('[admin]', (e && e.stack) || e); return 'Something went wrong on the server. Please try again.'; };
/* the page with the deny box in it: a replacement function, so "$&" or "$'" in an email or a message stay as they are */
const denied = (html) => ADMIN_HTML.replace('<!--DENIED-->', () => html);
const clean = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').slice(0, n);
/* a change asked for by a page on another site (P1, Nov 2026). Cloudflare Access's sign-in cookie goes with every
   request the browser makes here, whichever page makes it, so every POST, PUT, PATCH and DELETE to /admin/api/* must
   come from the admin's own page. The browser says where a request comes from: Sec-Fetch-Site ("same-origin" from the
   admin's page; "same-site", "cross-site" or "none" otherwise) and Origin. A request with neither (not from a browser)
   goes on to the checks after this, which also want each body as the admin page sends it (JSON, a PDF, a JPEG, the
   bytes of a file), what a form on another site cannot send. */
export function crossSite(req, url) {
  const site = req.headers.get('Sec-Fetch-Site'), origin = req.headers.get('Origin');
  return (site != null && site !== 'same-origin') || (origin != null && origin !== url.origin);
}
export async function mailAdmin(req, url, env, opts) {
  const path = url.pathname.replace(/\/+$/, '');
  if (path.startsWith('/admin/api/') && req.method !== 'GET' && req.method !== 'HEAD' && crossSite(req, url)) return jsonRes({ error: 'Cross-site request blocked' }, 403);
  let who, exp = 0;
  try { ({ email: who, exp } = await accessSession(req, env)); }
  catch (e) {
    const msg = e && e.status ? brief(e) : adminErr(e), st = (e && e.status) || 401;
    if (path === '/admin') return new Response(denied('<div class="deny"><b>The admin is locked.</b> ' + msg.replace(/[<>&]/g, '') + '</div>'), { status: st, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': ADMIN_FRAME } });
    return jsonRes({ error: msg }, st);
  }
  /* the role of the person signed in, and whether this request is theirs to make */
  let role = 'admin', RR = null, perm = permsOf(null, 'admin'), lim = null;
  if (env && env.STORE && path !== '/admin/signin') {
    /* roles that cannot be read shut the admin (503), never open it: see readRoles */
    /* a WebSocket opening reads the roles as KV has them now: one closed by a change of role (revokeWs) comes back as
       the role is now, never as an isolate's 10-second copy had it */
    /* an owner (ADMIN_OWNERS) is an administrator whatever the roles say, and gets in even when they cannot be read */
    const owner = isOwner(env, who);
    try { RR = await readRoles(env, /\/ws$/.test(path)); }
    catch (e) {
      const msg = (e && e.status && e.message) || ROLES_DOWN, hd = { 'Cache-Control': 'no-store', 'Retry-After': '10' };
      if (!owner && path === '/admin') return new Response(denied('<div class="deny"><b>The admin is not available right now.</b> ' + msg.replace(/[<>&]/g, '') + '</div>'), { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': ADMIN_FRAME, ...hd } });
      if (!owner) return jsonRes({ error: msg }, 503, hd);
      console.warn('[roles] not readable: an owner let in'); RR = null;
    }
    role = owner ? 'admin' : roleOf(RR, who);
    if (!role) {
      const msg = 'Your email (' + who + ') has no role in this admin yet. Ask a Polaris administrator to add you under Settings \u203a People.';
      if (path === '/admin') return new Response(denied('<div class="deny"><b>Not given a role.</b> ' + msg.replace(/[<>&]/g, '') + '</div>'), { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': ADMIN_FRAME } });
      return jsonRes({ error: msg }, 403);
    }
    perm = permsOf(RR, role);
    if (path.startsWith('/admin/api/')) {
      const need = roleNeeds(req.method, path), may = (a) => perm.can.includes(a);
      const no = (what) => jsonRes({ error: 'Your role (' + roleName(RR, role) + ') cannot ' + what + '. An administrator can change that under Settings \u203a Roles.' }, 403);
      if (need === 'admin' && role !== 'admin') return no('do this');
      if (need === 'read' && role !== 'admin') {
        const rp = readPages(path);
        if (!rp) return no('do this');
        if (rp.length && !rp.some((p) => perm.pages.includes(p))) return jsonRes({ error: 'Your role (' + roleName(RR, role) + ') does not see ' + rp.map((p) => PAGE_NAME[p]).join(' or ') + '. An administrator can change that under Settings \u203a Roles.' }, 403);
      }
      if (ROLE_ACTS.includes(need) && !may(need)) return no(ACT_NAME[need]);
      /* "settings", by the page each half is made from (ACT_PAGES): the automatic messages from Automatic messages,
         the From names and templates from Messages */
      const sees = (p) => role === 'admin' || perm.pages.includes(p), auto = may('settings') && sees(SETTINGS_PAGE.auto);
      const pageNo = (p, what) => jsonRes({ error: 'Your role (' + roleName(RR, role) + ') can ' + what + ' only on ' + PAGE_NAME[p] + ', which it does not see. An administrator can change that under Settings › Roles.' }, 403);
      if (need === 'auto' && !auto) return may('settings') ? pageNo(SETTINGS_PAGE.auto, 'change automatic messages') : no(ACT_NAME.settings);
      if (need === 'settings' && !sees(SETTINGS_PAGE.settings)) return pageNo(SETTINGS_PAGE.settings, 'change the From names and templates');
      /* the gate plan: its gates are Gates, its automatic-message switches and timing are Automatic messages; what may
         not change is kept */
      if (need === 'stands') { if (!may('gates') && !auto) return no(ACT_NAME.gates); lim = { sw: !auto, apts: !may('gates') }; }
    }
  }
  /* the EFB's Admin app shows this page inside the EFB (koz8738.com); no other site may frame it */
  if (path === '/admin') {
    if (env && env.STORE) await markSeen(env.STORE, who);
    /* the role, already applied: nothing shows, and nothing is asked for, that it does not see */
    const me = { email: who, role, roleName: RR ? roleName(RR, role) : 'Administrator', roles: !!RR && Object.keys(RR.people).length > 0, pages: perm.pages, can: perm.can };
    const cls = permClass(perm), js = JSON.stringify(me).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const html = ADMIN_HTML.replace('<html lang="en">', () => '<html lang="en"' + (cls ? ' class="' + cls + '"' : '') + '>').replace('<!--PERM-->', () => '<script>window.PM_PERM=' + js + '</script>');
    return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': ADMIN_FRAME, 'Referrer-Policy': 'no-referrer' } });
  }
  /* the Admin app's Sign in: Cloudflare Access signs the staff member in on the way here, then back to the EFB */
  if (path === '/admin/signin') {
    const back = String(url.searchParams.get('back') || '');
    return new Response(null, { status: 302, headers: { Location: /^https:\/\/(www\.)?koz8738\.com\/efb\/[^\s]*$/.test(back) ? back : '/admin', 'Cache-Control': 'no-store' } });
  }
  /* Pilots tab: who has signed in to the EFB; staff can end a pilot's sign-ins */
  if (path === '/admin/api/pilots' && req.method === 'GET') {
    try { return jsonRes(opts && opts.pilots ? await opts.pilots() : { pilots: [] }); } catch (e) { return jsonRes({ error: 'The pilot list is not available right now: ' + brief(e) }, 502); }
  }
  if (path === '/admin/api/pilots/signout' && req.method === 'POST') {
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
    let b; try { b = await req.json(); } catch (e) { return jsonRes({ error: 'Bad body' }, 400); }
    const ok = opts && opts.signOut ? await opts.signOut(String(b.username || '').toUpperCase().replace(/[^A-Z0-9]/g, '')) : false;
    return ok ? jsonRes({ ok: true }) : jsonRes({ error: 'That pilot has not signed in to the EFB' }, 404);
  }
  /* Broadcast: the live broadcast desk (desk.js); its WebSocket for whoever sees the page, directing for those who may */
  /* directing the desk is Broadcast's: "direct the live broadcast" and Broadcast itself (ACT_PAGES lets "live" in with
     Flight Watch too, for the pilots' camera links) */
  if (path === '/admin/api/desk' || path === '/admin/api/desk/ws') return deskAdmin(req, url, env, who, perm.can.includes('live') && (role === 'admin' || perm.pages.includes('bc')), exp);
  /* Cabin Window Seats (cabin.js): seen by whoever sees Broadcast (READS), changed as the desk is: "direct the live
     broadcast" and Broadcast itself; JSON only (and mail.js turns cross-site requests away, above) */
  if (path === '/admin/api/cabin') return cabinAdmin(req, url, env, who, perm.can.includes('live') && (role === 'admin' || perm.pages.includes('bc')));
  /* Polaris Cam's cockpit cameras (cam.js): Broadcast's own channel for whoever sees Broadcast, each pilot's for whoever
     sees Flight Watch or Broadcast (READS), and who is online for both; the links for those who may direct */
  if (path === '/admin/api/cam' || path === '/admin/api/cam/ws' || path === '/admin/api/cam/online') return camAdmin(req, url, env, who, perm.can.includes('live'), role === 'admin' || perm.pages.includes('bc'), exp);
  /* Live tab: the globe and page script (built from admin-live/), and the Polaris flights now on VATSIM */
  if (path === '/admin/live.js') return new Response(LIVE_JS, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' } });
  if (path === '/admin/api/live') {
    try { return jsonRes(opts && opts.live ? await opts.live() : { flights: [], apts: {} }); }
    catch (e) { return jsonRes({ error: 'Live flights are not available right now: ' + brief(e) }, 502); }
  }
  /* staff diagnostics: what vAMSYS returns for a PIREP's position reports */
  if (path === '/admin/api/pirep-probe' && opts && opts.probe) { try { return jsonRes(await opts.probe(url.searchParams.get('id'))); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  /* staff diagnostics: a pilot's latest bookings as vAMSYS returns them (?pilot=PAW0006) */
  /* staff diagnostics: the latest PIREP, booking and live flight as vAMSYS returns them */
  /* staff: a chart PDF and an airport's named points, as a signed-in pilot gets them (testing the EFB's chart line-up) */
  if (path === '/admin/api/chart-pdf' && opts && opts.chartPdf) { try { const r = await opts.chartPdf(url); return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.headers.get('content-type') || 'application/pdf', 'Cache-Control': 'private, max-age=3600' } }); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  if (path === '/admin/api/chart-fixes' && opts && opts.chartFixes) { try { return jsonRes(await opts.chartFixes(String(url.searchParams.get('icao') || '').toUpperCase(), url)); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  if (path === '/admin/api/chart-list' && opts && opts.chartList) { try { return jsonRes(await opts.chartList(String(url.searchParams.get('icao') || '').trim().toUpperCase())); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  /* staff diagnostics: an eAIP chart list (Hong Kong, Singapore, UK, Norway) as the server reads it; pdf=1 opens the first chart too */
  if (path === '/admin/api/eaip-probe' && opts && opts.eaProbe) { try { return jsonRes(await opts.eaProbe(url.searchParams.get('icao'), url.searchParams.get('pdf'))); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  if (path === '/admin/api/ops-probe' && opts && opts.opsProbe) { try { return jsonRes(await opts.opsProbe()); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  if (path === '/admin/api/bookings-probe' && opts && opts.bkProbe) { try { return jsonRes(await opts.bkProbe(url.searchParams.get('pilot'))); } catch (e) { return jsonRes({ error: brief(e) }, 502); } }
  /* Pilots page: who is checked in for a flight in the EFB now (see crew.js) */
  if (path === '/admin/api/checkins' && req.method === 'GET') {
    try { return jsonRes(await crew(env, { op: 'ciList' })); } catch (e) { return jsonRes({ error: 'Check-ins are not available right now: ' + brief(e) }, 502); }
  }
  /* Inbox tab: pilots' conversations with a department (never messages between pilots, see pm.js) */
  if (path === '/admin/api/inbox' || path.startsWith('/admin/api/inbox/')) return pmAdmin(req, path, env, who);
  /* Tasks: published to a department (a role); its people work on them */
  if (path === '/admin/api/tasks') return tasksAdmin(req, url, env, who, { role, roleName: RR ? roleName(RR, role) : 'Administrator', pub: role === 'admin' || perm.can.includes('tasks'), people: RR ? RR.people : {}, roles: RR ? RR.roles : {}, wait: opts && opts.ctx ? (p) => opts.ctx.waitUntil(p) : null });
  /* Documents tab: manuals and SOPs for the EFB's Documents (see docs.js) */
  if (path === '/admin/api/docs' || path.startsWith('/admin/api/docs/')) return docsAdmin(req, url, path, env, who, opts && opts.ctx);
  /* On-time tab: OOOI times and on-time performance (see ooo.js) */
  if (path === '/admin/api/ooo' || path.startsWith('/admin/api/ooo/')) return oooAdmin(req, url, path, env, who);
  /* Photos: the pilots' shared album in the EFB; staff take a photo down (see photos.js) */
  if (path === '/admin/api/photos' || path.startsWith('/admin/api/photos/')) return photosAdmin(req, url, path, env, who);
  /* Replays (Black Box Theater): the flights Polaris Navdata recorded, their FOQA events and Polaris Cam's clips (see reel.js) */
  if (path === '/admin/api/reels' || path.startsWith('/admin/api/reels/')) return reelsAdmin(req, url, path, env, who, role === 'admin');
  /* Calendar tab: the company calendar, with the vAMSYS events (see cal.js) */
  if (path === '/admin/api/cal' || path.startsWith('/admin/api/cal/')) return calAdmin(req, url, path, env, who, opts && opts.events);
  /* Flight Watch on the Live tab: what operations should look at now (see watch.js) */
  if (path === '/admin/api/watch' && req.method === 'GET') {
    try { return jsonRes(opts && opts.watch ? await opts.watch() : { alerts: [] }); } catch (e) { return jsonRes({ error: 'Flight Watch is not available right now: ' + brief(e) }, 502); }
  }
  /* Stands tab: the stand plan for the automatic stand assignment, and what it sent (see stands.js) */
  if (path === '/admin/api/aoctpl' || path.startsWith('/admin/api/aoctpl/')) return aocTplAdmin(req, path, env, who);
  /* Automatic messages › Dispatch release: the policy and the last checks (see dispatch.js) */
  if (path === '/admin/api/dispatch') return dispatchAdmin(req, path, env, who);
  if (path === '/admin/api/stands' || path.startsWith('/admin/api/stands/')) return standsAdmin(req, url, path, env, who, opts && opts.stands, lim);
  /* Messages tab, sent as AOC: short company messages to the flight deck, shown in the EFB's Messages (see aoc.js) */
  if (path === '/admin/api/aoc') return aocAdmin(req, url, env, who);
  /* Nav Data: where the EFB's navigation data comes from, region by region, and whether it is current (see navdata.js) */
  if (path === '/admin/api/navdata' || path.startsWith('/admin/api/navdata/')) return opts && opts.navdata ? opts.navdata(req, path, who) : jsonRes({ error: 'Not available' }, 503);
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (path === '/admin/api/me') { await markSeen(kv, who); const R = (isOwner(env, who) && !RR) ? { people: {}, roles: {} } : await readRoles(env), P = permsOf(R, role); return jsonRes({ email: who, role, roleName: roleName(R, role), roles: Object.keys(R.people).length > 0, pages: P.pages, can: P.can }); }
    if (path === '/admin/api/roles') return await rolesApi(req, kv, who, env);
    /* Settings page: From names and AOC templates (written only when staff press Save) */
    if (path === '/admin/api/settings' && req.method === 'GET') return jsonRes({ settings: await readSettings(env) });
    if (path === '/admin/api/settings' && req.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new MailError(415, 'Send JSON');
      let b; try { b = await req.json(); } catch (e) { throw new MailError(400, 'Bad body'); }
      const c = cleanSettings(b);
      /* through the ops ledger (docEdit), one save after another; with base (the ver the page read), refused (409)
         when someone else saved since: their list stays, and the page keeps what was typed */
      const s = await docEdit(env, 'settings', (v) => {
        const cur = plainObj(v[SETTINGS]) ? v[SETTINGS] : null;
        if (b.base != null && +b.base !== setVer(cur)) throw new MailError(409, STALE_MSG('the From names and templates', cur && cur.by), { current: setView(cur) });
        const s = { ...c, at: Math.max(Date.now(), setVer(cur) + 1), by: who };
        return { s, put: { [SETTINGS]: s } };
      }, { Err: MailError, msg: SET_DOWN });
      return jsonRes({ ok: true, settings: setView(s.s) });
    }
    if (path === '/admin/api/mail' && req.method === 'GET') return jsonRes({ mails: (await adminIndex(env, kv)).map(staffView), now: Date.now() });
    if (path === '/admin/api/mail/att' && req.method === 'POST') return await attStage(req, url, kv, who);
    if (path === '/admin/api/mail' && req.method === 'POST') {
      /* same-origin only: the admin page posts as JSON, which a form on another site cannot send */
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new MailError(415, 'Send JSON');
      let b; try { b = await req.json(); } catch (e) { throw new MailError(400, 'Bad body'); }
      return await mailSave(b, env, kv, who);
    }
    if (path === '/admin/api/mail' && req.method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '');
      const r = await mailEdit(env, kv, (list) => {
        const old = list.find((m) => m && m.id === id);
        if (!old) throw new MailError(404, 'That mail no longer exists');
        return { old, next: list.filter((m) => m && m.id !== id) };
      });
      const mine = mineOf(kv); mine.add.delete(id); mine.del.set(id, Date.now());
      /* its files once the index no longer has it, so a pilot never opens one that is gone */
      await dropAtt(kv, r, (r.old.att || []).map((a, i) => attKey(id, a, i)));
      return jsonRes({ ok: true });
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ ...((e && e.status && e.extra) || {}), error: adminErr(e) }, (e && e.status) || 500); }
}
/* POST /admin/api/mail/att: one attachment for a mail being written, the file's own bytes as the body
   (application/octet-stream), its type in X-Type and its name, URI-encoded, in X-Name (or ?type= and ?name=). Kept an
   hour under mail:v1:tmp:<id> for the mail it goes with (attIds), which moves it into place. The bytes are passed on
   as they came, never looked at one by one: a 5 MB file as base64 in the mail's JSON took about 300 ms of CPU to
   decode, and the Workers Free plan allows 10 ms a request (error 1102).
   What one person has uploaded and not sent yet is kept count of (mail:v1:tmpby:<email>, an hour): TMP_N files and
   TMP_BYTES at most within the hour (429 past the count, 413 past the bytes), what a mail sent takes off again. */
const tmpList = async (kv, who) => { const v = await kv.get(TMP_BY + who, 'json').catch(() => null), now = Date.now(); return (Array.isArray(v) ? v : []).filter((x) => x && x.id && now - (+x.at || 0) < TMP_TTL * 1000); };
async function attStage(req, url, kv, who) {
  if (!/^application\/octet-stream\b/i.test(req.headers.get('Content-Type') || '')) throw new MailError(415, 'Send the file as application/octet-stream');
  const dec = (v) => { try { return decodeURIComponent(v); } catch (e) { return v; } };
  const type = String(req.headers.get('X-Type') || url.searchParams.get('type') || '').toLowerCase().split(';')[0].trim();
  const name = dec(String(req.headers.get('X-Name') || url.searchParams.get('name') || '')).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) || 'attachment';
  if (!ATT_TYPES.includes(type)) throw new MailError(400, name + ': only PDF, PNG, JPG, WebP or text files');
  if (+(req.headers.get('Content-Length') || 0) > ATT_MAX) throw new MailError(413, name + ': larger than 5 MB');
  const mine = await tmpList(kv, who), used = mine.reduce((s, x) => s + (+x.size || 0), 0);
  const many = () => new MailError(429, name + ': you have ' + mine.length + ' attachments uploaded and not sent in the last hour, the most there may be. Send or close the mails they are for, or wait a while.');
  const big = () => new MailError(413, name + ': your attachments uploaded and not sent in the last hour would come to more than ' + Math.round(TMP_BYTES / 1048576) + ' MB. Send or close the mails they are for, or wait a while.');
  if (mine.length >= TMP_N) throw many();
  if (used + +(req.headers.get('Content-Length') || 0) > TMP_BYTES) throw big();
  const buf = await req.arrayBuffer();
  if (buf.byteLength > ATT_MAX) throw new MailError(413, name + ': larger than 5 MB');
  if (!buf.byteLength) throw new MailError(400, name + ': the file is empty');
  if (used + buf.byteLength > TMP_BYTES) throw big();
  const id = crypto.randomUUID().replace(/-/g, '');
  await kv.put(TMP + id, buf, { expirationTtl: TMP_TTL, metadata: { name, type, size: buf.byteLength, by: who } });
  await kv.put(TMP_BY + who, JSON.stringify([...mine, { id, size: buf.byteLength, at: Date.now() }]), { expirationTtl: TMP_TTL });
  return jsonRes({ ok: true, att: { id, name, type, size: buf.byteLength } });
}
/* a small attachment as base64 in the mail's JSON (pages from before the uploads above): read with a plain loop */
function b64Bytes(s, name) {
  s = String(s || '').replace(/\s+/g, '');
  if (Math.floor(s.length * 3 / 4) > B64_MAX) throw new MailError(413, name + ': attach it again (reload the page first): larger files are uploaded on their own');
  let bin; try { bin = atob(s); } catch (e) { throw new MailError(400, name + ': could not read the file'); }
  const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
/* A mail saved (new, or edited): b as the admin page sends it. The new attachments' bytes are put in place first, each
   under a key of its own, then the index is changed (mailEdit; made again on the newer index when another change beat
   it there), and only then are the files no longer in it deleted: a pilot never opens a file that is not there yet,
   and a change made at the same time never takes another's files. base: the mail's ver as the page read it; when it
   was changed since, 409 with the mail as it is now, and nothing changes (the new files are let go again). */
async function mailSave(b, env, kv, who) {
  const from = clean(b.from, 60).trim(), subject = clean(b.subject, 160).trim(), body = clean(b.body, BODY_MAX).trim();
  if (!from || !subject || !body) throw new MailError(400, 'From, subject and message are all needed');
  /* one pilot: Polaris pilot ID and/or VATSIM CID (callsign and name are labels for staff) */
  let to = null;
  if (b.to && b.to.crew) to = crewTo(b.to); // a flight's crew: its callsign and the pilots in it
  else if (b.to) {
    const up = (v, n) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, n);
    const tp = up(b.to.pilot, 12), tcid = String(b.to.cid || '').replace(/\D/g, '').slice(0, 9);
    if (!tp && !tcid) throw new MailError(400, "Add the pilot's ID (for example PAW0006) or VATSIM CID");
    to = { pilot: tp, cid: tcid, cs: up(b.to.cs, 10), name: clean(b.to.name, 60).trim() };
  }
  const asked = b.sendAt ? Date.parse(b.sendAt) : null; if (asked !== null && !isFinite(asked)) throw new MailError(400, 'The send time is not a date');
  const saved = await savedSettings(env);
  const id = b.id ? String(b.id) : Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  /* the new attachments: uploaded for it (attIds, see attStage: their bytes move from mail:v1:tmp:<id> as they are)
     and small ones sent as base64 (newAtt, pages from before) */
  const staged = Array.isArray(b.attIds) ? b.attIds.map(String) : [], add = Array.isArray(b.newAtt) ? b.newAtt : [];
  if (staged.length + add.length > ATT_COUNT) throw new MailError(400, 'At most ' + ATT_COUNT + ' attachments');
  const files = [];
  for (const sid of staged) {
    if (!/^[a-z0-9]{8,40}$/.test(sid)) throw new MailError(400, 'Not an attachment uploaded here');
    const g = await kv.getWithMetadata(TMP + sid, 'arrayBuffer'), mt = (g && g.metadata) || {};
    /* uploaded more than an hour ago (or by someone else): the page uploads it again */
    if (!g || !g.value || mt.by !== who || !ATT_TYPES.includes(mt.type)) throw new MailError(410, (mt.name || 'An attachment') + ' is no longer on the server: attach it again');
    files.push({ meta: { name: String(mt.name || 'attachment').slice(0, 120), type: mt.type, size: g.value.byteLength, k: newKey() }, bytes: g.value, tmp: sid });
  }
  for (const f of add) {
    const type = String(f.type || ''), name = clean(f.name, 120).trim() || 'attachment';
    if (!ATT_TYPES.includes(type)) throw new MailError(400, name + ': only PDF, PNG, JPG, WebP or text files');
    const bin = b64Bytes(f.data, name);
    files.push({ meta: { name, type, size: bin.length, k: newKey() }, bytes: bin.buffer });
  }
  /* the attachments kept: by key (keepAtt: ["a1b2…", "0"], as the admin GET gives them); a page from before keys
     sends their places in the mail as it read it (numbers) */
  const keepK = new Set((Array.isArray(b.keepAtt) ? b.keepAtt : []).filter((x) => typeof x === 'string').map(String));
  const keepN = new Set((Array.isArray(b.keepAtt) ? b.keepAtt : []).filter((x) => typeof x === 'number'));
  const put = async () => { for (const f of files) await kv.put('mail:v1:att:' + id + ':' + f.meta.k, f.bytes); };
  const unput = async () => { for (const f of files) await kv.delete('mail:v1:att:' + id + ':' + f.meta.k).catch(() => {}); };
  await put();
  let r;
  try {
    r = await mailEdit(env, kv, (list) => {
      const old = b.id ? list.find((m) => m && m.id === id) : null, now = Date.now();
      if (b.id && !old) throw new MailError(404, 'That mail no longer exists');
      if (old && b.base != null && +b.base !== mailV(old)) throw new MailError(409, STALE_MSG('this notice', old.editedBy || old.by), { current: staffView(old) });
      if (!fromAllowed(saved, from, old)) throw new MailError(400, '“' + from + '” is not one of the From names. Pick one from the list, or add it under Messages › From names and templates.');
      /* when: the time asked for; none asked, an edit of a mail already out keeps the time it went (it stays where
         it is in the pilots' Mail), anything else goes now. A mail already out stays out (never sent again later) */
      const sentAt = old ? old.sendAt || old.t : 0;
      let sendAt = asked !== null ? asked : old && sentAt <= now ? sentAt : now;
      if (old && sentAt <= now && sendAt > now) sendAt = sentAt;
      const kept = ((old && old.att) || []).map((a, i) => ({ a, i, k: keyOf(a, i) })).filter((x) => keepK.has(x.k) || keepN.has(x.i));
      if (kept.length + files.length > ATT_COUNT) throw new MailError(400, 'At most ' + ATT_COUNT + ' attachments');
      const att = [...kept.map((x) => ({ name: x.a.name, type: x.a.type, size: x.a.size, k: x.k })), ...files.map((f) => f.meta)];
      const m = { id, t: old ? old.t : now, sendAt, from, subject, body, att, to, by: old ? old.by : who };
      /* the version always moves on, even for two saves in the same millisecond */
      if (old) { m.edited = Math.max(now, mailV(old) + 1); m.editedBy = who; }
      const dropped = ((old && old.att) || []).map((a, i) => keyOf(a, i)).filter((k) => !kept.some((x) => x.k === k));
      return { m, old, dropped, next: [m, ...list.filter((x) => x && x.id !== id)] };
    });
  } catch (e) { await unput(); throw e; }
  const { m, old } = r;
  /* read back as saved, even from a KV location that has not seen this write yet (one let go at once is not kept) */
  if (r.keep.includes(m)) { const mine = mineOf(kv); mine.del.delete(id); mine.add.set(id, { at: Date.now(), m }); }
  else await unput();
  await dropAtt(kv, r, r.dropped.map((k) => 'mail:v1:att:' + id + ':' + k));
  const used = files.filter((f) => f.tmp).map((f) => f.tmp);
  for (const sid of used) await kv.delete(TMP + sid).catch(() => {}); // else it goes by itself within the hour
  if (used.length) { try { const L = await tmpList(kv, who); await kv.put(TMP_BY + who, JSON.stringify(L.filter((x) => !used.includes(x.id))), { expirationTtl: TMP_TTL }); } catch (e) { /* only the count */ } }
  /* push: a new notice going out now, or a notice that still waits for its time (the object checks it again then) */
  try {
    const sendAt = m.sendAt, waiting = sendAt > Date.now() + 1000;
    if (waiting) await crew(env, { op: 'schedule', id: 'mail:' + id, at: sendAt, kind: 'mail', data: { id } });
    else if (!old || (old.sendAt || old.t) > Date.now()) { await crew(env, { op: 'unjob', id: 'mail:' + id }); await crew(env, { op: 'notify', to: mailTo(m), cat: 'mail', payload: mailPayload(m) }); }
  } catch (e) { console.warn('[mail push]', e && e.message); }
  return jsonRes({ ok: true, mail: pub(m), ver: mailV(m) });
}
export { MailError };

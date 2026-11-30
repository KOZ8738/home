/* ---------- AOC messages and Hoppie ACARS, for the EFB's Messages ----------
   AOC: Polaris operations (staff) send a short company message to the flight deck from /admin (behind
   Cloudflare Access; the Messages tab, sent as AOC, or the AOC button on a Live flight): to all pilots, or to one pilot
   by pilot ID or VATSIM CID, as Mail does, or to a flight's crew: the pilots listed (both seats of a two-pilot crew) and
   every EFB flying that callsign for 18 hours after it was sent. Pilots read them in the
   EFB under Flight › Messages, beside what reaches their aircraft on Hoppie's ACARS. Pilots cannot answer an AOC
   message: there is no route for it, on purpose. A message to a pilot or a crew (not one to all pilots) stays on the
   EFB's screen until ACCEPT: POST /api/efb/aoc/ack records it, and /admin shows who has the message and who accepted.

   Hoppie: the EFB shows the messages waiting for the pilot's callsign on Hoppie's ACARS network. Hoppie's server does
   not answer browsers (no CORS), so the EFB asks here and this Worker asks Hoppie. It only ever uses type=peek, which
   reads messages without taking them off the network, so the aircraft's own ACARS still gets every one of them; it
   never sends anything. The pilot's Hoppie logon code comes in the request body and is not kept here.

   KV (STORE):  aoc:v1:index -> [{ id, t, title, body, to: { pilot, cid, cs, name } | { crew: 1, cs, m: [{ pilot, cid, name }] } | null, by }] */
import { crew, mailTo, crewTo, toMatch } from './crew.js';
import { kvJson, queue } from './kvread.js';
import { hasLedger, ledger } from './ledger.js';

class AocError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const IDX = 'aoc:v1:index', AOC_MAX = 300, BODY_MAX = 2000, SHOW_DAYS = 30;
/* ACCEPT (Nov 2026): a message to a pilot or a crew (not one to all pilots), sent since this came in and in the last
   18 hours, stays on the EFB's screen until the pilot presses ACCEPT. The pilot's EFB having it is "delivered", the
   press "accepted"; both are kept per pilot in the crew Durable Object (crew.js, aocSeen / aocAck) for /admin. */
export const ACK_FROM = Date.UTC(2026, 10, 22, 3, 30), ACK_HOURS = 18;
export const aocNeedsAck = (m, now) => !!(m && m.to && m.t >= ACK_FROM && (now || Date.now()) - m.t < ACK_HOURS * 3600_000);
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const line = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const text = (s, n) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);

let mem = null; // { at, list } a short cache for the pilots' side
/* Every change to the index goes through one queue in this isolate (P1, Nov 2026): the gate, arrival report and
   SIGMET watchers of one cron tick, a staff member's AOC and a delete each read the index, add to it (or take from it)
   and write it back, so two at once would each write back the list without the other's message. What this isolate
   added or deleted in the last two minutes is also put right in what it reads, should KV still answer with the list
   from before its own write. No index yet is no messages; a storage error, or a value that is not a list, is 503
   (kvread.js): never an empty list written back over every message kept. */
/* With the ops ledger (ledger.js, binding LEDGER: Workers Paid, Nov 2026) every change goes through that one Durable
   Object instead, which keeps the list and writes it to KV in order, so changes from different isolates (the cron and
   the jobs queue in the same minute) never lose each other's messages either; this queue is then only the fallback. */
/* a change through the ledger; one it cannot take is a plain 503 for staff and the cron alike */
async function ledgerIdx(env, a) {
  try { return await ledger(env, { op: 'aocIdx', max: AOC_MAX, ...a }); }
  catch (e) { console.warn('[aoc ledger]', e && e.message); throw new AocError(503, AOC_DOWN); }
}
const change = queue(), MINE_MS = 120_000, MINE = new WeakMap(); // per KV binding: { add: id -> { at, m }, del: id -> at }
const mineOf = (kv) => { let x = MINE.get(kv); if (!x) MINE.set(kv, (x = { add: new Map(), del: new Map() })); return x; };
const AOC_DOWN = 'AOC messages are temporarily unavailable; please try again';
async function readIndex(kv) {
  const list = (await kvJson(kv, IDX, { shape: 'array', msg: AOC_DOWN, Err: AocError })) || [], now = Date.now(), mine = mineOf(kv);
  for (const [id, x] of mine.add) if (now - x.at > MINE_MS) mine.add.delete(id);
  for (const [id, at] of mine.del) if (now - at > MINE_MS) mine.del.delete(id);
  if (!mine.add.size && !mine.del.size) return list;
  const out = list.filter((m) => m && !mine.del.has(m.id)), ids = new Set(out.map((m) => m.id));
  for (const [id, x] of mine.add) if (!ids.has(id) && !mine.del.has(id)) out.push(x.m);
  return out;
}
async function writeIndex(kv, list) { list.sort((a, b) => b.t - a.t); await kv.put(IDX, JSON.stringify(list.slice(0, AOC_MAX))); mem = null; }
const pub = (m) => ({ id: m.id, t: m.t, title: m.title, body: m.body, to: m.to ? { cs: m.to.cs || '', crew: m.to.crew ? 1 : 0 } : null });
/* the list as the readers see it (the EFB, ACCEPT, /admin): from the ops ledger when there is one, since KV's copy
   can be a little behind it (copied after each change, and KV itself takes up to a minute elsewhere); KV when there
   is no ledger, or it does not answer */
async function listOf(env) {
  if (hasLedger(env)) { try { const j = await ledger(env, { op: 'aocList' }); if (Array.isArray(j.list)) return j.list; } catch (e) { console.warn('[aoc ledger read]', e && e.message); } }
  return readIndex(env.STORE);
}
/* how long the pilots' side keeps its copy in this isolate: short with the ledger (one small read of it then serves
   every pilot polling here) */
const memMs = (env) => (hasLedger(env) ? 5000 : 20000);
/* is this message for the signed-in pilot (whose EFB flies callsign cs)? */
export const aocFor = (m, sess, cs, now) => toMatch(m.to, m.t, sess, cs, now);

/* GET /api/efb/aoc: the AOC messages for the signed-in pilot (the last 30 days) */
export async function aocPublic(req, env, h, sess, csOk) {
  let cs = String(new URL(req.url).searchParams.get('cs') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503, h);
  if (!sess) return jsonRes({ error: 'Sign in to read AOC messages' }, 401, h);
  if (cs && !(csOk && (await csOk(sess, cs)))) cs = '';   // only a callsign that is this pilot's
  try { if (!mem || Date.now() - mem.at > memMs(env)) mem = { at: Date.now(), list: await listOf(env) }; }
  catch (e) { return jsonRes({ error: 'AOC messages are not available right now' }, 503, h); }
  const since = Date.now() - SHOW_DAYS * 86400_000;
  const now = Date.now(), mine = mem.list.filter((m) => m.t >= since && aocFor(m, sess, cs, now)).slice(0, 100), list = mine.map(pub);
  /* the ones waiting for ACCEPT: this pilot's EFB has them now (delivered), and whether the pilot has accepted them */
  const ask = mine.filter((m) => aocNeedsAck(m, now)).map((m) => m.id);
  if (ask.length) {
    let r = {}; try { r = (await crew(env, { op: 'aocSeen', u: sess.u, ids: ask })).r || {}; } catch (e) { console.warn('[aoc seen]', e && e.message); }
    for (const m of list) if (ask.includes(m.id)) { m.need = 1; m.acc = (r[m.id] && r[m.id].a) || 0; m.rej = (r[m.id] && r[m.id].r) || 0; }
  }
  let hsh = 2166136261; const raw = JSON.stringify(list); for (let i = 0; i < raw.length; i++) { hsh ^= raw.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0; }
  const tag = '"a-' + hsh.toString(36) + '"';
  if ((req.headers.get('If-None-Match') || '') === tag) return new Response(null, { status: 304, headers: { ...h, ETag: tag, 'Cache-Control': 'no-cache' } });
  return new Response(JSON.stringify({ msgs: list, at: new Date().toISOString() }), { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag } });
}

/* POST /api/efb/aoc/ack { id, cs, at, rej }: the signed-in pilot pressed ACCEPT (or REJECT) on an AOC message meant for them */
export async function aocAckPublic(req, env, h, sess, csOk) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503, h);
  if (!sess) return jsonRes({ error: 'Sign in first' }, 401, h);
  try {
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new AocError(415, 'Send JSON');
    let b; try { b = await req.json(); } catch (e) { throw new AocError(400, 'Bad body'); }
    const id = String(b.id || ''); let cs = String(b.cs || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (cs && !(csOk && (await csOk(sess, cs)))) cs = '';
    const m = (await listOf(env)).find((x) => x.id === id);
    if (!m) throw new AocError(404, 'That message no longer exists');
    if (!m.to || !aocFor(m, sess, cs, Date.now())) throw new AocError(403, 'That message is not for you');
    return jsonRes(await crew(env, { op: 'aocAck', u: sess.u, id, at: b.at, rej: !!b.rej }), 200, h);
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500, h); }
}

/* ---- Hoppie ---- */
const HOPPIE = 'https://www.hoppie.nl/acars/system/connect.html';
const hopMem = new Map(); // logon|callsign -> { at, v }: Hoppie asks for one connect a minute or so per station
/* the answer is "ok {...} {...}" or "error {...}"; each {...} is "<id> <from> <type> {<packet>}" */
export function hoppieParse(s) {
  s = String(s || '').trim();
  const m = s.match(/^(ok|error)\b\s*/i); if (!m) throw new AocError(502, "Hoppie's ACARS gave an answer the EFB does not understand");
  const groups = []; let i = m[0].length, depth = 0, start = -1;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '{') { if (depth++ === 0) start = i + 1; }
    else if (c === '}' && depth > 0) { if (--depth === 0) groups.push(s.slice(start, i)); }
  }
  if (m[1].toLowerCase() === 'error') throw new AocError(400, 'Hoppie: ' + (groups[0] || s.slice(m[0].length) || 'error').trim());
  const out = [];
  for (const g of groups) {
    const b = g.indexOf('{'), head = (b < 0 ? g : g.slice(0, b)).trim().split(/\s+/), packet = b < 0 ? '' : g.slice(b + 1, g.lastIndexOf('}') > b ? g.lastIndexOf('}') : g.length);
    let id = '', p = 0; if (/^\d+$/.test(head[0] || '')) { id = head[0]; p = 1; }
    const from = line(head[p], 16).toUpperCase(), type = line(head[p + 1], 16).toLowerCase();
    if (!from || !type) continue;
    out.push({ id, from, type, packet: text(packet, 4000) });
  }
  return out;
}
/* POST /api/efb/hoppie { logon, cs }: the messages waiting for this callsign, read without taking them */
export async function hoppiePeek(req, env, h, sess) {
  if (!sess) return jsonRes({ error: "Sign in to read Hoppie's ACARS" }, 401, h);
  if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405, h);
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415, h);
  let b; try { b = await req.json(); } catch (e) { return jsonRes({ error: 'Bad body' }, 400, h); }
  const logon = String((b && b.logon) || '').trim(), cs = String((b && b.cs) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Za-z0-9]{4,32}$/.test(logon)) return jsonRes({ error: 'Add your Hoppie logon code' }, 400, h);
  if (!/^[A-Z0-9]{2,8}$/.test(cs)) return jsonRes({ error: 'Add your callsign' }, 400, h);
  const key = logon + '|' + cs, hit = hopMem.get(key);
  if (hit && Date.now() - hit.at < 45000) return jsonRes({ ...hit.v, cached: true }, 200, h);
  const form = new URLSearchParams({ logon, from: cs, to: 'SERVER', type: 'peek', packet: '' });
  let r, t;
  try {
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 12000);
    try { r = await fetch(HOPPIE, { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB; read only)' }, signal: ac.signal }); t = await r.text(); }
    finally { clearTimeout(tm); }
  } catch (e) { return jsonRes({ error: "Hoppie's ACARS did not answer; trying again shortly" }, 504, h); }
  if (!r.ok) return jsonRes({ error: "Hoppie's ACARS answered HTTP " + r.status }, 502, h);
  let msgs; try { msgs = hoppieParse(t); } catch (e) { return jsonRes({ error: e.message }, e.status || 502, h); }
  const v = { cs, msgs: msgs.slice(-100), at: new Date().toISOString() };
  hopMem.set(key, { at: Date.now(), v }); if (hopMem.size > 500) hopMem.delete(hopMem.keys().next().value);
  return jsonRes(v, 200, h);
}

/* keep an AOC message and tell its pilots' devices (staff on /admin, or the automatic stand assignment, see stands.js) */
/* notify(to, cat, payload): how to push it (the crew object passes its own outbox; by default a call to the object) */
export async function aocSend(env, msg, notify) { return (await aocSendMany(env, [msg], notify))[0]; }
/* several at once: one read and one write of the index for all of them (in the queue), then each one's push */
export async function aocSendMany(env, list, notify) {
  const kv = env.STORE;
  const ms = (list || []).map(({ title, body, to, by, auto }) => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), t: Date.now(), title: line(title, 40).toUpperCase() || 'CREW MESSAGE', body: text(body, BODY_MAX).toUpperCase(), to: to || null, by: by || '', ...(auto ? { auto: String(auto).slice(0, 8) } : {}) }));
  if (!ms.length) return ms;
  if (hasLedger(env)) { await ledgerIdx(env, { add: ms }); mem = null; const mine = mineOf(kv); for (const m of ms) mine.add.set(m.id, { at: Date.now(), m }); }
  else await change(async () => {
    await writeIndex(kv, [...ms, ...(await readIndex(kv))]);
    const mine = mineOf(kv); for (const m of ms) mine.add.set(m.id, { at: Date.now(), m });
  });
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i]; if (list[i].push === false) continue;
    const payload = { title: 'AOC · ' + m.title, body: m.body.replace(/\s+/g, ' ').slice(0, 180), url: '#messages', tag: 'aoc-' + m.id };
    /* a crew: every pilot listed (EFBs found only by the callsign get it at their next check) */
    try { if (notify) await notify(mailTo(m), 'mail', payload); else await crew(env, { op: 'notify', to: mailTo(m), cat: 'mail', payload }); } catch (e) { console.warn('[aoc push]', e && e.message); }
  }
  return ms;
}

/* is there an automatic message of this kind to this crew's callsign, sent at `since` or later? (the queued arrival
   report looks before it sends, so a retry never sends a second one: jobs.js) */
export async function aocAutoSince(env, kind, cs, since) {
  if (hasLedger(env)) return !!(await ledger(env, { op: 'aocHas', kind, cs, since })).has;   // the list itself, not KV's copy
  const kv = env && env.STORE; if (!kv) return false;
  return (await readIndex(kv)).some((m) => m.by === 'AUTO' && m.auto === kind && m.t >= since && m.to && m.to.cs === cs);
}

/* the last automatic message of each kind (Automatic messages page): { kind: { t, cs } }. Messages sent before they
   carried their kind (auto) are told apart by their title (titles: { kind: [titles] }) */
export async function aocAutoLast(env, titles) {
  const kv = env && env.STORE; if (!kv) return {};
  const out = {}, T = Object.entries(titles || {});
  for (const m of await listOf(env)) {
    if (m.by !== 'AUTO') continue;
    const k = m.auto || (T.find(([, L]) => L.includes(m.title)) || [])[0];
    if (k && (!out[k] || out[k].t < m.t)) out[k] = { t: m.t, cs: (m.to && m.to.cs) || '' };
  }
  return out;
}

/* ---- /admin, Messages tab (sent as AOC) ---- */
export async function aocAdmin(req, url, env, who) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (req.method === 'GET') {
      /* with who has the ones waiting for ACCEPT (the last 7 days) and who has accepted them */
      const msgs = await listOf(env), wk = Date.now() - 7 * 86400_000, ids = msgs.filter((m) => m.to && m.t >= ACK_FROM && m.t >= wk).map((m) => m.id);
      let rc = {}; if (ids.length) { try { rc = (await crew(env, { op: 'aocRcpts', ids })).r || {}; } catch (e) { rc = null; } }
      return jsonRes({ msgs, now: Date.now(), rc, ackFrom: ACK_FROM, ackHours: ACK_HOURS });
    }
    if (req.method === 'POST') {
      /* same-origin only: the admin page posts as JSON, which a form on another site cannot send */
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new AocError(415, 'Send JSON');
      let b; try { b = await req.json(); } catch (e) { throw new AocError(400, 'Bad body'); }
      const title = line(b.title, 40).toUpperCase() || 'CREW MESSAGE', body = text(b.body, BODY_MAX).toUpperCase();
      if (!body) throw new AocError(400, 'Write the message');
      let to = null;
      const up = (v, n) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, n);
      if (b.to && b.to.crew) to = crewTo(b.to); // a flight's crew (see crew.js)
      else if (b.to) {
        const tp = up(b.to.pilot, 12), tcid = String(b.to.cid || '').replace(/\D/g, '').slice(0, 9);
        if (!tp && !tcid) throw new AocError(400, "Add the pilot's ID (for example PAW0006) or VATSIM CID");
        to = { pilot: tp, cid: tcid, cs: up(b.to.cs, 10), name: line(b.to.name, 60) };
      }
      return jsonRes({ ok: true, msg: await aocSend(env, { title, body, to, push: b.push !== false, by: who }) });
    }
    if (req.method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '');
      if (hasLedger(env)) {
        if ((await ledgerIdx(env, { del: [id] })).missing) throw new AocError(404, 'That message no longer exists');
        mem = null; const mine = mineOf(kv); mine.add.delete(id); mine.del.set(id, Date.now());
        return jsonRes({ ok: true });
      }
      await change(async () => {
        const list = await readIndex(kv);
        if (!list.some((m) => m.id === id)) throw new AocError(404, 'That message no longer exists');
        await writeIndex(kv, list.filter((m) => m.id !== id));
        const mine = mineOf(kv); mine.add.delete(id); mine.del.set(id, Date.now());
      });
      return jsonRes({ ok: true });
    }
    return jsonRes({ error: 'Method not allowed' }, 405);
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500); }
}

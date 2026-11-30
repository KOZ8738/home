/* ---------- The Polaris company calendar ----------
   Staff plan on /admin (Calendar tab): group flights, training, meetings, notices, maintenance windows. An entry happens
   once or every week (until a date), is for everyone, for some pilots or for a flight's crew, can remind its pilots by
   push before it starts, and shows in the EFB's Calendar app while "Show in EFB" is on. The vAMSYS events (the
   website's Events page) sit on the same calendar: they all show in the EFB unless staff hide one, and staff can add a
   Polaris note to one. vAMSYS events are read from vAMSYS and never written there.

   KV (STORE):  cal:v1:index -> [{ id, title, type, s, e, allDay, rep: '' | 'weekly', until, loc, body,
                                   to: null | { list: 1, m } | { crew: 1, cs, m }, efb, remind, t, by, ed, edBy }]
                cal:v1:vam   -> { [vAMSYS event id]: { hide, note, at, by } }
   Both are changed through the ops ledger (ledger.js, its "doc:cal" object) and copied to KV, which the pilots' side
   reads; /admin reads the ledger's (KV can be a minute behind). An entry's ver (Dec 2026: its last change, ms) is what
   the editor opened: a save that sends it back as base after another change of the entry is refused (409, with the
   entry as it is now). */
import { crew, crewTo, calNext, calFor } from './crew.js';
import { docEdit, docView, hasLedger } from './ledger.js';

class CalError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; if (extra) Object.assign(this, extra); } }
const verOf = (v) => +(v && (v.ver || v.ed || v.t)) || 0;
const withVer = (v) => ({ ...v, ver: verOf(v) });
const IDX = 'cal:v1:index', VAM = 'cal:v1:vam', CAL_MAX = 500, BODY_MAX = 4000;
export const CAL_TYPES = ['group', 'training', 'meeting', 'event', 'notice', 'maint'];
const REMINDS = [0, 15, 30, 60, 120, 1440];
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const line = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const text = (s, n) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);

let mem = null; // { at, list, vam } a short cache for the pilots' side
async function readIndex(kv) { const v = await kv.get(IDX, 'json'); return Array.isArray(v) ? v : []; }
async function readVam(kv) { const v = await kv.get(VAM, 'json'); return v && typeof v === 'object' ? v : {}; }
/* a change to the entries or the vAMSYS notes (Dec 2026): one after another through the ops ledger (ledger.js docEdit),
   so two staff saving at once never write back the calendar without the other's entry; KV keeps the copy the pilots'
   side and /admin read. fn(list, vam) -> { list?, vam?, ...answer }: made again on the newer calendar when another
   change beat it there */
const CAL_DOWN = 'The calendar is temporarily unavailable; please try again';
/* how big each part may grow (Dec 2026): the ledger keeps a part as one Durable Object value (2 MB at most), and
   CAL_MAX entries of BODY_MAX could pass that. A change that would make a part bigger than CAL_BYTES is refused before
   it is written, with what to do; one that makes it smaller (a delete, a shorter entry) always goes */
const CAL_BYTES = 1_500_000, CAL_FULL = 'The calendar is full: shorten or delete old entries';
const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
async function calEdit(env, fn) {
  const r = await docEdit(env, 'cal', async (v) => {
    const out = await fn(v[IDX] || [], v[VAM] || {}), put = {};
    if (out.list) put[IDX] = out.list.sort((a, b) => a.s - b.s);
    if (out.vam) put[VAM] = out.vam;
    for (const [k, x] of Object.entries(put)) { const n = bytes(x); if (n > CAL_BYTES && n > bytes(v[k] || null)) throw new CalError(409, CAL_FULL); }
    return { ...out, put };
  }, { Err: CalError, msg: CAL_DOWN });
  mem = null; return r;
}
/* room for one more entry (P2, Nov 2026): at CAL_MAX, the entries that are over make way, the oldest first (one-off
   entries before weekly ones that stopped repeating); an entry still to come, or still repeating, never does. With
   none over, the new entry is refused (409): nothing is dropped without a word */
const endOf = (v) => (v.rep === 'weekly' ? +v.until || Infinity : +v.e || +v.s);
export function calFit(list, now) {
  if (list.length < CAL_MAX) return list;
  const over = list.filter((v) => endOf(v) < now).sort((a, b) => (a.rep === 'weekly') - (b.rep === 'weekly') || endOf(a) - endOf(b));
  const n = list.length - CAL_MAX + 1;
  if (over.length < n) throw new CalError(409, 'The calendar is full: ' + CAL_MAX + ' entries, all still to come or repeating. Delete some first.');
  const drop = new Set(over.slice(0, n).map((v) => v.id));
  return list.filter((v) => !drop.has(v.id));
}
/* still worth showing: not over more than 200 days ago (a weekly entry: its last week) */
const live = (v, now) => (v.rep === 'weekly' ? !v.until || +v.until > now - 200 * 86400_000 : (+v.e || +v.s) > now - 200 * 86400_000);
const pub = (v) => ({ id: v.id, title: v.title, type: v.type, s: v.s, e: v.e, allDay: !!v.allDay, rep: v.rep || '', until: v.until || 0, loc: v.loc || '', body: v.body || '', remind: v.remind || 0,
  to: v.to ? (v.to.crew ? { crew: 1, cs: v.to.cs } : { list: 1 }) : null });

/* GET /api/efb/cal?cs=: the signed-in pilot's company calendar: Polaris's entries for them, and the vAMSYS events.
   staff(sess): for a pilot linked to a staff member (Settings › People), { tasks, dept }; else null (tasks: null) */
export async function calPublic(req, env, h, sess, events, staff, csOk) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503, h);
  if (!sess) return jsonRes({ error: 'Sign in to see the Polaris calendar' }, 401, h);
  let cs = String(new URL(req.url).searchParams.get('cs') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8); const now = Date.now();
  if (cs && !(csOk && (await csOk(sess, cs)))) cs = '';   // only a callsign that is this pilot's
  try { if (!mem || now - mem.at > 30000) mem = { at: now, list: await readIndex(kv), vam: await readVam(kv) }; }
  catch (e) { return jsonRes({ error: 'The calendar is not available right now' }, 503, h); }
  const items = mem.list.filter((v) => v.efb && live(v, now) && calFor(v, sess, cs, now)).map(pub);
  let vamsys = [];
  try { const j = await events(); vamsys = [].concat((j && j.current) || [], (j && j.past) || []).filter((x) => !(mem.vam[x.id] && mem.vam[x.id].hide)).map((x) => (mem.vam[x.id] && mem.vam[x.id].note ? { ...x, note: mem.vam[x.id].note } : x)); }
  catch (e) { /* vAMSYS slow: Polaris's own entries still come */ }
  let tasks; let dept = '';
  if (staff) { try { const st = await staff(sess); tasks = st ? st.tasks : null; dept = st ? st.dept : ''; } catch (e) { tasks = undefined; /* tasks not reachable: the EFB keeps the last */ } }
  return jsonRes({ items, vamsys, ...(tasks !== undefined ? { tasks, dept } : {}), at: new Date(now).toISOString() }, 200, { ...h, 'Cache-Control': 'no-cache' });
}

/* a reminder push before the next occurrence (the crew object rings it, and sets the one after for a weekly entry) */
async function remindJob(env, v) {
  try {
    await crew(env, { op: 'unjob', id: 'cal:' + v.id });
    if (!v.efb || !(+v.remind > 0)) return;
    const nx = calNext(v, Date.now()); if (nx) await crew(env, { op: 'schedule', id: 'cal:' + v.id, at: nx - v.remind * 60_000, kind: 'cal', data: { id: v.id, occ: nx } });
  } catch (e) { console.warn('[cal remind]', e && e.message); }
}

function cleanItem(b, old, who) {
  const title = line(b.title, 100); if (!title) throw new CalError(400, 'Give the entry a title');
  const s = Math.round(+b.s), e = Math.round(+b.e || 0);
  if (!(s > Date.UTC(2020, 0, 1)) || s > Date.UTC(2100, 0, 1)) throw new CalError(400, 'The start is not a date');
  if (e && e < s) throw new CalError(400, 'The end is before the start');
  if (e && e - s > 31 * 86400_000) throw new CalError(400, 'An entry lasts at most 31 days');
  const rep = b.rep === 'weekly' ? 'weekly' : '', until = rep && b.until ? Math.round(+b.until) : 0;
  if (rep && e && e - s > 7 * 86400_000) throw new CalError(400, 'A weekly entry lasts at most a week');
  if (until && until < s) throw new CalError(400, 'It cannot stop repeating before it starts');
  let to = null;
  if (b.to && b.to.crew) to = crewTo(b.to);
  else if (b.to && b.to.list) {
    const up = (v, n) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, n), m = [], seen = new Set();
    for (const x of Array.isArray(b.to.m) ? b.to.m : []) {
      const p = up(x && x.pilot, 12), c = String((x && x.cid) || '').replace(/\D/g, '').slice(0, 9), k = p || 'c' + c;
      if ((!p && !c) || seen.has(k)) continue; seen.add(k); m.push({ pilot: p, cid: c, name: line(x.name, 60) });
    }
    if (!m.length) throw new CalError(400, 'Add the pilots this entry is for');
    if (m.length > 40) throw new CalError(400, 'At most 40 pilots; for more, choose everyone');
    to = { list: 1, m };
  }
  const remind = REMINDS.includes(+b.remind) ? +b.remind : 0;
  const v = { id: old ? old.id : Date.now().toString(36) + Math.random().toString(36).slice(2, 7), title, type: CAL_TYPES.includes(b.type) ? b.type : 'event', s, e: e || s + 3600_000,
    allDay: !!b.allDay, rep, until, loc: line(b.loc, 120), body: text(b.body, BODY_MAX), to, efb: b.efb !== false, remind, t: old ? old.t : Date.now(), by: old ? old.by : who };
  if (old) { v.ed = Date.now(); v.edBy = who; }
  return v;
}

/* /admin/api/cal (GET, POST, DELETE ?id=) and /admin/api/cal/vam (POST { id, hide, note }) */
export async function calAdmin(req, url, path, env, who, events) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (req.method === 'GET' && path === '/admin/api/cal') {
      let ev = null, evErr = '';
      try { ev = events ? await events() : null; } catch (e) { evErr = 'vAMSYS events are not available right now: ' + e.message; }
      /* the ledger's calendar (a save a moment ago in another location is in it); without the ledger, KV's */
      let items, vam;
      if (hasLedger(env)) { const { v } = await docView(env, 'cal', { Err: CalError, msg: CAL_DOWN }); items = Array.isArray(v[IDX]) ? v[IDX] : []; vam = v[VAM] && typeof v[VAM] === 'object' ? v[VAM] : {}; }
      else { items = await readIndex(kv); vam = await readVam(kv); }
      return jsonRes({ items: items.map(withVer), vam, vamsys: ev ? [].concat(ev.current || [], ev.past || []) : [], vamsysErr: evErr, now: Date.now() });
    }
    if (req.method === 'DELETE' && path === '/admin/api/cal') {
      const id = String(url.searchParams.get('id') || '');
      await calEdit(env, (list) => {
        if (!list.some((v) => v.id === id)) throw new CalError(404, 'That entry no longer exists');
        return { list: list.filter((v) => v.id !== id) };
      });
      try { await crew(env, { op: 'unjob', id: 'cal:' + id }); } catch (e) { /* no reminder to take back */ }
      return jsonRes({ ok: true });
    }
    if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
    /* same-origin only: the admin page posts as JSON, which a form on another site cannot send */
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new CalError(415, 'Send JSON');
    let b; try { b = await req.json(); } catch (e) { throw new CalError(400, 'Bad body'); }
    if (path === '/admin/api/cal') {
      const { v } = await calEdit(env, (list) => {
        const old = b.id ? list.find((x) => x.id === b.id) : null;
        if (b.id && !old) throw new CalError(404, 'That entry no longer exists');
        /* base: the entry's ver as the editor opened it; another change of it since refuses this one */
        if (old && b.base != null && +b.base !== verOf(old)) throw new CalError(409, 'Someone else changed this entry since you opened it. Reload it to see their change, then make yours again.', { current: withVer(old) });
        const v = cleanItem(b, old, who), keep = old ? list : calFit(list, Date.now());
        v.ver = Math.max(Date.now(), verOf(old) + 1);
        return { v, list: [...keep.filter((x) => x.id !== v.id), v] };
      });
      await remindJob(env, v);
      return jsonRes({ ok: true, item: v });
    }
    if (path === '/admin/api/cal/vam') {
      const id = Math.round(+b.id); if (!(id > 0)) throw new CalError(400, 'Not a vAMSYS event');
      const note = text(b.note, 1000);
      const { vam } = await calEdit(env, (list, vam) => {
        if (!b.hide && !note) delete vam[id]; else vam[id] = { hide: !!b.hide, note, at: Date.now(), by: who };
        return { vam };
      });
      return jsonRes({ ok: true, vam: vam[id] || null });
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ error: e.message || 'Error', ...(e.current ? { current: e.current } : {}) }, e.status || 500); }
}

/* ---------- The ops ledger (Workers Paid, Nov 2026): one Durable Object class, an instance per thing kept ----------
   Two things that many writers change at once, from any isolate and any location (the minute's cron, the jobs queue's
   consumer, staff on /admin), and that KV alone cannot keep straight: a KV read can be a minute behind another
   location's write, and two read-change-writes of one key meet in the middle. Here every change is made one after
   another (serial), in the object's own storage, which every caller sees the same at once. Two instances, so neither
   waits behind the other:
     - "aoc": the AOC index (aoc.js). The object's storage is the truth: a change is committed there first, then the
       whole list is copied to KV (aoc:v1:index) for the readers (the EFB, /admin), outside the serial section and one
       copy after another, each the latest; a copy that fails is tried again from the object's alarm, and the next
       change copies it anyway, so KV is at most a little behind. The first use seeds the list from KV, and that
       read may be up to a minute old (KV's cache where the object runs), so nothing is written to KV for SEED_WAIT
       after it: the first copy reads KV again once that cache has run out, merges in what the seed missed (by id,
       leaving out what was deleted here) and only then writes. For SEED_MERGE every copy merges like this, which also
       keeps what an isolate still on the old code wrote straight to KV during the deploy (one that writes between a
       copy's read and its write can still be lost: a few minutes, once).
     - "stands": stand holds (stands.js): the stand each flight was given, per airport, with its time, so two runs that
       read different copies of the KV gate log never give two arrivals the same stand around the same time.
     - "doc:<name>" (Dec 2026): one instance for each document that is read, changed and written back whole (DOCS
       below): "ooo" the OOOI watch and log, "cal" the calendar, "roles" the admin's roles, "aoctpl" the wording of
       the automatic AOC messages, "plan" the gate plan, "disp" the dispatch release's policy and the log of its
       checks (dispatch.js, written by staff and by every check in the crew object), and since the admin review "docs"
       the documents' index, "jpch" / "cnch" the AIP charts' indexes, "cnaip" / "jpaip" the AIP data sets' AIRAC
       indexes, "mail" Polaris Mail's index and "settings" its settings. A change is made on the document as this object has it, never
       on a KV copy: docEdit reads it (docGet: { v, ver }), changes it and hands it back with the version it read
       (docPut). One that another change beat to it is refused (stale), and docEdit makes it again on the newer
       document, so every change is made on the last one and none is lost; a check made in the change (the gate
       plan's base, "keep one administrator") is made again on the newer one too. The OOOI cron's change has a call
       of its own (oooPut), never made twice (it sends arrival reports on the way): it keeps the delay reasons staff
       gave meanwhile, and is refused only when another run of the cron wrote after it read. KV keeps a copy of each
       part for its readers, written as the AOC list is (after the change, outside the serial section, tried again
       from the alarm). The first use seeds the document from KV, and that read may be a minute old: nothing is
       written to KV for SEED_WAIT, then KV is read again and what it gained or lost since the seed (what the seed
       missed, or an isolate still on the old code wrote) is merged in item by item, a change made here winning.
   Storage (aoc): aoc -> [message], aocVer / aocKvVer (the list's version, and the one KV has), aocSeed (when seeded),
   aocDel -> { id: t } deleted while merging, aocFail -> { n, since, off } the KV copy's failed tries. Readers of the
   list (the EFB, ACCEPT, /admin) ask this object (aocList), not KV. Storage (stands): hold:<ICAO> -> [{ k, stand, eta, t }].
   Storage (doc:<name>): doc (its name), p:<KV key> -> each part (null: not in KV), ver / full (its version, and the
   last that wrote it over whole: oooPut's watch list, the seed's merge), keyVer / kvVer -> { KV key: ver } (when each part last
   changed, and what KV has), seedAt, b:<KV key> the seed (until merged), fail (as aocFail).
   Without the binding (LEDGER) callers use KV, as before. */
import { kvJson, plainObj, queue } from './kvread.js';

const GIVE_UP_MS = 3600_000;
const AOC_KV = 'aoc:v1:index', HOLD_KEEP = 24 * 3600_000, SEED_WAIT = 90_000, SEED_MERGE = 30 * 60_000, RETRY_MS = [2_000, 10_000, 30_000, 120_000];
class LedgerError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
const AOC_DOWN = 'AOC messages are temporarily unavailable; please try again', DOC_DOWN = 'This is temporarily unavailable; please try again';

/* the documents (doc:<name>): their KV keys, and how each part is split into items for the seed's merge: a list by its
   items' id (kept in its order), an object by its keys (deep: those keys' own keys too, a person or a role each) */
const OOO_LIVE = 'ooo:v1:live', OOO_LOG = 'ooo:v1:log', COLL = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
/* a document's name, or a part's KV key, is looked up among the table's own names only ("constructor" is none) */
const docOf = (name) => (typeof name === 'string' && Object.hasOwn(DOCS, name) ? DOCS[name] : null);
export const DOCS = {
  ooo: { [OOO_LIVE]: {}, [OOO_LOG]: { id: (x) => x.k + '|' + x.first, sort: (a, b) => (b.done || 0) - (a.done || 0) } },
  cal: { 'cal:v1:index': { id: (x) => x.id, sort: (a, b) => a.s - b.s }, 'cal:v1:vam': {} },
  roles: { 'admin:v1:roles': { deep: ['people', 'roles'] } },
  aoctpl: { 'aoc:v1:tpl': { deep: ['m'] } },
  plan: { 'stands:v1:plan': {} },
  /* (Dec 2026, the admin review) Polaris documents' index (docs.js), in its order: folder, then title */
  docs: { 'docs:v1:index': { id: (x) => x.id, sort: (a, b) => COLL.compare(a.folder || '', b.folder || '') || COLL.compare(a.title || '', b.title || '') } },
  /* the AIP charts' indexes (jpcharts.js: an aerodrome each) and the AIP data sets' AIRAC indexes (cnaip.js) */
  jpch: { 'jpch:v1:idx': { deep: ['apts'] } },
  cnch: { 'cnch:v1:idx': { deep: ['apts'] } },
  cnaip: { 'cnaip:v1:idx': {} },
  jpaip: { 'jpaip:v1:idx': {} },
  /* Polaris Mail's index and the mail settings (mail.js), newest first */
  mail: { 'mail:v1:index': { id: (x) => x.id, sort: (a, b) => (b.sendAt || b.t || 0) - (a.sendAt || a.t || 0) } },
  settings: { 'admin:v1:settings': {} },
  /* the dispatch release's policy and its log of checks (dispatch.js); an entry from before the ledger has no id */
  disp: { 'disp:v1:policy': {}, 'disp:v1:log': { id: (x) => x.id || [x.t, x.u, x.bid, x.key, x.res].join('|'), sort: (a, b) => (b.t || 0) - (a.t || 0) } },
};
const shapeOf = (sp) => (sp.id ? 'array' : 'object'), SEP = '\u0000';
/* a part is one value in the object's storage, 2 MB at most: what would not fit is refused (never half written) */
const DOC_BYTES = 1_900_000;
const sizeOf = (x) => { const s = JSON.stringify(x) || ''; return s.length * 3 <= DOC_BYTES ? s.length : new TextEncoder().encode(s).length; };
function items(sp, v) {
  const M = new Map(); if (v == null) return M;
  if (sp.id) { for (const x of v) if (x) M.set(String(sp.id(x)), x); return M; }
  for (const [k, x] of Object.entries(v)) {
    if (sp.deep && sp.deep.includes(k) && plainObj(x)) { M.set('d' + SEP + k, true); for (const [j, y] of Object.entries(x)) M.set('d' + SEP + k + SEP + j, y); }
    else M.set('k' + SEP + k, x);
  }
  return M;
}
function build(sp, M) {
  if (sp.id) return [...M.values()].sort(sp.sort);
  const o = {};
  for (const [id, x] of M) { const [t, k, j] = id.split(SEP); if (t === 'k') o[k] = x; else if (j === undefined) o[k] = o[k] || {}; else (o[k] = o[k] || {})[j] = x; }
  return o;
}
/* the seed's merge, for one part: b the seed, o this object's, t KV's now. What KV gained, changed or lost since the
   seed is taken, item by item, unless this object changed the same item: its change stands. -> { v, took } */
export function merge3(sp, b, o, t) {
  const S = (x) => JSON.stringify(x);
  if (t == null) return b != null && S(o) === S(b) ? { v: null, took: true } : { v: o, took: false };   // the key gone from KV
  const B = items(sp, b), O = items(sp, o), T = items(sp, t), R = new Map(O); let took = false;
  for (const id of new Set([...B.keys(), ...T.keys()])) {
    if (S(O.get(id)) !== S(B.get(id)) || S(T.get(id)) === S(B.get(id))) continue;
    took = true; if (T.has(id)) R.set(id, T.get(id)); else R.delete(id);
  }
  return { v: took ? build(sp, R) : o, took };
}

export class OpsLedger {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.tail = Promise.resolve(); this.kvTail = Promise.resolve(); }
  /* one change after another: the next starts once the last has finished or failed. Only this object's own storage
     is used inside, never KV and never a wait, so nothing here holds the others up for long */
  serial(fn) { const p = this.tail.then(fn); this.tail = p.then(() => {}, () => {}); return p; }
  async fetch(req) {
    let a; try { a = await req.json(); } catch (e) { return J({ error: 'Bad call' }, 400); }
    try {
      switch (a.op) {
        case 'aocIdx': { const r = await this.serial(() => this.aocIdx(a)); if (r.ok) await this.copy(); return J(r); }
        case 'aocHas': return J(await this.serial(() => this.aocHas(a)));
        case 'aocList': return J({ list: await this.serial(() => this.aocList()) });
        case 'standHolds': return J(await this.serial(() => this.holds(a)));
        case 'standHold': return J(await this.serial(() => this.hold(a)));
        case 'docGet': return J(await this.serial(() => this.docGet(a)));
        case 'docPut': case 'oooPut': { const r = await this.serial(() => (a.op === 'docPut' ? this.docPut(a) : this.oooPut(a))); if (r.ok) r.kvSynced = (await this.copyDoc()) === true; return J(r); }
        default: return J({ error: 'Unknown call' }, 400);
      }
    } catch (e) { return J({ error: (e && e.message) || 'Error' }, (e && e.status) || 500); }
  }
  /* a KV copy that failed, tried again (a document's: also its seed's merge, once due) */
  async alarm() { if (await this.ctx.storage.get('doc')) await this.copyDoc(); else await this.copy(); }

  /* ---- the AOC index ---- */
  async aocList() {
    const L = await this.ctx.storage.get('aoc');
    if (Array.isArray(L)) return L;
    /* the first time: what KV has (a storage error is an error, never an empty list kept over every message); what
       this read may have missed is merged in by the copies of the next SEED_MERGE */
    const seed = (await kvJson(this.env.STORE, AOC_KV, { shape: 'array', msg: AOC_DOWN, Err: LedgerError })) || [];
    await this.ctx.storage.put({ aoc: seed, aocVer: 1, aocKvVer: 0, aocSeed: Date.now(), aocDel: {} });
    /* whichever call seeded it (a send, or only a reader's aocList), the alarm merges what the seed missed once KV's
       cache has run out, and copies the list back (copy() is never called from in here: this runs inside serial) */
    await this.ctx.storage.setAlarm(Date.now() + SEED_WAIT);
    return seed;
  }
  /* { add: [message], del: [id], max } -> { ok, n } | { missing: true } (a delete of a message not there): committed
     here; the KV copy follows (copy) */
  async aocIdx(a) {
    const L = await this.aocList(), add = Array.isArray(a.add) ? a.add.filter((m) => m && m.id) : [], del = new Set(Array.isArray(a.del) ? a.del.map(String) : []);
    /* in the merge window a message may be in KV and not here yet (the seed read missed it): its delete is kept
       (aocDel) so the merge never brings it back, and it is a success, not "no longer exists" */
    const merging = Date.now() - ((await this.ctx.storage.get('aocSeed')) || 0) < SEED_MERGE;
    if (del.size && !merging && !L.some((m) => del.has(m.id))) return { missing: true };
    const ids = new Set(add.map((m) => m.id));
    const next = [...add, ...L.filter((m) => m && !del.has(m.id) && !ids.has(m.id))].sort((x, y) => y.t - x.t).slice(0, this.max(a.max));
    const ver = ((await this.ctx.storage.get('aocVer')) || 0) + 1, put = { aoc: next, aocVer: ver };
    if (del.size && merging) { const d = (await this.ctx.storage.get('aocDel')) || {}; for (const id of del) d[id] = Date.now(); put.aocDel = d; }
    await this.ctx.storage.put(put);
    if (a.max) this.lastMax = this.max(a.max);
    return { ok: true, n: next.length };
  }
  max(m) { return Math.max(1, Math.min(1000, +m || this.lastMax || 300)); }
  /* the latest list to KV, one copy after another (each writes what is latest when it starts). Waits nowhere: a copy
     that fails sets the alarm to try again a little later, and any later change copies it too. */
  copy() { const p = this.kvTail.then(() => this.copyNow()); this.kvTail = p.then(() => {}, () => {}); return p; }
  async copyNow() {
    const st = this.ctx.storage;
    try {
      const seed = (await st.get('aocSeed')) || 0;
      if (Date.now() - seed < SEED_WAIT) { await st.setAlarm(seed + SEED_WAIT); return; }   // the seed read may be stale: not yet
      if (Date.now() - seed < SEED_MERGE) {
        /* still after the seed: what KV has now, merged in (a read that fails leaves KV as it is for now) */
        const kvL = await kvJson(this.env.STORE, AOC_KV, { shape: 'array', msg: AOC_DOWN, Err: LedgerError });
        await this.serial(() => this.mergeIn(kvL || []));
      }
      const [ver, kvVer] = [(await st.get('aocVer')) || 0, (await st.get('aocKvVer')) || 0];
      if (ver <= kvVer) { await this.copyOk(); return; }
      const L = (await st.get('aoc')) || [];
      await this.env.STORE.put(AOC_KV, JSON.stringify(L));
      if (((await st.get('aocKvVer')) || 0) < ver) await st.put('aocKvVer', ver);
      await this.copyOk();
      if (((await st.get('aocVer')) || 0) > ver) await st.setAlarm(Date.now() + 500);   // changed meanwhile: copy again
    } catch (e) { await this.later('aocFail', e); }
  }
  /* the tries are kept in storage (the object may sleep between them): 2 s, 10 s, 30 s, then every 2 minutes, for an
     hour; then no more alarms (logged once), and the next change tries again */
  async later(fk, e) {
    const st = this.ctx.storage, f = (await st.get(fk).catch(() => null)) || { n: 0, since: Date.now() };
    f.n++;
    if (Date.now() - f.since > GIVE_UP_MS) { if (!f.off) { f.off = 1; console.warn('[ledger] KV copy failing for an hour: left to the next change', e && e.message); } }
    else console.warn('[ledger] KV copy', e && e.message);
    await st.put(fk, f).catch(() => {});
    if (!f.off) await st.setAlarm(Date.now() + RETRY_MS[Math.min(f.n - 1, RETRY_MS.length - 1)]).catch(() => {});
  }
  async copyOk(fk = 'aocFail') { if (await this.ctx.storage.get(fk)) await this.ctx.storage.delete(fk); }
  /* KV's messages that this list lacks (not deleted here) are taken in */
  async mergeIn(kvL) {
    const L = await this.aocList(), have = new Set(L.map((m) => m.id)), del = (await this.ctx.storage.get('aocDel')) || {};
    const more = kvL.filter((m) => m && m.id && !have.has(m.id) && !del[m.id]);
    if (!more.length) return;
    const next = [...L, ...more].sort((x, y) => y.t - x.t).slice(0, this.max());
    await this.ctx.storage.put({ aoc: next, aocVer: ((await this.ctx.storage.get('aocVer')) || 0) + 1 });
  }
  /* is there an automatic message of this kind to this callsign, sent at `since` or later? */
  async aocHas(a) {
    const L = await this.aocList();
    return { has: L.some((m) => m && m.by === 'AUTO' && m.auto === a.kind && m.t >= +a.since && m.to && m.to.cs === a.cs) };
  }

  /* ---- the documents (doc:<name>) ---- */
  /* the document's parts as kept here, { KV key: value }; the first time, seeded from KV. A read that fails is an
     error and nothing is kept: never an empty document written back over what KV has (kvread.js) */
  async docLoad(name) {
    const D = docOf(name), st = this.ctx.storage, v = {}; if (!D) throw new LedgerError(400, 'No such document');
    const have = await st.get('doc');
    if (have && have !== name) throw new LedgerError(400, 'Not this document');
    if (have) {
      for (const k of Object.keys(D)) { const x = await st.get('p:' + k); if (x === undefined) throw new LedgerError(500, 'The ledger has lost a part of ' + name); v[k] = x; }
      return v;
    }
    const put = { doc: name, seedAt: Date.now(), ver: 1, full: 1, keyVer: {}, kvVer: {} };
    for (const [k, sp] of Object.entries(D)) {
      v[k] = await kvJson(this.env.STORE, k, { shape: shapeOf(sp), msg: DOC_DOWN, Err: LedgerError });
      /* bigger in KV than this object can keep: not seeded (503, logged), nothing kept and KV left as it is, so its
         readers go on as before and the next use seeds once KV has been made smaller (nothing is cut to fit) */
      const n = sizeOf(v[k]); if (n > DOC_BYTES) { console.warn('[ledger] ' + k + ' is ' + n + ' bytes, more than the ledger keeps: not seeded; make it smaller in KV'); throw new LedgerError(503, DOC_DOWN); }
      put['p:' + k] = v[k]; put['b:' + k] = v[k];
    }
    await this.ctx.storage.put(put);
    /* the merge with KV as it is once its cache has run out (copyDoc), whatever call seeded it */
    await st.setAlarm(Date.now() + SEED_WAIT);
    return v;
  }
  /* { doc, parts? } -> { v: { KV key: value }, ver } */
  async docGet(a) {
    const v = await this.docLoad(a.doc), ks = Array.isArray(a.parts) ? a.parts.filter((k) => typeof k === 'string' && Object.hasOwn(v, k)) : Object.keys(v);
    return { v: Object.fromEntries(ks.map((k) => [k, v[k]])), ver: await this.ctx.storage.get('ver') };
  }
  /* { doc, ver (as docGet gave it), v: { KV key: value } } -> { ok, ver } | { stale: true } (changed since ver) */
  async docPut(a) {
    const v = await this.docLoad(a.doc), D = docOf(a.doc);
    if (+a.ver !== (await this.ctx.storage.get('ver'))) return { stale: true };
    const put = {};
    for (const [k, x] of Object.entries(plainObj(a.v) ? a.v : {})) {
      if (!Object.hasOwn(D, k) || !(D[k].id ? Array.isArray(x) : plainObj(x))) throw new LedgerError(400, 'Not a part of ' + a.doc + ': ' + k);
      put[k] = x;
    }
    return { ok: true, ver: await this.docCommit(v, put, false) };
  }
  /* the parts that changed are kept, under a new version (full: written over whole, which a cron run that read before
     may not write over: oooPut); nothing changed, nothing is */
  async docCommit(v, put, full) {
    const st = this.ctx.storage, ver = (await st.get('ver')) || 0, kv = (await st.get('keyVer')) || {}, w = {};
    for (const [k, x] of Object.entries(put)) if (JSON.stringify(x) !== JSON.stringify(v[k])) { if (sizeOf(x) > DOC_BYTES) throw new LedgerError(413, k + ' would be too large to keep'); w['p:' + k] = x; kv[k] = ver + 1; }
    if (!Object.keys(w).length) return ver;
    await st.put({ ...w, keyVer: kv, ver: ver + 1, ...(full ? { full: ver + 1 } : {}) });
    return ver + 1;
  }
  /* the OOOI cron's minute (ooo.js): { base (the ver it read), live?: the watch list, add?: [flights finished], now,
     keep, max }. Refused (stale) when another run of the cron wrote after base. A delay reason staff gave since
     (docEdit, with reasonAt) is kept on the row it was given to, in the watch list or in the log */
  async oooPut(a) {
    const v = await this.docLoad('ooo');
    if (((await this.ctx.storage.get('full')) || 0) > +a.base) return { stale: true };
    const live = v[OOO_LIVE] || {}, log = v[OOO_LOG] || [], id = (r) => r.k + '|' + r.first, why = new Map();
    for (const r of [...Object.values(live), ...log]) if (r && r.first && r.reasonAt && !(why.has(id(r)) && why.get(id(r)).reasonAt >= r.reasonAt)) why.set(id(r), r);
    const keep = (r) => { const w = r && r.first && why.get(id(r)); if (w && w.reasonAt > (r.reasonAt || 0)) Object.assign(r, { reason: w.reason, reasonBy: w.reasonBy, reasonAt: w.reasonAt }); return r; };
    const put = {};
    if (Array.isArray(a.add) && a.add.length) {
      const add = a.add.filter((r) => r && r.k).map(keep), ids = new Set(add.map(id)), now = +a.now || Date.now(), ms = +a.keep || 90 * 86400_000;
      put[OOO_LOG] = [...add, ...log.filter((r) => r && !ids.has(id(r)))].filter((r) => now - (r.in || r.done) < ms).slice(0, Math.max(1, +a.max || 2000));
    }
    if (plainObj(a.live)) { for (const r of Object.values(a.live)) keep(r); put[OOO_LIVE] = a.live; }
    return { ok: true, ver: await this.docCommit(v, put, !!put[OOO_LIVE]) };
  }
  /* each part that changed to KV, one copy after another, as copy() does for the AOC list. The first after the seed's
     SEED_WAIT merges KV in first (docMerge); until then nothing is written to KV. -> true once KV has every part as
     this object has it (docPut answers it as kvSynced: until then a caller deletes nothing the KV copy still names) */
  copyDoc() { const p = this.kvTail.then(() => this.copyDocNow()); this.kvTail = p.then(() => {}, () => {}); return p; }
  async copyDocNow() {
    const st = this.ctx.storage, D = docOf(await st.get('doc')); if (!D) return false;
    try {
      const seed = (await st.get('seedAt')) || 0;
      if (Date.now() - seed < SEED_WAIT) { await st.setAlarm(seed + SEED_WAIT); return false; }
      if ((await st.get('b:' + Object.keys(D)[0])) !== undefined) {
        const t = {}; for (const [k, sp] of Object.entries(D)) t[k] = await kvJson(this.env.STORE, k, { shape: shapeOf(sp), msg: DOC_DOWN, Err: LedgerError });
        await this.serial(() => this.docMerge(t));
      }
      const ver = await st.get('ver'), want = (await st.get('keyVer')) || {};
      for (const k of Object.keys(D)) {
        const has = (await st.get('kvVer')) || {}; if ((want[k] || 0) <= (has[k] || 0)) continue;
        const x = await st.get('p:' + k);
        if (x != null) await this.env.STORE.put(k, JSON.stringify(x));   // null: KV has none either (never "null" written)
        const now = (await st.get('kvVer')) || {}; now[k] = Math.max(now[k] || 0, want[k]); await st.put('kvVer', now);
      }
      await this.copyOk('fail');
      if (((await st.get('ver')) || 0) > ver) await st.setAlarm(Date.now() + 500);   // changed meanwhile: copy again
      return true;
    } catch (e) { await this.later('fail', e); return false; }
  }
  /* t: KV's parts now, read once the seed's KV cache has run out (merge3); the seed is then let go */
  async docMerge(t) {
    const st = this.ctx.storage, name = await st.get('doc'), D = docOf(name), v = await this.docLoad(name), put = {};
    for (const [k, sp] of Object.entries(D)) {
      const b = await st.get('b:' + k); if (b === undefined) return;   // merged already
      const m = merge3(sp, b, v[k], t[k]); if (m.took) put[k] = m.v;
    }
    await this.docCommit(v, put, true);
    for (const k of Object.keys(D)) await st.delete('b:' + k);
  }

  /* ---- stand holds ---- */
  async holdList(apt) { const L = await this.ctx.storage.get('hold:' + apt); return Array.isArray(L) ? L : []; }
  /* { apt } -> { holds: [{ k, stand, eta }] } of the last day and what is to come */
  async holds(a) {
    const apt = String(a.apt || '').toUpperCase(), now = Date.now();
    return { holds: (await this.holdList(apt)).filter((h) => h.eta > now - HOLD_KEEP).map(({ k, stand, eta }) => ({ k, stand, eta })) };
  }
  /* { apt, stand (as stands.js writes it, normalised), k (the flight), eta, gap, force } -> { ok } | { ok: false, by }:
     taken when another flight holds the same stand within gap ms of eta; force (staff) holds it anyway. A flight holds
     one stand per airport: a new hold replaces its last. */
  async hold(a) {
    const apt = String(a.apt || '').toUpperCase(), stand = String(a.stand || ''), k = String(a.k || ''), eta = Math.round(+a.eta) || 0, gap = Math.max(0, +a.gap || 0), now = Date.now();
    if (!/^[A-Z0-9]{3,4}$/.test(apt) || !stand || !k || !eta) throw new LedgerError(400, 'Bad hold');
    const L = (await this.holdList(apt)).filter((h) => h.eta > now - HOLD_KEEP);
    const other = L.find((h) => h.k !== k && h.stand === stand && Math.abs(h.eta - eta) < gap);
    if (other && !a.force) return { ok: false, by: other.k };
    await this.ctx.storage.put('hold:' + apt, [...L.filter((h) => h.k !== k), { k, stand, eta, t: now }].slice(-500));
    return { ok: true };
  }
}

/* ---- callers: a document's ops go to its own instance ("doc:" + its name), the stand ops to "stands", the rest to
   "aoc" ---- */
export const hasLedger = (env) => !!(env && env.LEDGER && typeof env.LEDGER.idFromName === 'function');
export async function ledger(env, a) {
  if (a.doc && !docOf(a.doc)) throw new LedgerError(400, 'No such document');
  const name = a.doc ? 'doc:' + a.doc : /^stand/.test(String(a.op)) ? 'stands' : 'aoc';
  const r = await env.LEDGER.get(env.LEDGER.idFromName(name)).fetch('https://ledger/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new LedgerError(r.status, j.error || 'Not available right now');
  return j;
}

/* A change to a document (DOCS), one after another with every other change to it from any isolate. fn(v) gets its
   parts { KV key: value, null while there is none } and returns { put: { KV key: new value }, ... } (no put: nothing
   to change); what it returns is the answer. Through the ledger, fn is run again on the newer document when another
   change beat it there, so it must only work out the change (send nothing, write nothing), and may throw (a 404, a
   409) as the module does. Without the ledger: KV, read and written here, one change after another in this isolate.
   A document that cannot be read or kept is o.Err (the module's error class) 503 o.msg, never a change made on an
   empty one. A change made (put) is answered with kvSynced: whether KV's copy, which the pilots' side reads, has it
   yet (not during the seed's SEED_WAIT, nor while a copy fails and waits for the alarm). Until it has, what the old
   document named (a file's pieces, attachments, cells, PDFs) is not deleted at once: the KV copy still sends pilots
   to it. The caller leaves it to a later clean-up (kvRetire, a sweep by age, a deferred list). */
const LOCAL = new WeakMap();   // per KV binding (an isolate's): { doc: queue }
export async function docEdit(env, doc, fn, o = {}) {
  const Err = o.Err || LedgerError, msg = o.msg || DOC_DOWN, D = docOf(doc);
  if (!D) throw new Err(500, 'No such document: ' + doc);
  const synced = (r, s) => { if (r && typeof r === 'object' && r.put) r.kvSynced = s; return r; };
  if (!hasLedger(env)) {
    let q = LOCAL.get(env.STORE); if (!q) LOCAL.set(env.STORE, (q = Object.create(null)));
    return (q[doc] = q[doc] || queue())(async () => {
      const v = {}; for (const [k, sp] of Object.entries(D)) v[k] = await kvJson(env.STORE, k, { shape: shapeOf(sp), msg, Err });
      const r = await fn(v);
      for (const [k, x] of Object.entries((r && r.put) || {})) await env.STORE.put(k, JSON.stringify(x));
      return synced(r, true);
    });
  }
  const call = async (a) => { try { return await ledger(env, a); } catch (e) { console.warn('[ledger ' + doc + ']', e && e.message); throw new Err(503, msg); } };
  for (let i = 0; i < 8; i++) {
    const { v, ver } = await call({ op: 'docGet', doc });
    const r = await fn(v);
    if (!r || !r.put) return r;
    const p = await call({ op: 'docPut', doc, ver, v: r.put });
    if (p.ok) return synced(r, p.kvSynced === true);
  }
  console.warn('[ledger ' + doc + '] beaten eight times in a row'); throw new Err(503, msg);
}
/* KV values a document named and no longer does, let go later instead of now (docEdit's kvSynced false): each is
   written again with an expiry, so KV deletes it by itself once the copy has long caught up (an hour). One that is
   gone already, or that cannot be read or written, is left (a sweep, or the next clean-up, takes it) */
export const RETIRE_S = 3600;
export async function kvRetire(kv, keys, ttl = RETIRE_S) {
  for (const k of keys) {
    try {
      const r = typeof kv.getWithMetadata === 'function' ? await kv.getWithMetadata(k, 'arrayBuffer') : { value: await kv.get(k, 'arrayBuffer'), metadata: null };
      if (r && r.value != null) await kv.put(k, r.value, { expirationTtl: ttl, ...(r.metadata ? { metadata: r.metadata } : {}) });
    } catch (e) { console.warn('[retire] ' + k, e && e.message); }
  }
}
/* a document as the ledger has it now: { v: { KV key: value }, ver } (throws when it does not answer) */
export const docRead = (env, doc, parts) => ledger(env, { op: 'docGet', doc, ...(parts ? { parts } : {}) });
/* what an admin page is shown of a document (Dec 2026): the ledger's, which is the latest (KV can be a minute behind
   another location's change); without the ledger, or while it does not answer, KV's (fresh: false then, so nothing
   is deleted on its word: docs.js's sweep). -> { v: { KV key: value, null while there is none }, fresh }. A KV read
   that fails is o.Err 503 o.msg (kvread.js), never an empty document shown */
export async function docView(env, doc, o = {}) {
  const Err = o.Err || LedgerError, msg = o.msg || DOC_DOWN, D = docOf(doc);
  if (!D) throw new Err(500, 'No such document: ' + doc);
  if (hasLedger(env)) {
    try { const r = await docRead(env, doc); return { v: r.v || {}, fresh: true }; }
    catch (e) { console.warn('[ledger ' + doc + '] read', e && e.message); }
  }
  const v = {}; for (const [k, sp] of Object.entries(D)) v[k] = await kvJson(env.STORE, k, { shape: shapeOf(sp), msg, Err });
  return { v, fresh: !hasLedger(env) };
}

/* ---------- The ops ledger (Workers Paid, Nov 2026): one Durable Object class, two instances ----------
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
   Storage (aoc): aoc -> [message], aocVer / aocKvVer (the list's version, and the one KV has), aocSeed (when seeded),
   aocDel -> { id: t } deleted while merging, aocFail -> { n, since, off } the KV copy's failed tries. Readers of the
   list (the EFB, ACCEPT, /admin) ask this object (aocList), not KV. Storage (stands): hold:<ICAO> -> [{ k, stand, eta, t }].
   Without the binding (LEDGER) callers use KV, as before. */
import { kvJson } from './kvread.js';

const GIVE_UP_MS = 3600_000;
const AOC_KV = 'aoc:v1:index', HOLD_KEEP = 24 * 3600_000, SEED_WAIT = 90_000, SEED_MERGE = 30 * 60_000, RETRY_MS = [2_000, 10_000, 30_000, 120_000];
class LedgerError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
const AOC_DOWN = 'AOC messages are temporarily unavailable; please try again';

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
        default: return J({ error: 'Unknown call' }, 400);
      }
    } catch (e) { return J({ error: (e && e.message) || 'Error' }, (e && e.status) || 500); }
  }
  /* a KV copy that failed, tried again */
  async alarm() { await this.copy(); }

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
    } catch (e) {
      /* the tries are kept in storage (the object may sleep between them): 2 s, 10 s, 30 s, then every 2 minutes,
         for an hour; then no more alarms (logged once), and the next change tries again */
      const f = (await st.get('aocFail').catch(() => null)) || { n: 0, since: Date.now() };
      f.n++;
      if (Date.now() - f.since > GIVE_UP_MS) { if (!f.off) { f.off = 1; console.warn('[ledger] KV copy failing for an hour: left to the next change', e && e.message); } }
      else console.warn('[ledger] KV copy', e && e.message);
      await st.put('aocFail', f).catch(() => {});
      if (!f.off) await st.setAlarm(Date.now() + RETRY_MS[Math.min(f.n - 1, RETRY_MS.length - 1)]).catch(() => {});
    }
  }
  async copyOk() { if (await this.ctx.storage.get('aocFail')) await this.ctx.storage.delete('aocFail'); }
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

/* ---- callers: the stand ops go to the "stands" instance, the rest to "aoc" ---- */
export const hasLedger = (env) => !!(env && env.LEDGER && typeof env.LEDGER.idFromName === 'function');
export async function ledger(env, a) {
  const name = /^stand/.test(String(a.op)) ? 'stands' : 'aoc';
  const r = await env.LEDGER.get(env.LEDGER.idFromName(name)).fetch('https://ledger/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new LedgerError(r.status, j.error || 'Not available right now');
  return j;
}

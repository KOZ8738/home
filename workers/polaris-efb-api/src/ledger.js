/* ---------- The ops ledger (Workers Paid, Nov 2026): one Durable Object named "ops" ----------
   Two things that many writers change at once, from any isolate and any location (the minute's cron, the jobs queue's
   consumer, staff on /admin), and that KV alone cannot keep straight: a KV read can be a minute behind another
   location's write, and two read-change-writes of one key meet in the middle. Here every change is made one after
   another (serial), in this object's own storage, which every caller sees the same at once.
     - The AOC index (aoc.js): the messages are kept here and the whole list is written to KV (aoc:v1:index) after each
       change, in order, so the EFB and /admin go on reading KV as before. Seeded once from KV.
     - Stand holds (stands.js): the stand each flight was given, per airport, with its time, so two runs that read
       different copies of the KV gate log never give two arrivals the same stand around the same time.
   Storage: aoc -> [message], hold:<ICAO> -> [{ k, stand, eta, t }]. Without the binding (LEDGER) callers use KV, as
   before. */
import { kvJson } from './kvread.js';

const AOC_KV = 'aoc:v1:index', HOLD_KEEP = 24 * 3600_000;
class LedgerError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class OpsLedger {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.tail = Promise.resolve(); }
  /* one change after another: the next starts once the last has finished or failed */
  serial(fn) { const p = this.tail.then(fn); this.tail = p.then(() => {}, () => {}); return p; }
  async fetch(req) {
    let a; try { a = await req.json(); } catch (e) { return J({ error: 'Bad call' }, 400); }
    try {
      switch (a.op) {
        case 'aocIdx': return J(await this.serial(() => this.aocIdx(a)));
        case 'aocHas': return J(await this.serial(() => this.aocHas(a)));
        case 'standHolds': return J(await this.serial(() => this.holds(a)));
        case 'standHold': return J(await this.serial(() => this.hold(a)));
        default: return J({ error: 'Unknown call' }, 400);
      }
    } catch (e) { return J({ error: (e && e.message) || 'Error' }, (e && e.status) || 500); }
  }

  /* ---- the AOC index ---- */
  async aocList() {
    let L = await this.ctx.storage.get('aoc');
    if (Array.isArray(L)) return L;
    /* the first time: what KV has (a storage error is an error, never an empty list kept over every message) */
    L = (await kvJson(this.env.STORE, AOC_KV, { shape: 'array', msg: 'AOC messages are temporarily unavailable; please try again', Err: LedgerError })) || [];
    await this.ctx.storage.put('aoc', L);
    return L;
  }
  /* { add: [message], del: [id], max } -> { ok, n } | { missing: true } (a delete of a message not there). KV is
     written first: if it fails nothing changes here and the caller hears of it, so nothing is half sent. */
  async aocIdx(a) {
    const L = await this.aocList(), add = Array.isArray(a.add) ? a.add.filter((m) => m && m.id) : [], del = new Set(Array.isArray(a.del) ? a.del.map(String) : []);
    if (del.size && !L.some((m) => del.has(m.id))) return { missing: true };
    const ids = new Set(add.map((m) => m.id));
    const next = [...add, ...L.filter((m) => m && !del.has(m.id) && !ids.has(m.id))].sort((x, y) => y.t - x.t).slice(0, Math.max(1, Math.min(1000, +a.max || 300)));
    const body = JSON.stringify(next);
    /* KV takes about one write a second to the same key */
    for (let i = 0; ; i++) { try { await this.env.STORE.put(AOC_KV, body); break; } catch (e) { if (i >= 2) throw new LedgerError(503, 'AOC messages are temporarily unavailable; please try again'); await sleep(1100 * (i + 1)); } }
    await this.ctx.storage.put('aoc', next);
    return { ok: true, n: next.length };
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

/* ---- callers ---- */
export const hasLedger = (env) => !!(env && env.LEDGER && typeof env.LEDGER.idFromName === 'function');
export async function ledger(env, a) {
  const r = await env.LEDGER.get(env.LEDGER.idFromName('ops')).fetch('https://ledger/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new LedgerError(r.status, j.error || 'Not available right now');
  return j;
}

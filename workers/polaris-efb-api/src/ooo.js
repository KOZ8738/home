/* ---------- OOOI times and on-time performance ----------
   As an airline's ACARS reports OUT (off the gate), OFF (airborne), ON (landed) and IN (on the gate), the Worker writes
   down those four times for every Polaris flight it sees on vAMSYS or VATSIM, every minute (the same cron as the
   gate assignment, so a time is within about a minute). A flight is compared with its schedule (the vAMSYS booking,
   as the pilot checked in to it in the EFB, or as the flight map gives it): a departure is on time within 15 minutes
   of STD (OUT), an arrival within 15 minutes of STA (IN), as the industry counts it. Staff see the figures on /admin
   (On-time tab) and can give a late flight its delay reason (the IATA delay code groups).

   KV (STORE):  ooo:v1:live -> { [cs:dep:arr]: { k, cs, pilot, cid, name, dep, arr, ac, src, first, out, oe, off, on, in, std, sta, still, miss } }
                (off === 0: first seen already in the air, OFF not seen; OUT is then when it was first seen, oe: 1)
                ooo:v1:log  -> [the same, finished, with reason (reasonBy, reasonAt)] (90 days, at most 2000)
   Both are kept and changed in the ops ledger (ledger.js, its "doc:ooo" object, Dec 2026) and copied to KV for the
   readers (/admin, the queued arrival report): the cron reads the watch list from there and hands back what it made of
   it (oooPut), and a delay reason staff give goes in there too (docEdit), so neither writes the other's change back
   as it was before, even for another flight. Without the ledger, KV as before. */
import { docEdit, docRead, docView, hasLedger, ledger } from './ledger.js';
import { plainObj } from './kvread.js';
const LIVE = 'ooo:v1:live', LOG = 'ooo:v1:log', KEEP_MS = 90 * 86400_000, GONE_MS = 10 * 60_000;
/* arrival reports not handed over yet (deps.arrived said no, or failed): one KV key each, so runs that overlap never
   write over each other's, tried again every minute for an hour (and gone from KV after two):
   KV ooo:v1:inrq:<k>:<first> -> { r, at }. Should that key not be written either, the flight's own row stays in
   ooo:v1:live (pend), not yet finished, and is handed over from there the next minute. */
const INRQ = 'ooo:v1:inrq:', INRQ_MS = 3600_000;
export const DELAY_REASONS = [
  ['', 'Not given'], ['pax', '11–19 Passengers and baggage'], ['cargo', '21–29 Cargo and mail'], ['ramp', '31–39 Aircraft and ramp handling'],
  ['tech', '41–48 Technical and aircraft equipment'], ['damage', '51–58 Damage and EDP failure'], ['ops', '61–69 Flight operations and crew'],
  ['wx', '71–79 Weather'], ['atc', '81–89 ATC, airport and government'], ['react', '91–96 Reactionary'], ['misc', '97–99 Miscellaneous'], ['sim', '00–09 Simulator or network'],
];
const jsonRes = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
async function readLive(kv) { const v = await kv.get(LIVE, 'json'); return v && typeof v === 'object' ? v : {}; }
async function readLog(kv) { const v = await kv.get(LOG, 'json'); return Array.isArray(v) ? v : []; }
/* one finished flight from the log, by its key and when it was first seen (the queued arrival report, jobs.js) */
export async function oooRecord(env, k, first) { const kv = env && env.STORE; return kv ? (await readLog(kv)).find((r) => r.k === k && r.first === first) || null : null; }
const airborne = (f) => f.gs > 100 || (f.alt > 3000 && f.gs > 60);

/* one step of a flight: the stage only moves forward; returns true when something worth keeping changed. OUT needs a
   push or taxi phase, or moving (3 kt or more) on two samples in a row (a minute apart): one sample that moves (a
   nudge on the stand, a position glitch) is noted (mv) and forgotten when the next is still; OUT is then the time of
   the first of the two.
   A flight first seen already in the air (P1, Dec 2026): OFF stays 0 (not seen), and OUT is when it was first seen
   (oe: 1, estimated: it left the gate before then), so it has a departure time, a block time and an arrival report
   with its OUT, and is never shown as still at the gate. A row from before this (off 0, no OUT) gets it on its next
   step. */
export function oooStep(r, f, now) {
  const p = String(f.vphase || '').toLowerCase(), air = airborne(f), done = /arriv|block|park|deboard|shut|complete/.test(p);
  let ch = false; const set = (k, v) => { if (r[k] == null) { r[k] = v; ch = true; } };
  if (r.off === 0 && r.out == null) { r.out = r.first || now; r.oe = 1; ch = true; }
  if (r.off == null) {                       // not airborne yet (off === 0: airborne, but first seen in the air)
    if (air) {
      const seenFlying = r.out == null && now === r.first;
      r.off = seenFlying ? 0 : now; ch = true;
      /* airborne before a second moving sample: OUT is the moving one, else the takeoff; first seen flying: when it was
         first seen (see above) */
      if (r.out == null) { if (seenFlying) { r.out = now; r.oe = 1; } else r.out = r.mv || now; }
      if (r.mv) delete r.mv;
    }
    else if (/push|taxi/.test(p) && !/in\b|arriv/.test(p)) { set('out', r.mv || now); if (r.mv) { delete r.mv; ch = true; } }
    else if (f.gs >= 3) { if (r.mv) { set('out', r.mv); delete r.mv; } else { r.mv = now; ch = true; } }
    else if (r.mv) { delete r.mv; ch = true; }
  } else if (r.on == null) {
    if (!air && f.gs < 90 && (r.off === 0 || now - r.off > 3 * 60_000)) set('on', now);
  } else if (r.in == null) {
    if (f.gs < 2 || done) { if (!r.still) { r.still = now; ch = true; } if (done || now - r.still >= 3 * 60_000) set('in', r.still); }
    else if (r.still) { r.still = 0; ch = true; }
  }
  return ch;
}
/* the minutes late (positive) or early of a departure / arrival, when both times are known */
export const late = (act, sched) => (act && sched ? Math.round((act - sched) / 60_000) : null);

/* every minute, with the Polaris flights the Live tab sees; deps.checkins() -> [{ u, to, std, sta, fl }];
   deps.arrived(record), when given, is called once for each flight that reaches its gate (the arrival report).
   KV is written only when something changed (a new flight, a new time, a flight gone), never just to note "still here":
   a flight missing from the picture gets miss = the first tick it was missing, and is gone ten minutes after that. */
export async function oooWatch(env, live, deps, now = Date.now()) {
  const kv = env && env.STORE; if (!kv || !live) return { off: true };
  /* with the ledger: the watch list as it has it, and its version (base), given back with what this run made of it; a
     run that another run wrote after is refused there (stale), and this minute is left to the next */
  const led = hasLedger(env); let L, base = 0;
  if (led) { const j = await docRead(env, 'ooo', [LIVE]); L = plainObj(j.v[LIVE]) ? j.v[LIVE] : {}; base = j.ver; }
  else L = await readLive(kv);
  const put = async (a) => { const r = await ledger(env, { op: 'oooPut', doc: 'ooo', base, now, keep: KEEP_MS, max: 2000, ...a }); if (r.stale) console.warn('[ooo] another run wrote first: this minute is left to the next'); return !r.stale; };
  const here = new Set(), src = live.sources || {}, arrived = []; let changed = false, ci = null;
  for (const f of live.flights || []) {
    if (!f.cs || !f.arr) continue;
    const k = f.cs + ':' + (f.dep || '') + ':' + f.arr; here.add(k);
    let r = L[k];
    if (r && r.miss) { delete r.miss; changed = true; }
    if (r && (r.tomb || r.pend)) continue;       // finished, still on the map: not a new flight
    if (!r) { r = L[k] = { k, cs: f.cs, pilot: f.pilot || '', cid: f.cid ? String(f.cid) : '', name: f.name || '', dep: f.dep || '', arr: f.arr, ac: f.ac || '', src: f.src || '', first: now }; changed = true; }
    if (!r.pilot && f.pilot) { r.pilot = f.pilot; changed = true; }
    const hadIn = r.in != null;
    if (oooStep(r, f, now)) changed = true;
    if (!hadIn && r.in != null && r.on) arrived.push(r);
    /* the schedule: the flight map's booking times, else the pilot's EFB check-in (by pilot, or by callsign for a
       flight seen only on VATSIM). Looked for when the flight first shows and again when it leaves the gate, as a
       pilot may check in after connecting; both are ticks that write anyway. */
    if (!r.std && (r.schedTried || 0) < (r.out != null ? 2 : 1)) {
      const std = Date.parse(f.std || ''), sta = Date.parse(f.sta || '');
      if (isFinite(std)) { r.std = std; r.sta = isFinite(sta) ? sta : 0; }
      else if (deps && deps.checkins) {
        if (!ci) { try { ci = await deps.checkins(); } catch (e) { ci = []; } }
        const cs = (x) => String(x || '').toUpperCase().replace(/\s+/g, '');
        const c = ci.find((x) => ((r.pilot && x.u === r.pilot) || (x.fl && cs(x.fl) === r.cs)) && (!x.to || x.to === r.arr));
        if (c && c.std) { r.std = c.std; r.sta = c.sta || 0; if (!r.pilot) r.pilot = c.u; }
      }
      r.schedTried = r.out != null ? 2 : 1; changed = true;
    }
  }
  /* finished flights go to the log (a marker stays while the flight is still on the map); a flight gone for ten minutes
     after landing came in about when it went; one gone before landing is dropped. A source that did not answer this
     time (vAMSYS or VATSIM) does not make its flights missing. */
  const log = [], fin = [];   // fin: [k, gone] of the flights finished this minute
  for (const [k, r] of Object.entries(L)) {
    const down = r.src === 'VATSIM' ? src.vatsim === false : src.vamsys === false;
    if (!here.has(k) && !r.miss && !down) { r.miss = now; changed = true; }
    const gone = !here.has(k) && r.miss && now - r.miss >= GONE_MS;
    if (r.tomb) { if (gone) { delete L[k]; changed = true; } continue; }
    /* logged already; its report still to be handed over (see INRQ) */
    if (r.pend) {
      if (now - (r.pend || 0) > INRQ_MS) { console.warn('[ooo arrival] given up', k); fin.push([k, gone]); changed = true; }
      /* the row is the report's only copy: without a hand-over this minute (deps.arrived not given) it is left as it is */
      else if (deps && deps.arrived) { arrived.push(r); fin.push([k, gone]); changed = true; }
      continue;
    }
    if (r.in == null && !gone) continue;
    if (r.in == null && r.on) { r.in = r.still || r.miss; arrived.push(r); }
    if (r.on) { const { schedTried, still, miss, mv, ...keep } = r; log.push({ ...keep, done: now }); }
    fin.push([k, gone]);
    changed = true;
  }
  if (log.length) {
    if (led) { if (!(await put({ add: log }))) return { stale: true }; }
    else { const old = await readLog(kv); await kv.put(LOG, JSON.stringify([...log, ...old].filter((r) => now - (r.in || r.done) < KEEP_MS).slice(0, 2000))); }
  }
  /* the arrival report to each crew that reached the gate (inreport.js), after the times are kept, and before the
     flight is marked finished: one that cannot be handed over (deps.arrived false or failing) is kept in its INRQ key;
     if even that cannot be written, the flight stays in the watch list (pend) for the next minute. The INRQ keys of
     earlier minutes are tried again first. deps.arrived sends each report once, however often it is asked. */
  let reports = 0; const keep = new Set();
  if (deps && deps.arrived) {
    const go = async (r) => { try { return !!(await deps.arrived({ ...r })); } catch (e) { console.warn('[ooo arrival]', e && e.message); return false; } };
    /* a list that cannot be read is left alone this minute (nothing written from it) */
    let keys = null; try { keys = (await kv.list({ prefix: INRQ })).keys || []; } catch (e) { console.warn('[ooo arrival] retry list', e && e.message); }
    for (const { name } of keys || []) {
      let x; try { x = await kv.get(name, 'json'); } catch (e) { continue; }
      if (!x) continue;
      if (!x.r || now - (x.at || 0) > INRQ_MS) { console.warn('[ooo arrival] given up', name.slice(INRQ.length)); await kv.delete(name).catch(() => {}); continue; }
      if (await go(x.r)) { reports++; await kv.delete(name).catch(() => {}); }
    }
    for (const r of arrived) {
      if (await go(r)) { reports++; continue; }
      const { schedTried, still, miss, mv, pend, ...rec } = r;
      try { await kv.put(INRQ + r.k + ':' + r.first, JSON.stringify({ r: rec, at: r.pend || now }), { expirationTtl: 2 * 3600 }); continue; } catch (e) { console.warn('[ooo arrival] keep', r.k, e && e.message); }
      keep.add(r.k);                                                     // handed over from the watch list next minute
      if (!r.pend) r.pend = now;
    }
  }
  for (const [k, gone] of fin) { if (keep.has(k)) continue; if (gone) delete L[k]; else L[k] = { k, tomb: 1 }; }
  if (changed) { if (led) { if (!(await put({ live: L }))) return { stale: true }; } else await kv.put(LIVE, JSON.stringify(L)); }
  return { live: Object.keys(L).length, logged: log.length, reports };
}

/* ---- /admin: Reports (on-time performance) and Flight Watch (OOOI of the flights in progress) ---- */
export async function oooAdmin(req, url, path, env, who) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (req.method === 'GET' && path === '/admin/api/ooo') {
      /* the ledger's (a delay reason given a moment ago in another location is in it); without the ledger, KV's */
      let live, log;
      if (hasLedger(env)) { const { v } = await docView(env, 'ooo', { msg: 'Flight times are temporarily unavailable; please try again' }); live = plainObj(v[LIVE]) ? v[LIVE] : {}; log = Array.isArray(v[LOG]) ? v[LOG] : []; }
      else { live = await readLive(kv); log = await readLog(kv); }
      return jsonRes({ live: Object.values(live).filter((r) => r && !r.tomb && !r.pend), log, reasons: DELAY_REASONS, now: Date.now() });
    }
    if (req.method === 'POST' && path === '/admin/api/ooo/reason') {
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
      let b; try { b = await req.json(); } catch (e) { return jsonRes({ error: 'Bad body' }, 400); }
      if (!DELAY_REASONS.some((x) => x[0] === b.reason)) return jsonRes({ error: 'Not a delay reason' }, 400);
      /* one change after another with the cron's (docEdit); reasonAt tells the cron's write the reason is newer than
         the row it read */
      const why = { reason: b.reason, reasonBy: who, reasonAt: Date.now() };
      const out = await docEdit(env, 'ooo', (v) => {
        const log = v[LOG] || [], r = log.find((x) => x && x.k === b.k && x.first === +b.first);
        if (r) { Object.assign(r, why); return { put: { [LOG]: log } }; }
        /* a flight still in progress (Flight Watch): the reason goes with it into the log when it parks */
        const L = v[LIVE] || {}, x = typeof b.k === 'string' && Object.hasOwn(L, b.k) ? L[b.k] : null;
        if (!x || x.tomb || x.first !== +b.first) return { gone: true };
        Object.assign(x, why); return { live: true, put: { [LIVE]: L } };
      }, { msg: 'Flight times are temporarily unavailable; please try again' });
      if (out.gone) return jsonRes({ error: 'That flight is no longer listed' }, 404);
      return jsonRes(out.live ? { ok: true, live: true } : { ok: true });
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500); }
}

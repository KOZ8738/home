/* ---------- Automatic stand assignment (AOC) ----------
   About half an hour before a Polaris flight lands, Polaris operations sends its crew the arrival gate as an AOC
   message (EFB › Flight › Messages; see aoc.js). Staff keep a gate plan per airport on /admin (Gates tab): rules in
   order, each a set of gates written as ranges ("D1-D10, C5, 201-215"), for domestic or international flights (or
   both), normal aircraft, heavies or both, with a terminal. A flight is domestic when both airports are in the same
   country (the United States with Hawaii, Alaska and its territories). The first gate of the first rule that fits the
   flight and is free is taken; when the airport's map (OpenStreetMap) is at hand, only gates on it are given, so a range
   that covers a number the airport does not have never sends a crew there. A stand is not free while
   a pilot on VATSIM sits on it (within 45 m of the stand on the OpenStreetMap airport map, at walking speed), or while
   another Polaris arrival has it within 45 minutes either side. Every minute (the live cron: opsTick in index.js) the
   Worker reads the Polaris flights in the air (vAMSYS ACARS, and PAW flights seen only on VATSIM, as the admin's Live
   tab), and sends one message per flight once the time to go falls under the lead time. Off until staff turn it on.

   KV (STORE):  stands:v1:plan -> { on, dep, ls, sig, inr, lead, miss: 'skip' | 'ground', apts: { ICAO: [{ stands, fl: 'all'|'dom'|'intl', ac: 'all'|'narrow'|'wide', term }] }, at, swAt, aptsAt, by }
                (ac: 'narrow' is shown as Normal, 'wide' as Heavy; swAt and aptsAt: when the switches and the gates last
                changed, at: when either did. A plan from before them reads at for both; changed through the ops
                ledger, its "doc:plan" object, and copied here: see savePlan)
                stands:v1:log  -> [{ k, leg, kind, t, cs, dep, arr, ac, wide, fl, eta, stand, term, by, aoc, pilot, cid, name }] (two days)
                (k: <cs>:<arr>, or dep:<cs>:<dep> for a departure gate, as before; leg: 'b' + the vAMSYS booking id, or ''
                when none is known. A row from before legs (Nov 2026) has no leg) */
import { aocSend } from './aoc.js';
import { aocTpl, aocMsg } from './aoctpl.js';
import { PAW_APTS } from './live.js';
import { kvJson, plainObj } from './kvread.js';
import { docEdit, docRead, hasLedger } from './ledger.js';

class StandError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const PLAN = 'stands:v1:plan', LOG = 'stands:v1:log', LEAD_DEF = 30, GAP_MS = 45 * 60_000, OCC_M = 45, RULES_MAX = 20, STANDS_MAX = 300;
const HR = 3600_000, GATE_MS = 12 * HR, SAME_MS = 2 * HR, BASE_TTL = 30 * 60_000, MOVE_MS = 10 * 60_000, LOG_KEEP = 2 * 86400_000, LOG_MIN = 300, LOG_MAX = 2000;
const jsonRes = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const line = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const z = (t) => { const d = new Date(t); return String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0') + 'Z'; };

/* "D1-D10, C5, 201-215, 31L" -> ['D1', …, 'D10', 'C5', '201', …, '215', '31L'] in that order */
export function expandStands(text) {
  const out = [], seen = new Set(), bad = [];
  const add = (s) => { if (!seen.has(s) && out.length < STANDS_MAX) { seen.add(s); out.push(s); } };
  for (let part of String(text || '').toUpperCase().split(/[,;\n]+/)) {
    part = part.replace(/\s+/g, ''); if (!part) continue;
    const m = part.match(/^([A-Z]*)(\d+)([A-Z]*)[-–~]([A-Z]*)(\d+)([A-Z]*)$/);
    if (m) {
      const [, p1, a, s1, p2, b, s2] = m;
      if ((p2 && p2 !== p1) || (s2 && s2 !== s1) || +b < +a || +b - +a > 200) { bad.push(part); continue; }
      const w = a.length > 1 && a[0] === '0' ? a.length : 0; // D01-D10 keeps its zero
      for (let n = +a; n <= +b; n++) add(p1 + (w ? String(n).padStart(w, '0') : String(n)) + s1);
    } else if (/^[A-Z0-9]{1,8}$/.test(part)) add(part);
    else bad.push(part);
  }
  return { stands: out, bad };
}
/* a heavy needs a heavy gate; everything else Polaris flies (the A320 family) is normal. Heavy: a widebody, written
   any of the ways vAMSYS or a flight plan has it: ICAO ("A339", "A35K", "B77W"), IATA ("339", "351", "77W") or a
   name ("Airbus A330-900neo", "787-9") */
const WIDE_ANY = /(A30[0-9B]|A310|A33[0-9X]|A34[0-9]|A35[0-9K]|A38[0-9]|B74[0-9A-Z]|B76[0-9]|B77[0-9A-Z]|B78[0-9X]|MD11|DC10|IL96|IL86)/;
const WIDE_NUM = /^(30[0-9]|310|33[0-9X]|34[0-9]|35[0-9K]|38[0-9]|74[0-9A-Z]|76[0-9]|77[0-9A-Z]|78[0-9X])/;
export const isWide = (ac) => { const s = String(ac || '').toUpperCase().replace(/[\s-]+/g, '').replace(/^(AIRBUS|BOEING|MCDONNELLDOUGLAS)/, ''); return WIDE_ANY.test(s) || WIDE_NUM.test(s); };
/* a flight is heavy when any of what is known of its aircraft says so: vAMSYS's code and name, the VATSIM flight plan's
   type, or its wake category H or J (live.js). A normal aircraft fits a heavy gate; a heavy never a normal one */
export const isHeavy = (f) => !!f && (f.wake === 'H' || f.wake === 'J' || [f.ac, f.acName, f.fpAc].some(isWide));
/* the country an airport is in, from its ICAO code: enough to tell a domestic flight from an international one */
const US = /^(K|P[AHGFJKMOPW]|TJ|TI)/, RU = /^U[EHILNORSUW]/, BR = /^S[BDNSW]/, IN = /^V[AEIO]/, ID = /^W[AIQR]/, CN = /^Z[BGHJLPSUWY]/;
export function countryOf(icao) {
  const s = String(icao || '').toUpperCase(); if (!/^[A-Z][A-Z0-9]{3}$/.test(s)) return '';
  if (US.test(s)) return 'US'; if (s[0] === 'C') return 'CA'; if (s[0] === 'Y') return 'AU'; if (RU.test(s)) return 'RU'; if (BR.test(s)) return 'BR';
  if (IN.test(s)) return 'IN'; if (ID.test(s)) return 'ID'; if (CN.test(s)) return 'CN'; if (/^R[JO]/.test(s)) return 'JP';
  return s.slice(0, 2);
}
/* 'dom' | 'intl' | '' (a flight with no departure airport known) */
export function flightType(dep, arr) { const a = countryOf(dep), b = countryOf(arr); return a && b ? (a === b ? 'dom' : 'intl') : ''; }
const norm = (r) => String(r || '').toUpperCase().replace(/^(GATE|STAND|STAND NO\.?|GATE NO\.?)\s*/, '').replace(/\s+/g, '').replace(/(^|[A-Z])0+(\d)/g, '$1$2');
const nmBetween = (a, b, c, d) => { const R = 3440.065, r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return 2 * R * Math.asin(Math.min(1, Math.sqrt(x))); };

/* ---- storage ---- */
/* the plan also holds the other automatic AOC switches: dep (departure gate at check-in, off unless turned on),
   ls (final loadsheet before departure), sig (SIGMET on the route) and inr (arrival report at the gate), on unless turned off */
/* no plan yet: everything off and no gates. A storage error (or a plan that is not one) throws StandError 503: a save
   never merges into an empty plan read by mistake (kvread.js) */
const PLAN_DOWN = 'The gate plan is temporarily unavailable; please try again';
const SW_KEYS = ['on', 'dep', 'ls', 'sig', 'inr', 'lead', 'miss'];
const swOf = (o) => ({ on: !!o.on, dep: o.dep === true, ls: o.ls !== false, sig: o.sig !== false, inr: o.inr !== false, lead: o.lead || LEAD_DEF, miss: o.miss === 'ground' ? 'ground' : 'skip' });
const tOf = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
async function readPlan(kv) { return planOf(await kvJson(kv, PLAN, { shape: 'object', msg: PLAN_DOWN, Err: StandError })); }
function planOf(v) {
  const o = v || {};
  if (o.apts != null && !plainObj(o.apts)) { console.warn('[stands] the stored gate plan is not a plan'); throw new StandError(503, PLAN_DOWN); }
  const at = tOf(o.at, 0);
  return { ...swOf(o), apts: o.apts || {}, at, swAt: tOf(o.swAt, at), aptsAt: tOf(o.aptsAt, at), by: o.by || '' };
}
/* ---- one leg ----
   A callsign flies the same city pair again later in the day, or comes back into its hub after a turn: the callsign
   and the airport alone do not tell one leg from the next. A leg is its vAMSYS booking (the flight map's bookingId,
   the check-in's booking: the same id), leg 'b<id>'. Without one on either side (a flight seen only on VATSIM, a gate
   staff gave by hand, a row from before legs) the times do: two legs into one airport under one callsign are hours
   apart (there and back at the least), while the same leg's estimate moves by minutes, so a row whose time is within
   SAME_MS of the flight's is the same leg; but never one of another pilot (two pilots flying one flight number at
   once: a row with no booking is not another pilot's booking). A pilot not known (VATSIM only) is no difference.
   Pilots are compared as pilot IDs (pilotId: what staff's Flight Watch and the crew addressing, crew.js crewTo,
   write: capitals and digits, 12 at most), each row keeping its own as pid; the row's pilot stays as the source gave
   it, for the crew's messages */
const legOf = (bid) => (bid != null && bid !== '' ? 'b' + String(bid).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) : '');
export const pilotId = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const pidOf = (x) => (x && (x.pid || pilotId(x.pilot))) || '';
const samePilot = (a, b) => { const A = pilotId(a), B = pilotId(b); return !A || !B || A === B; };
const sameLeg = (x, leg, t, pilot) => (x.leg && leg ? x.leg === leg : samePilot(pidOf(x), pilot) && Math.abs((x.eta || x.t) - t) < SAME_MS);
/* the same flight still, however far its estimate has moved since row x was sent (a long hold, a slow approach, a
   flight first seen on VATSIM and later on vAMSYS): the callsign has not landed at the airport since x went out. The
   OOOI watch (ooo.js) notes every landing (ON, IN) whatever became of the flight's record meanwhile (off the map for
   a while, a new departure airport); a landing of another pilot does not count. Only for FLY_MS after the gate went
   out: no flight holds that long, and a landing the watch missed (a pilot gone from the network on final) never takes
   the next leg's gate for good. Its watch list and log (ooo:v1:live, ooo:v1:log) are read here only: as the ops
   ledger has them (its "doc:ooo", where the watch writes them), whose KV copy can be behind (none for 90 s after the
   ledger's first use, longer while copies fail); KV when there is no ledger or it does not answer */
const OOO_LIVE = 'ooo:v1:live', OOO_LOG = 'ooo:v1:log', FLY_MS = 6 * HR;
async function oooFlights(env) {
  let a, b, got = false;
  if (hasLedger(env)) { try { const j = await docRead(env, 'ooo', [OOO_LIVE, OOO_LOG]); a = j.v[OOO_LIVE]; b = j.v[OOO_LOG]; got = true; } catch (e) { console.warn('[stands] OOOI from the ledger', e && e.message); } }
  if (!got) [a, b] = await Promise.all([env.STORE.get(OOO_LIVE, 'json').catch(() => null), env.STORE.get(OOO_LOG, 'json').catch(() => null)]);
  return [...(plainObj(a) ? Object.values(a) : []), ...(Array.isArray(b) ? b : [])];
}
const landedSince = (O, f, x) => O.some((r) => r && r.cs === f.cs && r.arr === f.arr && samePilot(r.pilot, f.pilot) && Math.max(+r.on || 0, +r.in || 0) > x.t);
const stillFlying = (O, f, x, now) => now - x.t < FLY_MS && samePilot(pidOf(x), f.pilot) && !landedSince(O, f, x);
/* the key a leg holds its stand under in the ops ledger (and leaves out of its own pick): as before for a leg with no
   booking; with one, its own, so two bookings under one callsign at once (two pilots on one flight) never share it */
const holdKey = (x) => x.k + (x.leg ? '#' + x.leg : '');
/* the crew object's once-only keys of an arrival gate: the booking's, or (none known) the two hours nearest the
   estimate, which the same leg's moving estimate always shares one of and two legs SAME_MS apart never do */
const legKeys = (k, leg, eta) => (leg ? ['gate:' + k + '#' + leg] : [eta - HR / 2, eta + HR / 2].map((t) => 'gate:' + k + '#h' + Math.floor(t / HR)));
/* the arrival gate AOC gave a flight: { stand, term } or null (the arrival report). r: its OOOI record (ooo.js), which
   knows no booking, but its pilot: a report that names one takes that pilot's gates, and a gate of no known pilot (a
   VATSIM-only flight, staff's) only when that pilot has none; never another pilot's. One that names none (a flight
   seen on VATSIM only) takes only gates of no known pilot. Of those, sent by the time it
   reached the gate and with an estimate (kept up to date while it flew) within SAME_MS of the landing, the last one
   sent is this leg's: an earlier leg's went out before that leg landed, hours before this one took off, and a later
   one's after this one is in. No booking is needed for that, so none is carried in the OOOI record */
export async function arrivalGate(env, cs, arr, r, now = Date.now()) {
  const kv = env && env.STORE; if (!kv) return null;
  const at = (r && (r.on || r.in)) || now, until = ((r && r.in) || at) + 5 * 60_000, P = pilotId(r && r.pilot);
  const L = (await readLog(kv)).filter((x) => x.kind !== 'dep' && x.cs === cs && x.arr === arr && x.stand && x.t <= until && at - x.t < GATE_MS && Math.abs((x.eta || x.t) - at) < SAME_MS);
  const own = P ? L.filter((x) => pidOf(x) === P) : [];
  const pool = own.length ? own : L.filter((x) => !pidOf(x));
  const x = pool.reduce((a, b) => (!a || b.t > a.t ? b : a), null);
  return x ? { stand: x.stand, term: x.term || '' } : null;
}
/* the plan the cron and the jobs queue go by: the ledger's (planNow), so a switch turned off or a gate changed holds
   from the next minute on, not once KV's copy has caught up (90 s after the ledger's first use, longer while copies
   fail); KV only when the ledger does not answer */
export const autoPlan = (env) => (env && env.STORE ? planNow(env) : Promise.resolve(null));
async function readLog(kv) { const v = await kv.get(LOG, 'json'); return Array.isArray(v) ? v : []; }
/* newest first, two days of it (the Gates page lists them). Past LOG_MIN rows only those still inside a dedupe window
   are kept (sent in the last 12 hours, or for a time to come or under SAME_MS past), up to LOG_MAX: a busy day never
   drops a row that stops a second gate */
const inWindow = (x, now) => now - x.t < GATE_MS || (x.eta || 0) > now - SAME_MS;
async function writeLog(kv, list) {
  const now = Date.now(), L = list.filter((x) => x.t > now - LOG_KEEP).sort((a, b) => b.t - a.t);
  await kv.put(LOG, JSON.stringify(L.filter((x, i) => i < LOG_MIN || inWindow(x, now)).slice(0, LOG_MAX)));
}
/* a row is its key and when it was sent (as Flight Watch's "change" finds it) */
const rowId = (x) => x.k + '|' + x.t;
/* the log written back without losing what another write put there meanwhile (a check-in, staff, another run while
   this one sent its messages): KV is read again just before, and of the rows this run read (seen) and added (add),
   only those the fresh read lacks are put in; a row in the fresh read stays as it is there, but for the fields this
   run changed (ch: rowId -> those fields) */
async function saveLog(kv, seen, add, ch) {
  const all = new Map();
  for (const x of [...seen, ...add]) all.set(rowId(x), x);
  for (const x of await readLog(kv)) all.set(rowId(x), x);
  if (ch) for (const [id, c] of ch) { const x = all.get(id); if (x) Object.assign(x, c); }
  await writeLog(kv, [...all.values()]);
}

/* minutes until this flight lands, or null when it is not in the air */
export function minutesToGo(f, apts, now) {
  if (!(f.gs > 100) || !(f.alt > 1500)) return null;
  if (f.remain != null && isFinite(f.remain) && f.remain >= 0) return (f.remain / f.gs) * 60 + 4; // vAMSYS: along the route, plus a slower approach
  const e = Date.parse(f.eta || ''); if (isFinite(e) && e > now - 600_000 && e < now + 20 * 3600_000) return (e - now) / 60_000;
  const a = apts && apts[f.arr]; if (!a || !isFinite(f.lat) || !isFinite(f.lon)) return null;
  return (nmBetween(f.lat, f.lon, a[0], a[1]) / f.gs) * 60 + 8; // VATSIM only: a straight line is short of the real route
}

/* stands at icao with a pilot on VATSIM parked on them now (norm refs; empty without the airport map or VATSIM) */
async function vatsimAt(icao, deps) {
  const on = new Set();
  try {
    const lay = deps && deps.layout ? await deps.layout(icao) : null, vs = deps && deps.vatsim ? await deps.vatsim() : null;
    if (lay && Array.isArray(lay.stands) && vs && Array.isArray(vs.rows)) {
      let y0 = 90, y1 = -90, x0 = 540, x1 = -540;
      for (const s of lay.stands) if (s.pt) { const [lo, la] = s.pt; if (la < y0) y0 = la; if (la > y1) y1 = la; if (lo < x0) x0 = lo; if (lo > x1) x1 = lo; }
      const ground = vs.rows.filter((r) => r[6] <= 5 && isFinite(r[3]) && isFinite(r[4]) && r[3] >= y0 - 0.02 && r[3] <= y1 + 0.02 && r[4] >= x0 - 0.03 && r[4] <= x1 + 0.03);
      for (const s of lay.stands) {
        if (!s.pt || !s.ref) continue;
        const [lon, lat] = s.pt;
        if (ground.some((r) => nmBetween(lat, lon, r[3], r[4]) * 1852 < OCC_M)) on.add(norm(s.ref));
      }
    }
  } catch (e) { /* no map or no VATSIM */ }
  return on;
}
/* stands at icao that are taken now: a pilot on VATSIM on it, or another Polaris arrival or departure around the
   same time (a departure's time is its STD) */
async function takenAt(icao, etaMs, log, deps, skipKey) {
  const taken = await vatsimAt(icao, deps);
  for (const x of log) if ((x.kind === 'dep' ? x.dep : x.arr) === icao && holdKey(x) !== skipKey && x.stand && Math.abs((x.eta || x.t) - etaMs) < GAP_MS) taken.add(norm(x.stand));
  /* and the stands held in the ops ledger (ledger.js), which every run sees at once, unlike the KV log above */
  if (deps && deps.holds) for (const x of (await deps.holds(icao)) || []) if (x.k !== skipKey && Math.abs(x.eta - etaMs) < GAP_MS) taken.add(norm(x.stand));
  return taken;
}
/* hold the stand picked (p) in the ops ledger before it is sent: a stand another flight held meanwhile is picked
   again, a few times at most. Without deps.hold (no ledger) the pick as it is. A ledger that does not answer throws
   (err.hold): the flight is left for the next run rather than sent a stand that may be someone else's. */
async function holdStand(p, plan, icao, ac, eta, log, deps, k, fl, heavy) {
  if (!deps || !deps.hold) return p;
  for (let i = 0; i < 4 && p.stand; i++) {
    let ok; try { ok = await deps.hold({ apt: icao, stand: norm(p.stand), k, eta, gap: GAP_MS }); } catch (e) { e.hold = true; throw e; }
    if (ok) return p;
    p = await pickStand(plan, icao, ac, eta, log, deps, k, fl, heavy);
  }
  return p.stand ? { none: 'full' } : p;
}
/* staff chose this stand (Flight Watch): held anyway, so the automatic assignment leaves it alone; never in the way */
async function holdForced(deps, apt, stand, eta, k) {
  if (!deps || !deps.hold) return;
  try { await deps.hold({ apt, stand: norm(stand), k, eta, gap: GAP_MS, force: true }); } catch (e) { console.warn('[stands] hold', e && e.message); }
}
/* the stand for an aircraft at icao: { stand, term } | { none: 'noplan' | 'full' }. heavy: from isHeavy (else from ac) */
export async function pickStand(plan, icao, ac, etaMs, log, deps, skipKey, fl, heavy) {
  const H = heavy != null ? !!heavy : isWide(ac);
  const rules = (plan.apts[icao] || []).filter((r) => (r.ac === 'all' || !r.ac || (r.ac === 'wide') === H) && (!fl || !r.fl || r.fl === 'all' || r.fl === fl));
  if (!rules.length) return { none: 'noplan' };
  const taken = await takenAt(icao, etaMs, log, deps, skipKey);
  /* a range may cover numbers the airport does not have (D1-D14 without D13): with the airport map, only the gates on it */
  let onMap = null; try { const lay = deps && deps.layout ? await deps.layout(icao) : null; if (lay && Array.isArray(lay.stands) && lay.stands.length) onMap = new Set(lay.stands.map((x) => norm(x.ref)).filter(Boolean)); } catch (e) { /* no map: the list as written */ }
  for (const r of rules) {
    let L = expandStands(r.stands).stands;
    if (onMap && L.some((x) => onMap.has(norm(x)))) L = L.filter((x) => onMap.has(norm(x)));
    for (const s of L) if (!taken.has(norm(s))) return { stand: s, term: r.term || '' };
  }
  return { none: 'full' };
}
/* the two gate messages, from the wording set on /admin (aoctpl.js): { title, body } */
const termOf = (p) => (p.term ? p.term.replace(/^T(ERMINAL)?\s*(?=\w)/, '') : '');
const standMsg = (T, f, eta, p, chg) => aocMsg(T, 'gate', { CALLSIGN: f.cs, DEP: f.dep || '----', ARR: f.arr, ETA: z(eta), GATE: p.stand || '', TERMINAL: termOf(p) }, { none: !p.stand, chg });
const depMsg = (T, f, std, p, ac, chg) => aocMsg(T, 'dep', { CALLSIGN: f.cs, DEP: f.dep, ARR: f.arr || '----', STD: std ? z(std) : '', AIRCRAFT: ac || '', GATE: p.stand || '', TERMINAL: termOf(p) }, { none: !p.stand, chg });
const crewOf = (f) => ({ crew: 1, cs: f.cs, m: f.pilot || f.cid ? [{ pilot: f.pilot || '', cid: f.cid ? String(f.cid) : '', name: f.name && f.name !== f.pilot ? f.name : '' }] : [] });

/* every minute (the cron): deps = { live() -> liveFlights answer, vatsim() -> VATSIM rows, layout(icao) -> cached airport map,
   once: { claim(key, ttl) -> 'ok'|'busy'|'done', done(key, ttl), free(key) }, holds(icao) -> [{ k, stand, eta }],
   hold({ apt, stand, k, eta, gap, force }) -> true when held (the last three optional) } */
export async function standWatch(env, deps) {
  const kv = env && env.STORE; if (!kv) return { off: true };
  const plan = deps.plan || (await readPlan(kv)); if (!plan.on) return { off: true };
  const live = await deps.live(), now = Date.now(), log = await readLog(kv), sent = [];
  const apts = {}; for (const [k, v] of Object.entries((live && live.apts) || {})) apts[k] = v;
  let ooo; const ch = new Map();   // the OOOI watch's flights and landings, read once and only when needed; rows changed below
  for (const f of (live && live.flights) || []) {
    if (!f.cs || !f.arr || !/^[A-Z0-9]{3,4}$/.test(f.arr)) continue;
    const ttg = minutesToGo(f, apts, now); if (ttg == null) continue;
    const k = f.cs + ':' + f.arr, leg = legOf(f.bid), hk = holdKey({ k, leg }), eta = Math.round(now + Math.max(0, ttg) * 60_000);
    /* once a leg (a diversion is a new arrival airport). While the leg is in the air its row follows it, so it stays
       one leg however long it holds: the estimate moved on (when off by MOVE_MS), the booking and pilot taken in when
       vAMSYS shows the flight only later. A row the times no longer match is still the leg's while the callsign has
       not landed there since the row was sent (stillFlying) */
    const mine = log.filter((x) => x.k === k && now - x.t < GATE_MS);
    let x = mine.find((y) => sameLeg(y, leg, eta, f.pilot));
    if (!x && mine.some((y) => !(y.leg && leg))) {
      if (ooo === undefined) ooo = await oooFlights(env);
      x = mine.find((y) => !(y.leg && leg) && stillFlying(ooo, f, y, now));
    }
    if (x) {
      const c = {};
      if (leg && !x.leg) c.leg = leg;
      if (f.pilot && !pidOf(x)) { c.pilot = f.pilot; c.pid = pilotId(f.pilot); }
      if (Math.abs(eta - (x.eta || x.t)) >= MOVE_MS) c.eta = eta;
      if (Object.keys(c).length) { Object.assign(x, c); ch.set(rowId(x), { ...(ch.get(rowId(x)) || {}), ...c }); }
      continue;
    }
    if (ttg > plan.lead) continue;
    const ac = f.ac || f.acName || f.fpAc || '', fl = flightType(f.dep, f.arr), heavy = isHeavy(f);
    let p = await pickStand(plan, f.arr, ac, eta, log, deps, hk, fl, heavy);
    if (p.none === 'noplan' && plan.miss !== 'ground') continue;
    /* the log above is KV, whose copy here can be a minute behind another location's write: deps.once (the crew
       object) is asked too, so a gate goes to a leg once even when two runs a minute apart read different copies;
       and the stand is held in the ops ledger before it is sent, so two such runs never give it to two flights */
    const keys = deps.once ? await claimGate(deps.once, k, leg, eta, mine.length > 0) : [];
    if (!keys) continue;
    let m;
    try { p = await holdStand(p, plan, f.arr, ac, eta, log, deps, hk, fl, heavy); m = await aocSend(env, { ...standMsg(await aocTpl(env), f, eta, p), to: crewOf(f), push: true, by: 'AUTO', auto: 'gate' }); }
    catch (e) { for (const g of keys) await deps.once.free(g); if (e && e.hold) { console.warn('[stands] no hold for', hk, e.message); continue; } throw e; }
    if (deps.once) await gateDone(deps.once, k, leg, eta);
    const rec = { k, leg, t: now, cs: f.cs, dep: f.dep || '', arr: f.arr, ac, wide: heavy, fl, eta, stand: p.stand || '', term: p.term || '', by: 'AUTO', aoc: m.id, pilot: f.pilot || '', pid: pilotId(f.pilot), cid: f.cid ? String(f.cid) : '', name: f.name || '' };
    log.unshift(rec); sent.push(rec);
  }
  if (sent.length || ch.size) await saveLog(kv, log, sent, ch);
  return { sent };
}
/* the once-only marks of an arrival gate: the leg's own (legKeys), then gate:<cs>:<arr>, the one the code before legs
   kept: an isolate still on that code during a deploy honours it (written here for BASE_TTL), and this honours one
   it wrote. That one's "done" may be an earlier leg's: it stops this send only when the log here has no gate for the
   callsign into the airport at all (then it is the log that is behind); with one there, the log told the legs apart.
   Answers the keys claimed (given up again when the send fails), or null: not this minute */
async function claimGate(once, k, leg, eta, logged) {
  const got = [];
  for (const key of [...legKeys(k, leg, eta), 'gate:' + k]) {
    const r = await once.claim(key, GATE_MS);
    if (r === 'ok') got.push(key);
    else if (!(r === 'done' && logged && key === 'gate:' + k)) { for (const g of got) await once.free(g); return null; }
  }
  return got;
}
async function gateDone(once, k, leg, eta) {
  for (const key of legKeys(k, leg, eta)) await once.done(key, GATE_MS);
  await once.done('gate:' + k, BASE_TTL);
}

/* when a pilot checks in for a flight in the EFB: a gate at the departure airport from the plan, as an AOC to the
   crew (staff turn this on on /admin), once a leg (its booking, bid). b = { cs, dep, arr, ac, std, bid, pilot, name } */
export async function departureGate(env, b, deps, now = Date.now()) {
  const kv = env && env.STORE; if (!kv) return null;
  const plan = await readPlan(kv); if (!plan.dep) return { off: true };
  const cs = String(b.cs || '').replace(/\s+/g, '').toUpperCase(), dep = String(b.dep || '').toUpperCase(), arr = String(b.arr || '').toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(cs) || !okIcao(dep)) return null;
  const std = b.std && b.std > now - 3600_000 ? b.std : now + 3600_000, k = 'dep:' + cs + ':' + dep, leg = legOf(b.bid), hk = holdKey({ k, leg }), log = await readLog(kv);
  if (log.some((x) => x.k === k && sameLeg(x, leg, std, b.pilot))) return { dup: true }; // once a departure
  const ac = String(b.ac || '').toUpperCase(), fl = flightType(dep, arr), heavy = isHeavy({ ac });
  let p = await pickStand(plan, dep, ac, std, log, deps || {}, hk, fl, heavy);
  if (p.none === 'noplan') return { none: 'noplan' };
  p = await holdStand(p, plan, dep, ac, std, log, deps, hk, fl, heavy);
  const f = { cs, dep, arr, pilot: b.pilot || '', cid: b.cid ? String(b.cid) : '', name: b.name || '' };
  const m = await aocSend(env, { ...depMsg(await aocTpl(env), f, b.std || 0, p, ac), to: crewOf(f), push: true, by: 'AUTO', auto: 'dep' });
  const rec = { k, leg, kind: 'dep', t: now, cs, dep, arr, ac, wide: heavy, fl, eta: std, stand: p.stand || '', term: p.term || '', by: 'AUTO', aoc: m.id, pilot: f.pilot, pid: pilotId(f.pilot), cid: f.cid, name: f.name };
  await saveLog(kv, log, [rec]);
  return rec;
}

/* ---- /admin, Stands tab ---- */
const okIcao = (s) => /^[A-Z0-9]{4}$/.test(s);
function cleanPlan(b) {
  const lead = Math.round(+b.lead); if (!(lead >= 10 && lead <= 90)) throw new StandError(400, 'Send between 10 and 90 minutes before landing');
  const apts = {};
  for (const [icao, rules] of Object.entries(b.apts || {})) {
    const I = String(icao).toUpperCase(); if (!okIcao(I)) throw new StandError(400, 'Not an airport: ' + icao);
    if (!Array.isArray(rules)) continue;
    const R = [];
    for (const r of rules.slice(0, RULES_MAX)) {
      const stands = line(r && r.stands, 600); if (!stands) continue;
      const e = expandStands(stands); if (e.bad.length) throw new StandError(400, I + ': cannot read "' + e.bad[0] + '" (write gates like D1-D10, C5)');
      R.push({ stands, fl: ['dom', 'intl'].includes(r.fl) ? r.fl : 'all', ac: ['narrow', 'wide'].includes(r.ac) ? r.ac : 'all', term: line(r.term, 20).toUpperCase() });
    }
    if (R.length) apts[I] = R;
  }
  return { on: !!b.on, dep: !!b.dep, ls: b.ls !== false, sig: b.sig !== false, inr: b.inr !== false, lead, miss: b.miss === 'ground' ? 'ground' : 'skip', apts };
}
/* POST /admin/api/stands: the plan has two halves, saved from two pages. Its switches (on, dep, ls, sig, inr, lead,
   miss) are Automatic messages', part: 'sw'; its gates (apts) are Gates', part: 'apts'. A part save changes only its
   half: the other is kept as KV has it now (read here, fresh; a read that fails refuses the save, 503), so one page
   never writes the other's back as it was when it opened. 'sw' is a patch: only the switches sent change. With no
   part, the whole plan (as before).
   base: the swAt (part 'sw'), aptsAt (part 'apts') or at (the whole plan) of the plan the page changed. When KV has
   moved on since (someone else saved that half), the save is refused, 409 { conflict: true, plan: the plan now },
   rather than lose their change; the other half moving on is no conflict. Without base, no check (older pages).
   lim (from the admin's roles): the half this person's role may not change is kept as it is (403 for a part save of it).
   The plan is changed through the ops ledger (ledger.js docEdit, Dec 2026): the base is checked against the plan as
   the ledger has it and the save is committed only if nothing changed in between (else made again, and checked
   again), so two saves of the same half at once are never both let through, and a part save (with base or without)
   always keeps the other half as it is then. The cron reads the ledger's plan too (autoPlan); KV keeps a copy. */
async function savePlan(env, b, who, lim) {
  if (!plainObj(b)) throw new StandError(400, 'Bad body');
  const part = b.part == null || b.part === '' ? '' : String(b.part);
  if (part && part !== 'sw' && part !== 'apts') throw new StandError(400, 'part is sw or apts');
  if (part === 'sw' && lim && lim.sw) throw new StandError(403, 'Your role cannot change the automatic messages');
  if (part === 'apts' && lim && lim.apts) throw new StandError(403, 'Your role cannot change gates');
  if (part === 'apts' && !plainObj(b.apts)) throw new StandError(400, 'Send the gates (apts)');
  const base = b.base == null || b.base === '' ? null : +b.base;
  if (base != null && !isFinite(base)) throw new StandError(400, 'Bad base');
  const r = await docEdit(env, 'plan', (v) => {
    const cur = planOf(v[PLAN]), seen = part === 'sw' ? cur.swAt : part === 'apts' ? cur.aptsAt : cur.at;
    if (base != null && base !== seen) {
      const what = part === 'sw' ? 'the automatic messages' : part === 'apts' ? 'the gate plan' : 'the plan';
      const error = cur.by && cur.by === who ? 'You changed ' + what + ' in another window meanwhile, so this change was not saved. The newer one is shown now: make this one again if it is still needed.'
        : 'Someone else' + (cur.by ? ' (' + cur.by + ')' : '') + ' changed ' + what + ' while you had it open, so yours was not saved. Their change is shown now: make yours again if it is still needed.';
      return { conflict: { error, conflict: true, plan: cur } };
    }
    /* a whole-plan save without gates keeps the gates (never an empty plan by omission) */
    const chSw = part !== 'apts' && !(lim && lim.sw), chApts = part !== 'sw' && !(lim && lim.apts) && plainObj(b.apts);
    const sent = part === 'sw' ? Object.fromEntries(SW_KEYS.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])) : b;
    const src = { ...swOf(cur), ...(chSw ? sent : {}), apts: chApts ? b.apts : cur.apts };
    /* later than the plan it replaces, even within the same millisecond, so a base always tells two saves apart */
    const now = Math.max(Date.now(), cur.at + 1, cur.swAt + 1, cur.aptsAt + 1);
    const p = { ...cleanPlan(src), at: now, swAt: chSw ? now : cur.swAt, aptsAt: chApts ? now : cur.aptsAt, by: who };
    return { p, put: { [PLAN]: p } };
  }, { Err: StandError, msg: PLAN_DOWN });
  return r.conflict ? jsonRes(r.conflict, 409) : jsonRes({ ok: true, plan: r.p });
}
/* the plan as the ledger has it: for the Gates and Automatic messages pages (their base must be the plan's own, or a
   save after another's in another location is refused for no reason) and for the cron (autoPlan); KV when there is no
   ledger, or it does not answer */
async function planNow(env) {
  if (hasLedger(env)) { try { return planOf((await docRead(env, 'plan')).v[PLAN]); } catch (e) { if (e instanceof StandError) throw e; console.warn('[stands] plan from the ledger', e && e.message); } }
  return readPlan(env.STORE);
}
export async function standsAdmin(req, url, path, env, who, deps, lim) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (req.method === 'GET' && path === '/admin/api/stands') return jsonRes({ plan: await planNow(env), log: await readLog(kv), apts: PAW_APTS, now: Date.now() });
    /* the Gates page's airport map: the stands with a pilot on VATSIM on them now */
    if (req.method === 'GET' && path === '/admin/api/stands/busy') {
      const I = String(url.searchParams.get('icao') || '').toUpperCase(); if (!okIcao(I)) throw new StandError(400, 'Pick an airport');
      return jsonRes({ icao: I, vat: [...(await vatsimAt(I, deps))], at: Date.now() });
    }
    if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
    /* same-origin only: the admin page posts as JSON, which a form on another site cannot send */
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new StandError(415, 'Send JSON');
    let b; try { b = await req.json(); } catch (e) { throw new StandError(400, 'Bad body'); }
    if (path === '/admin/api/stands') return await savePlan(env, b, who, lim);
    /* which stand a flight would get now (nothing is sent) */
    if (path === '/admin/api/stands/try') {
      const I = String(b.icao || '').toUpperCase(); if (!okIcao(I)) throw new StandError(400, 'Pick an airport');
      const plan = b.apts ? { ...cleanPlan({ ...b, lead: LEAD_DEF }) } : await readPlan(kv);
      /* heavy as asked (the Gates page's preview), or from the flight's aircraft (Flight Watch) */
      const heavy = b.wide != null ? !!b.wide : isHeavy({ ac: line(b.ac, 40), acName: line(b.acName, 60), fpAc: line(b.fpAc, 40), wake: line(b.wake, 1).toUpperCase() });
      const fl = ['dom', 'intl'].includes(b.fl) ? b.fl : b.dep && b.arr ? flightType(String(b.dep).toUpperCase(), String(b.arr).toUpperCase()) : '';
      return jsonRes({ ...(await pickStand(plan, I, '', Date.now() + 30 * 60_000, await readLog(kv), deps, null, fl, heavy)), heavy });
    }
    /* staff give a flight its gate by hand (Flight Watch), when none was sent: the gate written, or the plan's first
       free one; the crew get GATE ASSIGNMENT (arrival) or DEPARTURE GATE */
    if (path === '/admin/api/stands/assign') {
      const up = (v, n) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, n);
      const kind = b.kind === 'dep' ? 'dep' : 'arr', cs = up(b.cs, 10), dep = up(b.dep, 4), arr = up(b.arr, 4), icao = kind === 'dep' ? dep : arr;
      if (!/^[A-Z0-9]{2,10}$/.test(cs)) throw new StandError(400, 'Bad callsign');
      if (!okIcao(icao)) throw new StandError(400, 'The flight has no ' + (kind === 'dep' ? 'departure' : 'arrival') + ' airport');
      const log = await readLog(kv), k = kind === 'dep' ? 'dep:' + cs + ':' + dep : cs + ':' + arr, now = Date.now();
      const ac = line(b.ac, 8).toUpperCase(), heavy = isHeavy({ ac, acName: line(b.acName, 60), fpAc: line(b.fpAc, 40), wake: line(b.wake, 1).toUpperCase() }), eta = +b.eta > now - 6 * 3600_000 && +b.eta < now + 24 * 3600_000 ? Math.round(+b.eta) : now + (kind === 'dep' ? 3600_000 : 30 * 60_000);
      let stand = line(b.stand, 8).toUpperCase().replace(/\s+/g, ''), term = line(b.term, 20).toUpperCase();
      if (!stand) {
        const p = await pickStand(await readPlan(kv), icao, ac, eta, log, deps || {}, k, flightType(dep, arr), heavy);
        if (!p.stand) throw new StandError(400, p.none === 'full' ? 'Every gate in the plan at ' + icao + ' is taken: write one' : 'No gate plan for ' + icao + ': write the gate');
        stand = p.stand; term = p.term || '';
      }
      if (!/^[A-Z0-9]{1,8}$/.test(stand)) throw new StandError(400, 'Write the gate');
      await holdForced(deps, icao, stand, eta, k);
      const f = { cs, dep, arr, pilot: pilotId(b.pilot), cid: String(b.cid || '').replace(/\D/g, '').slice(0, 9), name: line(b.name, 60) };
      const T = await aocTpl(env), m = await aocSend(env, { ...(kind === 'dep' ? depMsg(T, f, eta, { stand, term }, ac) : standMsg(T, f, eta, { stand, term })), to: crewOf(f), push: true, by: who });
      const rec = { k, leg: '', ...(kind === 'dep' ? { kind: 'dep' } : {}), t: now, cs, dep, arr, ac, wide: heavy, fl: flightType(dep, arr), eta, stand, term, by: who, aoc: m.id, pilot: f.pilot, pid: f.pilot, cid: f.cid, name: f.name };
      await saveLog(kv, log, [rec]);
      return jsonRes({ ok: true, rec });
    }
    /* staff move an assignment to another stand: the crew get a STAND CHANGE */
    if (path === '/admin/api/stands/change') {
      const log = await readLog(kv), x = log.find((r) => r.k === b.k && r.t === +b.t); if (!x) throw new StandError(404, 'That assignment is no longer listed');
      const stand = line(b.stand, 8).toUpperCase().replace(/\s+/g, ''); if (!/^[A-Z0-9]{1,8}$/.test(stand)) throw new StandError(400, 'Write the new gate');
      const term = b.term != null ? line(b.term, 20).toUpperCase() : x.term;
      await holdForced(deps, x.kind === 'dep' ? x.dep : x.arr, stand, x.eta || x.t, holdKey(x));
      const f = { cs: x.cs, dep: x.dep, arr: x.arr, pilot: x.pilot, cid: x.cid, name: x.name };
      const T = await aocTpl(env), m = await aocSend(env, { ...(x.kind === 'dep' ? depMsg(T, f, x.eta, { stand, term }, x.ac, true) : standMsg(T, f, x.eta, { stand, term }, true)), to: crewOf(f), push: true, by: who });
      const c = { stand, term, by: who, aoc: m.id, changed: Date.now() }; Object.assign(x, c); await saveLog(kv, log, [], new Map([[rowId(x), c]]));
      return jsonRes({ ok: true, rec: x });
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500); }
}

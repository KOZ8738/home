/* ---------- Automatic dispatch release (Nov 2026) ----------
   Polaris operations is not staffed round the clock, so the server releases flights itself, as an airline's dispatch
   would after checking the plan, and staff look afterwards at what went out on the captain's word.

   When a pilot has checked in and the EFB has that flight's SimBrief plan, the EFB sends a short summary of the plan
   (cleanPlan: fuel, weights, alternates, times; the whole OFP is large and mostly not needed here) with the
   loadsheet weights (POST /api/efb/crew/ofp, crew.js). The crew Durable Object reads the TAFs of the departure,
   destination and alternates (aviationweather.gov, one request) and checks the plan against Polaris's dispatch policy
   (checkPlan). Each finding is
     hard   the plan cannot be flown as it is (over a weight limit, no final reserve, no alternate): plan again
     soft   below the policy; the captain may accept it with a reason (an alternate under its planning minima), and
            the release then says CAPT DISCRETION and is listed for staff
     warn   a remark on the release (thunderstorms forecast at the destination around the ETA)
   With no hard or soft finding the flight is released: the crew get an AOC "DISPATCH RELEASE" with a release number
   (wording on /admin › Automatic messages, aoctpl.js 'rel'). Nothing stops a flight that was not released (vAMSYS is
   read-only to us); Flight Watch shows one that moves without a release (watch.js).

   The policy is set on /admin › Automatic messages › Dispatch release; the last checks (30 days) are listed there.
   Both are read, changed and written back whole by many writers (staff saving the policy, the crew object logging
   every check), so they are kept in the ops ledger (ledger.js, its "doc:disp" object, Dec 2026), changed one after
   another (docEdit), and KV keeps a copy for the readers (disp:v1:policy, disp:v1:log; Flight Watch reads that).
   Reads that decide a release fail closed: the check reads the policy from the ledger, never KV's copy instead (it
   can be behind, and a policy just turned off or made stricter must hold at once), and a read that fails releases
   nothing (the pilot checks again). Off (the default) until staff turn it on.
     GET  /admin/api/dispatch            -> { policy, def, fields, log }
     POST /admin/api/dispatch { policy } -> { ok, policy } (only the values sent change; the others stay as kept)
   The rules are Polaris's own, simplified from EASA's and the FAA's for flying on VATSIM. They are not for real flight. */

import { aocMsg } from './aoctpl.js';
import { finalFigures } from './loadsheet.js';
import { kvJson, plainObj } from './kvread.js';
import { docEdit, docRead, hasLedger } from './ledger.js';

export const POLICY_KEY = 'disp:v1:policy', LOG_KEY = 'disp:v1:log';
/* the log: 30 days, at most LOG_MAX checks and LOG_BYTES (well under the 2 MB a ledger value may hold, ledger.js
   DOC_BYTES), the oldest let go first; the admin page is sent the newest LOG_OUT */
const LOG_MAX = 2000, LOG_DAYS = 30, LOG_BYTES = 1_000_000, LOG_OUT = 300, MIN = 60_000;
const DISP_DOWN = 'The dispatch policy is temporarily unavailable; please try again';
export class DispError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/* the policy: each value with its bounds. Off until staff turn it on (it writes to every checked-in crew). */
export const POLICY = [
  ['contPct', 5, 0, 10, 'Contingency fuel, % of trip fuel'],
  ['contMin', 5, 0, 30, 'Contingency fuel, at least (minutes)'],
  ['finalMin', 30, 15, 60, 'Final reserve fuel (minutes)'],
  ['win', 60, 30, 180, 'Weather window either side of ETD and ETA (minutes)'],
  ['destCig', 200, 0, 2000, 'Destination: lowest ceiling (ft)'],
  ['destVis', 800, 0, 5000, 'Destination: lowest visibility (m)'],
  ['altnCig', 600, 0, 3000, 'Alternate: lowest ceiling (ft)'],
  ['altnVis', 3000, 0, 9999, 'Alternate: lowest visibility (m)'],
  ['depCig', 200, 0, 2000, 'Departure: lowest ceiling without a takeoff alternate (ft)'],
  ['depVis', 800, 0, 5000, 'Departure: lowest visibility without a takeoff alternate (m)'],
  ['ageH', 12, 1, 48, 'Plan older than this at departure gets a remark (hours)'],
];
export const DEF_POLICY = { on: false, altn: true, ...Object.fromEntries(POLICY.map((x) => [x[0], x[1]])) };
export function cleanPolicy(b) {
  const o = b && typeof b === 'object' ? b : {}, out = { on: o.on === true, altn: o.altn !== false };
  for (const [k, def, lo, hi, label] of POLICY) {
    const v = o[k] == null || o[k] === '' ? def : +o[k];
    if (!Number.isFinite(v) || v < lo || v > hi) throw new DispError(400, label + ': between ' + lo + ' and ' + hi);
    out[k] = Math.round(v * 10) / 10;
  }
  return out;
}
/* the policy from what is kept: null (nothing kept yet) is the default, off. A value out of its bounds (bounds made
   narrower in a later version) turns it off and says why (bad): never a release on a threshold staff did not set */
export function policyOf(raw) {
  if (raw != null && !plainObj(raw)) throw new DispError(503, DISP_DOWN);
  const v = raw || {}, meta = { at: +v.at || 0, by: typeof v.by === 'string' ? v.by : '' };
  try { return { ...cleanPolicy({ ...DEF_POLICY, ...v }), ...meta }; }
  catch (e) { console.warn('[dispatch] the kept policy is not valid: ' + e.message); return { ...DEF_POLICY, ...meta, on: false, bad: e.message }; }
}
/* the policy now. o.copy: KV's copy (for readers such as Flight Watch, where a minute behind does no harm); otherwise
   the ledger's own (the check, /admin), and a ledger that does not answer is 503, never KV's copy instead. Without the
   ledger (LEDGER not bound): KV. A storage error always throws (DispError 503), never the default in its place */
export async function readPolicy(env, o = {}) {
  if (!env || !env.STORE) throw new DispError(503, DISP_DOWN);
  if (hasLedger(env) && !o.copy) {
    let raw;
    try { raw = (await docRead(env, 'disp', [POLICY_KEY])).v[POLICY_KEY]; } catch (e) { console.warn('[dispatch] policy from the ledger:', e && e.message); throw new DispError(503, DISP_DOWN); }
    if (raw === undefined) throw new DispError(503, DISP_DOWN);
    return policyOf(raw);
  }
  return policyOf(await kvJson(env.STORE, POLICY_KEY, { shape: 'object', msg: DISP_DOWN, Err: DispError }));
}

/* ---- the plan summary the EFB sends (SimBrief field names in brackets, see the EFB's dispPlan) ---- */
const num = (v, lo, hi) => { if (v == null || v === '') return null; const n = +v; return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : null; };
const str = (v, n) => String(v == null ? '' : v).replace(/[^\w\- ./]/g, '').trim().slice(0, n);
const icao = (v) => { const s = String(v == null ? '' : v).trim().toUpperCase(); return /^[A-Z0-9]{4}$/.test(s) ? s : ''; };
export function cleanPlan(p) {
  if (!p || typeof p !== 'object') return null;
  const W = 2_000_000, T = 2e10, D = 30 * 3600;
  const o = {
    gen: num(p.gen, 1e9, T),                 // when SimBrief made it, unix s [params.time_generated]
    flight: str(p.flight, 12).toUpperCase(), // [general.icao_airline + general.flight_number]
    reg: str(p.reg, 10).toUpperCase(), type: str(p.type, 6).toUpperCase(),
    units: p.units === 'lbs' ? 'lbs' : 'kgs',
    /* fuel, in the plan's units [fuel.*] */
    taxi: num(p.taxi, 0, W), trip: num(p.trip, 0, W), cont: num(p.cont, 0, W), altn: num(p.altn, 0, W), fin: num(p.fin, 0, W),
    extra: num(p.extra, 0, W), etops: num(p.etops, 0, W), block: num(p.block, 0, W), tof: num(p.tof, 0, W), minTo: num(p.minTo, 0, W), tanks: num(p.tanks, 0, W),
    /* times: unix s, and lengths in s [times.*] */
    out: num(p.out, 1e9, T), on: num(p.on, 1e9, T), ete: num(p.ete, 0, D), txo: num(p.txo, 0, 7200),
    contT: num(p.contT, 0, D), finT: num(p.finT, 0, D), extraT: num(p.extraT, 0, D),
    /* weights [weights.*] */
    zfw: num(p.zfw, 0, W), mzfw: num(p.mzfw, 0, W), tow: num(p.tow, 0, W), mtow: num(p.mtow, 0, W), ldw: num(p.ldw, 0, W), mlw: num(p.mlw, 0, W),
    /* alternates [alternate (one or a list)], takeoff alternate [takeoff_altn] */
    alts: [...new Set((Array.isArray(p.alts) ? p.alts : []).map(icao).filter(Boolean))].slice(0, 4),
    toAlt: icao(p.toAlt), fl: num(p.fl, 0, 60000), etopsOn: p.etopsOn === true,
  };
  if (o.block == null && o.trip == null) return null;
  return o;
}
/* the plan as the check sees it: a hash of the whole cleaned summary (every field checkPlan reads; cleanPlan makes them
   in one order), so any change (a ZFW over its limit, no final reserve, a later ETA) is a new plan, checked again,
   never one that keeps the release of the plan before it. Two 32-bit FNV-1a hashes (different seeds, the second
   mixed with the first) */
export function planKey(p) {
  const s = JSON.stringify(p); let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 16777619) ^ (a >>> 15); }
  return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
}
/* GSX Pro's count (Dec 2026). The summary carries the plan's weights; once GSX has boarded the flight, the loadsheet's
   weights (w.paxAct, loadsheet.js) are the ones that fly, so the check reads those: ZFW, TOW and landing weight as
   finalFigures works them out for the loadsheet (one rule, so the two never disagree at a limit), the limits the
   plan's. Only weights of this very plan count (the same SimBrief generation, ZFW and TOW): the check-in may still
   hold an earlier plan's when a new plan came without them. No landing weight when the weights have neither trip
   fuel nor one (finalFigures would take the TOW). The check's key is the plan's with the count after it
   (planKey~gN): a new count is checked again, and the plan is the same plan (baseKey), so a release it had stands
   when the weights still fit (crew.js dispatch). Without a count both are exactly as before */
const gsxOf = (ci, p) => {
  const w = ci && ci.w;
  if (!p || !w || w.paxAct == null || w.pax == null || (w.units === 'lbs' ? 'lbs' : 'kgs') !== p.units) return null;
  return w.zfw === p.zfw && w.tow === p.tow && (p.gen == null || String(p.gen) === String(w.gen)) ? w : null;
};
export function dispPlan(ci, p) {
  const w = gsxOf(ci, p); if (!w) return p;
  const F = finalFigures(ci, w);
  return { ...p, zfw: F.zfw, tow: F.tow, ldw: w.trip != null || w.ldw != null ? F.law : null, paxAct: w.paxAct };
}
export function dispKey(ci, p) { const w = gsxOf(ci, p); return planKey(p) + (w ? '~g' + w.paxAct : ''); }
export const baseKey = (k) => String(k || '').split('~')[0];
/* the weight limits: hard findings (a plan over one cannot go) */
export const WEIGHT_KEYS = ['zfw', 'tow', 'ldw'];
export function weightItems(p) {
  const U = p.units === 'lbs' ? 'lb' : 'kg', n = (v) => Math.round(v).toLocaleString('en-US') + ' ' + U, out = [];
  const gsx = p.paxAct != null ? ' with the ' + p.paxAct + ' passengers GSX boarded' : '';
  for (const [k, e, mx, name] of [['zfw', p.zfw, p.mzfw, 'Zero fuel weight'], ['tow', p.tow, p.mtow, 'Takeoff weight'], ['ldw', p.ldw, p.mlw, 'Landing weight']])
    if (e != null && mx != null && e > mx) out.push({ k, sev: 'hard', t: name + ' ' + n(e) + ' is over the limit of ' + n(mx) + gsx });
  return out;
}

/* ---- TAFs (aviationweather.gov's decoded JSON) ---- */
const SM = 1609.344;
/* visibility in metres: '6+' (P6SM or 9999), 3, '1 1/2', '1/4' (statute miles) */
export function visM(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim(); if (/\+$/.test(s) || /^P/i.test(s)) return 10000;
  let n = 0;
  for (const part of s.split(/\s+/)) { const m = part.match(/^(\d+)\/(\d+)$/); if (m && +m[2]) n += +m[1] / +m[2]; else if (part !== '' && Number.isFinite(+part)) n += +part; else return null; }
  return Math.round(n * SM);
}
/* the ceiling in feet: the lowest broken or overcast layer, or the vertical visibility */
export function cigFt(f) {
  let c = Infinity;
  for (const cl of (f && f.clouds) || []) if (cl && /^(BKN|OVC|OVX)$/.test(String(cl.cover || '')) && Number.isFinite(+cl.base)) c = Math.min(c, +cl.base);
  if (f && f.vertVis != null && f.vertVis !== '' && Number.isFinite(+f.vertVis)) { const v = +f.vertVis; c = Math.min(c, v < 50 ? v * 100 : v); }
  return c;
}
const HZ = [[/TS/, 'thunderstorms'], [/FZ(RA|DZ|FG)/, 'freezing precipitation'], [/\+[A-Z]*SN/, 'heavy snow'], [/GR|GS/, 'hail'], [/FC/, 'funnel cloud'], [/[+]?(SS|DS)/, 'sand or dust storm'], [/SQ/, 'squalls']];
export function hazards(wx) {
  const out = new Set();
  for (const t of String(wx || '').toUpperCase().split(/\s+/)) { if (!t || /^VC/.test(t) && !/TS/.test(t)) continue; for (const [re, name] of HZ) if (re.test(t)) out.add(name); }
  return out;
}
/* the worst forecast in a time window (ms): prevailing (the TAF's base, FM and BECMG groups) and temporary (TEMPO,
   PROB) apart. null when the TAF does not reach the window.
   A BECMG group (aviationweather.gov: timeFrom the start of the change, timeBec its end, timeTo the end of the group)
   gives only what changes: what it leaves out (no visibility, no clouds, no weather) stays as it was. While it is
   becoming (timeFrom to timeBec, or timeTo without one) the conditions before it may still hold, so the worse of
   before and after counts: "0600 FG OVC000 BECMG 3011/3014 6000 NSW NSC" is still fog at 12Z. */
const isTemp = (f) => /TEMPO|PROB/i.test(String(f.fcstChange || '')) || (f.probability != null && f.probability !== '');
const has = (v) => v != null && v !== '';
export function tafWindow(taf, t0, t1) {
  if (!taf || !Array.isArray(taf.fcsts)) return null;
  const a = t0 / 1000, b = t1 / 1000, out = { cig: Infinity, vis: Infinity, hz: new Set(), tCig: Infinity, tVis: Infinity, tHz: new Set(), n: 0 };
  const over = (x, y) => +x < b && +y > a;
  const take = (s) => { out.n++; out.cig = Math.min(out.cig, s.cig); if (s.vis != null) out.vis = Math.min(out.vis, s.vis); s.hz.forEach((x) => out.hz.add(x)); };
  let prev = null;   // the prevailing conditions as the last group left them: { cig, vis, hz }
  for (const f of taf.fcsts) {
    if (!f) continue;
    if (isTemp(f)) {
      if (!over(f.timeFrom, f.timeTo)) continue;
      const v = visM(f.visib); out.tCig = Math.min(out.tCig, cigFt(f)); if (v != null) out.tVis = Math.min(out.tVis, v); hazards(f.wxString).forEach((x) => out.tHz.add(x));
      continue;
    }
    const becmg = /BECMG/i.test(String(f.fcstChange || '')) && prev;
    const s = becmg
      ? { cig: (Array.isArray(f.clouds) && f.clouds.length) || has(f.vertVis) ? cigFt(f) : prev.cig, vis: has(f.visib) ? visM(f.visib) : prev.vis, hz: has(f.wxString) ? hazards(f.wxString) : prev.hz }
      : { cig: cigFt(f), vis: visM(f.visib), hz: hazards(f.wxString) };
    if (becmg) {
      const end = has(f.timeBec) ? Math.min(+f.timeBec, +f.timeTo) : +f.timeTo;
      if (over(f.timeFrom, end)) { take(prev); take(s); }
      if (over(end, f.timeTo)) take(s);
    } else if (over(f.timeFrom, f.timeTo)) take(s);
    prev = s;
  }
  return out.n ? out : null;
}
/* TAFs for some airports, one request: { ICAO: taf } (an airport with none is left out); null when it failed */
export async function fetchTafs(ids, fetcher = fetch) {
  const L = [...new Set(ids.filter((x) => /^[A-Z0-9]{4}$/.test(x)))]; if (!L.length) return {};
  try {
    const r = await fetcher('https://aviationweather.gov/api/data/taf?format=json&ids=' + L.join(','), { headers: { Accept: 'application/json', 'User-Agent': 'Polaris EFB' } });
    if (!r.ok) return null;
    const out = {};
    for (const t of (await r.json()) || []) { const k = String((t && t.icaoId) || '').toUpperCase(); if (k && (!out[k] || +t.issueTime > +out[k].issueTime || Date.parse(t.issueTime) > Date.parse(out[k].issueTime))) out[k] = t; }
    return out;
  } catch (e) { return null; }
}

/* ---- the check ---- */
const ft = (v) => (v === Infinity ? 'none' : Math.round(v) + ' ft'), m = (v) => (v === Infinity ? '10 km+' : v >= 9999 ? '10 km+' : Math.round(v) + ' m');
const hm = (t) => new Date(t).toISOString().slice(11, 16).replace(':', '') + 'Z';
const list = (s) => [...s].join(', ');
/* when the flight leaves and lands (ms): the booking's STD, else the plan's; landing from the plan's times. With now:
   a departure time already past is now (the flight is late: a check made then is for when it can still leave), and
   the landing moves with it */
export function flightTimes(ci, p, now) {
  let etd = (ci && ci.std) || (p.out ? p.out * 1000 : null), eta = null;
  if (etd && p.ete) eta = etd + ((p.txo != null ? p.txo : 900) + p.ete) * 1000;
  else if (p.on) eta = p.on * 1000;
  else if (ci && ci.sta) eta = ci.sta;
  if (now && etd && etd < now) { const late = now - etd; etd = now; if (eta) eta += late; }
  return { etd, eta };
}
/* -> { res: 'ok' | 'remarks' | 'hold' | 'fail', items: [{ k, sev: 'hard' | 'soft' | 'warn', t }], etd, eta }.
   wx: { ICAO: taf } or null (the weather could not be read) */
export function checkPlan(ci, p, wx, P, now = Date.now()) {
  const items = [], add = (k, sev, t) => items.push({ k, sev, t }), U = p.units === 'lbs' ? 'lb' : 'kg', n = (v) => Math.round(v).toLocaleString('en-US') + ' ' + U;
  const { etd, eta } = flightTimes(ci, p, now);
  /* the plan is the booking's */
  if (ci) {
    const fl = String(ci.callsign || ci.flight || '').replace(/\s+/g, '').toUpperCase(), fls = [ci.callsign, ci.flight].map((x) => String(x || '').replace(/\s+/g, '').toUpperCase()).filter(Boolean);
    if (p.flight && fls.length && !fls.includes(p.flight)) add('flight', 'warn', 'The plan is for ' + p.flight + '; the booking is ' + fl);
    if (p.reg && ci.registration && p.reg.replace(/-/g, '') !== String(ci.registration).toUpperCase().replace(/[\s-]/g, '')) add('reg', 'warn', 'The plan is for ' + p.reg + '; the booking is ' + String(ci.registration).toUpperCase());
  }
  if (p.gen && etd && etd - p.gen * 1000 > P.ageH * 3600_000) add('age', 'warn', 'The plan was made ' + Math.round((etd - p.gen * 1000) / 3600_000) + ' h before departure: winds and weather may have changed');
  /* weights (with GSX's count, the final ones: dispPlan) */
  items.push(...weightItems(p));
  /* fuel */
  if (p.block == null) add('block', 'hard', 'The plan has no block fuel');
  else {
    if (p.minTo != null && p.block < p.minTo + (p.taxi || 0) - 1) add('minfuel', 'hard', 'Block fuel ' + n(p.block) + ' is less than the minimum takeoff fuel and taxi, ' + n(p.minTo + (p.taxi || 0)));
    if (p.tanks != null && p.tanks > 0 && p.block > p.tanks * 1.005) add('tanks', 'hard', 'Block fuel ' + n(p.block) + ' is more than the tanks hold, ' + n(p.tanks));
  }
  /* how long the fuel lasts (SimBrief's times.reserve_time, contfuel_time, extrafuel_time, in seconds as SimBrief
     sends them): used only when it agrees with the fuel it stands for at the trip's average burn within a factor of 4,
     so a field in other units (minutes would be 60 times off) skips that minute check, never fails or passes on it */
  const rate = p.trip > 0 && p.ete > 0 ? p.trip / p.ete : null, secs = (t, f) => (t != null && (!rate || !f || (t * rate * 4 > f && t * rate < f * 4)) ? t : null);
  const finT = secs(p.finT, p.fin), contT = secs(p.contT, p.cont), extraT = secs(p.extraT, p.extra);
  if (!p.fin) add('final', 'hard', 'The plan has no final reserve fuel');
  else if (finT != null && finT < P.finalMin * 60 - 30) add('final', 'hard', 'Final reserve is ' + Math.round(finT / 60) + ' min; the policy is ' + P.finalMin + ' min');
  if (p.trip != null && p.trip > 0) {
    const need = (P.contPct / 100) * p.trip, short = p.cont == null || p.cont < need * 0.98, shortT = contT != null && contT < P.contMin * 60 - 30;
    if (P.contPct > 0 && short) add('cont', 'soft', 'Contingency fuel ' + n(p.cont || 0) + ' is less than ' + P.contPct + '% of trip fuel (' + n(need) + ')');
    else if (P.contMin > 0 && shortT) add('cont', 'soft', 'Contingency fuel lasts ' + Math.round(contT / 60) + ' min; the policy is at least ' + P.contMin + ' min');
  }
  /* alternates */
  const dest = ci && ci.to, alts = p.alts.filter((x) => x !== dest);
  if (P.altn && !alts.length) add('altn', 'hard', 'The plan has no destination alternate');
  else if (alts.length && !p.altn) add('altnfuel', 'soft', 'The plan has no fuel to the alternate ' + alts[0]);
  /* the weather */
  if (wx == null) add('wx', 'warn', 'The forecasts could not be read: check the weather yourself');
  else {
    const w = P.win * MIN, at = (id, t) => (t ? tafWindow(wx[id], t - w, t + w) : null), soon = (t) => t && t - now < 30 * 3600_000;
    /* destination: under its planning minima, two alternates are needed; thunderstorms and the like, a remark */
    if (dest && eta) {
      const d = at(dest, eta);
      if (!wx[dest]) { if (alts.length < 2) add('desttaf', 'soft', 'No TAF for the destination ' + dest + ': plan a second alternate'); }
      /* a TAF that does not reach the ETA: within 30 h it will not before departure, so it is as good as none (a
         second alternate, or the captain's word); further out a remark, to check again */
      else if (!d) {
        if (!soon(eta)) add('desttaf', 'warn', 'The TAF for ' + dest + ' does not reach the ETA of ' + hm(eta) + ' yet: check again before departure');
        else if (alts.length < 2) add('desttaf', 'soft', 'The TAF for ' + dest + ' does not cover the ETA of ' + hm(eta) + ': plan a second alternate');
      } else {
        if ((d.cig < P.destCig || d.vis < P.destVis) && alts.length < 2) add('destwx', 'soft', dest + ' forecast below the destination minima around ' + hm(eta) + ' (ceiling ' + ft(d.cig) + ', visibility ' + m(d.vis) + '): plan a second alternate');
        else if (d.tCig < P.destCig || d.tVis < P.destVis) add('desttempo', 'warn', dest + ': TEMPO or PROB below minima around ' + hm(eta) + ' (ceiling ' + ft(d.tCig) + ', visibility ' + m(d.tVis) + ')');
        const hz = new Set([...d.hz, ...d.tHz]);
        if (hz.size) add('desthz', 'warn', dest + ': ' + list(hz) + ' forecast around ' + hm(eta) + (extraT != null && extraT < 15 * 60 ? ': consider extra fuel' : ''));
      }
    }
    /* alternates: at least one at or above the alternate minima. With none, each is judged and named (keys carry the
       airport, so a captain who accepted one alternate's weather has not accepted another's): no TAF or below the
       minima is soft; a TAF that does not reach yet is a remark only while the ETA is more than 30 h away */
    if (alts.length && eta) {
      const ta = eta + 45 * MIN, res = alts.map((id) => ({ id, taf: wx[id], d: at(id, ta) }));
      const good = res.filter((r) => r.d && r.d.cig >= P.altnCig && r.d.vis >= P.altnVis);
      if (!good.length) {
        for (const r of res) {
          if (!r.taf) add('altntaf:' + r.id, 'soft', 'No TAF for the alternate ' + r.id + ': choose an alternate with a TAF');
          else if (!r.d) add('altntaf:' + r.id, soon(eta) ? 'soft' : 'warn', 'The TAF for the alternate ' + r.id + ' does not reach the time you could get there' + (soon(eta) ? '' : ' yet: check again before departure'));
          else add('altnwx:' + r.id, 'soft', r.id + ' forecast below the alternate minima (ceiling ' + ft(r.d.cig) + ', visibility ' + m(r.d.vis) + '; the policy is ' + P.altnCig + ' ft and ' + P.altnVis + ' m)');
        }
      } else {
        const g = good[0];
        if (g.d.tCig < P.altnCig || g.d.tVis < P.altnVis) add('altntempo', 'warn', g.id + ': TEMPO or PROB below the alternate minima');
        /* the alternate counted on: its thunderstorms and the like, a remark as at the destination */
        const hz = new Set([...g.d.hz, ...g.d.tHz]);
        if (hz.size) add('altnhz', 'warn', g.id + ': ' + list(hz) + ' forecast around ' + hm(ta));
      }
    }
    /* departure: below landing minima, a takeoff alternate. No TAF there, or one that does not cover the departure
       (within 30 h it will not in time), is weather nobody knows: a takeoff alternate too, or the captain's word */
    if (ci && ci.from && etd) {
      const d = at(ci.from, etd);
      if (!d && !p.toAlt) {
        if (!wx[ci.from]) add('deptaf', soon(etd) ? 'soft' : 'warn', 'No TAF for the departure ' + ci.from + ': plan a takeoff alternate');
        else add('deptaf', soon(etd) ? 'soft' : 'warn', 'The TAF for ' + ci.from + ' does not cover the departure at ' + hm(etd) + (soon(etd) ? ': plan a takeoff alternate' : ' yet: check again before departure'));
      }
      if (d && (d.cig < P.depCig || d.vis < P.depVis) && !p.toAlt) add('toalt', 'soft', ci.from + ' forecast below landing minima around ' + hm(etd) + ' (ceiling ' + ft(d.cig) + ', visibility ' + m(d.vis) + '): plan a takeoff alternate');
      const hz = d ? new Set([...d.hz, ...d.tHz]) : new Set();
      if (hz.size) add('dephz', 'warn', ci.from + ': ' + list(hz) + ' forecast around ' + hm(etd));
    }
  }
  const has = (s) => items.some((x) => x.sev === s);
  return { res: has('hard') ? 'fail' : has('soft') ? 'hold' : has('warn') ? 'remarks' : 'ok', items, etd, eta };
}
export const released = (disp) => !!(disp && disp.rel);

/* ---- the release: an AOC message (wording: aoctpl.js 'rel') ---- */
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
export function releaseNo(ci, n, now = Date.now()) {
  const d = new Date((ci && ci.std) || now), fl = String((ci && (ci.callsign || ci.flight)) || 'PAW').replace(/\s+/g, '').toUpperCase();
  return fl + '/' + String(d.getUTCDate()).padStart(2, '0') + MON[d.getUTCMonth()] + '/R' + n;
}
export function releaseMsg(ci, p, disp, now = Date.now(), T = null) {
  const U = p.units === 'lbs' ? 'LB' : 'KG', n = (v) => (v == null ? '' : Math.round(v).toLocaleString('en-US')), d = new Date(now);
  const warn = disp.items.filter((x) => x.sev === 'warn'), soft = disp.items.filter((x) => x.sev === 'soft'), rmk = [];
  if (disp.capt) { rmk.push('CAPT DISCRETION:'); for (const x of soft) rmk.push('- ' + x.t); rmk.push('REASON: ' + disp.capt.reason); }
  if (warn.length) { rmk.push('REMARKS:'); for (const x of warn) rmk.push('- ' + x.t); }
  const vars = { RELNO: disp.rel ? disp.rel.no : '', TIME: hm(now), FLIGHT: String(ci.callsign || ci.flight || '').replace(/\s+/g, '').toUpperCase(),
    DATE: String(d.getUTCDate()).padStart(2, '0') + MON[d.getUTCMonth()], FROM: ci.from || '----', TO: ci.to || '----', ALTN: p.alts.filter((x) => x !== ci.to).join(' '),
    TOALT: p.toAlt, REG: p.reg || ci.registration || '', TYPE: p.type || ci.type || '', STD: disp.etd ? hm(disp.etd) : '', ETA: disp.eta ? hm(disp.eta) : '', UNITS: U,
    BLOCK: n(p.block), TRIP: n(p.trip), CONT: n(p.cont), ALTNF: n(p.altn), FINAL: n(p.fin), EXTRA: p.extra ? n(p.extra) : '', TAXI: n(p.taxi),
    REMARKS: rmk.length ? rmk.join('\n') : 'REMARKS NIL' };
  return aocMsg(T, 'rel', vars);
}

/* ---- the log (for /admin) ---- */
const sizeOf = (x) => new TextEncoder().encode(JSON.stringify(x)).length;
/* the last 30 days, newest first, at most LOG_MAX checks and LOG_BYTES: what does not fit is the oldest, let go */
export function logTrim(L, now = Date.now()) {
  const out = []; let bytes = 2;
  for (const x of L) {
    if (!x || !(now - x.t < LOG_DAYS * 86400_000)) continue;
    const n = sizeOf(x) + 1; if (out.length >= LOG_MAX || bytes + n > LOG_BYTES) break;
    out.push(x); bytes += n;
  }
  return out;
}
/* one check, added through the ledger (docEdit: one change after another, none written back over another's). A check
   that says nothing new for the same plan (same result, not the captain's) replaces the one before it. A log that
   cannot be read or kept loses this entry (logged), never the others, and never holds up the release */
export async function logCheck(env, e) {
  if (!env || !env.STORE) return false;
  const now = Date.now(), entry = { id: now.toString(36) + Math.random().toString(36).slice(2, 8), t: now, ...e,
    items: (e.items || []).slice(0, 12).map((x) => ({ sev: x.sev, t: String(x.t).slice(0, 200) })) };
  if (e.capt) entry.capt = { reason: String(e.capt.reason || '').slice(0, 200) }; else delete entry.capt;
  try {
    await docEdit(env, 'disp', (v) => {
      const L = Array.isArray(v[LOG_KEY]) ? v[LOG_KEY] : [];
      const same = (x) => x && x.bid === e.bid && x.u === e.u && x.key === e.key && x.res === e.res && !e.capt && !x.capt;
      return { put: { [LOG_KEY]: logTrim([entry, ...L.filter((x) => !same(x))], now) } };
    }, { Err: DispError, msg: DISP_DOWN });
    return true;
  } catch (er) { console.warn('[dispatch log]', er && er.message); return false; }
}

const jsonRes = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const FIELDS = POLICY.map(([k, def, lo, hi, label]) => ({ k, def, lo, hi, label }));
export async function dispatchAdmin(req, path, env, who) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (path !== '/admin/api/dispatch') return jsonRes({ error: 'Not found' }, 404);
    if (req.method === 'GET') {
      /* what is kept (the ledger's, as the check reads it), or 503: never the default shown as if staff had saved it */
      let raw, log;
      if (hasLedger(env)) {
        try { const j = await docRead(env, 'disp'); raw = j.v[POLICY_KEY]; log = j.v[LOG_KEY]; } catch (e) { console.warn('[dispatch] from the ledger:', e && e.message); throw new DispError(503, DISP_DOWN); }
        if (raw === undefined) throw new DispError(503, DISP_DOWN);
      } else { raw = await kvJson(kv, POLICY_KEY, { shape: 'object', msg: DISP_DOWN, Err: DispError }); log = await kvJson(kv, LOG_KEY, { shape: 'array', msg: DISP_DOWN, Err: DispError }); }
      return jsonRes({ policy: policyOf(raw), def: DEF_POLICY, fields: FIELDS, log: (Array.isArray(log) ? log : []).slice(0, LOG_OUT) });
    }
    if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
    let b = {}; try { b = await req.json(); } catch (e) {}
    const ch = plainObj(b.policy) ? b.policy : {}, by = String(typeof who === 'string' ? who : (who && who.email) || '').slice(0, 120);
    /* the values sent, on the policy as kept now (docEdit): two staff changing two values at once both stand, and a
       read that fails saves nothing (503), never the defaults with one value changed */
    const { p } = await docEdit(env, 'disp', (v) => {
      const p = { ...cleanPolicy({ ...policyOf(v[POLICY_KEY]), ...ch }), at: Date.now(), by };
      return { p, put: { [POLICY_KEY]: p } };
    }, { Err: DispError, msg: DISP_DOWN });
    return jsonRes({ ok: true, policy: p });
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500); }
}

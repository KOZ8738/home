/* ---------- The final loadsheet: an automatic AOC 15 minutes before departure ----------
   As an airline's load control sends the crew the final loadsheet by ACARS before departure, the EFB sends the
   Worker the weights of the plan loaded for the flight the pilot checked in to (SimBrief: planned passengers, bags,
   cargo, fuel and the weight limits), and 15 minutes before STD the crew get "LOADSHEET FINAL" as an AOC message.
   The figures are the plan's with the small changes a real departure has (a few no-shows or a standby passenger,
   a little more or less cargo), always the same for a booking and never over a limit, and the changes from the plan
   are listed so the crew can update the FMS. No centre of gravity is given: the simulator's own is the one to use.

   The weights are kept with the pilot's check-in in the crew Durable Object (crew.js, job "ls"). Staff can turn the
   message off on /admin (Auto AOC tab).

   GSX Pro's count (Dec 2026): when GSX has finished boarding, the EFB sends the passengers it boarded (paxAct, with
   paxSrc "gsx") with the plan's figures. Those are the passengers on board, so they replace the plan's: no no-shows
   or cargo change are made up, and nobody is taken off to fit a limit (an underload below zero says which limit is
   over). A count that comes after the final loadsheet went out sends it again as the next edition when the figures
   differ from the last one sent (lsRevision, crew.js); the dispatch release is checked on these weights too (dispatch.js dispPlan). The EFB works the same
   figures out with the same rule, for its own pages. */

import { aocMsg } from './aoctpl.js';

const num = (v, lo, hi) => { const n = +v; return isFinite(n) && n >= lo && n <= hi ? Math.round(n) : null; };
/* a field the EFB sends as null when the plan has none: missing, not 0 (num would make it 0) */
const opt = (v, lo, hi) => (v == null || v === '' ? null : num(v, lo, hi));
const str = (v, n) => String(v == null ? '' : v).replace(/[^\w\- ./]/g, '').trim().slice(0, n);

/* what the EFB sends, checked: weights in the plan's units (kgs or lbs) */
export function cleanWeights(w) {
  if (!w || typeof w !== 'object') return null;
  const W = 2_000_000, o = {
    units: w.units === 'lbs' ? 'lbs' : 'kgs',
    zfw: num(w.zfw, 1000, W), mzfw: num(w.mzfw, 1000, W), tow: num(w.tow, 1000, W), mtow: num(w.mtow, 1000, W), ldw: num(w.ldw, 1000, W), mlw: num(w.mlw, 1000, W), oew: num(w.oew, 500, W),
    pax: num(w.pax, 0, 1000), bags: num(w.bags, 0, 3000), paxWt: num(w.paxWt, 30, 400), bagWt: num(w.bagWt, 5, 200), cargo: num(w.cargo, 0, W), freight: num(w.freight, 0, W), payload: num(w.payload, 0, W),
    block: num(w.block, 0, W), tof: opt(w.tof, 0, W), trip: opt(w.trip, 0, W), taxi: num(w.taxi, 0, 50_000), seats: num(w.seats, 0, 1000),
    reg: str(w.reg, 10).toUpperCase(), type: str(w.type, 6).toUpperCase(), gen: str(w.gen, 24),
  };
  if (o.zfw == null || o.tow == null) return null;
  if (o.tof == null && o.tow != null) o.tof = o.tow - o.zfw;
  /* the passengers GSX boarded: only with the plan's own count to set them against, and only when sent (weights
     without them are kept exactly as before) */
  const act = w.paxAct == null || w.paxAct === '' ? null : num(w.paxAct, 0, 1000);
  if (act != null && o.pax != null && w.pax != null && w.pax !== '') { o.paxAct = act; if (w.paxSrc === 'gsx') o.paxSrc = 'gsx'; }
  return o;
}

/* a small random generator that gives the same numbers for the same booking */
function seeded(text) {
  let h = 2166136261; for (const c of String(text)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/* the final figures: { pax, dPax, load, dCargo, zfw, dZfw, tow, law, tof, trip, under, lim, gsx }. A passenger counts
   with their bags: SimBrief's passenger weight when it already includes them (about 90 kg / 200 lb or more), else that
   plus a bag. Cargo moves by up to about 2% of the freight. With GSX's count (w.paxAct, gsx) the passengers are those
   it boarded and nothing else changes: no made-up variation, nothing trimmed, and under may be below zero */
export function finalFigures(ci, w) {
  const lb = w.units === 'lbs', pw = w.paxWt || (lb ? 220 : 100), perPax = pw >= (lb ? 200 : 90) ? pw : pw + (lb ? 45 : 20), round = lb ? 20 : 10;
  const payload = w.payload != null ? w.payload : w.oew != null ? w.zfw - w.oew : null;
  const gsx = w.paxAct != null && w.pax != null;
  let dPax = 0, dCargo = 0;
  if (gsx) dPax = w.paxAct - w.pax;
  else {
    const rnd = seeded((ci.bookingId || '') + ':' + (ci.std || '') + ':' + (w.gen || ''));
    const freight = w.freight != null ? w.freight : payload != null && w.pax != null ? Math.max(0, payload - w.pax * perPax) : 0;
    /* passengers: up to three no-shows, sometimes one standby */
    if (w.pax > 0) { dPax = -Math.floor(rnd() * 4) + (rnd() < 0.3 ? 1 : 0); if (w.seats && w.pax + dPax > w.seats) dPax = w.seats - w.pax; if (w.pax + dPax < 0) dPax = -w.pax; }
    dCargo = freight > 0 ? Math.round(((rnd() * 4 - 2) / 100) * freight / round) * round : 0;
    /* never over a limit: take cargo off first, then passengers */
    const room = Math.min(w.mzfw != null ? w.mzfw - w.zfw : Infinity, w.mtow != null ? w.mtow - w.tow : Infinity, w.mlw != null && w.ldw != null ? w.mlw - w.ldw : Infinity);
    const dw = () => Math.round(dPax * perPax) + dCargo;
    if (dw() > room) dCargo = Math.max(-freight, dCargo - Math.ceil((dw() - Math.max(room, 0)) / round) * round);
    while (dw() > Math.max(room, 0) && dPax > -(w.pax || 0)) dPax--;
  }
  const dW = Math.round(dPax * perPax) + dCargo, zfw = w.zfw + dW, tof = w.tof != null ? w.tof : w.tow - w.zfw, tow = zfw + tof, trip = w.trip != null ? w.trip : w.ldw != null ? w.tow - w.ldw : 0, law = tow - trip;
  const lim = [['ZFW', w.mzfw != null ? w.mzfw - zfw : Infinity], ['TOW', w.mtow != null ? w.mtow - tow : Infinity], ['LAW', w.mlw != null ? w.mlw - law : Infinity]].sort((x, y) => x[1] - y[1])[0];
  return { pax: w.pax != null ? w.pax + dPax : null, dPax, load: payload != null ? payload + dW : null, dCargo, zfw, dZfw: dW, tow, law, tof, trip, under: isFinite(lim[1]) ? lim[1] : null, lim: isFinite(lim[1]) ? lim[0] : '', gsx };
}

const pad = (v, n) => String(v).padStart(n);
const sgn = (v) => (v > 0 ? '+' : v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US');
/* the message: { title, body, figures }, in the wording set on /admin (T: aoctpl.js's templates; the default without
   it). ed: the edition (EDNO), 2 and on for the loadsheet sent again with GSX's count */
export function loadsheetMsg(ci, w, now = Date.now(), T = null, ed = 1) {
  const F = finalFigures(ci, w), U = w.units === 'lbs' ? 'LB' : 'KG', d = new Date(now);
  const dd = String(d.getUTCDate()).padStart(2, '0') + ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getUTCMonth()];
  const hm = String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0') + 'Z';
  const fl = String(ci.callsign || ci.flight || '').replace(/\s+/g, '').toUpperCase(), n = (v) => (v == null ? '' : Math.round(v).toLocaleString('en-US'));
  const ch = [];
  if (F.dPax) ch.push('PAX ' + sgn(F.dPax) + (F.gsx ? (w.paxSrc === 'gsx' ? ' (GSX BOARDED)' : ' (BOARDED)') : ''));
  if (F.dCargo) ch.push('CARGO ' + sgn(F.dCargo) + ' ' + U);
  const vars = { TIME: hm, EDNO: String(ed > 1 ? Math.round(ed) : 1), FLIGHT: fl, DATE: dd, FROM: ci.from || '----', TO: ci.to || '----', REG: w.reg || ci.registration || '', TYPE: w.type || ci.type || '',
    STD: ci.std ? new Date(ci.std).toISOString().slice(11, 16).replace(':', '') + 'Z' : '', UNITS: U,
    ZFW: n(F.zfw), MZFW: n(w.mzfw), TOF: n(F.tof), TOW: n(F.tow), MTOW: n(w.mtow), TIF: n(F.trip), LAW: n(F.law), MLW: n(w.mlw), UNDLD: n(F.under), LIMIT: F.under != null ? F.lim : '',
    PAX: F.pax != null ? String(F.pax) : '', SEATS: w.seats ? String(w.seats) : '', LOAD: n(F.load),
    CHANGES: ch.length ? 'CHANGES FROM THE OFP: ' + ch.join(', ') + ', ZFW ' + sgn(F.dZfw) + ' ' + U : 'NO CHANGES FROM THE OFP' };
  const m = aocMsg(T, 'ls', vars);
  /* wording saved before {EDNO} was a field has the edition written in, as the old default did ("EDNO 1"): a later
     edition says its own number there (the first reads exactly as before) */
  const tb = T && T.ls && T.ls.body;
  if (ed > 1 && typeof tb === 'string' && !/\{EDNO\}/.test(tb)) m.body = m.body.replace(/\bEDNO( +)1\b/, 'EDNO$1' + vars.EDNO);
  return { ...m, figures: F };
}

/* the final loadsheet already sent (ci.lsSent) and GSX's count in since: the edition to send it again as (2, 3, ...),
   else 0. Only when the figures differ from the last edition sent (ci.lsFig): the same count posted again sends
   nothing, but a count back to an earlier one (passengers offloaded after an overweight count) or a new plan with
   the same count does, so the crew's latest edition is always what is on board. At most LS_EDS editions, and not
   after the flight has gone: the caller checks it is not off blocks or airborne where it can tell; here, not after
   STD + 1 h (without an STD, 75 minutes after the first went out) */
export const LS_EDS = 5;
export const lsFigOf = (F) => ({ pax: F.pax, zfw: F.zfw, tow: F.tow, law: F.law });
export function lsRevision(ci, now = Date.now()) {
  const w = ci && ci.w; if (!w || w.paxAct == null || !ci.lsSent) return 0;
  const ed = ci.lsEd || 1; if (ed >= LS_EDS) return 0;
  if (now > (ci.std ? ci.std + 60 * 60_000 : ci.lsSent + 75 * 60_000)) return 0;
  const F = lsFigOf(finalFigures(ci, w)), S = ci.lsFig;
  if (S && ['pax', 'zfw', 'tow', 'law'].every((k) => S[k] === F[k])) return 0;
  return ed + 1;
}

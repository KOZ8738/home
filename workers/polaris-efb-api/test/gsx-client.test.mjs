/* The EFB's final weights once GSX has finished boarding (efb/app-*.js: wtFin, wtGsx, ciOfpSync, gxToLs, gxApply,
   pfCalc, the Fuel & weights and Overview load sheet cards). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/gsx-client.test.mjs
   The functions are read out of the app script named in efb/index.html and run in a stand-in page (vm). Without
   GSX, every figure, page and post must come out as before: checked against fixed figures, and (while it is still
   in efb/) against the same parts of the build before the GSX weights run beside them. The vectors are the shared contract's (the server's finalFigures gives the same). */
process.env.TZ = 'UTC';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

const efb = new URL('../../../efb/', import.meta.url);
const app = readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
const SRC = readFileSync(new URL(app, efb), 'utf8');
/* the build before (the other app-*.js in efb/), while it is the one without the GSX weights: once a later build has
   replaced it, the fixed figures in the tests below still hold today's numbers */
const OLD_APP = readdirSync(efb).find((f) => /^app-[\d.]+\.js$/.test(f) && f !== app) || '';
const OLD = OLD_APP && !readFileSync(new URL(OLD_APP, efb), 'utf8').includes('\nfunction wtFin(') ? readFileSync(new URL(OLD_APP, efb), 'utf8') : null;

/* one top-level statement of a script, found by its start at the beginning of a line: the script's style indents
   every line that continues a statement, so it runs to the next line that starts at the left edge (other than a
   closing bracket). (Brackets are not counted: the parts used here hold regular expressions and templates with
   quotes in them.) */
function grab(src, start, name) {
  const i = src.indexOf('\n' + start) + 1; assert.ok(i > 0, 'not in ' + name + ': ' + start);
  let k = src.indexOf('\n', i);
  while (k >= 0 && k + 1 < src.length && /[ \t}\])]/.test(src[k + 1])) k = src.indexOf('\n', k + 1);
  return src.slice(i, k < 0 ? src.length : k) + ';';
}
const COMMON = ['const esc=', 'const S=', 'const N=', 'const fmt=', 'const pad=', 'const hhmm=', 'const utcHM=', 'function components(', 'function rwyHdg(', 'const ACDB=', 'function acType(', 'function AC(',
  'const KGLB=', 'const ft=', 'function seed(', 'function seatLayout(', 'function ldState(', 'const cardH=', 'const sampleNote=', 'function bsSigned(', 'function bsDate(', 'const ICO_I=',
  'const LD321=', 'const RCC_XW=', 'function ld321(', 'function pfApt(', 'function thsTxt(', 'function pfCalc(', 'function ofpFuel(', 'function briefSummary(',
  'let ciOfpSent=', 'function dispPlan(', 'function ciOfpSync(', 'const gxMine=', 'const gxPlan=', 'const GX_DONE=', 'function gxApply(', 'const gxPaxFor=', 'function gxToLs('];
const NEW = ['function wtPlan(', 'const wtNum=', 'function wtFin(', 'function wtGsx(', 'const wtLbl=', 'function wtOvers(', 'const wtOver=', 'const gxPaxAct=', 'function gxPaxChanged(',
  'const gxBrdOk=', 'function gxBrdMark(', 'const gxPostV='];
const EXPORTS = 'pfCalc,ofpFuel,briefSummary,ciOfpSync,gxApply,gxToLs,gxPaxFor';

/* a plan (vector A by default: kgs, 84 kg passengers, 180 booked, ZFW 62000, TOW 70000, LW 66000) */
function mkOfp(o = {}) {
  const w = { est_zfw: 62000, est_tow: 70000, est_ldw: 66000, max_zfw: 73000, max_tow: 89000, max_ldw: 75500, pax_count: 180, pax_weight: 84, payload: 18000, oew: 44000, cargo: 2880, bag_count: 170, ...(o.w || {}) };
  return { params: { units: o.units || 'kgs', request_id: o.id || 'r1', time_generated: '1796025600', airac: '2512' }, weights: w,
    fuel: { plan_takeoff: 8000, est_burn: 4000, enroute_burn: 4000, plan_ramp: 8200, taxi: 200, contingency: 200, reserve: 1100, alternate_burn: 1300, plan_landing: 4000, ...(o.f || {}) },
    general: { icao_airline: 'PAW', flight_number: '123', initial_altitude: '37000', route: 'DCT', route_distance: '400', avg_wind_dir: '270', avg_wind_spd: '40' },
    aircraft: { icaocode: 'A21N', reg: 'JA01PA', name: 'A321neo', max_passengers: 220 }, origin: { icao_code: 'RJTT', plan_rwy: '34R', elevation: '21' }, destination: { icao_code: 'RJAA', plan_rwy: '16R', elevation: '135' },
    alternate: { icao_code: 'RJBB' }, times: { sched_out: '1796032800', est_on: '1796036400' }, atc: { callsign: 'PAW123' } };
}
/* a stand-in page running the parts of one build: its storage, the plan, GSX's state, the check-in and the posts */
function mkPage(src, name, parts, { ofp = mkOfp(), gx = null, fid = 'r1', mode = 'to' } = {}) {
  const mem = new Map(), posts = [], notes = [], timers = [];
  const sb = {
    console, Math, JSON, Date, ofp, cur: 'simbrief', posts, notes, timers,
    store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => { mem.set(k, JSON.stringify(v)); } },
    O: () => ({ o: sb.ofp.origin, d: sb.ofp.destination, a: sb.ofp.alternate || {}, g: sb.ofp.general, ac: sb.ofp.aircraft, fixes: [], unit: /^lb/i.test(sb.ofp.params.units) ? 'LB' : 'KG', flight: 'PAW123', id: sb.ofp.params.request_id }),
    GX: { v: gx, at: gx ? 1 : 0, fid, smp: {} }, RS: { ci: { bookingId: 'b1', from: 'RJTT', to: 'RJAA', std: Date.now() + 7200e3 } },
    authOn: () => true, authSrv: () => 'https://efb.example.test', pmPost: (path, body) => { posts.push({ path, body: JSON.parse(JSON.stringify(body)) }); return Promise.resolve({}); },
    dispGot: () => {}, render: () => { sb.renders = (sb.renders || 0) + 1; }, renders: 0, toast: (t) => notes.push({ toast: t }), gxNote: (o) => notes.push(o),
    gxSample: () => {}, gxLogAdd: () => {}, gxLate: () => {}, gxPaint: () => {}, gxStamp: () => {}, GX_SVC: [], BP: { pfC: { id: 'r1' } },
    setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout: () => {},
    /* the performance inputs: a runway, calm wind; the balance model's own sum (not the final weights) */
    pfState: () => ({ mode: sb.pfMode, to: { apt: 'DEP', rwy: '34R', cc: 6, wd: 0, ws: 0, oat: 15, qnh: 1013, flaps: '1+F', ai: 'OFF', packs: 'ON' }, ld: { apt: 'DEST', rwy: '16R', cc: 6, wd: 0, ws: 0, oat: 15, qnh: 1013, flaps: 'FULL', abk: 'MED', rev: 'ON', al: 'OFF', ai: 'OFF' } }),
    pfMode: mode, runwaysFor: () => ({ '34R': { len: 3360, hdg: 337 }, '16R': { len: 4000, hdg: 157 } }), ldCalc: () => ({ tow: 70412.5, lw: 66388.4, tcg: 28.4 }),
  };
  const ctx = vm.createContext(sb);
  const code = parts.map((p) => grab(src, p, name)).join('\n');
  sb.api = vm.runInContext(code + '\n;({' + EXPORTS + (parts.includes('function wtFin(') ? ',wtFin,wtGsx,wtPlan,gxPaxAct,gxPostV' : '') + '})', ctx);
  sb.flush = () => { for (let n = 0; n < 4 && timers.length; n++) timers.splice(0).forEach((f) => f()); };
  return sb;
}
const page = (o) => mkPage(SRC, app, [...COMMON, ...NEW], o);
const oldPage = (o) => mkPage(OLD, OLD_APP, COMMON, o);
const boarded = (n, more = {}) => ({ board: 6, paxB: n, pax: 180, ...more });

await test('the contract\'s vectors: A (kgs, 172 of 180), B (lbs, 155 of 150), C (A with 200 and MZFW 64000)', () => {
  const { wtFin } = page().api;
  let F = wtFin({ units: 'kgs', paxWt: 84, pax: 180, zfw: 62000, tow: 70000, ldw: 66000, trip: 4000, tof: 8000 }, 172);
  assert.deepEqual([F.perPax, F.dPax, F.dW, F.zfw, F.tow, F.law], [104, -8, -832, 61168, 69168, 65168]);
  F = wtFin({ units: 'lbs', paxWt: 230, pax: 150, zfw: 140000, tow: 160000, ldw: 151000, trip: 9000, tof: 20000 }, 155);
  assert.deepEqual([F.perPax, F.dPax, F.dW, F.zfw, F.tow, F.law], [230, 5, 1150, 141150, 161150, 152150]);
  F = wtFin({ units: 'kgs', paxWt: 84, pax: 180, zfw: 62000, tow: 70000, ldw: 66000, trip: 4000, tof: 8000, mzfw: 64000 }, 200);
  assert.deepEqual([F.dW, F.zfw, F.under, F.lim, F.over], [2080, 64080, -80, 'ZFW', true]);
  /* without the plan's tof / trip they come from its weights; without paxWt 100 kg / 220 lb (+ bags: below 90 / 200) */
  F = wtFin({ units: 'kgs', pax: 180, zfw: 62000, tow: 70000, ldw: 66000 }, 172);
  assert.deepEqual([F.perPax, F.dW, F.tof, F.trip, F.zfw, F.tow, F.law], [100, -800, 8000, 4000, 61200, 69200, 65200]);
  assert.equal(wtFin({ units: 'lbs', paxWt: 190, pax: 10, zfw: 50000, tow: 60000 }, 11).perPax, 235);
  assert.equal(wtFin({ units: 'kgs', pax: 180, zfw: 62000, tow: 70000 }, null), null, 'no count: no final weights');
});

await test('wtGsx: the plan loaded, once GSX has finished boarding it (state 6, this device\'s plan); else null', () => {
  let P = page({ gx: boarded(172) });
  let F = P.api.wtGsx(); assert.deepEqual([F.pax, F.planPax, F.zfw, F.tow, F.law], [172, 180, 61168, 69168, 65168]);
  P = page({ ofp: mkOfp({ units: 'lbs', w: { pax_weight: 230, pax_count: 150, est_zfw: 140000, est_tow: 160000, est_ldw: 151000, max_zfw: 150000, max_tow: 180000, max_ldw: 160000 }, f: { plan_takeoff: 20000, est_burn: 9000, enroute_burn: 9000 } }), gx: { board: 6, paxB: 155, pax: 150 } });
  F = P.api.wtGsx(); assert.deepEqual([F.zfw, F.tow, F.law], [141150, 161150, 152150]);
  assert.equal(page({ gx: { board: 5, paxB: 120, pax: 180 } }).api.wtGsx(), null, 'still boarding');
  assert.equal(page({ gx: boarded(172), fid: 'other-plan' }).api.wtGsx(), null, 'boarding of another plan');
  assert.equal(page().api.wtGsx(), null, 'no GSX');
  const S = page({ gx: boarded(172) }); S.ofp._sample = true; assert.equal(S.api.wtGsx(), null, 'the sample plan');
  assert.equal(page({ gx: boarded(1400) }).api.gxPaxAct(), 1000, 'paxAct is 0..1000');
});

await test('the check-in post: paxAct and paxSrc "gsx" once boarded, the rest the plan\'s; sent again when they change', () => {
  const P = page({ gx: boarded(172) });
  P.api.ciOfpSync(); assert.equal(P.posts.length, 1); const b = P.posts[0];
  assert.equal(b.path, '/api/efb/crew/ofp'); assert.equal(b.body.w.paxAct, 172); assert.equal(b.body.w.paxSrc, 'gsx');
  assert.deepEqual([b.body.w.pax, b.body.w.zfw, b.body.w.tow, b.body.w.ldw, b.body.w.tof, b.body.w.trip, b.body.w.paxWt], [180, 62000, 70000, 66000, 8000, 4000, 84], 'the plan\'s figures');
  P.api.ciOfpSync(); assert.equal(P.posts.length, 1, 'the same: not sent again');
  P.GX.v = boarded(175); P.api.ciOfpSync(); assert.equal(P.posts.length, 2); assert.equal(P.posts[1].body.w.paxAct, 175, 'a new count goes');
  P.GX.v = { board: 1, paxB: 0, pax: 0 }; P.api.ciOfpSync(); assert.equal(P.posts.length, 3);
  assert.ok(!('paxAct' in P.posts[2].body.w) && !('paxSrc' in P.posts[2].body.w), 'no count any more: none sent');
  if (OLD) {
    const O0 = oldPage({ gx: boarded(172) }); O0.api.ciOfpSync();
    const { paxAct, paxSrc, ...rest } = b.body.w; assert.deepEqual(rest, O0.posts[0].body.w, 'every other field as the build before sent it');
    assert.deepEqual(b.body.p, O0.posts[0].body.p);
  }
});

await test('without GSX nothing changes: the post, the V speeds and both load sheet cards are the build before\'s', () => {
  for (const gx of [null, { board: 5, paxB: 90, pax: 180 }]) {
    /* today's numbers, fixed */
    const P = page({ gx }); P.api.ciOfpSync(); const w = P.posts[0].body.w;
    assert.ok(!('paxAct' in w) && !('paxSrc' in w));
    assert.deepEqual([w.units, w.pax, w.zfw, w.tow, w.ldw, w.tof, w.trip, w.paxWt, w.mzfw], ['kgs', 180, 62000, 70000, 66000, 8000, 4000, 84, 73000]);
    assert.equal(P.api.pfCalc().w, 70412.5, 'the balance model\'s TOW'); P.pfMode = 'ld'; assert.equal(P.api.pfCalc().w, 66388.4, 'and LW');
    const f = P.api.ofpFuel(), o = P.api.briefSummary();
    assert.match(f, /Estimated against structural limits/); assert.match(f, />62,000<small>11,000 margin</); assert.match(f, /Payload 18,000 KG · 180 passengers/); assert.doesNotMatch(f, /GSX/);
    assert.match(o, /Estimated ZFW<\/dt><dd>62,000 <small>kg<\/small><\/dd>/); assert.doesNotMatch(o, /GSX|Final/);
  }
  if (!OLD) return;
  for (const gx of [null, { board: 5, paxB: 90, pax: 180 }]) {
    const P = page({ gx }), Q = oldPage({ gx });
    P.api.ciOfpSync(); Q.api.ciOfpSync(); assert.deepEqual(P.posts, Q.posts);
    for (const m of ['to', 'ld']) {
      P.pfMode = Q.pfMode = m; const a = P.api.pfCalc(), c = Q.api.pfCalc();
      assert.deepEqual(JSON.parse(JSON.stringify({ ...a, ac: 0 })), JSON.parse(JSON.stringify({ ...c, ac: 0 })), m);
    }
    assert.equal(P.api.ofpFuel(), Q.api.ofpFuel(), 'Fuel & weights');
    assert.equal(P.api.briefSummary(), Q.api.briefSummary(), 'Overview');
  }
});

await test('performance: once boarded, the take-off and landing weights are the final loadsheet\'s', () => {
  const P = page({ gx: boarded(172) }), Q = page();
  const T = P.api.pfCalc(); assert.equal(T.w, 69168, 'TOW'); assert.equal(Q.api.pfCalc().w, 70412.5, 'without GSX: the balance model\'s');
  P.pfMode = 'ld'; const L = P.api.pfCalc(); assert.equal(L.w, 65168, 'LW');
  assert.ok(T.v2 > 0 && L.vls > 0);
  /* in lb plans the sums are in kg, as before: the final figure converted */
  const B = page({ ofp: mkOfp({ units: 'lbs', w: { pax_weight: 230, pax_count: 150, est_zfw: 140000, est_tow: 160000, est_ldw: 151000, max_zfw: 150000, max_tow: 180000, max_ldw: 160000 }, f: { plan_takeoff: 20000, est_burn: 9000, enroute_burn: 9000 } }), gx: { board: 6, paxB: 155, pax: 150 } });
  assert.ok(Math.abs(B.api.pfCalc().w - 161150 / 2.20462) < 1e-6);
});

await test('Fuel & weights and the Overview load sheet: the final figures, labelled, with the plan\'s beside them', () => {
  const P = page({ gx: boarded(172) }), f = P.api.ofpFuel(), o = P.api.briefSummary();
  assert.match(f, /PAX 172 · GSX boarded \(plan 180\)/); assert.match(f, /61,168<small>plan 62,000 · /); assert.match(f, /69,168<small>plan 70,000 · /); assert.match(f, /65,168<small>plan 66,000 · /);
  assert.doesNotMatch(f, /Over M/);
  assert.match(o, /final · PAX 172 · GSX boarded \(plan 180\)/); assert.match(o, /Final ZFW<\/dt><dd>61,168 <small>kg<\/small> <small>· plan 62,000<\/small>/);
  assert.match(o, /172 <small>GSX boarded \(plan 180\)<\/small>/);
});

await test('vector C on the cards: a limit exceeded is flagged, not trimmed', () => {
  const P = page({ ofp: mkOfp({ w: { max_zfw: 64000 } }), gx: boarded(200) }), f = P.api.ofpFuel(), o = P.api.briefSummary();
  assert.match(f, /64,080<small>plan 62,000 · over by 80<\/small>/); assert.match(f, /Over MZFW by 80 KG<\/b> with the 200 passengers GSX boarded/);
  assert.match(o, /Over MZFW by 80 kg with the 200 passengers GSX boarded/); assert.match(o, /Final ZFW<\/dt><dd>64,080 <small>kg<\/small> <small>· plan 62,000<\/small> <span class="bs-warn"/);
});

await test('boarding complete: one notice, the count in the balance model (J/Y split kept), the post sent', () => {
  const P = page({ gx: { board: 5, paxB: 150, pax: 180 } });
  const ld0 = P.store.get('ld:r1', null); assert.equal(ld0, null);
  P.api.gxApply({ board: 5, paxB: 150, pax: 180 }, 1, 'pc'); P.flush(); P.renders = 0;
  P.api.gxApply(boarded(172), 2, 'pc'); P.flush();
  const n = P.notes.filter((x) => x.title);
  assert.equal(n.length, 1, JSON.stringify(n)); assert.equal(n[0].title + ' · ' + n[0].sub, 'GSX: 172 passengers boarded (plan 180) · weights updated');
  const s = P.store.get('ld:r1'); assert.equal(s.J + s.Y, 172); assert.ok(s.J > 0 && s.Y > 0);
  assert.equal(P.posts.length, 1); assert.equal(P.posts[0].body.w.paxAct, 172); assert.equal(P.BP.pfC, null, 'the PFD bugs are worked out again');
  assert.ok(P.renders >= 1, 'Download drawn again');
  /* the same state again: nothing new */
  P.api.gxApply(boarded(172), 3, 'pc'); P.flush(); assert.equal(P.posts.length, 1); assert.equal(P.notes.filter((x) => x.title).length, 1);
  /* another plan's boarding: not this plan's weights */
  const Q = page({ gx: { board: 5, paxB: 150, pax: 180 }, fid: 'other' }); Q.api.gxApply(boarded(172), 2, 'remote'); Q.flush();
  assert.equal(Q.posts.length, 0); assert.equal(Q.store.get('ld:r1', null), null);
  assert.deepEqual(Q.notes.map((x) => x.title), ['Boarding complete']);
});

await test('a count already final when the page starts reading goes in quietly, and is posted', () => {
  const P = page(); P.GX.v = null; P.GX.at = 0;
  P.api.gxApply(boarded(172), Date.now(), 'remote'); P.flush();
  assert.equal(P.notes.length, 0); const s = P.store.get('ld:r1'); assert.equal(s.J + s.Y, 172);
  assert.equal(P.posts.length, 1); assert.equal(P.posts[0].body.w.paxAct, 172);
});

/* ---- review of e146b85 ---- */
await test('review 1a: the simulator PC loads the next plan while GSX still shows the last boarding complete: not its count', () => {
  const P = page({ gx: null }); P.GX.v = null; P.GX.at = 0;
  P.api.gxApply({ board: 5, paxB: 100, pax: 180 }, 1, 'pc'); P.api.gxApply(boarded(172), 2, 'pc'); P.flush();
  assert.equal(P.api.wtGsx().zfw, 61168, 'flight 1 boarded'); assert.equal(P.posts.length, 1);
  /* flight 2 loaded (gxRaw rebinds the plan); GSX still shows flight 1's 172 boarded */
  P.ofp = mkOfp({ id: 'r2' }); P.GX.fid = 'r2'; P.RS.ci = { bookingId: 'b2', from: 'RJTT', to: 'RJAA', std: Date.now() + 7200e3 };
  P.api.gxApply(boarded(172), 3, 'pc'); P.flush();
  assert.equal(P.api.gxPaxFor(), null); assert.equal(P.api.wtGsx(), null, 'flight 2 keeps its plan figures');
  assert.ok(P.posts.slice(1).every((x) => !('paxAct' in x.body.w)), 'no count posted for flight 2');
  assert.equal(P.store.get('ld:r2', null), null, 'nor put in its balance model');
  assert.deepEqual([P.api.gxPostV().board, P.api.gxPostV().paxB], [1, 0], 'other devices are told boarding is not done for flight 2');
  /* flight 2's own boarding: GSX goes through another state, then completes (the same count as flight 1's) */
  P.api.gxApply({ board: 1, paxB: 0, pax: 0 }, 4, 'pc'); P.api.gxApply({ board: 5, paxB: 50, pax: 180 }, 5, 'pc'); P.flush(); const n0 = P.posts.length;
  P.api.gxApply(boarded(172), 6, 'pc'); P.flush();
  assert.equal(P.api.gxPaxFor(), 172); assert.equal(P.posts.length, n0 + 1); assert.equal(P.posts.at(-1).body.bookingId, 'b2'); assert.equal(P.posts.at(-1).body.w.paxAct, 172);
  assert.equal(P.api.gxPostV().board, 6);
  /* the page opened again on the PC after flight 2's boarding: the count stands */
  const Q = page({ ofp: mkOfp({ id: 'r2' }), fid: 'r2', gx: null }); Q.store.set('gsxBrd', 'r2'); Q.api.gxApply(boarded(172), 7, 'pc'); assert.equal(Q.api.gxPaxFor(), 172);
});

await test('review 1b: another device never takes a GSX state without this plan\'s id', () => {
  assert.equal(page({ gx: boarded(172), fid: '' }).api.wtGsx(), null, 'posted with no plan');
  assert.equal(page({ gx: boarded(172), fid: 'r9' }).api.wtGsx(), null, 'another plan');
  const P = page({ gx: { board: 5, paxB: 150, pax: 180 }, fid: '' }); P.api.gxApply(boarded(172), 2, 'remote'); P.flush();
  assert.equal(P.posts.length, 0); assert.equal(P.store.get('ld:r1', null), null);
});

await test('review 2: the plan\'s figures are taken as the server keeps them (whole, within bounds)', () => {
  const { wtFin } = page().api, A = { units: 'kgs', pax: 180, zfw: 62000, tow: 70000, ldw: 66000, trip: 4000, tof: 8000 };
  let F = wtFin({ ...A, paxWt: 89.6 }, 172); assert.deepEqual([F.perPax, F.dW, F.zfw], [90, -720, 61280], '89.6 kg is 90 kg on the server: no bags added');
  F = wtFin({ ...A, paxWt: 89.4 }, 172); assert.equal(F.perPax, 109);
  assert.equal(wtFin({ ...A, paxWt: 20 }, 172).perPax, 100, 'below 30: the default'); assert.equal(wtFin({ ...A, paxWt: 450 }, 172).perPax, 100, 'above 400: the default');
  assert.equal(wtFin({ ...A, units: 'lbs', paxWt: 401 }, 172).perPax, 220);
  F = wtFin({ ...A, paxWt: 84, zfw: 62000.4, tow: 70000.4, tof: 7999.6, trip: 4000.4 }, 172.4); assert.deepEqual([F.pax, F.zfw, F.tof, F.tow, F.trip, F.law], [172, 61168, 8000, 69168, 4000, 65168]);
  assert.equal(wtFin({ ...A, zfw: 500 }, 172), null, 'a ZFW the server does not keep: no final weights');
  assert.equal(wtFin({ ...A, paxWt: 84, mzfw: 64000.4 }, 200).under, -80);
  /* the server's rules (2d1bcb3): tof / trip null or "" are missing (tow - zfw, tow - ldw); paxWt null is the default;
     paxAct null or "" is missing, else whole and kept within 0..1000 */
  F = wtFin({ ...A, paxWt: 84, tof: null, trip: '' }, 172); assert.deepEqual([F.tof, F.trip, F.law], [8000, 4000, 65168]);
  assert.equal(wtFin({ ...A, paxWt: null }, 172).perPax, 100);
  assert.equal(wtFin({ ...A, paxWt: 84 }, ''), null); assert.equal(wtFin({ ...A, paxWt: 84 }, null), null); assert.equal(wtFin({ ...A, paxWt: 84 }, 1001), null);
  assert.equal(wtFin({ ...A, paxWt: 84 }, 0).pax, 0); assert.equal(wtFin({ ...A, paxWt: 84, pax: '' }, 172), null, 'no planned count: no GSX figures');
});

await test('review 4: the trip is SimBrief\'s enroute burn (as the dispatch check reads it), else est_burn', () => {
  const P = page({ ofp: mkOfp({ f: { enroute_burn: 3900, est_burn: 4100 } }), gx: boarded(172) });
  assert.equal(P.api.wtPlan().trip, 3900); assert.equal(P.api.wtGsx().law, 69168 - 3900);
  P.api.ciOfpSync(); assert.equal(P.posts[0].body.w.trip, 3900); assert.equal(P.posts[0].body.p.trip, 3900);
  const Q = page({ ofp: mkOfp({ f: { enroute_burn: undefined, est_burn: 4100 } }) }); assert.equal(Q.api.wtPlan().trip, 4100);
  assert.equal(P.api.wtPlan().tof, P.posts[0].body.p.tof, 'take-off fuel as the dispatch check reads it');
  /* the server applies the count only to the weights of the plan posted: String(p.gen) === w.gen */
  assert.equal(String(P.posts[0].body.p.gen), P.posts[0].body.w.gen); assert.equal(P.posts[0].body.w.gen, '1796025600');
  const R = page({ ofp: mkOfp({ id: 'req7' }) }); delete R.ofp.params.time_generated; assert.equal(R.api.wtPlan().gen, 'req7', 'no time: the request id');
});

await test('review 3 and 5: the same count for a new plan is news; the checklist is drawn again', () => {
  const P = page({ gx: null }); P.GX.v = null; P.cur = 'checklist';
  P.api.gxApply({ board: 5, paxB: 1, pax: 180 }, 1, 'pc'); P.api.gxApply(boarded(172), 2, 'pc'); P.flush();
  assert.ok(P.renders >= 1, 'the checklist (T.O speeds, trim) drawn again'); assert.equal(P.BP.pfC, null);
  P.ofp = mkOfp({ id: 'r2', w: { est_zfw: 61000, est_tow: 69000, est_ldw: 65000 } }); P.GX.fid = 'r2'; P.BP.pfC = { id: 'r1' }; P.renders = 0; const n0 = P.posts.length;
  P.api.gxApply({ board: 1, paxB: 0, pax: 0 }, 3, 'pc'); P.api.gxApply({ board: 5, paxB: 1, pax: 180 }, 4, 'pc'); P.flush(); P.renders = 0; P.BP.pfC = { id: 'r1' };
  P.api.gxApply(boarded(172), 5, 'pc'); P.flush();
  assert.equal(P.BP.pfC, null, 'the PFD bugs worked out again'); assert.ok(P.renders >= 1); assert.ok(P.posts.length > n0 && P.posts.at(-1).body.w.paxAct === 172, 'sent for the new plan');
});

/* Ground › Turnaround's timeline (gxSpan, gxTimeline), alone in a page of its own; GSX's live state is gx */
function tlPage(gx = null) {
  const ctx = vm.createContext({ GX: { v: gx } });
  const code = ['const pad=', 'const gxHM=', 'const gxMin=', 'const GX_SVC=', 'function gxSpan(', 'function gxOoT(', 'function gxTimeline('].map((p) => grab(SRC, p, app)).join('\n');
  return vm.runInContext(code + '\n;({gxSpan,gxTimeline})', ctx);
}
/* every left / width of a bar, a mark or a tick, as numbers (a calc() gives both of its terms) */
const tlPcts = (h) => [...h.matchAll(/style="([^"]*)"/g)].flatMap((m) => [...m[1].matchAll(/(-?[\d.]+(?:e[+-]?\d+)?|NaN|-?Infinity)%/g)].map((x) => Number(x[1])));

await test('Turnaround: boarding GSX had finished before the EFB saw it (only its end, {r:null,s:null,e}): a short bar on the track, "HHMM · completed"', () => {
  const T = tlPage(), ts = Date.UTC(2026, 11, 13, 7, 42), std = ts + 30 * 60000;
  const L = [{ k: 'board', s: 6, t: ts }, { k: 'cater', s: 4, t: ts - 20 * 60000 }, { k: 'cater', s: 5, t: ts - 15 * 60000 }, { k: 'cater', s: 6, t: ts - 5 * 60000 }];
  assert.equal(JSON.stringify(T.gxSpan(L, 'board')), JSON.stringify({ r: null, s: null, e: ts }));
  const h = T.gxTimeline(L, std, {}, false), P = tlPcts(h);
  assert.ok(P.length > 6 && P.every((v) => v >= 0 && v <= 100), 'every bar, mark and tick on the track (0–100 %): ' + P.join(' '));
  const row = h.split('<div class="gx-tl-r">').find((r) => r.includes('Boarding'));
  assert.match(row, /<small>0742 · completed<\/small>/);
  assert.match(row, /<i class="d" style="left:([\d.]+)%;width:max\(4px,calc\(\1% - \1%\)\)">/, 'one 4 px mark at 0742, green (done)');
  assert.doesNotMatch(h, /not started|<small> · /, 'no "not started" and no middot without a time');
  assert.match(h.split('<div class="gx-tl-r">').find((r) => r.includes('Catering')), /<small>0727–0737 · 10 min<\/small>/, 'a service seen from its start reads as before');
});

await test('Turnaround: a stored time that is not a number keeps every bar on the track (no NaN %, no row without a time)', () => {
  const T = tlPage(), ts = Date.UTC(2026, 11, 13, 7, 42);
  const h = T.gxTimeline([{ k: 'board', s: 6, t: ts }, { k: 'fuel', s: 5, t: 'x' }, { k: 'cater', s: 9, t: ts }], ts + 1800e3, {}, false), P = tlPcts(h);
  assert.ok(P.length && P.every((v) => Number.isFinite(v) && v >= 0 && v <= 100), P.join(' '));
  assert.doesNotMatch(h, /Catering/, 'a service with no call, start or end of its own has no row');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

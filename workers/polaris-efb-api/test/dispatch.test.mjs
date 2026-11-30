/* The automatic dispatch release (src/dispatch.js) and its place in check-in (src/crew.js): plain Node 22, no npm
   packages (node:sqlite stands in for the Durable Object's SQLite):
     node workers/polaris-efb-api/test/dispatch.test.mjs
   The TAFs are aviationweather.gov's decoded JSON in the shape it sends (taken from RCTP, RJAA and KSFO, Nov 2026).
   Also: the policy and the log through the ops ledger (ledger.js "doc:disp"), each with a control that loses an update
   on KV alone; reads that fail release nothing; the log's size guard; the SimBrief fields against data/simbrief.json. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { visM, cigFt, hazards, tafWindow, checkPlan as checkPlan0, cleanPlan, cleanPolicy, DEF_POLICY, planKey, releaseNo, releaseMsg, fetchTafs,
  flightTimes, readPolicy, policyOf, logCheck, logTrim, dispatchAdmin, POLICY_KEY, LOG_KEY } from '../src/dispatch.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', n, name); };

const H = 3600, T0 = Date.UTC(2026, 10, 29, 6, 0) / 1000; // 0600Z
const P = { ...DEF_POLICY, on: true };
/* checked an hour before the 0600Z departure unless a test says when (a departure already past counts from now) */
const checkPlan = (c, p, wx, PP, now = (T0 - H) * 1000) => checkPlan0(c, p, wx, PP, now);
/* a TAF valid T0-6h .. T0+24h: base and groups as aviationweather.gov decodes them */
const taf = (id, base, groups = []) => ({ icaoId: id, issueTime: '2026-11-29T00:00:00.000Z', validTimeFrom: T0 - 6 * H, validTimeTo: T0 + 24 * H, rawTAF: 'TAF ' + id,
  fcsts: [{ timeFrom: T0 - 6 * H, timeTo: T0 + 24 * H, fcstChange: null, probability: null, visib: '6+', wxString: null, vertVis: null, clouds: [{ cover: 'FEW', base: 3000 }], ...base }, ...groups] });
const good = (id) => taf(id, {});
/* the booking checked in to, and a plan that meets the policy: RCTP 0600Z -> RJAA, about 3 h, alternate RJTT */
const ci = { bookingId: '901', flight: 'PAW102', callsign: 'PAW102', from: 'RCTP', to: 'RJAA', std: T0 * 1000, sta: (T0 + 3.5 * H) * 1000, registration: 'B-58201', type: 'A359' };
const plan = (o = {}) => cleanPlan({ gen: T0 - 2 * H, flight: 'PAW102', reg: 'B-58201', type: 'A359', units: 'kgs',
  taxi: 600, trip: 18000, cont: 900, altn: 3200, fin: 2700, extra: 500, block: 25900, tof: 25300, minTo: 24800, tanks: 110000,
  out: T0, ete: 3 * H, txo: 900, contT: 8 * 60, finT: 30 * 60, extraT: 5 * 60,
  zfw: 170000, mzfw: 195700, tow: 195300, mtow: 280000, ldw: 177300, mlw: 207000, alts: ['RJTT'], toAlt: '', fl: 39000, ...o });
const wxAll = () => ({ RCTP: good('RCTP'), RJAA: good('RJAA'), RJTT: good('RJTT'), RJBB: good('RJBB') });
const keys = (r, sev) => r.items.filter((x) => !sev || x.sev === sev).map((x) => x.k).sort();

await test('visibility in metres and the ceiling from the decoded TAF', () => {
  assert.equal(visM('6+'), 10000); assert.equal(visM('P6SM'), 10000); assert.equal(visM(3), 4828); assert.equal(visM('1 1/2'), 2414); assert.equal(visM('1/4'), 402);
  assert.equal(visM(''), null); assert.equal(visM(null), null); assert.equal(visM('abc'), null);
  assert.equal(cigFt({ clouds: [{ cover: 'FEW', base: 1500 }, { cover: 'BKN', base: 3200 }, { cover: 'OVC', base: 8000 }] }), 3200);
  assert.equal(cigFt({ clouds: [{ cover: 'SCT', base: 1000 }] }), Infinity);
  assert.equal(cigFt({ clouds: [], vertVis: 1 }), 100);   // VV001
  assert.equal(cigFt({ clouds: [], vertVis: 200 }), 200);
  assert.deepEqual([...hazards('-TSRA BR')], ['thunderstorms']);
  assert.deepEqual([...hazards('FZRA')], ['freezing precipitation']);
  assert.deepEqual([...hazards('VCSH')], []);          // showers nearby: nothing
  assert.deepEqual([...hazards('VCTS')], ['thunderstorms']);
  assert.deepEqual([...hazards('+SHSN')], ['heavy snow']);
});

await test('the TAF in a window: prevailing and TEMPO apart, BECMG on both sides, out of reach is null', () => {
  const t = taf('RJAA', { clouds: [{ cover: 'BKN', base: 2000 }] }, [
    { timeFrom: T0 + 2 * H, timeTo: T0 + 24 * H, timeBec: T0 + 3 * H, fcstChange: 'BECMG', visib: 3, clouds: [{ cover: 'OVC', base: 800 }], wxString: 'RA' },
    { timeFrom: T0 + 2 * H, timeTo: T0 + 6 * H, fcstChange: 'TEMPO', visib: '', clouds: [{ cover: 'BKN', base: 400 }], wxString: 'TSRA' },
  ]);
  const before = tafWindow(t, (T0 - 1 * H) * 1000, (T0 + 1 * H) * 1000);
  assert.equal(before.cig, 2000); assert.equal(before.vis, 10000); assert.equal(before.tCig, Infinity);
  const at = tafWindow(t, (T0 + 3 * H) * 1000, (T0 + 4 * H) * 1000);
  assert.equal(at.cig, 800); assert.equal(at.vis, 4828); assert.equal(at.tCig, 400); assert.equal(at.tVis, Infinity); // TEMPO with no visibility: unchanged
  assert.deepEqual([...at.tHz], ['thunderstorms']); assert.deepEqual([...at.hz], []);
  assert.equal(tafWindow(t, (T0 + 30 * H) * 1000, (T0 + 31 * H) * 1000), null);
  assert.equal(tafWindow(null, 0, 1), null);
});

await test('a plan that meets the policy is released with no remarks', () => {
  const r = checkPlan(ci, plan(), wxAll(), P, (T0 - H) * 1000);
  assert.equal(r.res, 'ok', JSON.stringify(r.items)); assert.deepEqual(r.items, []);
  assert.equal(r.etd, T0 * 1000); assert.equal(r.eta, (T0 + 900 + 3 * H) * 1000);
});

await test('weights over a limit, fuel under the minimum, no reserve or alternate: not released (hard)', () => {
  assert.deepEqual(keys(checkPlan(ci, plan({ tow: 281000 }), wxAll(), P), 'hard'), ['tow']);
  assert.deepEqual(keys(checkPlan(ci, plan({ zfw: 196000, ldw: 208000 }), wxAll(), P), 'hard'), ['ldw', 'zfw']);
  assert.deepEqual(keys(checkPlan(ci, plan({ block: 25000 }), wxAll(), P), 'hard'), ['minfuel']);
  assert.deepEqual(keys(checkPlan(ci, plan({ block: 111000 }), wxAll(), P), 'hard'), ['tanks']);
  assert.deepEqual(keys(checkPlan(ci, plan({ finT: 20 * 60 }), wxAll(), P), 'hard'), ['final']);
  assert.deepEqual(keys(checkPlan(ci, plan({ fin: 0 }), wxAll(), P), 'hard'), ['final']);
  const r = checkPlan(ci, plan({ alts: [] }), wxAll(), P); assert.equal(r.res, 'fail'); assert.deepEqual(keys(r, 'hard'), ['altn']);
  /* the destination given as its own alternate does not count */
  assert.deepEqual(keys(checkPlan(ci, plan({ alts: ['RJAA'] }), wxAll(), P), 'hard'), ['altn']);
  /* no alternate needed when the policy says so */
  assert.equal(checkPlan(ci, plan({ alts: [] }), wxAll(), { ...P, altn: false }).res, 'ok');
});

await test('contingency under the policy, or no alternate fuel: the captain may accept (soft)', () => {
  const r = checkPlan(ci, plan({ cont: 500 }), wxAll(), P); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['cont']);
  assert.deepEqual(keys(checkPlan(ci, plan({ contT: 3 * 60 }), wxAll(), P)), ['cont']);
  assert.equal(checkPlan(ci, plan({ cont: 500 }), wxAll(), { ...P, contPct: 0, contMin: 0 }).res, 'ok');
  assert.deepEqual(keys(checkPlan(ci, plan({ altn: 0 }), wxAll(), P)), ['altnfuel']);
});

await test('destination below its minima needs a second alternate; TEMPO and thunderstorms are remarks', () => {
  const low = { ...wxAll(), RJAA: taf('RJAA', { visib: '1/4', clouds: [{ cover: 'OVC', base: 100 }], wxString: 'FG' }) };
  const r = checkPlan(ci, plan(), low, P); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['destwx']);
  assert.match(r.items[0].t, /RJAA forecast below the destination minima around 0915Z \(ceiling 100 ft, visibility 402 m\)/);
  assert.equal(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), low, P).res, 'ok');
  const tempo = { ...wxAll(), RJAA: taf('RJAA', {}, [{ timeFrom: T0 + 2 * H, timeTo: T0 + 5 * H, fcstChange: 'TEMPO', visib: '1/4', clouds: [{ cover: 'BKN', base: 100 }], wxString: 'TSRA' }]) };
  const t = checkPlan(ci, plan(), tempo, P); assert.equal(t.res, 'remarks'); assert.deepEqual(keys(t), ['desthz', 'desttempo']);
  assert.match(t.items.find((x) => x.k === 'desthz').t, /thunderstorms forecast around 0915Z: consider extra fuel/);
  assert.doesNotMatch(checkPlan(ci, plan({ extraT: 30 * 60 }), tempo, P).items.find((x) => x.k === 'desthz').t, /extra fuel/);
  /* the weather around the ETA only: low cloud long after landing does not count */
  const later = { ...wxAll(), RJAA: taf('RJAA', {}, [{ timeFrom: T0 + 8 * H, timeTo: T0 + 24 * H, fcstChange: 'FM', visib: '1/4', clouds: [{ cover: 'OVC', base: 100 }] }]) };
  assert.equal(checkPlan(ci, plan(), later, P).res, 'ok');
});

await test('an alternate under its planning minima, or with no TAF: soft; one good alternate is enough', () => {
  const low = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  const r = checkPlan(ci, plan(), low, P); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['altnwx:RJTT']);
  assert.match(r.items[0].t, /RJTT forecast below the alternate minima \(ceiling 400 ft, visibility 1609 m; the policy is 600 ft and 3000 m\)/);
  assert.equal(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), low, P).res, 'ok');
  const none = wxAll(); delete none.RJTT;
  assert.deepEqual(keys(checkPlan(ci, plan(), none, P)), ['altntaf:RJTT']);
});

await test('no forecast for the destination: a second alternate; the weather not read: a remark only', () => {
  const none = wxAll(); delete none.RJAA;
  assert.deepEqual(keys(checkPlan(ci, plan(), none, P)), ['desttaf']);
  assert.equal(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), none, P).res, 'ok');
  const r = checkPlan(ci, plan(), null, P); assert.equal(r.res, 'remarks'); assert.deepEqual(keys(r), ['wx']);
});

await test('departure below landing minima: a takeoff alternate', () => {
  const fog = { ...wxAll(), RCTP: taf('RCTP', { visib: '1/4', clouds: [{ cover: 'OVC', base: 100 }], wxString: 'FG' }) };
  assert.deepEqual(keys(checkPlan(ci, plan(), fog, P)), ['toalt']);
  assert.equal(checkPlan(ci, plan({ toAlt: 'RCKH' }), fog, P).res, 'ok');
});

await test('the plan for another flight, aircraft or made long before: remarks', () => {
  const r = checkPlan(ci, plan({ flight: 'PAW104', reg: 'B58202', gen: T0 - 20 * H }), wxAll(), P);
  assert.equal(r.res, 'remarks'); assert.deepEqual(keys(r), ['age', 'flight', 'reg']);
  assert.equal(checkPlan(ci, plan({ reg: 'B58201' }), wxAll(), P).res, 'ok'); // B-58201 and B58201 are one aircraft
});

await test('the plan summary and the policy are cleaned; out of bounds is refused', () => {
  const p = cleanPlan({ block: '25900', trip: 18000, alts: ['rjtt', 'RJTT', 'X', 'RJBB', 'RJCC', 'RJGG', 'RJFF'], toAlt: 'bad!', units: 'lbs', flight: 'paw<b>102', zfw: -5 });
  assert.equal(p.block, 25900); assert.deepEqual(p.alts, ['RJTT', 'RJBB', 'RJCC', 'RJGG']); assert.equal(p.toAlt, ''); assert.equal(p.units, 'lbs'); assert.equal(p.flight, 'PAWB102'); assert.equal(p.zfw, null);
  assert.equal(cleanPlan(null), null); assert.equal(cleanPlan({ alts: [] }), null);
  assert.equal(planKey(plan()), planKey(plan())); assert.notEqual(planKey(plan()), planKey(plan({ block: 26000 })));
  assert.deepEqual(cleanPolicy({}), { ...DEF_POLICY });
  assert.equal(cleanPolicy({ on: true, finalMin: 45 }).finalMin, 45);
  assert.throws(() => cleanPolicy({ finalMin: 5 }), /Final reserve fuel \(minutes\): between 15 and 60/);
  assert.throws(() => cleanPolicy({ contPct: 'x' }), /between 0 and 10/);
});

await test('the release: number, fuel, remarks and the captain’s discretion', () => {
  assert.equal(releaseNo(ci, 1), 'PAW102/29NOV/R1');
  const disp = { rel: { no: 'PAW102/29NOV/R2' }, etd: T0 * 1000, eta: (T0 + 3.25 * H) * 1000, capt: { reason: 'RJTT improving per latest METAR' },
    items: [{ k: 'altnwx', sev: 'soft', t: 'RJTT forecast below the alternate minima' }, { k: 'desthz', sev: 'warn', t: 'RJAA: thunderstorms forecast around 0915Z' }] };
  const m = releaseMsg(ci, plan(), disp, (T0 - H) * 1000);
  assert.equal(m.title, 'DISPATCH RELEASE');
  assert.match(m.body, /^DISPATCH RELEASE PAW102\/29NOV\/R2\nPAW102\/29NOV  RCTP-RJAA  ALTN RJTT\nB-58201  A359  STD 0600Z  ETA 0915Z\n\nFUEL \(KG\)\nTRIP     18,000\nCONT        900/);
  assert.match(m.body, /BLOCK    25,900\n\nCAPT DISCRETION:\n- RJTT forecast below the alternate minima\nREASON: RJTT improving per latest METAR\nREMARKS:\n- RJAA: thunderstorms forecast around 0915Z\n\nRELEASED BY POLARIS DISPATCH \(AUTOMATIC\) 0500Z$/);
  assert.match(releaseMsg(ci, plan(), { rel: { no: 'X' }, items: [] }, 0).body, /REMARKS NIL/);
});

await test('TAFs: one request for every airport, the newest kept; a failure is null', async () => {
  let asked = '';
  const fake = async (u) => { asked = u; return new Response(JSON.stringify([{ icaoId: 'RJAA', issueTime: '2026-11-29T00:00:00Z', fcsts: [] }, { icaoId: 'RJAA', issueTime: '2026-11-29T05:00:00Z', fcsts: [], n: 2 }, { icaoId: 'RCTP', issueTime: '2026-11-29T00:00:00Z', fcsts: [] }])); };
  const r = await fetchTafs(['RCTP', 'RJAA', 'RJAA', 'bad', 'RJTT'], fake);
  assert.match(asked, /ids=RCTP,RJAA,RJTT$/); assert.equal(r.RJAA.n, 2); assert.ok(r.RCTP); assert.equal(r.RJTT, undefined);
  assert.equal(await fetchTafs(['RJAA'], async () => new Response('no', { status: 502 })), null);
  assert.equal(await fetchTafs(['RJAA'], async () => { throw new Error('offline'); }), null);
  assert.deepEqual(await fetchTafs([], fake), {});
});

/* ---- check-in to release, in the crew Durable Object ---- */
function mkSql() {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...b) { const st = db.prepare(q); if (/^\s*(SELECT|PRAGMA)/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows }; } st.run(...b); return { toArray: () => [] }; } };
}
function mkKv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); if (v == null) return null; return t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, typeof v === 'string' ? v : String(v)); }, async delete(k) { m.delete(k); } }; }
let WX = wxAll(), TAF_HOOK = null;   // TAF_HOOK: run once while the next TAF request is out (something happening meanwhile)
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => {
  if (/aviationweather\.gov\/api\/data\/taf/.test(String(u))) { if (TAF_HOOK) { const h = TAF_HOOK; TAF_HOOK = null; await h(); } return new Response(JSON.stringify(Object.values(WX))); }
  throw new Error('no network in tests: ' + u);
};
const realNow = Date.now; let NOW = (T0 - 2 * H) * 1000; Date.now = () => NOW;
const { Crew } = await import('../src/crew.js');
const env = { STORE: mkKv() };
const obj = new Crew({ storage: { sql: mkSql(), getAlarm: async () => null, setAlarm: async () => {} } }, env);
const call = (a) => obj.call(a);
const aocs = () => JSON.parse(env.STORE.m.get('aoc:v1:index') || '[]');
const outbox = () => obj.rows('SELECT payload FROM outbox').map((r) => JSON.parse(r.payload));
const w = { units: 'kgs', zfw: 170000, mzfw: 195700, tow: 195300, mtow: 280000, ldw: 177300, mlw: 207000, tof: 25300, trip: 18000, block: 25900, gen: String(T0 - 2 * H) };
const booking = { id: 901, flight: 'PAW102', callsign: 'PAW102', from: 'RCTP', to: 'RJAA', departureTime: new Date(T0 * 1000).toISOString(), arrivalTime: new Date((T0 + 3.5 * H) * 1000).toISOString(), type: 'A359', registration: 'B-58201' };

await test('with the policy off, check-in and the loadsheet work as before and nothing is checked', async () => {
  await call({ op: 'sub', u: 'PAW0006', sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/test-dev1', keys: { p256dh: 'k', auth: 'a' } }, cats: ['mail', 'brief'] });
  await call({ op: 'checkin', u: 'PAW0006', booking });
  const r = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan() });
  assert.equal(r.ok, true); assert.ok(r.at); assert.equal(r.disp, null);
  assert.equal(aocs().length, 0);
});

await test('policy on: a good plan is released at once, with an AOC to the crew and in the log', async () => {
  await env.STORE.put('disp:v1:policy', JSON.stringify({ ...DEF_POLICY, on: true }));
  const r = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan() });
  assert.equal(r.disp.res, 'ok'); assert.equal(r.disp.rel.no, 'PAW102/29NOV/R1');
  const a = aocs(); assert.equal(a.length, 1); assert.equal(a[0].title, 'DISPATCH RELEASE'); assert.equal(a[0].auto, 'rel'); assert.equal(a[0].to.cs, 'PAW102'); assert.match(a[0].body, /REMARKS NIL/);
  const log = JSON.parse(env.STORE.m.get('disp:v1:log')); assert.equal(log[0].res, 'ok'); assert.equal(log[0].rel, 'PAW102/29NOV/R1'); assert.equal(log[0].cs, 'PAW102');
  /* the same plan again: no second release */
  const again = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan(), recheck: true });
  assert.equal(again.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(aocs().length, 1);
  /* the EFB opened again later (not asked to check): the release stands even if the weather got worse since */
  NOW += 30 * 60_000; WX = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  const later = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan() });
  assert.equal(later.disp.res, 'ok'); assert.equal(later.disp.rel.no, 'PAW102/29NOV/R1');
  NOW -= 30 * 60_000; WX = wxAll();
  /* the check-in shows it to the EFB (and Flight Watch) */
  const g = await call({ op: 'ciGet', u: 'PAW0006' }); assert.equal(g.checkin.disp.res, 'ok');
  const L = await call({ op: 'ciList' }); assert.deepEqual(L.list[0].disp, { res: 'ok', rel: 'PAW102/29NOV/R1', capt: false, at: NOW });
});

await test('a new plan below the policy: not released, a push; the captain accepts it: CAPT DISCRETION', async () => {
  NOW += 10 * 60_000; WX = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  const r = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan({ gen: T0 - H }) });
  assert.equal(r.disp.res, 'hold'); assert.equal(r.disp.rel, null); assert.equal(aocs().length, 1);
  const push = outbox().find((x) => /Not released/.test(x.title)); assert.ok(push); assert.match(push.body, /RJTT forecast below the alternate minima.*accept it as captain/);
  await assert.rejects(call({ op: 'dispCapt', u: 'PAW0006', bookingId: '901', reason: 'ok' }), /Write why/);
  await assert.rejects(call({ op: 'dispCapt', u: 'PAW0006', bookingId: '999', reason: 'RJTT improving' }), /Check in to this flight first/);
  const c = await call({ op: 'dispCapt', u: 'PAW0006', bookingId: '901', reason: 'RJTT improving, METAR 9999' });
  assert.equal(c.disp.res, 'capt'); assert.equal(c.disp.rel.no, 'PAW102/29NOV/R2');
  const a = aocs()[0]; assert.match(a.body, /CAPT DISCRETION:\n- RJTT FORECAST BELOW THE ALTERNATE MINIMA[^\n]*\nREASON: RJTT IMPROVING, METAR 9999/);
  assert.equal(JSON.parse(env.STORE.m.get('disp:v1:log'))[0].capt.reason, 'RJTT improving, METAR 9999');
  /* checked again with nothing new: the captain's word stands, no new release */
  const again = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan({ gen: T0 - H }), recheck: true });
  assert.equal(again.disp.res, 'capt'); assert.equal(again.disp.rel.no, 'PAW102/29NOV/R2'); assert.equal(aocs().length, 2);
});

await test('a plan that cannot go: not released and the captain cannot accept it', async () => {
  const r = await call({ op: 'ciOfp', u: 'PAW0006', bookingId: '901', w, p: plan({ gen: T0 - H / 2, tow: 281000 }) });
  assert.equal(r.disp.res, 'fail'); assert.equal(r.disp.rel, null);
  await assert.rejects(call({ op: 'dispCapt', u: 'PAW0006', bookingId: '901', reason: 'it will be fine' }), /cannot be released as it is/);
  /* a check-out takes it all away */
  await call({ op: 'checkout', u: 'PAW0006' });
  assert.equal((await call({ op: 'ciGet', u: 'PAW0006' })).checkin, null);
});

/* ---- SimBrief's time fields (PR #21 "not verified yet") ---- */
await test('a time field in other units (minutes for seconds) skips that minute check: it never fails or passes the plan on it', () => {
  /* reserve 30, contingency 8, extra 5 as minutes: 60 times too short for their fuel at the trip's burn */
  const r = checkPlan(ci, plan({ finT: 30, contT: 8, extraT: 5 }), wxAll(), P);
  assert.equal(r.res, 'ok', JSON.stringify(r.items));
  /* in seconds, as SimBrief sends them, they are checked */
  assert.deepEqual(keys(checkPlan(ci, plan({ finT: 20 * 60 }), wxAll(), P), 'hard'), ['final']);
  assert.deepEqual(keys(checkPlan(ci, plan({ contT: 3 * 60 }), wxAll(), P)), ['cont']);
  /* no time en route (no burn to compare with): the time is taken as sent */
  assert.deepEqual(keys(checkPlan(ci, plan({ ete: null, finT: 20 * 60 }), wxAll(), P), 'hard'), ['final']);
});

await test('data/simbrief.json (the GitHub Action\'s copy of real SimBrief plans): a summary, not an OFP; its SimBrief values are unix seconds as the check reads them', () => {
  const F = JSON.parse(readFileSync(new URL('../../../data/simbrief.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(F.ofps) && F.ofps.length > 0, 'plans in the file');
  for (const o of F.ofps) {
    /* only what scripts/update-flights.mjs keeps of each plan (params.time_generated, times.sched_out, aircraft.icaocode
       and reg, atc.callsign, the airports): no fuel, times or weights sections to check the minute fields against */
    assert.deepEqual(Object.keys(o).filter((k) => ['fuel', 'times', 'weights', 'params', 'general'].includes(k)), [], 'not a whole OFP');
    const p = cleanPlan({ gen: o.gen, out: o.out, flight: o.callsign, type: o.type, reg: o.reg, block: 1, alts: [] });
    assert.equal(p.gen, o.gen, 'time_generated kept'); assert.equal(p.out, o.out, 'sched_out kept');
    const y = new Date(p.gen * 1000).getUTCFullYear(); assert.ok(y >= 2026 && y <= 2030, 'seconds, not milliseconds: ' + y);
    assert.ok(o.out > o.gen && o.out - o.gen < 48 * 3600, 'made before its departure: ' + (o.out - o.gen) + ' s');
    assert.equal(p.type, String(o.type).toUpperCase()); assert.equal(p.reg, String(o.reg).toUpperCase());
    assert.equal(flightTimes(null, p).etd, o.out * 1000, 'the departure time from sched_out');
    /* the plan-age remark reads them as SimBrief means them */
    assert.equal(checkPlan(null, p, {}, P, p.gen * 1000).items.some((x) => x.k === 'age'), o.out - o.gen > P.ageH * 3600);
  }
});

/* ---- the policy and the log through the ops ledger (ledger.js "doc:disp") ----
   KV stood in for (lag: ms a get takes, so two read-change-writes meet; frozen: a location whose copy is behind; fail:
   gets that throw) and the ledger's object over a stand-in storage, as in ledger-docs.test.mjs */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function mkKv2(init = {}, lag = 0) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  const kv = { m, frozen: new Map(), fail: new Set(), lag,
    freeze(k) { kv.frozen.set(k, m.get(k)); },
    async get(k, t) { const v = kv.frozen.has(k) ? kv.frozen.get(k) : m.get(k); await wait(kv.lag); if (kv.fail.has(k)) throw new Error('KV GET failed (test)'); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); } };
  return kv;
}
const { OpsLedger } = await import('../src/ledger.js');
function mkLedger(env) {
  const L = { objs: new Map(), down: false };
  L.obj = (name) => {
    if (!L.objs.has(name)) {
      const store = new Map(), storage = { get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined), delete: async (k) => { store.delete(k); }, setAlarm: async () => {},
        put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); } };
      L.objs.set(name, { store, o: new OpsLedger({ storage }, env) });
    }
    return L.objs.get(name);
  };
  L.ns = { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => (L.down ? new Response('{"error":"down (test)"}', { status: 503 }) : L.obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body }))) }) };
  return L;
}
const DOC_KEYS = { disp: [POLICY_KEY, LOG_KEY], aoctpl: ['aoc:v1:tpl'] };
/* a world: KV with these keys and (ledger) the ops ledger, its documents settled (seeded from KV an hour ago) */
function world(init = {}, { ledger = true, lag = 0 } = {}) {
  const kv = mkKv2(init, lag), env = { STORE: kv };
  if (!ledger) return { kv, env };
  const L = mkLedger(env); env.LEDGER = L.ns;
  for (const [doc, ks] of Object.entries(DOC_KEYS)) {
    const st = L.obj('doc:' + doc).store; st.set('doc', doc); st.set('ver', 1); st.set('full', 1); st.set('keyVer', {}); st.set('kvVer', {}); st.set('seedAt', NOW - 3600_000);
    for (const k of ks) st.set('p:' + k, init[k] == null ? null : structuredClone(init[k]));
  }
  return { kv, env, L, part: (doc, k) => L.obj('doc:' + doc).store.get('p:' + k), aocs: () => L.obj('aoc').store.get('aoc') || [] };
}
/* "another isolate": its own KV binding over the same store (each isolate keeps its own queue of changes) */
const twin = (e) => ({ ...e, STORE: { ...e.STORE, get: e.STORE.get, put: e.STORE.put } });
const ORIGIN = 'https://efb-api.example';
const jreq = (path, body) => new Request(ORIGIN + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
const disp = async (e, body) => { const r = await dispatchAdmin(jreq('/admin/api/dispatch', body), '/admin/api/dispatch', e, 'ops@example.test'); return { status: r.status, j: await r.json() }; };
const ON = { ...DEF_POLICY, on: true, at: 1, by: 'boss@example.test' };
const entry = (cs) => ({ u: 'PAW0001', bid: cs, key: 'k1', cs, from: 'RCTP', to: 'RJAA', res: 'ok', rel: cs + '/29NOV/R1', items: [{ sev: 'warn', t: 'RJAA: thunderstorms' }] });
const newCrew = (e) => new Crew({ storage: { sql: mkSql(), getAlarm: async () => null, setAlarm: async () => {} } }, e);

await test('control: without the ledger, two checks logged at once (two isolates) each write the log back without the other\'s', async () => {
  const W = world({ [LOG_KEY]: [] }, { ledger: false, lag: 5 });
  await Promise.all([logCheck(W.env, entry('PAW1')), logCheck(twin(W.env), entry('PAW2'))]);
  assert.equal(W.kv.json(LOG_KEY).length, 1, 'one check lost');
});

await test('control: without the ledger, two staff changing two policy values at once: both told saved, one change lost', async () => {
  const W = world({ [POLICY_KEY]: ON }, { ledger: false, lag: 5 });
  const r = await Promise.all([disp(W.env, { policy: { finalMin: 45 } }), disp(twin(W.env), { policy: { contPct: 8 } })]);
  assert.deepEqual(r.map((x) => x.status), [200, 200]);
  const p = W.kv.json(POLICY_KEY); assert.ok(p.finalMin !== 45 || p.contPct !== 8, 'one change lost: ' + JSON.stringify(p));
});

await test('with the ledger: the same two checks and two policy changes at once all stand, in the ledger and in KV\'s copy; /admin reads them', async () => {
  const W = world({ [LOG_KEY]: [], [POLICY_KEY]: ON }, { lag: 5 });
  const r = await Promise.all([logCheck(W.env, entry('PAW1')), logCheck(twin(W.env), entry('PAW2')), disp(W.env, { policy: { finalMin: 45 } }), disp(twin(W.env), { policy: { contPct: 8 } })]);
  assert.deepEqual(r.slice(0, 2), [true, true]); assert.deepEqual(r.slice(2).map((x) => x.status), [200, 200]);
  for (const L of [W.kv.json(LOG_KEY), W.part('disp', LOG_KEY)]) { assert.deepEqual(L.map((x) => x.cs).sort(), ['PAW1', 'PAW2']); assert.ok(L.every((x) => x.id), 'each with its id'); }
  for (const p of [W.kv.json(POLICY_KEY), W.part('disp', POLICY_KEY)]) { assert.equal(p.finalMin, 45); assert.equal(p.contPct, 8); assert.equal(p.on, true); assert.equal(p.by, 'ops@example.test'); }
  const g = await disp(W.env); assert.equal(g.status, 200); assert.equal(g.j.policy.finalMin, 45); assert.equal(g.j.log.length, 2);
  /* a value out of bounds is refused, and nothing changes */
  const bad = await disp(W.env, { policy: { finalMin: 5 } }); assert.equal(bad.status, 400); assert.match(bad.j.error, /Final reserve/);
  assert.equal(W.part('disp', POLICY_KEY).finalMin, 45);
});

await test('fail closed: the ledger not answering is 503 for the check and for /admin (never KV\'s copy, never the default) and saves nothing; without the ledger a failed KV read is 503 too', async () => {
  const W = world({ [POLICY_KEY]: ON });
  W.L.down = true;
  await assert.rejects(readPolicy(W.env), (e) => e.status === 503);
  assert.equal((await readPolicy(W.env, { copy: true })).on, true, 'readers such as Flight Watch take KV\'s copy');
  assert.equal((await disp(W.env)).status, 503);
  assert.equal((await disp(W.env, { policy: { on: false } })).status, 503);
  W.L.down = false; assert.equal(W.part('disp', POLICY_KEY).on, true, 'nothing saved');
  const K = world({ [POLICY_KEY]: { ...ON, finalMin: 45 } }, { ledger: false });
  K.kv.fail.add(POLICY_KEY);
  await assert.rejects(readPolicy(K.env), (e) => e.status === 503);
  assert.equal((await disp(K.env, { policy: { on: true } })).status, 503);
  K.kv.fail.clear(); assert.equal(K.kv.json(POLICY_KEY).finalMin, 45, 'staff\'s 45 minutes kept, never the default 30 written back');
  /* nothing kept yet: the default, off; a kept value out of bounds: off, saying why; not a policy record: 503 */
  assert.deepEqual(policyOf(null), { ...DEF_POLICY, at: 0, by: '' });
  const b = policyOf({ ...ON, finalMin: 5 }); assert.equal(b.on, false); assert.match(b.bad, /Final reserve/);
  assert.throws(() => policyOf(['on']), (e) => e.status === 503);
});

await test('with the ledger: the check reads the policy from the ledger (turned off there, nothing is released though KV\'s copy still says on); the ledger down, nothing is released and the EFB is told', async () => {
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }); WX = wxAll();
  const C = newCrew(W.env);
  await C.call({ op: 'checkin', u: 'PAW0007', booking });
  W.kv.freeze(POLICY_KEY);   // another location's copy, still on
  assert.equal((await disp(W.env, { policy: { on: false } })).status, 200);
  assert.equal((await readPolicy(W.env, { copy: true })).on, true, 'control: KV\'s copy is behind');
  const r = await C.call({ op: 'ciOfp', u: 'PAW0007', bookingId: '901', w, p: plan() });
  assert.equal(r.disp, null); assert.equal(W.aocs().length, 0);
  W.kv.frozen.clear(); await disp(W.env, { policy: { on: true } });
  W.L.down = true;
  const r2 = await C.call({ op: 'ciOfp', u: 'PAW0007', bookingId: '901', w, p: plan(), recheck: true });
  assert.equal(r2.ok, true, 'the loadsheet part still answers'); assert.equal(r2.disp, undefined); assert.match(r2.dispErr, /could not check the plan/);
  W.L.down = false; assert.equal(W.aocs().length, 0, 'nothing released');
  const r3 = await C.call({ op: 'ciOfp', u: 'PAW0007', bookingId: '901', w, p: plan(), recheck: true });
  assert.equal(r3.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(W.aocs().length, 1); assert.equal(W.aocs()[0].auto, 'rel');
  assert.deepEqual(W.part('disp', LOG_KEY).map((x) => [x.cs, x.res, x.rel]), [['PAW102', 'ok', 'PAW102/29NOV/R1']]);
});

await test('two devices sending the same plan at once, and the captain accepting while a check runs: one release each, never two', async () => {
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }, { lag: 2 });
  const C = newCrew(W.env);
  await C.call({ op: 'checkin', u: 'PAW0008', booking });
  const [a, b] = await Promise.all([C.call({ op: 'ciOfp', u: 'PAW0008', bookingId: '901', w, p: plan() }), C.call({ op: 'ciOfp', u: 'PAW0008', bookingId: '901', w, p: plan() })]);
  assert.equal(a.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(b.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(W.aocs().length, 1);
  /* a plan below the policy: the captain accepts it twice at once (two taps, two devices) */
  WX = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  const h = await C.call({ op: 'ciOfp', u: 'PAW0008', bookingId: '901', w, p: plan({ gen: T0 - H }) }); assert.equal(h.disp.res, 'hold');
  const c = await Promise.all([C.call({ op: 'dispCapt', u: 'PAW0008', bookingId: '901', reason: 'RJTT improving' }), C.call({ op: 'dispCapt', u: 'PAW0008', bookingId: '901', reason: 'RJTT improving' })]);
  assert.equal(c[0].disp.rel.no, 'PAW102/29NOV/R2'); assert.equal(c[1].disp.rel.no, 'PAW102/29NOV/R2'); assert.equal(W.aocs().length, 2);
  WX = wxAll();
  /* control: the same two plans at once without the pilot's queue (dispQ) are both released */
  const X = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }, { lag: 2 }), D = newCrew(X.env); D.dispQ = (u, fn) => fn();
  await D.call({ op: 'checkin', u: 'PAW0008', booking });
  await Promise.all([D.call({ op: 'ciOfp', u: 'PAW0008', bookingId: '901', w, p: plan() }), D.call({ op: 'ciOfp', u: 'PAW0008', bookingId: '901', w, p: plan() })]);
  assert.equal(X.aocs().length, 2, 'two releases of one plan');
});

await test('the release wording (aoctpl.js "rel") saved through the ledger at the same moment as another message\'s: both stand, and the release is written with it', async () => {
  const { aocTplAdmin, aocTpl, aocMsg, AOC_KINDS } = await import('../src/aoctpl.js');
  const TPL = 'aoc:v1:tpl', W = world({ [TPL]: { at: 1, by: 'x', m: {} } }, { lag: 5 });
  const save = async (e, b) => (await aocTplAdmin(jreq('/admin/api/aoctpl', { v: 2, ...b }), '/admin/api/aoctpl', e, 'ops@example.test')).status;
  assert.deepEqual(await Promise.all([save(W.env, { kind: 'rel', fields: { title: 'RELEASE', body: 'REL {RELNO} {FLIGHT}\n{REMARKS}' } }), save(twin(W.env), { kind: 'ls', fields: { title: 'LOADSHEET', body: 'LS {FLIGHT}' } })]), [200, 200]);
  for (const m of [W.kv.json(TPL).m, W.part('aoctpl', TPL).m]) assert.deepEqual(Object.keys(m).sort(), ['ls', 'rel']);
  const m = releaseMsg(ci, plan(), { rel: { no: 'PAW102/29NOV/R1' }, items: [] }, T0 * 1000, await aocTpl(W.env, true));
  assert.equal(m.title, 'RELEASE'); assert.equal(m.body, 'REL PAW102/29NOV/R1 PAW102\nREMARKS NIL');
  assert.equal(await save(W.env, { kind: 'rel', fields: { title: 'X', body: '{NOPE}' } }), 400, 'a field the release does not have');
  /* the default wording with the page's sample values */
  const K = AOC_KINDS.find((x) => x.k === 'rel'), pv = aocMsg({ rel: K.def }, 'rel', K.sample);
  assert.equal(pv.title, 'DISPATCH RELEASE'); assert.match(pv.body, /^DISPATCH RELEASE PAW703\/23NOV\/R1\nPAW703\/23NOV  KSFO-KLAX  ALTN KONT\n/);
});

/* ---- the review of 9d6bd1d: the weather rules, the loadsheet's write and the captain's acceptance ---- */
const D30 = Date.UTC(2026, 10, 30) / 1000;
/* a TAF as aviationweather.gov's JSON has it, from its groups (timeFrom / timeTo / timeBec in unix s, fcstChange) */
const tafJ = (id, fcsts) => ({ icaoId: id, issueTime: '2026-11-29T23:00:00.000Z', validTimeFrom: D30, validTimeTo: D30 + 30 * H, rawTAF: 'TAF ' + id,
  fcsts: fcsts.map((f) => ({ timeFrom: D30, timeTo: D30 + 30 * H, timeBec: null, fcstChange: null, probability: null, visib: '6+', wxString: null, vertVis: null, clouds: [{ cover: 'FEW', base: 3000, type: null }], ...f })) });
/* EHAM 3000/0106 0600 FG OVC000 BECMG 3011/3014 6000 NSW NSC */
const EHAM = tafJ('EHAM', [{ timeTo: D30 + 11 * H, visib: 0.37, wxString: 'FG', clouds: [{ cover: 'OVC', base: 0, type: null }] },
  { timeFrom: D30 + 11 * H, timeBec: D30 + 14 * H, fcstChange: 'BECMG', visib: 3.73, wxString: 'NSW', clouds: [{ cover: 'NSC', base: null, type: null }] }]);
const ciE = { bookingId: '930', flight: 'PAW300', callsign: 'PAW300', from: 'EGLL', to: 'EHAM', std: (D30 + 10 * H) * 1000 };
const planE = (o = {}) => plan({ flight: 'PAW300', reg: '', gen: D30 + 8 * H, out: D30 + 10 * H, ete: 2 * H - 900, alts: ['EBBR'], ...o });   // ETA 1200Z
const wxE = () => ({ EGLL: tafJ('EGLL', [{}]), EBBR: tafJ('EBBR', [{}]), EHAM });
const nowE = (D30 + 9 * H) * 1000;

await test('review 1: an improving BECMG: the conditions before it hold until it has become (timeBec), so fog at 12Z is not released on 6 km NSC', () => {
  const at12 = tafWindow(EHAM, (D30 + 11 * H) * 1000, (D30 + 13 * H) * 1000);
  assert.equal(at12.cig, 0); assert.equal(at12.vis, 595);
  const at16 = tafWindow(EHAM, (D30 + 15 * H) * 1000, (D30 + 17 * H) * 1000);
  assert.equal(at16.cig, Infinity); assert.equal(at16.vis, 6003); assert.deepEqual([...at16.hz], []);
  const r = checkPlan(ciE, planE(), wxE(), P, nowE); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['destwx']);
  assert.match(r.items[0].t, /EHAM forecast below the destination minima around 1200Z \(ceiling 0 ft, visibility 595 m\)/);
  assert.equal(checkPlan(ciE, planE({ ete: 6 * H - 900 }), wxE(), P, nowE).res, 'ok', 'after 14Z it has become 6 km NSC');
  /* without timeBec the change runs to the group's timeTo; a BECMG that gives only a visibility keeps the cloud */
  const noBec = tafJ('EHAM', [{ timeTo: D30 + 11 * H, visib: 0.37, clouds: [{ cover: 'OVC', base: 0 }] }, { timeFrom: D30 + 11 * H, timeTo: D30 + 20 * H, fcstChange: 'BECMG', visib: 3.73, wxString: null, clouds: [] }]);
  assert.equal(tafWindow(noBec, (D30 + 18 * H) * 1000, (D30 + 19 * H) * 1000).cig, 0);
  const visOnly = tafJ('EHAM', [{ timeTo: D30 + 11 * H, clouds: [{ cover: 'BKN', base: 300 }] }, { timeFrom: D30 + 11 * H, timeBec: D30 + 12 * H, fcstChange: 'BECMG', visib: 1, clouds: [] }]);
  const v = tafWindow(visOnly, (D30 + 15 * H) * 1000, (D30 + 16 * H) * 1000); assert.equal(v.cig, 300); assert.equal(v.vis, 1609);
});

await test('review 2: a destination TAF that does not cover the ETA: within 30 h as good as none (soft, a second alternate); further out a remark', () => {
  const short = { ...wxAll(), RJAA: taf('RJAA', { timeTo: T0 + 2 * H }) };
  const r = checkPlan(ci, plan(), short, P); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['desttaf']); assert.match(r.items[0].t, /does not cover the ETA of 0915Z: plan a second alternate/);
  assert.equal(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), short, P).res, 'ok');
  const far = checkPlan(ci, plan(), short, P, (T0 - 40 * H) * 1000); assert.equal(far.res, 'remarks'); assert.deepEqual(keys(far, 'warn'), ['desttaf']);
});

await test('review 3: with no good alternate each is judged and named; a remark only when every one merely does not reach yet, more than 30 h out', () => {
  const later = (id) => taf(id, { timeTo: T0 + 2 * H }), low = (id) => taf(id, { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }), now40 = (T0 - 40 * H) * 1000;
  const r = checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), { ...wxAll(), RJTT: later('RJTT'), RJBB: low('RJBB') }, P, now40);
  assert.equal(r.res, 'hold'); assert.deepEqual(keys(r, 'soft'), ['altnwx:RJBB']); assert.deepEqual(keys(r, 'warn'), ['altntaf:RJTT']);
  assert.match(r.items.find((x) => x.k === 'altnwx:RJBB').t, /^RJBB forecast below/); assert.match(r.items.find((x) => x.k === 'altntaf:RJTT').t, /alternate RJTT does not reach/);
  const none = { ...wxAll(), RJTT: later('RJTT') }; delete none.RJBB;
  assert.deepEqual(keys(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), none, P, now40), 'soft'), ['altntaf:RJBB']);
  assert.equal(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), { ...wxAll(), RJTT: later('RJTT'), RJBB: later('RJBB') }, P, now40).res, 'remarks');
  assert.deepEqual(keys(checkPlan(ci, plan({ alts: ['RJTT', 'RJBB'] }), { ...wxAll(), RJTT: later('RJTT'), RJBB: later('RJBB') }, P), 'soft'), ['altntaf:RJBB', 'altntaf:RJTT'], 'inside 30 h');
});

await test('review 6: no departure TAF, or one not covering the departure: soft unless a takeoff alternate is planned', () => {
  const none = wxAll(); delete none.RCTP;
  const r = checkPlan(ci, plan(), none, P); assert.equal(r.res, 'hold'); assert.deepEqual(keys(r), ['deptaf']); assert.match(r.items[0].t, /No TAF for the departure RCTP: plan a takeoff alternate/);
  assert.equal(checkPlan(ci, plan({ toAlt: 'RCKH' }), none, P).res, 'ok');
  assert.deepEqual(keys(checkPlan(ci, plan(), { ...wxAll(), RCTP: taf('RCTP', { timeTo: T0 - 2 * H }) }, P)), ['deptaf']);
  /* a departure time already past counts from now: the TAFs are read for when the flight can still leave */
  const ft0 = flightTimes(ci, plan(), (T0 + 2 * H) * 1000); assert.equal(ft0.etd, (T0 + 2 * H) * 1000); assert.equal(ft0.eta, (T0 + 2 * H + 900 + 3 * H) * 1000);
});

await test('review 7: the alternate counted on: its thunderstorms and the like are a remark, as at the destination', () => {
  const r = checkPlan(ci, plan(), { ...wxAll(), RJTT: taf('RJTT', { wxString: 'TSRA', clouds: [{ cover: 'BKN', base: 3000, type: 'CB' }] }) }, P);
  assert.equal(r.res, 'remarks'); assert.deepEqual(keys(r), ['altnhz']); assert.match(r.items[0].t, /^RJTT: thunderstorms forecast around 1000Z$/);
  const t = checkPlan(ci, plan(), { ...wxAll(), RJTT: taf('RJTT', {}, [{ timeFrom: T0 + 3 * H, timeTo: T0 + 5 * H, fcstChange: 'TEMPO', visib: 4, wxString: 'FZRA', clouds: [] }]) }, P);
  assert.deepEqual(keys(t), ['altnhz']); assert.match(t.items[0].t, /freezing precipitation/);
});

await test('review 4: the final loadsheet sent while a release is stored keeps the release (written on the check-in as it is then, not the copy read before)', async () => {
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }); WX = wxAll();
  const C = newCrew(W.env);
  await C.call({ op: 'checkin', u: 'PAW0009', booking });
  await C.call({ op: 'ciOfp', u: 'PAW0009', bookingId: '901', w });   // the weights only: nothing to check yet
  let go; const gate = new Promise((r) => { go = r; }), get = W.kv.get;
  W.kv.get = async (k, t) => { if (k === 'stands:v1:plan') await gate; return get(k, t); };   // the loadsheet waits while the plan comes in
  const job = C.runJob({ kind: 'ls', u: 'PAW0009', id: 'ls:PAW0009' }, { bid: '901' });
  const r = await C.call({ op: 'ciOfp', u: 'PAW0009', bookingId: '901', w, p: plan() }); assert.equal(r.disp.rel.no, 'PAW102/29NOV/R1');
  go(); await job; W.kv.get = get;
  const g = (await C.call({ op: 'ciGet', u: 'PAW0009' })).checkin;
  assert.ok(g.lsSent, 'the loadsheet marked'); assert.equal(g.disp && g.disp.rel && g.disp.rel.no, 'PAW102/29NOV/R1', 'the release kept');
  const again = await C.call({ op: 'ciOfp', u: 'PAW0009', bookingId: '901', w, p: plan() });
  assert.equal(again.disp.rel.no, 'PAW102/29NOV/R1', 'no second release number'); assert.deepEqual(W.aocs().map((m) => m.auto).sort(), ['ls', 'rel']);
});

await test('review 5: the captain\'s acceptance checks the plan again under the policy as it is, against what the captain saw, and never releases a plan replaced meanwhile', async () => {
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }); const C = newCrew(W.env);
  WX = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  await C.call({ op: 'checkin', u: 'PAW0010', booking });
  const h = await C.call({ op: 'ciOfp', u: 'PAW0010', bookingId: '901', w, p: plan({ finT: 35 * 60 }) }); assert.equal(h.disp.res, 'hold');
  const accept = (keys) => C.call({ op: 'dispCapt', u: 'PAW0010', bookingId: '901', reason: 'RJTT improving', keys });
  /* (a) staff made the final reserve 45 min after the hold: the 35-minute plan cannot go */
  await disp(W.env, { policy: { finalMin: 45 } });
  await assert.rejects(accept(['altnwx:RJTT']), /cannot be released as it is now \(Final reserve is 35 min; the policy is 45 min\)/);
  await disp(W.env, { policy: { finalMin: 30 } });
  /* the soft findings are not those the captain saw (another alternate's, or the weather changed) */
  await assert.rejects(accept(['altnwx:RJBB']), /The check has changed since you saw it/);
  assert.equal(W.aocs().length, 0);
  /* (b) a new plan posted while the acceptance waits for the weather: it is stored only in its turn (ciOfp runs whole
     in the pilot's queue), so the plan the captain saw is released, and then the new one is checked on its own: a new
     plan, not released by that acceptance */
  const P1 = plan({ finT: 35 * 60 }), P2 = plan({ finT: 35 * 60, gen: T0 - H });
  let next; TAF_HOOK = () => { next = C.call({ op: 'ciOfp', u: 'PAW0010', bookingId: '901', w, p: P2 }); };
  const ok = await accept(['altnwx:RJTT']); assert.equal(ok.disp.res, 'capt'); assert.equal(ok.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(ok.disp.key, planKey(P1));
  const n2 = await next; assert.equal(n2.disp.res, 'hold'); assert.equal(n2.disp.rel, null); assert.equal(n2.disp.key, planKey(P2));
  const g = (await C.call({ op: 'ciGet', u: 'PAW0010' })).checkin;
  assert.equal(g.disp.key, planKey(P2), 'the new plan\'s check is kept, not the old release'); assert.equal(g.relN, 1); assert.equal(W.aocs().length, 1);
  /* its own acceptance: the next release number */
  assert.equal((await accept(['altnwx:RJTT'])).disp.rel.no, 'PAW102/29NOV/R2'); assert.equal(W.aocs().length, 2);
  WX = wxAll();
});

await test('review round 2, 1: the plan key covers the whole summary the check reads: a ZFW over its limit, no final reserve or a later ETA is a new plan, checked again (never kept on the release before)', async () => {
  const base = planKey(plan());
  for (const o of [{ zfw: 196000 }, { fin: 0 }, { ete: 4 * H }, { ldw: 208000 }, { finT: 20 * 60 }, { toAlt: 'RCKH' }, { reg: 'B-58202' }]) assert.notEqual(planKey(plan(o)), base, JSON.stringify(o));
  assert.equal(planKey(plan()), base); assert.match(base, /^[0-9a-z]+\.[0-9a-z]+$/);
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }); const C = newCrew(W.env); WX = wxAll();
  await C.call({ op: 'checkin', u: 'PAW0011', booking });
  assert.equal((await C.call({ op: 'ciOfp', u: 'PAW0011', bookingId: '901', w, p: plan() })).disp.rel.no, 'PAW102/29NOV/R1');
  /* the same flight, the ZFW now over MZFW (block, TOW and alternates as before: the old key would have kept the release) */
  const r = await C.call({ op: 'ciOfp', u: 'PAW0011', bookingId: '901', w, p: plan({ zfw: 196000 }) });
  assert.equal(r.disp.res, 'fail'); assert.equal(r.disp.rel, null); assert.deepEqual(keys(r.disp, 'hard'), ['zfw']);
  assert.equal((await C.call({ op: 'ciGet', u: 'PAW0011' })).checkin.disp.res, 'fail');
});

await test('review round 2, 2: release turned off, or a minimum raised, while the weather is read: the acceptance and the check release nothing', async () => {
  const W = world({ [POLICY_KEY]: ON, [LOG_KEY]: [] }); const C = newCrew(W.env);
  WX = { ...wxAll(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  await C.call({ op: 'checkin', u: 'PAW0012', booking });
  assert.equal((await C.call({ op: 'ciOfp', u: 'PAW0012', bookingId: '901', w, p: plan({ finT: 35 * 60 }) })).disp.res, 'hold');
  const accept = () => C.call({ op: 'dispCapt', u: 'PAW0012', bookingId: '901', reason: 'RJTT improving', keys: ['altnwx:RJTT'] });
  /* staff turn it off while the TAFs are out */
  TAF_HOOK = () => disp(W.env, { policy: { on: false } });
  await assert.rejects(accept(), /Dispatch release is off/);
  /* on again; staff raise the final reserve to 45 min while the TAFs are out: the 35-minute plan fails now */
  await disp(W.env, { policy: { on: true } });
  TAF_HOOK = () => disp(W.env, { policy: { finalMin: 45 } });
  await assert.rejects(accept(), /cannot be released as it is now \(Final reserve is 35 min/);
  assert.equal(W.aocs().length, 0);
  /* the plan check too: a good plan, release turned off while its weather is read, is not released */
  await disp(W.env, { policy: { finalMin: 30 } }); WX = wxAll();
  TAF_HOOK = () => disp(W.env, { policy: { on: false } });
  const r = await C.call({ op: 'ciOfp', u: 'PAW0012', bookingId: '901', w, p: plan(), recheck: true });
  assert.equal(r.disp, null); assert.equal(W.aocs().length, 0);
});

await test('review 8 (EFB 1130.1259): Check again still posts after STD + 1 h, with the plan; the EFB\'s own sync stops then', async () => {
  /* the build the EFB loads (named in efb/index.html), so the test follows every new build */
  const efb = new URL('../../../efb/', import.meta.url), app = readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
  const src = readFileSync(new URL(app, efb), 'utf8');
  const a = src.indexOf('function dispPlan()'), b = src.indexOf('\nsetTimeout(()=>ciOfpSync(),6000);');
  assert.ok(a > 0 && b > a, 'the EFB code found');
  const code = src.slice(a, b).replace(/^function dispGot[\s\S]*?\n(?=function ciOfpSync)/m, '');
  const posts = [], std = Date.now() - 2 * 3600e3;
  const ofp = { general: { icao_airline: 'PAW', flight_number: '102' }, origin: { icao_code: 'RCTP' }, destination: { icao_code: 'RJAA' }, alternate: { icao_code: 'RJTT' }, params: { units: 'kgs', time_generated: '1795000000' },
    fuel: { plan_ramp: '25900', enroute_burn: '18000', reserve: '2700' }, weights: { est_zfw: '170000', est_tow: '195300' }, times: { reserve_time: '1800' }, aircraft: {} };
  const RS = { ci: { bookingId: '901', from: 'RCTP', to: 'RJAA', std, disp: { res: 'ok', items: [] } } };
  const ciOfpSync = new Function('RS', 'ofp', 'authOn', 'authSrv', 'O', 'S', 'N', 'pmPost', 'dispGot', 'let ciOfpSent="";' + code + ';return ciOfpSync;')(
    RS, ofp, () => true, () => 'https://efb-api.example', () => ({ o: ofp.origin, d: ofp.destination }),
    (v) => (v == null ? '' : String(v)), (v) => (v == null || v === '' || !isFinite(+v) ? null : +v), async (u, body) => { posts.push(body); return { ok: true, disp: null }; }, () => {});
  assert.equal(ciOfpSync(), undefined); assert.equal(ciOfpSync(true), undefined); assert.equal(posts.length, 0, 'checked already: not by itself after STD + 1 h');
  const j = await ciOfpSync('re'); assert.deepEqual(j, { ok: true, disp: null }); assert.equal(posts.length, 1);
  assert.equal(posts[0].recheck, true); assert.equal(posts[0].p.finT, 1800); assert.deepEqual(posts[0].p.alts, ['RJTT']);
  /* review round 2, 3: checked in late (or the plan loaded late), never checked: the check-in's and the plan load's sync post */
  RS.ci = { bookingId: '902', from: 'RCTP', to: 'RJAA', std };
  await ciOfpSync(true); assert.equal(posts.length, 2); assert.equal(posts[1].bookingId, '902'); assert.equal(posts[1].recheck, false);
  RS.ci = { bookingId: '903', from: 'RCTP', to: 'RJAA', std, disp: null };
  await ciOfpSync(); assert.equal(posts.length, 3, 'dispatch off or not answered yet (disp null): sent too');
  /* anything the check reads changed (the old key missed the landing weight): sent again */
  ofp.weights.est_ldw = '177300'; await ciOfpSync(); assert.equal(posts.length, 4);
  await ciOfpSync(); assert.equal(posts.length, 4, 'nothing changed: not again');
});

await test('Flight Watch (watch.js): a checked-in flight moving without a release, and one released on the captain\'s discretion; nothing while the release is off', async () => {
  const { flightWatch } = await import('../src/watch.js');
  const fl = (cs, gs) => ({ callsign: cs, dep: { icao: 'RCTP', lat: 25.08, lon: 121.23 }, arr: { icao: 'RJAA', lat: 35.76, lon: 140.39 }, lat: 25.08, lon: 121.23, altitude: 100, groundspeed: gs, phase: 'Taxi' });
  const cis = [{ fl: 'PAW102', from: 'RCTP', disp: { res: 'hold', rel: '', capt: false, at: T0 * 1000 } }, { fl: 'PAW104', from: 'RCTP', disp: { res: 'capt', rel: 'PAW104/29NOV/R1', capt: true, at: T0 * 1000 } }, { fl: 'PAW106', from: 'RCTP', disp: null }];
  const deps = (on) => ({ vatsim: async () => { throw new Error('off'); }, vamsys: async () => ({ updatedAt: new Date(T0 * 1000).toISOString(), flights: [fl('PAW102', 12), fl('PAW104', 12), fl('PAW106', 0)] }),
    airport: async () => { throw new Error('off'); }, sigmets: async () => ({ sigmets: [] }), dispOn: async () => on, checkins: async () => cis });
  const a = (await flightWatch(deps(true), T0 * 1000)).alerts.filter((x) => x.type === 'norel' || x.type === 'capt').map((x) => [x.cs, x.type]);
  assert.deepEqual(a.sort(), [['PAW102', 'norel'], ['PAW104', 'capt']], 'PAW106 not moving yet');
  assert.equal((await flightWatch(deps(false), T0 * 1000)).alerts.filter((x) => x.type === 'norel' || x.type === 'capt').length, 0);
});

await test('the log keeps 30 days and fits in the ledger (a value is 2 MB at most): the oldest go first, never the newest', () => {
  const now = T0 * 1000, big = 'X'.repeat(200);
  const L = Array.from({ length: 3000 }, (_, i) => ({ id: 'e' + i, t: now - i * 60_000, u: 'PAW0001', cs: 'PAW1', items: Array.from({ length: 12 }, () => ({ sev: 'warn', t: big })) }));
  const out = logTrim(L, now), bytes = new TextEncoder().encode(JSON.stringify(out)).length;
  assert.ok(bytes <= 1_000_000, bytes + ' bytes'); assert.ok(out.length > 300, out.length + ' kept');
  assert.equal(out[0].id, 'e0'); assert.equal(out[out.length - 1].id, 'e' + (out.length - 1));
  assert.deepEqual(logTrim([{ id: 'a', t: now - 29 * 86400_000 }, { id: 'b', t: now - 31 * 86400_000 }], now).map((x) => x.id), ['a']);
  assert.equal(logTrim(Array.from({ length: 2500 }, (_, i) => ({ id: 'n' + i, t: now - i })), now).length, 2000);
});

Date.now = realNow; globalThis.fetch = realFetch;
console.log(n + ' passed');

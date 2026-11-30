/* One gate a leg (src/stands.js): a callsign that flies into the same airport again the same day (a hub turn, the same
   city pair later) gets a gate each time; the same leg seen again gets none, even from a run whose KV copy of the gate
   log is a minute behind; a busy log keeps every row still inside its window; and rows and once-only marks written
   before legs (Nov 2026) still stop a second gate right after the deploy. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/legs.test.mjs
   KV, the crew object (its real once-only marks over a stand-in table) and every site are stood in for; time is the
   test's. */
import assert from 'node:assert/strict';

let NOW = Date.UTC(2026, 10, 30, 8, 0);
const realNow = Date.now; Date.now = () => NOW;
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m,
    async get(k, t) { const v = m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async () => new Response('not here (test)', { status: 404 });
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

/* the crew object: its once-only marks (Crew.jobClaim / jobSet) over a stand-in kv table, and the cron's use of them
   as index.js aocOnce has it (a 10-minute lease) */
const { Crew } = await import('../src/crew.js');
function mkCrew() {
  const calls = [], table = new Map();
  const me = {
    one: (q, k) => (table.has(k) ? { v: table.get(k) } : null),
    rows: () => [...table].filter(([k]) => k.startsWith('job:')).map(([k, v]) => ({ k, v })),
    sql: { exec: (q, k, v) => {
      if (/^INSERT OR REPLACE INTO kv/.test(q)) table.set(k, v);
      else if (/^DELETE FROM kv WHERE k = \? AND v LIKE/.test(q)) { if (/"busy"/.test(table.get(k) || '')) table.delete(k); }
      else if (/^DELETE FROM kv WHERE k = \?$/.test(q)) table.delete(k);
    } },
  };
  const call = (a) => { calls.push(a); return a.op === 'jobClaim' ? Crew.prototype.jobClaim.call(me, a) : a.op === 'jobSet' ? Crew.prototype.jobSet.call(me, a) : { ok: true }; };
  const ns = { idFromName: () => 'crew', get: () => ({ fetch: async (u, init) => jsonResp(call(JSON.parse(init.body))) }) };
  const once = { claim: async (k) => call({ op: 'jobClaim', k, lease: 10 * 60_000 }).r, done: async (k, ttl) => call({ op: 'jobSet', k, done: true, ttl }), free: async (k) => call({ op: 'jobSet', k }) };
  return { ns, calls, table, once, mark: (k, s, t, ttl) => table.set('job:' + k, JSON.stringify({ s, t, ttl })) };
}

const { standWatch, departureGate, arrivalGate } = await import('../src/stands.js');
const LOG = 'stands:v1:log', AOCI = 'aoc:v1:index';
const PLAN = { on: true, dep: true, ls: true, sig: false, inr: false, lead: 30, miss: 'skip', apts: { KLAX: [{ stands: 'D1-D10', fl: 'all', ac: 'all', term: 'T4' }], KSFO: [{ stands: 'A1-A9', fl: 'all', ac: 'all', term: '' }] }, at: 1, swAt: 1, aptsAt: 1, by: 'x' };
function world() { const kv = mkKv({ 'stands:v1:plan': PLAN }), crew = mkCrew(); return { kv, crew, env: { STORE: kv, CREW: crew.ns } }; }
/* a flight 20 minutes (remain 100 nm at 300 kt, plus 4) from KLAX; bid: its vAMSYS booking ('' on VATSIM only) */
const flight = (cs, bid, o = {}) => ({ cs, bid, dep: 'KSFO', arr: 'KLAX', ac: 'A21N', gs: 300, alt: 12000, remain: 80, cid: '1', ...o, pilot: 'pilot' in o ? o.pilot : 'P' + cs });
const deps = (W, flights, plan = PLAN) => ({ live: async () => ({ flights, apts: {} }), vatsim: async () => null, layout: async () => null, plan, once: W.crew.once });
const gates = (W) => (W.kv.json(AOCI) || []).filter((m) => m.auto === 'gate').map((m) => m.to.cs + ' ' + ((m.body.match(/\b[DE]\d+\b/) || [])[0] || '-')).reverse();
const run = (W, flights, plan) => standWatch(W.env, deps(W, flights, plan));
const PLAN_E = { ...PLAN, apts: { ...PLAN.apts, KLAX: [{ stands: 'E1-E5', fl: 'all', ac: 'all', term: 'T5' }] } };

await test('two legs, one callsign, one airport, one day (vAMSYS bookings): each gets a gate; the arrival report gives each its own', async () => {
  const W = world();
  await run(W, [flight('PAW1', '9001')]);
  const leg1On = NOW + 20 * 60_000;
  assert.deepEqual(gates(W), ['PAW1 D1']);
  /* back to KSFO and in again under the same callsign, five hours later (the gates on E by then) */
  NOW += 5 * 3600_000;
  /* control: by the callsign and the airport alone (the key before legs) the first leg's row is still in its 12 hours */
  assert.ok(W.kv.json(LOG).some((x) => x.k === 'PAW1:KLAX' && NOW - x.t < 12 * 3600_000), 'the old key would have skipped leg 2');
  await run(W, [flight('PAW1', '9002')], PLAN_E);
  assert.deepEqual(gates(W), ['PAW1 D1', 'PAW1 E1']);
  assert.deepEqual(W.kv.json(LOG).map((x) => [x.k, x.leg, x.stand]), [['PAW1:KLAX', 'b9002', 'E1'], ['PAW1:KLAX', 'b9001', 'D1']]);
  assert.ok(W.crew.table.has('job:gate:PAW1:KLAX#b9001') && W.crew.table.has('job:gate:PAW1:KLAX#b9002'), 'claimed per booking');
  /* the arrival reports (inreport.js gets the OOOI record): each leg its own gate, also leg 1's sent late (the queue) */
  const leg2On = NOW + 20 * 60_000;
  assert.deepEqual(await arrivalGate(W.env, 'PAW1', 'KLAX', { on: leg2On, pilot: 'PPAW1' }, leg2On + 5 * 60_000), { stand: 'E1', term: 'T5' });
  assert.deepEqual(await arrivalGate(W.env, 'PAW1', 'KLAX', { on: leg1On, pilot: 'PPAW1' }, NOW), { stand: 'D1', term: 'T4' });
});

await test('the same leg seen again within the window gets none: the next minute, with KV a minute behind, and while vAMSYS drops out', async () => {
  const W = world();
  await run(W, [flight('PAW2', '9100')]);
  NOW += 60_000; await run(W, [flight('PAW2', '9100', { remain: 75 })]);
  assert.deepEqual(gates(W), ['PAW2 D1'], 'the log stops it');
  /* another location's copy of the log has not caught up: the crew object's mark stops it */
  const log = W.kv.m.get(LOG); W.kv.m.delete(LOG); NOW += 60_000;
  await run(W, [flight('PAW2', '9100', { remain: 70 })]);
  assert.deepEqual(gates(W), ['PAW2 D1'], 'the booking\'s mark stops it');
  /* vAMSYS did not answer: the same flight seen on VATSIM only (no booking) is the same leg by its time */
  W.kv.m.set(LOG, log); NOW += 60_000;
  await run(W, [flight('PAW2', '', { remain: 65 })]);
  assert.deepEqual(gates(W), ['PAW2 D1'], 'no booking on one side: the times tell');
  /* two pilots on one flight number at once (two bookings): each their gate, on two stands */
  await run(W, [flight('PAW2', '9177', { pilot: 'OTHER', remain: 70 })]);
  assert.deepEqual(gates(W), ['PAW2 D1', 'PAW2 D2']);
});

await test('VATSIM only (no booking): two legs three hours apart each get a gate; the same leg a minute on (KV behind) gets none', async () => {
  const W = world();
  await run(W, [flight('PAW3', '')]);
  W.kv.m.delete(LOG); NOW += 60_000;
  await run(W, [flight('PAW3', '', { remain: 76 })]);
  assert.deepEqual(gates(W), ['PAW3 D1'], 'one of the two hour marks is shared');
  assert.equal(W.crew.calls.filter((a) => a.op === 'jobClaim' && /^gate:PAW3:KLAX#h\d+$/.test(a.k)).length, 3, 'two hour marks, then one of them done');
  NOW += 3 * 3600_000;
  await run(W, [flight('PAW3', '')], PLAN_E);
  assert.deepEqual(gates(W), ['PAW3 D1', 'PAW3 E1']);
  NOW += 60_000; await run(W, [flight('PAW3', '', { remain: 70 })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW3 D1', 'PAW3 E1']);
});

await test('a log past 300 rows keeps every row still inside its window; past it, only what fits in 300', async () => {
  const W = world(), rows = [];
  /* 350 gates of other flights in the last 6 hours, newer than the one that matters */
  for (let i = 0; i < 350; i++) rows.push({ k: 'PAW' + (500 + i) + ':KJFK', leg: 'b' + (5000 + i), t: NOW - 60_000 - i * 60_000, cs: 'PAW' + (500 + i), arr: 'KJFK', eta: NOW + 20 * 60_000, stand: '' });
  /* the one that matters: PAW4's gate, sent 7 hours ago... and a departure gate checked in 13 hours ago, STD still to come */
  rows.push({ k: 'PAW4:KLAX', leg: 'b9400', t: NOW - 7 * 3600_000, cs: 'PAW4', arr: 'KLAX', eta: NOW + 10 * 60_000, stand: 'D7' });
  rows.push({ k: 'dep:PAW8:KSFO', leg: 'b9800', kind: 'dep', t: NOW - 13 * 3600_000, cs: 'PAW8', dep: 'KSFO', eta: NOW + 3600_000, stand: 'A3' });
  /* and 100 from yesterday, outside every window */
  for (let i = 0; i < 100; i++) rows.push({ k: 'PAW' + (900 + i) + ':KJFK', leg: '', t: NOW - 30 * 3600_000 - i * 60_000, cs: 'PAW' + (900 + i), arr: 'KJFK', eta: NOW - 29 * 3600_000, stand: '' });
  W.kv.m.set(LOG, JSON.stringify(rows));
  await run(W, [flight('PAW5', '9500')]);
  const L = W.kv.json(LOG);
  assert.equal(L.length, 353, 'the new one, 350 others and the two that matter');
  assert.ok(L.some((x) => x.k === 'PAW4:KLAX') && L.some((x) => x.k === 'dep:PAW8:KSFO'), 'rows past the 300th inside their window are kept');
  assert.ok(!L.some((x) => /^PAW9\d\d:/.test(x.k)), 'yesterday\'s past the 300th are gone');
  /* and they still do their work: PAW4 gets no second gate; PAW8's re-check-in no second departure gate */
  await run(W, [flight('PAW4', '9400', { remain: 30 })]);
  assert.deepEqual(gates(W), ['PAW5 D1']);
  assert.deepEqual(await departureGate(W.env, { cs: 'PAW8', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', std: NOW + 3600_000, bid: 9800 }, {}), { dup: true });
  /* under 300 rows, the older ones stay for the two days the Gates page shows */
  const W2 = world(); W2.kv.m.set(LOG, JSON.stringify(rows.slice(-100))); await run(W2, [flight('PAW6', '9600')]);
  assert.equal(W2.kv.json(LOG).length, 101);
});

await test('rows and marks from before legs: a flight in progress at deploy time is not sent its gate again', async () => {
  const W = world();
  /* the code before legs sent PAW7 its gate a minute before the deploy: a row without leg, a 12-hour mark under gate:PAW7:KLAX */
  const old = { k: 'PAW7:KLAX', t: NOW - 60_000, cs: 'PAW7', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', wide: false, fl: 'dom', eta: NOW + 21 * 60_000, stand: 'D4', term: 'T4', by: 'AUTO', aoc: 'x', pilot: 'PPAW7', cid: '1', name: '' };
  W.crew.mark('gate:PAW7:KLAX', 'done', NOW - 60_000, 12 * 3600_000);
  /* this location's KV copy has not got the row yet: the old mark stops it (no gate for PAW7 is in the log at all) */
  await run(W, [flight('PAW7', '9700')]);
  assert.deepEqual(gates(W), [], 'the old mark, with no row seen');
  /* the row is there now: an old row, no booking, the same time: the same leg */
  W.kv.m.set(LOG, JSON.stringify([old])); NOW += 60_000;
  await run(W, [flight('PAW7', '9700', { remain: 70 })]);
  assert.deepEqual(gates(W), [], 'the old row');
  /* the next leg into KLAX, four hours on: the old row and the old mark (12 hours) are the first leg's, no stop */
  NOW += 4 * 3600_000;
  await run(W, [flight('PAW7', '9701')], PLAN_E);
  assert.deepEqual(gates(W), ['PAW7 E1']);
  /* the old key is written too, for an isolate still on the code before legs; for half an hour only */
  const m = JSON.parse(W.crew.table.get('job:gate:PAW7:KLAX'));
  assert.equal(m.s, 'done'); assert.equal(m.ttl, 30 * 60_000);
  /* and the arrival report of the first leg still finds its gate in the old row */
  assert.deepEqual(await arrivalGate(W.env, 'PAW7', 'KLAX', { on: old.eta + 2 * 60_000, pilot: 'ppaw7' }, NOW), { stand: 'D4', term: 'T4' });
});

await test('departure gates: two bookings under one callsign from one airport each get theirs; a check-in again is no second; an old row stops a re-check-in', async () => {
  const W = world(), std1 = NOW + 2 * 3600_000, std2 = NOW + 5 * 3600_000;
  const b = (bid, std) => ({ cs: 'PAW10', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', std, bid, pilot: 'PPAW10' });
  const r1 = await departureGate(W.env, b(9901, std1), {});
  const r2 = await departureGate(W.env, b(9902, std2), {});
  assert.equal(r1.stand, 'A1'); assert.equal(r2.stand, 'A1', 'three hours apart: the same gate is free again');
  assert.deepEqual([r1.leg, r2.leg], ['b9901', 'b9902']);
  assert.deepEqual(await departureGate(W.env, b(9901, std1), {}), { dup: true });
  /* a check-in from before legs (no leg), checked in again after the deploy */
  const W2 = world();
  W2.kv.m.set(LOG, JSON.stringify([{ k: 'dep:PAW11:KSFO', kind: 'dep', t: NOW - 600_000, cs: 'PAW11', dep: 'KSFO', arr: 'KLAX', eta: std1, stand: 'A2' }]));
  assert.deepEqual(await departureGate(W2.env, { ...b(9911, std1), cs: 'PAW11' }, {}), { dup: true });
});

await test('the flight map\'s booking reaches the live flights (live.js); the website\'s answer is as before, without it', async () => {
  const { liveFlights } = await import('../src/live.js');
  const va = { updatedAt: new Date(NOW).toISOString(), flights: [{ callsign: 'PAW12', dep: { icao: 'KSFO', lat: 37.6, lon: -122.4 }, arr: { icao: 'KLAX', lat: 33.9, lon: -118.4 }, lat: 35, lon: -120, altitude: 30000, groundspeed: 450, bookingId: 4242 }] };
  assert.equal(liveFlights(null, va).flights[0].bid, '4242');
  const { siteRoute, siteLive } = await import('../src/site.js');
  const map = { data: [{ bookingId: 4242, booking: { callsign: 'PAW12' }, progress: { latitude: 35, longitude: -120, altitude: 30000 }, departureAirport: { icao: 'KSFO', lat: 37.6, lon: -122.4 }, arrivalAirport: { icao: 'KLAX', lat: 33.9, lon: -118.4 } }] };
  const sd = { vget: async () => map, all: async () => [], cached: (k, t, fn) => fn(), edgeCache: (k, t, fn) => fn(), configured: true };
  assert.equal((await siteLive(sd)).flights[0].bookingId, 4242);
  const req = new Request('https://efb-api.example/api/site/live');
  const pub = await (await siteRoute(req, new URL(req.url), sd)).json();
  assert.equal(pub.flights[0].callsign, 'PAW12'); assert.ok(!('bookingId' in pub.flights[0]));
});

/* ---- review follow-ups ---- */
await test('a row with no booking is never another pilot\'s: a second pilot\'s booking 25 minutes out still gets its gate (arrival and departure)', async () => {
  const W = world();
  /* ALICE's gate from before legs (no leg), landing about now */
  W.kv.m.set(LOG, JSON.stringify([{ k: 'PAW21:KLAX', t: NOW - 10 * 60_000, cs: 'PAW21', dep: 'KSFO', arr: 'KLAX', eta: NOW + 15 * 60_000, stand: 'D1', term: 'T4', pilot: 'ALICE' }]));
  await run(W, [flight('PAW21', '9002', { pilot: 'BOB', remain: 100 })]);
  assert.deepEqual(gates(W), ['PAW21 D2'], 'BOB is not ALICE\'s leg');
  /* ALICE herself, now seen with her booking: her leg, and the row takes the booking in */
  await run(W, [flight('PAW21', '9001', { pilot: 'alice', remain: 50 })]);
  assert.deepEqual(gates(W), ['PAW21 D2']);
  assert.equal(W.kv.json(LOG).find((x) => x.pilot === 'ALICE').leg, 'b9001');
  /* departures: ALICE's check-in from before legs; BOB's booking half an hour later is his own (A1 is ALICE's then),
     ALICE's again is no second */
  const std = NOW + 3600_000, W2 = world();
  W2.kv.m.set(LOG, JSON.stringify([{ k: 'dep:PAW22:KSFO', kind: 'dep', t: NOW - 600_000, cs: 'PAW22', dep: 'KSFO', arr: 'KLAX', eta: std, stand: 'A1', pilot: 'ALICE' }]));
  const g = (bid, pilot, t) => departureGate(W2.env, { cs: 'PAW22', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', std: t, bid, pilot }, {});
  assert.equal((await g(9022, 'BOB', std + 30 * 60_000)).stand, 'A2');
  assert.deepEqual(await g(9021, 'ALICE', std), { dup: true });
});

await test('the arrival report: the pilot\'s own gate before one of no known pilot; never another pilot\'s; the last sent before landing', async () => {
  const W = world(), T = (h, m) => Date.UTC(2026, 10, 30, h, m);
  W.kv.m.set(LOG, JSON.stringify([
    { k: 'PAW23:KLAX', leg: 'b1', t: T(4, 50), cs: 'PAW23', arr: 'KLAX', eta: T(5, 20), stand: 'D9', term: 'T4', pilot: 'ALICE' },   // her earlier leg
    { k: 'PAW23:KLAX', leg: '', t: T(9, 35), cs: 'PAW23', arr: 'KLAX', eta: T(10, 0), stand: 'D1', term: 'T4', pilot: '' },          // VATSIM only
    { k: 'PAW23:KLAX', leg: 'b2', t: T(9, 50), cs: 'PAW23', arr: 'KLAX', eta: T(10, 50), stand: 'E1', term: 'T5', pilot: 'ALICE' },
    { k: 'PAW23:KLAX', leg: 'b3', t: T(10, 30), cs: 'PAW23', arr: 'KLAX', eta: T(11, 0), stand: 'E4', term: 'T5', pilot: 'ALICE' },  // sent after she was in
  ]));
  const on = T(10, 15), inT = T(10, 22);
  assert.deepEqual(await arrivalGate(W.env, 'PAW23', 'KLAX', { on, in: inT, pilot: 'ALICE' }, inT), { stand: 'E1', term: 'T5' }, 'hers, not the nearer VATSIM one');
  assert.deepEqual(await arrivalGate(W.env, 'PAW23', 'KLAX', { on, in: inT, pilot: 'CAROL' }, inT), { stand: 'D1', term: 'T4' }, 'none of hers: the one of no known pilot, never ALICE\'s');
  assert.deepEqual(await arrivalGate(W.env, 'PAW23', 'KLAX', { on: T(5, 25), in: T(5, 30), pilot: 'ALICE' }, inT), { stand: 'D9', term: 'T4' }, 'her earlier leg\'s own');
});

const OOO = 'ooo:v1:live';
await test('a VATSIM-only flight whose estimate slides 2.5 hours at once is one leg until the callsign has landed there (OOOI live or log); then a new one', async () => {
  const W = world(), t0 = NOW;
  await run(W, [flight('PAW24', '', { pilot: '' })]);
  /* off the map for a while (its OOOI record gone) and back with a new departure airport: no landing noted, one leg */
  NOW += 2.5 * 3600_000;
  await run(W, [flight('PAW24', '', { pilot: '', dep: 'KOAK' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW24 D1']);
  assert.equal(W.kv.json(LOG)[0].eta, NOW + 20 * 60_000, 'its row follows it');
  /* control: a landing in the OOOI log after the gate went out: the next sighting is a new leg */
  W.kv.m.set('ooo:v1:log', JSON.stringify([{ cs: 'PAW24', dep: 'KSFO', arr: 'KLAX', pilot: '', on: t0 + 25 * 60_000, in: t0 + 30 * 60_000 }]));
  NOW += 2.5 * 3600_000; await run(W, [flight('PAW24', '', { pilot: '' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW24 D1', 'PAW24 E1']);
});
await test('the landing that ends a leg: from the OOOI log or the watch list; and past 6 hours the times alone decide', async () => {
  const W = world(), t0 = NOW;
  await run(W, [flight('PAW27', '', { pilot: 'DAN' })]);
  NOW += 3 * 3600_000;
  /* another pilot's landing under the callsign: still DAN's leg */
  W.kv.m.set('ooo:v1:log', JSON.stringify([{ cs: 'PAW27', arr: 'KLAX', pilot: 'EVE', on: t0 + 25 * 60_000 }]));
  await run(W, [flight('PAW27', '', { pilot: 'DAN' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW27 D1']);
  /* DAN's own landing, still in the watch list (IN written, not yet moved to the log): a new leg */
  W.kv.m.set('ooo:v1:live', JSON.stringify({ 'PAW27:KSFO:KLAX': { k: 'PAW27:KSFO:KLAX', cs: 'PAW27', arr: 'KLAX', pilot: 'dan', first: t0 - 3600_000, on: t0 + 24 * 60_000, pend: NOW } }));
  NOW += 2.5 * 3600_000; await run(W, [flight('PAW27', '', { pilot: 'DAN' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW27 D1', 'PAW27 E1']);
  /* nothing noted at all, seven hours after the gate: a landing the watch missed; the times decide (a new leg) */
  const W2 = world();
  await run(W2, [flight('PAW28', '', { pilot: '' })]);
  NOW += 7 * 3600_000;
  await run(W2, [flight('PAW28', '', { pilot: '' })], PLAN_E);
  assert.deepEqual(gates(W2), ['PAW28 D1', 'PAW28 E1']);
});

/* staff's Flight Watch "assign" (standsAdmin), as the admin page posts it */
async function assign(W, b) {
  const { standsAdmin } = await import('../src/stands.js');
  const req = new Request('https://efb-api.example/admin/api/stands/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const r = await standsAdmin(req, new URL(req.url), '/admin/api/stands/assign', W.env, 'ops@example.test', { vatsim: async () => null, layout: async () => null }, null);
  assert.equal(r.status, 200, await r.clone().text());
}
await test('one pilot ID everywhere: a gate staff gave jane.doe (kept as JANEDOE) is her leg for the cron and the check-in', async () => {
  const W = world();
  await assign(W, { kind: 'arr', cs: 'PAW29', dep: 'KSFO', arr: 'KLAX', stand: 'D6', eta: NOW + 20 * 60_000, pilot: 'jane.doe' });
  assert.deepEqual([W.kv.json(LOG)[0].pilot, W.kv.json(LOG)[0].pid], ['JANEDOE', 'JANEDOE']);
  await run(W, [flight('PAW29', '9290', { pilot: 'jane.doe' })]);
  assert.equal(gates(W).length, 0, 'no second gate from the cron');
  const row = W.kv.json(LOG)[0];
  assert.deepEqual([row.leg, row.stand], ['b9290', 'D6'], 'her booking taken in');
  /* a cron row keeps the source's spelling for the crew's messages and the ID beside it */
  await run(W, [flight('PAW30', '9300', { pilot: 'Max.Muster' })]);
  const r30 = W.kv.json(LOG).find((x) => x.cs === 'PAW30'); assert.deepEqual([r30.pilot, r30.pid], ['Max.Muster', 'MAXMUSTER']);
  /* departures: staff's gate for jane.doe, then her check-in */
  const std = NOW + 3600_000;
  await assign(W, { kind: 'dep', cs: 'PAW31', dep: 'KSFO', arr: 'KLAX', stand: 'A4', eta: std, pilot: 'jane.doe' });
  assert.deepEqual(await departureGate(W.env, { cs: 'PAW31', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', std, bid: 9310, pilot: 'jane.doe' }, {}), { dup: true });
  assert.deepEqual(await arrivalGate(W.env, 'PAW29', 'KLAX', { on: NOW + 20 * 60_000, pilot: 'Jane.Doe' }, NOW + 25 * 60_000), { stand: 'D6', term: '' });
});

await test('an arrival report naming no pilot takes only a gate of no known pilot, never a pilot\'s', async () => {
  const W = world(), on = NOW + 30 * 60_000;
  W.kv.m.set(LOG, JSON.stringify([
    { k: 'PAW32:KLAX', leg: 'b1', t: NOW, cs: 'PAW32', arr: 'KLAX', eta: on + 5 * 60_000, stand: 'E2', term: 'T5', pilot: 'ALICE', pid: 'ALICE' },
    { k: 'PAW32:KLAX', leg: '', t: NOW - 10 * 60_000, cs: 'PAW32', arr: 'KLAX', eta: on - 20 * 60_000, stand: 'D3', term: 'T4', pilot: '' },
  ]));
  assert.deepEqual(await arrivalGate(W.env, 'PAW32', 'KLAX', { on }, on + 5 * 60_000), { stand: 'D3', term: 'T4' });
  W.kv.m.set(LOG, JSON.stringify([W.kv.json(LOG)[0]]));
  assert.equal(await arrivalGate(W.env, 'PAW32', 'KLAX', { on }, on + 5 * 60_000), null, 'ALICE\'s gate is not told to a flight of no known pilot');
});

await test('the log written back is merged with a fresh read: a check-in and a staff change made during the run are kept; only this run\'s changes applied', async () => {
  const W = world();
  await run(W, [flight('PAW33', '9330')]);
  /* during the next run, just after it read the log: a check-in writes a departure gate, staff move PAW33 to D5 */
  const get0 = W.kv.get; let n = 0;
  W.kv.get = async (k, t) => {
    const v = await get0(k, t);
    if (k === LOG && n++ === 0) {
      const L = W.kv.json(LOG); L[0].stand = 'D5';
      L.unshift({ k: 'dep:PAW34:KSFO', leg: 'b9340', kind: 'dep', t: NOW + 1, cs: 'PAW34', dep: 'KSFO', arr: 'KLAX', eta: NOW + 3600_000, stand: 'A1', pilot: 'PPAW34', pid: 'PPAW34' });
      W.kv.m.set(LOG, JSON.stringify(L));
    }
    return v;
  };
  NOW += 30 * 60_000;   // PAW33 is holding: its estimate moves on 30 minutes, so the run writes the log
  await run(W, [flight('PAW33', '9330')]);
  W.kv.get = get0;
  const L = W.kv.json(LOG), r33 = L.find((x) => x.cs === 'PAW33');
  assert.ok(L.some((x) => x.k === 'dep:PAW34:KSFO'), 'the check-in\'s row is kept');
  assert.deepEqual([r33.stand, r33.eta], ['D5', NOW + 20 * 60_000], 'staff\'s stand kept, the run\'s new estimate applied');
  assert.deepEqual(await departureGate(W.env, { cs: 'PAW34', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', std: NOW + 3600_000, bid: 9340, pilot: 'PPAW34' }, {}), { dup: true }, 'so the next check-in sends no second departure gate');
});

await test('the same flight still in the air (the OOOI watch has it since before the gate) is one leg however far its estimate slid; its row follows it', async () => {
  const W = world(), t0 = NOW;
  W.kv.m.set(OOO, JSON.stringify({ 'PAW25:KSFO:KLAX': { k: 'PAW25:KSFO:KLAX', cs: 'PAW25', dep: 'KSFO', arr: 'KLAX', first: t0 - 3600_000, off: t0 - 3000_000 } }));
  await run(W, [flight('PAW25', '', { pilot: '' })]);
  NOW += 3 * 3600_000;
  await run(W, [flight('PAW25', '', { pilot: '' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW25 D1'], 'not a second gate');
  assert.equal(W.kv.json(LOG)[0].eta, NOW + 20 * 60_000, 'the row\'s estimate moved on');
  /* first seen on VATSIM, later on vAMSYS with a booking (and its pilot): the row takes them in, no new leg */
  NOW += 30 * 60_000;
  await run(W, [flight('PAW25', '9250', { pilot: 'CARL' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW25 D1']);
  assert.deepEqual([W.kv.json(LOG)[0].leg, W.kv.json(LOG)[0].pilot], ['b9250', 'CARL']);
  /* landed, and its next leg into KLAX (a new OOOI record, first seen after the row): its own gate */
  NOW += 4 * 3600_000;
  W.kv.m.set(OOO, JSON.stringify({ 'PAW25:KSFO:KLAX': { k: 'PAW25:KSFO:KLAX', cs: 'PAW25', dep: 'KSFO', arr: 'KLAX', first: NOW - 3600_000 } }));
  await run(W, [flight('PAW25', '', { pilot: '' })], PLAN_E);
  assert.deepEqual(gates(W), ['PAW25 D1', 'PAW25 E1']);
});

await test('a slow slide (a long hold) seen every half hour keeps the leg by its time alone: the row\'s estimate moves along, no second gate', async () => {
  const W = world();
  await run(W, [flight('PAW26', '', { pilot: '' })]);
  for (let i = 0; i < 6; i++) { NOW += 30 * 60_000; await run(W, [flight('PAW26', '', { pilot: '' })], PLAN_E); }
  assert.deepEqual(gates(W), ['PAW26 D1']);
  assert.equal(W.kv.json(LOG)[0].eta, NOW + 20 * 60_000);
  assert.equal(W.kv.json(LOG).length, 1);
});

/* ---- with the ops ledger (ledger.js): the OOOI watch's list and log are kept there, KV has a copy ---- */
const { OpsLedger, ledger } = await import('../src/ledger.js');
function mkLedger(env) {
  const L = { objs: new Map(), down: false };
  const obj = (name) => {
    if (!L.objs.has(name)) {
      const store = new Map(), storage = {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); },
        setAlarm: async () => {}, delete: async (k) => { store.delete(k); },
      };
      L.objs.set(name, { store, storage, o: new OpsLedger({ storage }, env) });
    }
    return L.objs.get(name);
  };
  L.ns = { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => (L.down ? new Response('{"error":"down (test)"}', { status: 503 }) : obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body }))) }) };
  return L;
}
await test('with the ledger: the landing that ends a leg is read from the ledger, whose KV copy may be behind; KV when the ledger does not answer', async () => {
  const W = world(), L = mkLedger(W.env); W.env.LEDGER = L.ns; const t0 = NOW;
  /* the gates sent, as the ledger has the AOC list (its KV copy waits after the first use) */
  const gatesL = async (W) => ((await ledger(W.env, { op: 'aocList' })).list || []).filter((m) => m.auto === 'gate').map((m) => m.to.cs + ' ' + ((m.body.match(/\b[DE]\d+\b/) || [])[0] || '-')).reverse();
  await run(W, [flight('PAW35', '', { pilot: '' })]);
  /* the OOOI watch writes the landing into the ledger; KV's copy has not got it */
  const { ver } = await ledger(W.env, { op: 'docGet', doc: 'ooo' });
  await ledger(W.env, { op: 'docPut', doc: 'ooo', ver, v: { 'ooo:v1:log': [{ k: 'PAW35:KSFO:KLAX', first: t0 - 3600_000, cs: 'PAW35', arr: 'KLAX', pilot: '', on: t0 + 22 * 60_000, in: t0 + 28 * 60_000, done: t0 + 40 * 60_000 }] } });
  W.kv.m.set('ooo:v1:log', '[]');
  /* the ledger down: KV alone (behind) knows no landing, so the next sighting 2.5 hours on is still the first leg */
  NOW += 2.5 * 3600_000; L.down = true;
  await run(W, [flight('PAW35', '', { pilot: '' })], PLAN_E);
  L.down = false;
  assert.deepEqual(await gatesL(W), ['PAW35 D1']);
  assert.ok(warned.some((w) => /OOOI from the ledger/.test(w)));
  /* the ledger answering: the landing is there, so this is a new leg and gets its gate */
  NOW += 2.5 * 3600_000;
  await run(W, [flight('PAW35', '', { pilot: '' })], PLAN_E);
  assert.deepEqual(await gatesL(W), ['PAW35 D1', 'PAW35 E1']);
});

Date.now = realNow;
console.log(process.exitCode ? 'FAILED' : passed + ' passed, all passed');

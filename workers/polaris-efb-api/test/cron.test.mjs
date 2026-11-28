/* The cron triggers on Workers Paid (src/index.js scheduled, wrangler.toml): the live work every minute, the 20-minute
   emails and weather, the hourly refreshes; the Nav Data checks spread over the hourly runs (src/navdata.js); and the
   automatic gate and SIGMET messages still sent once when two runs a minute apart read different copies of KV.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/cron.test.mjs
   KV, the crew and task Durable Objects, VATSIM's feed, the weather service and every other site are stood in for;
   time is the test's (a 30-second wait in the run passes at once). */
import assert from 'node:assert/strict';
import fs from 'node:fs';

let NOW = Math.ceil(Date.now() / 600_000) * 600_000 + 600_000;
const realNow = Date.now; Date.now = () => NOW;
const realST = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => (ms >= 30_000 ? realST(() => { NOW += ms; fn(...a); }, 0) : realST(fn, ms, ...a));
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV, stood in for: every get noted ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, gets: [], puts: [],
    async get(k, t) { kv.gets.push(k); const v = m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { kv.puts.push(k); m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
/* the crew Durable Object: no check-ins; its once-only marks (Crew.jobClaim / jobSet) over a stand-in kv table */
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
      else throw new Error('sql not stood in for: ' + q);
    } },
  };
  const ns = { idFromName: () => 'crew', get: () => ({ fetch: async (u, init) => {
    const a = JSON.parse(init.body); calls.push(a);
    if (a.op === 'jobClaim') return jsonResp(Crew.prototype.jobClaim.call(me, a));
    if (a.op === 'jobSet') return jsonResp(Crew.prototype.jobSet.call(me, a));
    return jsonResp(a.op === 'ciList' ? { list: [] } : { ok: true, tracks: {} });
  } }) };
  return { ns, calls, table };
}
const mkTasks = () => { const calls = []; return { calls, ns: { idFromName: () => 'polaris', get: () => ({ fetch: async (u, init) => { calls.push(JSON.parse(init.body)); return jsonResp({ tasks: [] }); } }) } }; };

/* the network: VATSIM's feed and the weather service; every other site answers 404 */
const NET = { feed: null, sigmets: [], asked: [] };
const feedOf = (pilots) => ({ general: { update_timestamp: new Date(NOW).toISOString() }, controllers: [], atis: [], pilots });
globalThis.fetch = async (u) => {
  const s = String(u && u.url ? u.url : u); NET.asked.push(s);
  if (s === 'https://data.vatsim.net/v3/vatsim-data.json') return jsonResp({ ...NET.feed, general: { update_timestamp: new Date(NOW).toISOString() } });
  if (s.startsWith('https://aviationweather.gov/api/data/metar')) return jsonResp([]);
  if (s === 'https://aviationweather.gov/api/data/isigmet?format=json') return jsonResp(NET.sigmets);
  if (/^https:\/\/aviationweather\.gov\/api\/data\/(airsigmet|gairmet|cwa)/.test(s)) return jsonResp([]);
  return new Response('not here (test)', { status: 404 });
};
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

const Worker = (await import('../src/index.js')).default;
const { opsTick } = await import('../src/index.js');
const { navCron } = await import('../src/navdata.js');
const asked = (re) => NET.asked.filter((s) => re.test(s)).length;
const pilot = (cs, cid, lat, lon, alt, gs, hdg, dep, arr, ac, fl) => ({ callsign: cs, cid, name: 'Pilot ' + cs, latitude: lat, longitude: lon, altitude: alt, groundspeed: gs, heading: hdg, transponder: '2000', logon_time: new Date(NOW - 3 * 3600e3).toISOString(),
  flight_plan: { aircraft_short: ac, departure: dep, arrival: arr, altitude: fl, flight_rules: 'I', route: 'DCT' } });
/* run one cron trigger to the end: every promise it handed to waitUntil */
async function run(cron, env) {
  const ps = []; await Worker.scheduled({ cron, scheduledTime: NOW }, env, { waitUntil: (p) => ps.push(p) });
  await Promise.allSettled(ps);
  return ps.length;
}

await test('wrangler.toml: the three triggers, each handled in scheduled()', () => {
  const toml = fs.readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'), src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const crons = JSON.parse(toml.match(/^crons = (\[.*\])$/m)[1]);
  assert.deepEqual(crons, ['* * * * *', '*/20 * * * *', '7 * * * *']);
  assert.match(src, /const LIVE_CRON = '\* \* \* \* \*', HOURLY_CRON = '7 \* \* \* \*';/);
});

await test('every minute: the ops tick and two track points 30 s apart; VATSIM read once for the tick and the first point, once more for the second; nothing hourly or 20-minute', async () => {
  NET.feed = feedOf([pilot('PAW101', 1000101, 34.6, -119.2, 12000, 300, 120, 'KSFO', 'KLAX', 'A21N', 'FL340')]); NET.asked.length = 0;
  const kv = mkKv({ 'stands:v1:plan': { on: false, sig: false, inr: false } }), crew = mkCrew(), tasks = mkTasks(), t0 = NOW;
  await run('* * * * *', { STORE: kv, CREW: crew.ns, TASKS: tasks.ns, EMAIL: { send: async () => {} }, MAIL_FROM: 'noreply@example.test' });
  const ltrk = crew.calls.filter((a) => a.op === 'ltrk');
  assert.equal(ltrk.length, 2, 'two points this run');
  assert.ok(ltrk.every((a) => a.add.length === 1 && a.add[0].cs === 'PAW101'));
  assert.equal(asked(/data\.vatsim\.net/), 2, 'the feed twice a minute, as four in two minutes before');
  assert.equal(NOW - t0, 30_000, 'the second point 30 s after the first');
  assert.ok(kv.gets.includes('ooo:v1:live'), 'the OOOI watch ran');
  assert.ok(!kv.gets.some((k) => /^layout:|^nav:v1:chk/.test(k)), 'no airport maps or Nav Data checks');
  assert.equal(tasks.calls.length, 0, 'no task emails');
});

await test('every 20 minutes: destination weather, task due emails and AIRAC reminders; no airport maps, Nav Data checks or VATSIM', async () => {
  NET.asked.length = 0;
  const kv = mkKv(), crew = mkCrew(), tasks = mkTasks();
  const n = await run('*/20 * * * *', { STORE: kv, CREW: crew.ns, TASKS: tasks.ns, EMAIL: { send: async () => {} }, MAIL_FROM: 'noreply@example.test' });
  assert.equal(n, 3);
  assert.equal(crew.calls.filter((a) => a.op === 'ciList').length, 1, 'the weather watch read the check-ins');
  assert.deepEqual(tasks.calls.map((a) => a.op), ['due'], 'the task board was asked for tasks due soon');
  assert.ok(!kv.gets.some((k) => /^layout:|^nav:v1:chk/.test(k)));
  assert.equal(asked(/data\.vatsim\.net/), 0);
});

await test('every hour (:07): airport maps, chart lists and the Nav Data checks; no live work, no emails', async () => {
  NET.asked.length = 0;
  const kv = mkKv(), crew = mkCrew(), tasks = mkTasks();
  const n = await run('7 * * * *', { STORE: kv, CREW: crew.ns, TASKS: tasks.ns, EMAIL: { send: async () => {} }, MAIL_FROM: 'noreply@example.test' });
  assert.equal(n, 2);
  assert.ok(kv.gets.includes('nav:v1:chk'), 'Nav Data checked');
  assert.ok(kv.gets.some((k) => /^layout:v11:/.test(k)) || kv.gets.some((k) => /^charts:/.test(k)), 'airport maps and chart lists looked at');
  assert.equal(tasks.calls.length, 0); assert.equal(crew.calls.length, 0);
  assert.equal(asked(/data\.vatsim\.net/), 0);
});

await test('Nav Data: each hourly run checks a few of the stalest sources, so all of them are checked within the 6 hours', async () => {
  const kv = mkKv(), d = { airac: () => ({ cycle: '2613', from: new Date(NOW - 5 * 86400e3).toISOString(), to: new Date(NOW + 23 * 86400e3).toISOString() }),
    twEdition: async () => { throw new Error('no eAIP (test)'); }, major: async () => ({ airports: [] }), layouts: async () => ({ airports: [] }), ea: {} };
  await navCron({ STORE: kv }, d);
  const first = Object.keys(kv.json('nav:v1:chk').r);
  assert.ok(first.length > 3 && first.length <= 10, 'more than the three of a 20-minute run: ' + first.length);
  for (let h = 1; h < 6; h++) { NOW += 3600_000; await navCron({ STORE: kv }, d); }
  const chk = kv.json('nav:v1:chk'), all = Object.keys(chk.r);
  NOW += 3600_000; await navCron({ STORE: kv }, d);
  assert.deepEqual(Object.keys(kv.json('nav:v1:chk').r).sort(), all.sort(), 'all known after six runs');
  assert.ok(all.length >= 30, all.length + ' sources');
  /* none checked twice within the 6 hours: the seventh run picks the first run's, now 6 hours old */
  const again = Object.entries(kv.json('nav:v1:chk').r).filter(([, v]) => v.at === NOW).map(([k]) => k);
  assert.deepEqual(again.sort(), first.sort());
});

/* a gate (PAW101, 20 minutes out of KLAX) and a SIGMET (PAW303, over the Pacific) due in the same minute */
const PLAN = { on: true, dep: false, ls: true, sig: true, inr: false, lead: 30, miss: 'skip', apts: { KLAX: [{ stands: 'D1-D10', fl: 'all', ac: 'all', term: 'T4' }] }, at: 1, swAt: 1, aptsAt: 1, by: 'x' };
function aocWorld(withCrew) {
  NOW = Math.ceil((NOW + 1) / 600_000) * 600_000 + 3 * 60_000;   // not on a 10-minute mark: the SIGMET watch runs anyway
  NET.feed = feedOf([pilot('PAW101', 1000101, 34.6, -119.2, 12000, 300, 120, 'KSFO', 'KLAX', 'A21N', 'FL340'), pilot('PAW303', 1000303, 40, -150, 37000, 480, 280, 'KSFO', 'RJTT', 'A359', 'FL370')]);
  NET.sigmets = [{ firId: 'KZAK', firName: 'OAKLAND OCEANIC FIR', hazard: 'TURB', qualifier: 'SEV', base: 30000, top: 41000, validTimeFrom: Math.round(NOW / 1000) - 3600, validTimeTo: Math.round(NOW / 1000) + 3 * 3600,
    coords: [{ lat: 38, lon: -152 }, { lat: 42, lon: -152 }, { lat: 42, lon: -148 }, { lat: 38, lon: -148 }], rawSigmet: 'KZAK SIGMET X1 VALID' }];
  const kv = mkKv({ 'stands:v1:plan': PLAN }), crew = mkCrew();
  return { kv, crew, env: withCrew ? { STORE: kv, CREW: crew.ns } : { STORE: kv } };
}
const autos = (kv) => (kv.json('aoc:v1:index') || []).map((m) => m.auto).sort();
/* the next run, a minute later, in a location whose KV copy has not seen the last run's gate log and SIGMET list yet */
async function staleRun(W) {
  W.kv.m.delete('stands:v1:log'); W.kv.m.delete('sigroute:v1:sent');
  NOW += 60_000;
  await opsTick(W.env, { waitUntil() {} });
}

await test('every minute, KV a minute behind: the gate and the SIGMET still reach the crew once (the crew object remembers what was sent)', async () => {
  const W = aocWorld(true);
  await opsTick(W.env, { waitUntil() {} });
  assert.deepEqual(autos(W.kv), ['gate', 'sig']);
  await staleRun(W);
  assert.deepEqual(autos(W.kv), ['gate', 'sig'], 'not sent again');
  assert.ok(W.crew.calls.some((a) => a.op === 'jobClaim' && /^gate:PAW101:KLAX$/.test(a.k)));
  assert.ok(W.crew.calls.some((a) => a.op === 'jobSet' && a.done && /^sig:PAW303:KSFO:RJTT:/.test(a.k) && a.ttl === 86400_000));
});

await test('control: without the crew object (the KV log alone, as before) the same stale run sends both again', async () => {
  const W = aocWorld(false);
  await opsTick(W.env, { waitUntil() {} });
  await staleRun(W);
  assert.deepEqual(autos(W.kv), ['gate', 'gate', 'sig', 'sig']);
});

await test('a gate mark lasts 12 hours: the same callsign into the same airport the next day gets its gate', async () => {
  const crew = mkCrew(), call = async (a) => (await (await crew.ns.get().fetch('', { body: JSON.stringify(a) })).json());
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'ok');
  await call({ op: 'jobSet', k: 'gate:PAW1:KLAX', done: true, ttl: 12 * 3600_000 });
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'done');
  NOW += 12 * 3600_000 + 1000;
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'ok');
  /* a claim given up is free at once; one held runs out after 2 minutes */
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'busy');
  await call({ op: 'jobSet', k: 'gate:PAW1:KLAX' });
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'ok');
  NOW += 2 * 60_000 + 1;
  assert.equal((await call({ op: 'jobClaim', k: 'gate:PAW1:KLAX' })).r, 'ok');
});

Date.now = realNow; globalThis.setTimeout = realST;
console.log(process.exitCode ? 'FAILED' : passed + ' passed, all passed');

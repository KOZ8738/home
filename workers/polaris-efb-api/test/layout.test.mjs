/* Airport maps beyond the fixed list (src/index.js, Workers Paid): the hourly cron keeps every Polaris airport's map
   (MAJOR, live.js PAW_APTS and the vAMSYS airports), a few per run, oldest first; GET /api/efb/airport-layout builds
   any other well-formed ICAO code on demand, remembers codes with no map, and is throttled per client and per
   isolate. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/layout.test.mjs
   KV (with key expiry, as kv.list shows it), vAMSYS, aviationweather.gov and the Overpass servers are stood in for;
   time is the test's. */
import assert from 'node:assert/strict';

let NOW = Date.UTC(2026, 10, 29, 12, 7);
const realNow = Date.now; Date.now = () => NOW;
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV, stood in for, with each key's expiry (unix seconds) as kv.list gives it ---- */
function mkKv(init = {}) {
  const m = new Map(), exp = new Map();
  const kv = {
    m, exp, puts: [],
    async get(k, t) { const v = m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v, o) { kv.puts.push(k); m.set(k, String(v)); if (o && o.expirationTtl) exp.set(k, Math.floor(NOW / 1000) + o.expirationTtl); else exp.delete(k); },
    async delete(k) { m.delete(k); exp.delete(k); },
    async list({ prefix, cursor }) {
      const all = [...m.keys()].filter((k) => k.startsWith(prefix)).sort(), from = cursor ? +cursor : 0, page = all.slice(from, from + 3);
      const done = from + 3 >= all.length;
      return { keys: page.map((name) => ({ name, ...(exp.has(name) ? { expiration: exp.get(name) } : {}) })), list_complete: done, ...(done ? {} : { cursor: String(from + 3) }) };
    },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  /* a map built `daysAgo` days ago (kept 120 days from then) */
  kv.built = (icao, daysAgo) => { const at = NOW - daysAgo * 86400e3; m.set('layout:v11:' + icao, JSON.stringify({ t: at, v: { airport: { icao } } })); exp.set('layout:v11:' + icao, Math.floor(at / 1000) + 120 * 86400); };
  for (const [k, v] of Object.entries(init)) m.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  return kv;
}
const jsonResp = (v, s = 200) => new Response(JSON.stringify(v), { status: s, headers: { 'Content-Type': 'application/json' } });

/* ---- the network: where airports are, what OpenStreetMap has, the vAMSYS airports ---- */
const NET = { pos: {}, osm: new Set(), vamsys: [], busy: new Set(), asked: [], builds: [] };
globalThis.fetch = async (u, init) => {
  const s = String(u && u.url ? u.url : u); NET.asked.push(s);
  let m = s.match(/^https:\/\/aviationweather\.gov\/api\/data\/airport\?ids=([A-Z0-9]+)/);
  if (m) { const p = NET.pos[m[1]]; return jsonResp(p ? [{ lat: p[0], lon: p[1], name: m[1] + ' Intl' }] : []); }
  if (/overpass|maps\.mail\.ru/.test(s)) {
    const q = decodeURIComponent(String(init && init.body || '').replace(/^data=/, ''));
    m = q.match(/\["icao"="([A-Z0-9]+)"\]/); if (m) return jsonResp({ elements: [] });     // airportPos's fallback: not on OSM either
    if (/"aeroway"="aerodrome"\];relation/.test(q)) return jsonResp({ elements: [] });      // no outline: the tight box
    const bb = q.match(/\[bbox:([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\]/).slice(1).map(Number), lat = (bb[0] + bb[2]) / 2, lon = (bb[1] + bb[3]) / 2;
    const icao = Object.keys(NET.pos).find((k) => Math.abs(NET.pos[k][0] - lat) < 0.01 && Math.abs(NET.pos[k][1] - lon) < 0.01) || '?';
    NET.builds.push(icao);
    if (NET.busy.has(icao)) return new Response('busy', { status: 504 });
    if (!NET.osm.has(icao)) return jsonResp({ elements: [] });
    return jsonResp({ elements: [{ type: 'way', tags: { aeroway: 'runway', ref: '09/27' }, bounds: { minlat: lat, maxlat: lat, minlon: lon - 0.01, maxlon: lon + 0.01 }, geometry: [{ lat, lon: lon - 0.01 }, { lat, lon: lon + 0.01 }] }] });
  }
  if (s === 'https://vamsys.io/oauth/token') return jsonResp({ access_token: 't', expires_in: 3600 });
  if (s.startsWith('https://vamsys.io/api/v3/operations/airports')) return jsonResp({ data: NET.vamsys.map((icao, i) => ({ id: i + 1, icao, name: icao })), meta: {} });
  return new Response('not here (test)', { status: 404 });
};
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

const mod = await import('../src/index.js'), Worker = mod.default, { ICAO_RE, bucket } = mod;
const { PAW_APTS } = await import('../src/live.js');
const MAJOR = ['CYYZ','VHHH','RJTT','RCTP','ZBAA','ZSPD','WSSS','EGLL','LSZH','ENGM','KATL','KDFW','KDEN','KORD','KLAX','KJFK','KLAS','KMCO','KMIA','KCLT','KSEA','KPHX','KEWR','KSFO','KIAH','KBOS','KFLL','KMSP','KLGA','KDTW','KPHL','KSLC','KBWI','KIAD','KDCA','KSAN','KTPA','KBNA','KAUS','PHNL','PANC','KPDX','KMSY','KRDU','KSJC','KOAK','KSAT','KMCI','KSMF','KSTL'];
let ipN = 0;
async function ask(env, icao, { ip = 'ip' + ++ipN, warm = false } = {}) {
  const url = 'https://efb-api.example/api/efb/airport-layout?icao=' + encodeURIComponent(icao) + (warm ? '&warm=1' : '');
  const ps = [], r = await Worker.fetch(new Request(url, { headers: { 'CF-Connecting-IP': ip } }), env, { waitUntil: (p) => ps.push(p) });
  await Promise.allSettled(ps);
  return { status: r.status, body: await r.json() };
}
/* a new airport the network knows, at its own spot */
let spot = 0;
const place = (icao, osm = true) => { spot++; NET.pos[icao] = [10 + spot * 0.5, 20 + spot * 0.5]; if (osm) NET.osm.add(icao); return icao; };

await test('ICAO codes: four characters, a letter first, never I, J, Q or X first', () => {
  for (const c of ['KSFO', 'RCTP', 'EGLL', 'K0B5', 'ZBAA', 'YSSY', 'WSSS']) assert.ok(ICAO_RE.test(c), c);
  for (const c of ['IABC', 'JJJJ', 'QAAA', 'XABC', '1ABC', 'KSF', 'KSFOX', 'ksfo', 'KS-O', '']) assert.ok(!ICAO_RE.test(c), c);
});

await test('airport-layout: a code that is not an ICAO code is 400, and nothing is fetched', async () => {
  NET.asked.length = 0;
  for (const c of ['XABC', 'K$FO', '1234', 'TOOLONG']) assert.equal((await ask({ STORE: mkKv() }, c)).status, 400, c);
  assert.equal(NET.asked.length, 0);
});

await test('token bucket: n at once, then one back every period', () => {
  const take = bucket(3, 60_000), t = NOW;
  assert.deepEqual([take('a', t), take('a', t), take('a', t), take('a', t)], [true, true, true, false]);
  assert.equal(take('b', t), true, 'each key its own');
  assert.equal(take('a', t + 59_000), false); assert.equal(take('a', t + 61_000), true); assert.equal(take('a', t + 61_000), false);
  assert.equal(take('a', t + 10 * 3600_000), true, 'never more than n saved up');
  const small = bucket(1, 1000, 2); small('x', t); small('y', t); assert.equal(small('z', t), true, 'the table is emptied when full');
});

/* n new airports, codes pre + two letters (all valid ICAO codes), each where the network knows it */
let series = 0;
const fresh = (n, osm = true) => { const pre = 'SABCDEFGH'[Math.floor(series / 26) % 9] + 'ABCDEFGHIJKLMNOPRSTUVWYZ'[series % 24]; series++; return Array.from({ length: n }, (_, i) => place(pre + 'ABCDEFGHIJKLMNOPRSTUVWYZ'[Math.floor(i / 24) % 24] + 'ABCDEFGHIJKLMNOPRSTUVWYZ'[i % 24], osm)); };
/* a quiet isolate again: every bucket full (the long one takes 2.5 hours to fill) */
const rest = () => { NOW += 3 * 3600_000; };

await test('on demand: any real airport is built and kept; a client builds 30 at once, then one every 3 s; a kept map needs no token; another client is not held up', async () => {
  rest();
  const kv = mkKv(), env = { STORE: kv }, codes = fresh(32);
  NET.builds.length = 0;
  for (const c of codes.slice(0, 30)) { const r = await ask(env, c, { ip: 'walker' }); assert.equal(r.status, 200, c); assert.equal(r.body.runways.length, 1); assert.ok(kv.m.has('layout:v11:' + c)); }
  const r31 = await ask(env, codes[30], { ip: 'walker' });
  assert.equal(r31.status, 429); assert.match(r31.body.error, /try again in a minute/);
  assert.equal(kv.m.has('layout:v11:' + codes[30]), false, 'nothing built or written for it');
  assert.deepEqual(NET.builds, codes.slice(0, 30), 'thirty Overpass builds');
  for (let i = 0; i < 50; i++) assert.equal((await ask(env, codes[i % 30], { ip: 'walker' })).status, 200, 'maps already kept need no token');
  assert.equal((await ask(env, codes[30], { ip: 'someone-else' })).status, 200);
  NOW += 3_100;
  assert.equal((await ask(env, codes[31], { ip: 'walker' })).status, 200, '3 s later the walker may build one more');
});

await test("the EFB's warm-up (warm=1, one airport every 4 s): every airport built, none refused, for 60 airports and more", async () => {
  rest();
  const kv = mkKv(), env = { STORE: kv }, codes = fresh(80), st = [];
  for (const c of codes) { st.push((await ask(env, c, { ip: 'efb', warm: true })).status); NOW += 4_000; }
  assert.deepEqual([...new Set(st)], [202]);
  assert.ok(codes.every((c) => kv.m.has('layout:v11:' + c)), 'all built');
});

await test('warm=1 refused by the limit is 429 (the EFB then asks again in an hour, not in three weeks), and nothing is built', async () => {
  rest();
  const kv = mkKv(), env = { STORE: kv }, codes = fresh(31);
  for (const c of codes.slice(0, 30)) assert.equal((await ask(env, c, { ip: 'fast', warm: true })).status, 202);
  NET.builds.length = 0;
  const r = await ask(env, codes[30], { ip: 'fast', warm: true });
  assert.equal(r.status, 429); assert.deepEqual(NET.builds, []); assert.equal(kv.m.has('layout:v11:' + codes[30]), false);
  /* a map already kept, or a code with none, is answered whatever the limit: ready (200, P2 Dec 2026) */
  const k = await ask(env, codes[0], { ip: 'fast', warm: true });
  assert.equal(k.status, 200); assert.equal(k.body.ready, true);
});

await test('someone walking thousands of codes: 30, then one every 3 s, and after 300 one every 30 s', async () => {
  rest();
  const kv = mkKv(), env = { STORE: kv }, codes = [...fresh(500), ...fresh(500)];
  let ok = 0, i = 0;
  for (; i < 30; i++) if ((await ask(env, codes[i], { ip: 'walk' })).status === 200) ok++;
  assert.equal(ok, 30);
  /* one request a second for 15 minutes: one in three gets through while the long bucket lasts */
  const t0 = ok; for (let s = 0; s < 900; s++, i++) { NOW += 1_000; if ((await ask(env, codes[i], { ip: 'walk' })).status === 200) ok++; }
  assert.ok(ok - t0 >= 280 && ok - t0 <= 301, 'about one in three: ' + (ok - t0));
  assert.ok(ok <= 300 + 31, 'no more than the long bucket allows, with what it got back in the 15 minutes: ' + ok);
  /* once it is spent: one every 30 s */
  const before = ok; for (let s = 0; s < 60; s++, i++) { NOW += 1_000; if ((await ask(env, codes[i], { ip: 'walk' })).status === 200) ok++; }
  assert.ok(ok - before <= 3, 'a minute at one a second, once spent: ' + (ok - before));
});

await test('an isolate: 60 new maps at once whoever asks, then one every 2 s; a refused client keeps its own tokens', async () => {
  rest();
  const env = { STORE: mkKv() }, codes = fresh(62), st = [];
  for (const c of codes.slice(0, 61)) st.push((await ask(env, c)).status);   // a new client each time
  assert.deepEqual(st, [...Array(60).fill(200), 429]);
  const { layoutTake } = mod;
  assert.equal(layoutTake('patient'), false, 'the isolate has none');
  NOW += 2_100;
  assert.equal(layoutTake('patient'), true);
  /* the refusals above took nothing from this client: it still has 29 of its 30 */
  for (let n = 0; n < 29; n++) { NOW += 2_100; assert.equal(layoutTake('patient'), true, 'token ' + n); }
});

await test('a code with no airport: answered as not found, remembered in KV for 3 days, asked again for nothing', async () => {
  NOW += 3600_000;
  const kv = mkKv(), env = { STORE: kv };
  NET.asked.length = 0;
  const r = await ask(env, 'KZZZ');
  assert.equal(r.status, 200); assert.equal(r.body.notFound, true);
  assert.ok(kv.m.has('layout:nf:v1:KZZZ')); assert.equal(kv.exp.get('layout:nf:v1:KZZZ') - Math.floor(NOW / 1000), 3 * 86400);
  assert.equal(kv.m.has('layout:v11:KZZZ'), false, 'no map kept for it');
  const n = NET.asked.length;
  for (let i = 0; i < 5; i++) assert.equal((await ask(env, 'KZZZ', { ip: 'walker2' })).body.notFound, true);
  assert.equal(NET.asked.length, n, 'nothing fetched again');
  /* known not to exist from another isolate's answer (KV), with where the airport is: no fetch, no token used */
  const kv2 = mkKv({ 'layout:nf:v1:KYYY': { icao: 'KYYY', name: 'Grass strip', lat: 1.5, lon: 2.5 } });
  const r2 = await ask({ STORE: kv2 }, 'KYYY');
  assert.equal(r2.body.notFound, true); assert.equal(r2.body.airport.lat, 1.5, 'the EFB can still fly the map there');
  assert.equal(NET.asked.length, n);
  /* a real airport OpenStreetMap has nothing drawn for: the same, with its position */
  place('KNOO', false);
  const r3 = await ask({ STORE: kv2 }, 'KNOO');
  assert.equal(r3.body.notFound, true); assert.equal(kv2.json('layout:nf:v1:KNOO').icao, 'KNOO'); assert.ok(kv2.json('layout:nf:v1:KNOO').lat > 0);
});

await test('warm=1 is answered at once (202) once the build has started, and the map is built in the background', async () => {
  rest();
  const kv = mkKv(), c = place('RKSI');
  const r = await ask({ STORE: kv }, c, { warm: true });
  assert.equal(r.status, 202); assert.ok(kv.m.has('layout:v11:' + c));
  assert.equal((await ask({ STORE: mkKv() }, 'XABC', { warm: true })).status, 400, 'not an ICAO code: 400, as without warm');
});

/* ---- the hourly cron ---- */
const hourly = async (env) => { const ps = []; await Worker.scheduled({ cron: '7 * * * *', scheduledTime: NOW }, env, { waitUntil: (p) => ps.push(p) }); await Promise.allSettled(ps); };
await test('hourly: every Polaris airport (the major list, PAW_APTS, the vAMSYS airports), six a run, missing first then oldest; fresh ones and codes that are not ICAO left alone', async () => {
  NOW += 3600_000;
  const kv = mkKv();
  for (const c of new Set([...MAJOR, ...Object.keys(PAW_APTS)])) kv.built(c, 3);
  kv.built('KSFO', 40); kv.built('KLAX', 30); place('KSFO'); place('KLAX');   // over 25 days: due again, the older first
  const va = ['RJAA', 'RKPC', 'VTBS', 'XXXX', 'K1', 'RPLL', 'VVNB', 'WMKK', 'KSFO'].map((c) => (/^[A-Z][A-Z0-9]{3}$/.test(c) && c !== 'XXXX' && c !== 'KSFO' ? place(c) : c));
  NET.vamsys = va;
  const env = { STORE: kv, VAMSYS_CLIENT_ID: 'id', VAMSYS_CLIENT_SECRET: 'secret' };
  NET.builds.length = 0;
  await hourly(env);
  assert.deepEqual(NET.builds, ['RJAA', 'RKPC', 'VTBS', 'RPLL', 'VVNB', 'WMKK'], 'the six missing vAMSYS airports, in order');
  for (const c of NET.builds) assert.ok(kv.m.has('layout:v11:' + c));
  assert.equal(kv.exp.get('layout:v11:RJAA') - Math.floor(NOW / 1000), 120 * 86400);
  NOW += 3600_000; NET.builds.length = 0;
  await hourly(env);
  assert.deepEqual(NET.builds.slice(0, 2), ['KSFO', 'KLAX'], 'then the oldest: 40 days, then 30');
  assert.equal(NET.builds.length, 2, 'nothing else is due');
  NOW += 3600_000; NET.builds.length = 0;
  await hourly(env);
  assert.deepEqual(NET.builds, [], 'all fresh: nothing built, no Overpass request');
});

await test('hourly: a failed build waits six hours; an airport with no map is not built again for three days; a map kept before is never swapped for "not found"', async () => {
  NOW += 3600_000;
  const kv = mkKv();
  for (const c of new Set([...MAJOR, ...Object.keys(PAW_APTS)])) kv.built(c, 1);
  const bad = place('VOMM'), none = place('VOBL', false), had = 'KSFO';
  kv.built(had, 30); NET.osm.delete(had);    // OpenStreetMap has nothing for KSFO this hour
  NET.busy.add(bad); NET.vamsys = [bad, none];
  const env = { STORE: kv, VAMSYS_CLIENT_ID: 'id', VAMSYS_CLIENT_SECRET: 'secret' };
  NET.builds.length = 0;
  await hourly(env);
  const uniq = () => [...new Set(NET.builds)].sort();
  assert.deepEqual(uniq(), [had, bad, none].sort());
  assert.ok(kv.m.has('layout:try:v1:' + bad)); assert.equal(kv.exp.get('layout:try:v1:' + bad) - Math.floor(NOW / 1000), 6 * 3600);
  assert.ok(kv.m.has('layout:nf:v1:' + none));
  assert.equal(kv.m.has('layout:nf:v1:' + had), false, 'KSFO is not marked as having no map');
  assert.ok(kv.m.has('layout:try:v1:' + had), 'it is asked again later'); assert.ok(kv.m.has('layout:v11:' + had), 'the old map is kept');
  NET.busy.delete(bad); NET.osm.add(had); NOW += 3600_000; NET.builds.length = 0;
  for (const k of [...kv.m.keys()]) if (k.startsWith('layout:try:') && kv.exp.get(k) * 1000 < NOW) kv.m.delete(k);
  await hourly(env);
  assert.deepEqual(NET.builds, [], 'within the six hours and the three days: nothing');
  NOW += 6 * 3600_000; for (const k of [...kv.m.keys()]) if (kv.exp.has(k) && kv.exp.get(k) * 1000 < NOW) kv.m.delete(k);
  NET.builds.length = 0;
  await hourly(env);
  assert.deepEqual(uniq(), [had, bad].sort(), 'six hours on, the two that failed are tried again; the one with no map is not');
});

await test('Nav Data card: every warm-up airport counted, those with no map in OpenStreetMap left out', async () => {
  const { navCheck } = await import('../src/navdata.js');
  const kv = mkKv(), all = [...new Set([...MAJOR, ...Object.keys(PAW_APTS)])];
  for (const c of all.slice(2)) kv.built(c, 2);
  await kv.put('layout:nf:v1:VOBL', '{}', { expirationTtl: 3 * 86400 });
  const env = { STORE: kv, VAMSYS_CLIENT_ID: 'id', VAMSYS_CLIENT_SECRET: 'secret' };
  NET.vamsys = ['VOBL', 'VOMM'];
  const st = await mod.layoutStatus(env);
  assert.equal(st.airports.length, all.length + 1, 'VOMM counted, VOBL (no map) not');
  assert.deepEqual(st.airports.filter((a) => !a.layoutAt).map((a) => a.icao), [...all.slice(0, 2), 'VOMM']);
  assert.ok(Math.abs(st.airports.find((a) => a.icao === all[2]).layoutAt - (NOW - 2 * 86400e3)) < 1000, 'the build time, from the key\'s expiry (to the second)');
  /* the card reads it (and not the major list) */
  const chk = await navCheck(env, { layouts: () => mod.layoutStatus(env), major: async () => { throw new Error('not the major list'); } }, 'layouts');
  assert.deepEqual({ n: chk.r.layouts.n, of: chk.r.layouts.of, missing: chk.r.layouts.missing }, { n: all.length - 2, of: all.length + 1, missing: [...all.slice(0, 2), 'VOMM'] });
});

Date.now = realNow;
console.log(process.exitCode ? 'FAILED' : passed + ' passed, all passed');

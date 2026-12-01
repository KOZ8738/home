/* The Map's Aeronautical layer: navaids and runway ends from OurAirports (src/aero.js, /api/efb/aero), and the EFB's
   own geometry for it (efb/app-*.js: extended centrelines, runway ends, the plan's airways). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/aero.test.mjs
   Stood in for: OurAirports (fetch), KV, the edge cache and the clock. The EFB's functions are read out of the app
   script named in efb/index.html and run in a vm. */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const T0 = Date.parse('2026-12-01T12:00:00Z');
let NOW = T0;
const realNow = Date.now; Date.now = () => NOW;

/* the edge cache */
const edge = new Map();
globalThis.caches = { default: {
  async match(r) { const e = edge.get(typeof r === 'string' ? r : r.url); return e ? new Response(e.body, { headers: e.headers }) : undefined; },
  async put(r, res) { edge.set(typeof r === 'string' ? r : r.url, { body: await res.arrayBuffer(), headers: Object.fromEntries(res.headers) }); },
} };

const { navRows, rwyRows, rwyCell, cellParse, csvSplit, aeroRoute, _aeroReset } = await import('../src/aero.js');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
function mkKv() {
  const m = new Map();
  const kv = { m, gets: [], puts: [],
    async get(k) { kv.gets.push(k); return m.has(k) ? m.get(k) : null; },
    async put(k, v) { kv.puts.push(k); m.set(k, v); },
    async delete(k) { m.delete(k); } };
  return kv;
}
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

/* ---- the two CSV files ---- */
const NAV_HEAD = '"id","filename","ident","name","type","frequency_khz","latitude_deg","longitude_deg","elevation_ft","iso_country","dme_frequency_khz","dme_channel","dme_latitude_deg","dme_longitude_deg","dme_elevation_ft","slaved_variation_deg","magnetic_variation_deg","usageType","power","associated_airport"';
const nav = (id, name, type, khz, la, lo, use, pw, dme = '', ch = '') => `1,"x","${id}","${name}","${type}",${khz},${la},${lo},0,"CN",${dme},"${ch}",,,,,0,"${use}","${pw}",""`;
const NAV_ROWS = [
  nav('NNX', 'Nanxiong', 'VOR-DME', 112700, 25.095, 114.27333, 'BOTH', 'HIGH'),
  nav('AP', 'Anpu', 'NDB', 373, 21.25, 110.1, 'BOTH', 'MEDIUM'),
  nav('LOW', 'Low ""power""', 'VOR', 115100, 30, 110, 'BOTH', 'LOW'),
  nav('TAC', 'Tacan', 'TACAN', '', 31, 111, 'HI', 'HIGH', '', '085X'),
  nav('DD', 'Dme only', 'DME', 110300, 32, 112, 'TERMINAL', 'LOW'),
  nav('bad id!', 'x', 'VOR', 113000, 1, 1, 'HI', 'HIGH'),
  nav('NOP', 'no position', 'VOR', 113000, '', '', 'HI', 'HIGH'),
  nav('MKR', 'marker', 'MARKER', 75000, 1, 1, 'LO', 'LOW'),
];
const RWY_HEAD = '"id","airport_ref","airport_ident","length_ft","width_ft","surface","lighted","closed","le_ident","le_latitude_deg","le_longitude_deg","le_elevation_ft","le_heading_degT","le_displaced_threshold_ft","he_ident","he_latitude_deg","he_longitude_deg","he_elevation_ft","he_heading_degT","he_displaced_threshold_ft"';
const rwy = (apt, len, sfc, closed, le, la1, lo1, he, la2, lo2) => `1,1,"${apt}",${len},150,"${sfc}",1,${closed},"${le}",${la1},${lo1},0,0,,"${he}",${la2},${lo2},0,0,`;
const RWY_ROWS = [
  rwy('RCKH', 10335, 'CON', 0, '09', 22.577600479125977, 120.33499908447266, '27', 22.57659912109375, 120.36499786376953),
  rwy('ZGHA', 12467, 'CON', 0, '18L', 28.2091007232666, 113.222412109375, '36R', 28.174861907958984, 113.2245101928711),
  rwy('SHRT', 2500, 'ASP', 0, '09', 22, 120, '27', 22, 120.01),
  rwy('SHUT', 9000, 'ASP', 1, '09', 22, 120, '27', 22, 120.03),
  rwy('WATR', 9000, 'WATER', 0, '09', 22, 120, '27', 22, 120.03),
  rwy('NOPS', 9000, 'ASP', 0, '09', '', '', '27', 22, 120.03),
  rwy('SAME', 9000, 'ASP', 0, '09', 22, 120, '27', 22, 120.0001),
];
/* enough rows for a whole-world build (it refuses fewer than 1000 of each) */
const pad = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const NAV_CSV = [NAV_HEAD, ...NAV_ROWS, ...pad(1200, (i) => nav('Z' + i, 'Pad', 'NDB', 300, -60 + (i % 100) / 10, -170 + (i % 300), 'LO', 'LOW'))].join('\n');
const RWY_CSV = [RWY_HEAD, ...RWY_ROWS, ...pad(1200, (i) => rwy('P' + i, 5000, 'ASP', 0, '09', -50 + (i % 50) / 10, -100 + (i % 60) / 10, '27', -50 + (i % 50) / 10, -99.98 + (i % 60) / 10))].join('\r\n');

await test('csvSplit: quotes, doubled quotes and commas inside them', () => {
  assert.deepEqual(csvSplit('1,"a, b","say ""hi""",,x\r'), ['1', 'a, b', 'say "hi"', '', 'x']);
});

await test('navRows: kinds, frequencies, the high navaids, bad rows left out', () => {
  const r = navRows([NAV_HEAD, ...NAV_ROWS].join('\n')), by = Object.fromEntries(r.map((x) => [x[0], x]));
  assert.deepEqual(by.NNX, ['NNX', 'Nanxiong', 'V', '112.70', 25.095, 114.2733, 1]);
  assert.deepEqual(by.AP, ['AP', 'Anpu', 'N', '373', 21.25, 110.1, 0]);
  assert.equal(by.LOW[6], 0, 'BOTH but low power: not a high navaid');
  assert.equal(by.LOW[1], 'Low "power"');
  assert.deepEqual(by.TAC.slice(2, 4), ['T', 'CH85X']);
  assert.equal(by.TAC[6], 1);
  assert.deepEqual(by.DD.slice(2, 4), ['D', '110.30']);
  assert.equal(by.DD[6], 0, 'a DME is never a high navaid');
  assert.ok(!by.NOP && !by.MKR && !r.some((x) => /bad/i.test(x[0])), 'no position, a marker, a bad ident: left out');
  assert.equal(r.length, 5);
});

await test('rwyRows: open runways of 3000 ft and more with both ends, not water', () => {
  const r = rwyRows([RWY_HEAD, ...RWY_ROWS].join('\n'));
  assert.deepEqual(r.map((x) => x[0]), ['RCKH', 'ZGHA']);
  assert.deepEqual(r[0], ['RCKH', '09', 22.5776, 120.335, '27', 22.5766, 120.365, 10335]);
  assert.deepEqual(rwyCell(r, 16, 120).map((x) => x[0]), ['RCKH']);
  assert.deepEqual(rwyCell(r, 24, 112).map((x) => x[0]), ['ZGHA']);
  assert.deepEqual(rwyCell(r, 24, 120), []);
});

await test('cellParse: only the 8-degree grid', () => {
  assert.deepEqual(cellParse('16,120'), [16, 120]);
  assert.deepEqual(cellParse('-8,-128'), [-8, -128]);
  for (const v of ['5,112', '16,121', '88,0', '0,180', 'x', '', null, '16,120,1']) assert.equal(cellParse(v), null, String(v));
});

/* ---- the route ---- */
let fetches = [];
const okFetch = async (u) => { fetches.push(String(u)); if (/navaids\.csv$/.test(u)) return new Response(NAV_CSV); if (/runways\.csv$/.test(u)) return new Response(RWY_CSV); return new Response('no', { status: 404 }); };
const fetchT = (u, ms, init) => globalThis.fetch(u, init);
const D = { fetchT, HttpError };
const H = { 'Access-Control-Allow-Origin': 'https://efb.example' };
const req = (q) => new URL('https://api.example/api/efb/aero?' + q);
const waits = [];
const ctx = { waitUntil(p) { waits.push(p); } };

await test('set=nav: built from OurAirports once, then from the edge, or from KV in a cold place', async () => {
  globalThis.fetch = okFetch; fetches = []; _aeroReset(); edge.clear();
  const env = { STORE: mkKv() };
  const r = await aeroRoute(req('set=nav'), env, ctx, H, D);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://efb.example');
  assert.match(r.headers.get('Cache-Control'), /max-age=86400/);
  const j = await r.json();
  assert.equal(j.v, '2026-12-01');
  assert.equal(j.nav.length, 5 + 1200);
  assert.deepEqual(fetches.map((u) => u.split('/').pop()).sort(), ['navaids.csv', 'runways.csv']);
  assert.ok(env.STORE.m.has('aero:v1:nav') && env.STORE.m.has('aero:v1:rwy') && env.STORE.m.has('aero:v1:t'));
  await Promise.all(waits.splice(0));
  /* the edge answers: KV is not read */
  fetches = []; _aeroReset(); env.STORE.gets.length = 0;
  const j2 = await (await aeroRoute(req('set=nav'), env, ctx, H, D)).json();
  assert.equal(j2.nav.length, j.nav.length);
  assert.deepEqual(env.STORE.gets, []);
  /* an edge that hasn't it: read from KV, nothing fetched */
  edge.clear(); _aeroReset();
  const j3 = await (await aeroRoute(req('set=nav'), env, ctx, H, D)).json();
  assert.equal(j3.nav.length, j.nav.length);
  assert.equal(fetches.length, 0, 'read from KV, nothing fetched');
  await Promise.all(waits.splice(0));
});

await test('cell=: the runways of one cell, kept at the edge (a cold isolate reads no KV); a bad cell is refused', async () => {
  globalThis.fetch = okFetch; fetches = []; _aeroReset(); edge.clear();
  const env = { STORE: mkKv() };
  const j = await (await aeroRoute(req('cell=16,120'), env, ctx, H, D)).json();
  assert.deepEqual(j.cell, [16, 120]);
  assert.deepEqual(j.rwy.map((x) => x[0]), ['RCKH']);
  await Promise.all(waits.splice(0));
  assert.ok([...edge.keys()].some((k) => /aero-cache\.local\/v2\/16\/120$/.test(k)), 'kept at the edge');
  /* the same cell again from a cold isolate: the edge answers, KV is not read at all */
  _aeroReset(); env.STORE.gets.length = 0;
  const j2 = await (await aeroRoute(req('cell=16,120'), env, ctx, H, D)).json();
  assert.deepEqual(j2, j);
  assert.deepEqual(env.STORE.gets, []);
  await assert.rejects(aeroRoute(req('cell=5,112'), env, ctx, H, D), (e) => e.status === 400);
  await assert.rejects(aeroRoute(req(''), env, ctx, H, D), (e) => e.status === 400);
  await assert.rejects(aeroRoute(req('cell=24,-184'), env, ctx, H, D), (e) => e.status === 400);
});

await test('the cell at 176 runs on across the date line (180 is not on the 8-degree grid)', () => {
  const R = [['PADK', '05', 51.87, -176.65, '23', 51.89, -176.63, 7790], ['NFFN', '02', 17.74, 177.44, '20', 17.77, 177.45, 10500], ['PAKN', '12', 58.68, -156.65, '30', 58.67, -156.6, 8901]];
  assert.deepEqual(rwyCell(R, 48, 176).map((x) => x[0]), ['PADK']);
  assert.deepEqual(rwyCell(R, 16, 176).map((x) => x[0]), ['NFFN']);
  assert.deepEqual(rwyCell(R, 48, -176), []);
  assert.deepEqual(rwyCell(R, 56, -160).map((x) => x[0]), ['PAKN']);
  /* every longitude falls in exactly one cell of the grid */
  for (let lo = -180; lo < 180; lo += 0.37) { const n = Array.from({ length: 45 }, (_, i) => -176 + i * 8).filter((c) => rwyCell([['X', '', 1, lo, '', 1, lo, 1]], 0, c).length).length; assert.equal(n, 1, String(lo)); }
});

await test('OurAirports down: 502, nothing kept; the store down: 503, no rebuild; a refused write still answers', async () => {
  _aeroReset(); edge.clear(); fetches = [];
  globalThis.fetch = async (u) => { fetches.push(String(u)); return new Response('busy', { status: 503 }); };
  const env = { STORE: mkKv() };
  await assert.rejects(aeroRoute(req('set=nav'), env, ctx, H, D), (e) => e.status === 502 && /OurAirports (navaids|runways)\.csv 503/.test(e.message));
  assert.equal(env.STORE.m.size, 0);
  /* a short file (a broken download) is not kept either */
  globalThis.fetch = async (u) => new Response(/navaids/.test(u) ? NAV_HEAD + '\n' + NAV_ROWS.join('\n') : RWY_CSV);
  await assert.rejects(aeroRoute(req('set=nav'), env, ctx, H, D), (e) => e.status === 502 && /incomplete/.test(e.message));
  assert.equal(env.STORE.m.size, 0);
  /* KV can't be read: 503, nothing fetched, nothing written */
  fetches = []; globalThis.fetch = okFetch;
  const down = { ...mkKv(), async get() { throw new Error('KV down'); }, async put() { throw new Error('should not write'); } };
  await assert.rejects(aeroRoute(req('cell=16,120'), { STORE: down }, ctx, H, D), (e) => e.status === 503);
  await assert.rejects(aeroRoute(req('set=nav'), { STORE: down }, ctx, H, D), (e) => e.status === 503);
  assert.equal(fetches.length, 0);
  /* KV refuses the write (the day's writes used up): the built data still goes out */
  const full = mkKv(); full.put = async () => { throw new Error('KV put() limit exceeded'); };
  const r = await aeroRoute(req('cell=24,112'), { STORE: full }, ctx, H, D);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).rwy.map((x) => x[0]), ['ZGHA']);
  await Promise.all(waits.splice(0));
});

await test('several cells at once on a cold isolate: each request builds for itself (no promise shared between requests)', async () => {
  _aeroReset(); edge.clear(); fetches = [];
  const env = { STORE: mkKv() };
  globalThis.fetch = async (u) => { await new Promise((r) => setTimeout(r, 5)); return okFetch(u); };
  const rs = await Promise.all(['16,120', '24,112', '24,120'].map((c) => aeroRoute(req('cell=' + c), env, ctx, H, D)));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(fetches.length, 6);
  /* once built, this isolate keeps the runways: the next cell reads nothing */
  fetches = []; env.STORE.gets.length = 0;
  assert.equal((await aeroRoute(req('cell=32,-128'), env, ctx, H, D)).status, 200);
  assert.equal(fetches.length, 0); assert.deepEqual(env.STORE.gets, []);
  const src = readFileSync(new URL('../src/aero.js', import.meta.url), 'utf8');
  assert.ok(!/MEM\.\w+\s*=\s*[^;]*aeroBuild\(/.test(src) && !/building/.test(src), 'no build promise kept in the isolate');
  await Promise.all(waits.splice(0));
});

await test('older than 14 days: served from KV, built again in the background, once an hour per isolate', async () => {
  _aeroReset(); globalThis.fetch = okFetch; edge.clear();
  const env = { STORE: mkKv() };
  await aeroRoute(req('set=nav'), env, ctx, H, D);
  await Promise.all(waits.splice(0));
  NOW = T0 + 15 * 86400_000; fetches = []; edge.clear();
  const r = await aeroRoute(req('set=nav'), env, ctx, H, D);
  assert.equal(r.status, 200);
  const bg = waits.splice(0);
  assert.equal(bg.length, 2, 'the edge write and a rebuild in the background');
  /* another request meanwhile does not start a second one */
  edge.clear(); await aeroRoute(req('set=nav'), env, ctx, H, D);
  await Promise.all(waits.splice(0)); await Promise.all(bg);
  assert.equal(fetches.length, 2);
  assert.equal(+env.STORE.m.get('aero:v1:t'), NOW);
  NOW = T0;
});

await test('index.js: GET /api/efb/aero goes to the route, public, with CORS', async () => {
  _aeroReset(); globalThis.fetch = okFetch; edge.clear();
  const { default: worker } = await import('../src/index.js');
  const env = { STORE: mkKv(), ALLOWED_ORIGINS: '*' };
  const r = await worker.fetch(new Request('https://api.example/api/efb/aero?cell=24,112', { headers: { Origin: 'https://efb.example' } }), env, ctx);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).rwy.map((x) => x[0]), ['ZGHA']);
  assert.ok(r.headers.get('Access-Control-Allow-Origin'));
  const bad = await worker.fetch(new Request('https://api.example/api/efb/aero?cell=1,2'), env, ctx);
  assert.equal(bad.status, 400);
  await Promise.all(waits.splice(0));
});

/* ---- the EFB's side ---- */
const efb = new URL('../../../efb/', import.meta.url);
const app = readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
const SRC = readFileSync(new URL(app, efb), 'utf8').replace(/\r\n/g, '\n');
function grab(start) {
  const i = SRC.indexOf('\n' + start) + 1; assert.ok(i > 0, 'not in ' + app + ': ' + start);
  let k = SRC.indexOf('\n', i);
  while (k >= 0 && k + 1 < SRC.length && /[ \t}\])]/.test(SRC[k + 1])) k = SRC.indexOf('\n', k + 1);
  return SRC.slice(i, k < 0 ? SRC.length : k) + ';';
}
const box = {};
vm.createContext(box);
vm.runInContext(['const S=', 'const N=', 'const AERO_RW=', 'const aeroWrap=', 'const aeroRwKey=', 'function aeroDest(', 'function aeroBrg(', 'function aeroCl(', 'function aeroRwEnds(', 'const aeroRwOpp=', 'const aeroRwN=', 'function aeroRteLegs('].map(grab).join('\n')
  + '\nthis.f={aeroDest,aeroBrg,aeroCl,aeroRwEnds,aeroRwN,aeroRwOpp,aeroRwKey,aeroRteLegs};', box);
const F0 = box.f, plain = (v) => JSON.parse(JSON.stringify(v));
/* (values made in the vm are another realm's arrays: compared as plain data) */
const F = Object.fromEntries(Object.entries(F0).map(([k, fn]) => [k, (...a) => plain(fn(...a))]));
const nmBetween = (a, b) => { const R = Math.PI / 180, x = (b[0] - a[0]) * R * Math.cos((a[1] + b[1]) / 2 * R), y = (b[1] - a[1]) * R; return Math.hypot(x, y) * 3440.065; };

await test('EFB: an extended centreline is 10 NM with a tick each NM, longer at 5 and 10', () => {
  const g = F.aeroCl(22.5766, 120.365, 91.9, 10);
  assert.equal(g.line.length, 2);
  assert.ok(Math.abs(nmBetween(g.line[0], g.line[1]) - 10) < 0.05);
  assert.ok(g.line[1][0] > g.line[0][0], 'eastward, away from the runway');
  assert.equal(g.ticks.length, 10);
  const len = g.ticks.map((t) => nmBetween(t[0], t[1]));
  assert.ok(Math.abs(len[0] - 0.5) < 0.01 && Math.abs(len[4] - 1) < 0.01 && Math.abs(len[9] - 1) < 0.01, len.join());
  /* each tick across the line, at its NM */
  g.ticks.forEach((t, i) => { const mid = [(t[0][0] + t[1][0]) / 2, (t[0][1] + t[1][1]) / 2]; assert.ok(Math.abs(nmBetween(g.line[0], mid) - (i + 1)) < 0.05); });
});

await test('EFB: the cell of a plan airport is always one the server serves', () => {
  for (const [la, lo] of [[51.88, -176.64], [28.2, -177.38], [22.58, 120.35], [37.62, -122.38], [-89.99, 0], [0, -180], [0, 179.99]]) {
    const k = F.aeroRwKey(la, lo), [cla, clo] = k.split(',').map(Number);
    assert.ok(cla % 8 === 0 && clo % 8 === 0 && cla >= -88 && cla <= 80 && clo >= -176 && clo <= 176, k);
  }
  assert.equal(F.aeroRwKey(51.88, -176.64), '48,176');
});

await test('EFB: runway ends point away from the runway', () => {
  const e = F.aeroRwEnds(['RCKH', '09', 22.5776, 120.335, '27', 22.5766, 120.365, 10335]);
  assert.equal(e[0].id, '09'); assert.ok(Math.abs(e[0].out - 272) < 1, String(e[0].out));
  assert.equal(e[1].id, '27'); assert.ok(Math.abs(e[1].out - 92) < 1, String(e[1].out));
  assert.equal(F.aeroRwOpp('09'), '27'); assert.equal(F.aeroRwOpp('18L'), '36R'); assert.equal(F.aeroRwOpp('36C'), '18C'); assert.equal(F.aeroRwOpp('27'), '09');
  assert.equal(F.aeroRwN('RW9'), '09'); assert.equal(F.aeroRwN('36R'), '36R'); assert.equal(F.aeroRwN('rw18l'), '18L');
});

await test('EFB: the plan\'s airways, one line per run, without SIDs, STARs and directs', () => {
  const fx = (ident, la, lo, via, ss) => ({ ident, pos_lat: String(la), pos_long: String(lo), via_airway: via, is_sid_star: ss || '0' });
  const L = F.aeroRteLegs([
    fx('HA301', 28.08, 113.22, 'UBM7W', '1'), fx('UBMOG', 27.23, 113.7, 'UBM7W'), fx('IDAXI', 26.74, 113.78, 'W615'),
    fx('TOC', 26.58, 113.83, 'R473'), fx('OPUNI', 26.5, 113.86, 'R473'), fx('NNX', 25.09, 114.27, 'R473'),
    fx('NLG', 22.53, 113.56, 'W18'), fx('TOD', 22.53, 118.33, 'DCT'), fx('RCKH', 22.57, 120.35, 'TAMOT', '1')], { pos_lat: '28.19', pos_long: '113.22' });
  assert.deepEqual(L.map((g) => g.i + ':' + g.c.length), ['W615:2', 'R473:4', 'W18:2']);
  assert.deepEqual(L[0].c[0], [113.7, 27.23], 'W615 starts at the fix before it');
  /* across the date line the longitudes run on */
  const P = F.aeroRteLegs([fx('A', 30, 179.5, 'B591'), fx('B', 30, -179.5, 'B591')], { pos_lat: '30', pos_long: '179' });
  assert.deepEqual(P[0].c.map((p) => p[0]), [179, 179.5, 180.5]);
});

Date.now = realNow;
console.log(passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));

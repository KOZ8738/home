/* The Map's China and Japan AIP data and its FIRs, made fast (Dec 2026): plain Node 22, no npm packages.
     node workers/polaris-efb-api/test/cnaip-perf.test.mjs
   src/cnaip.js: an isolate keeps the parsed 8-degree cells (four 4-degree quarters and the 8-degree cell of one place
   read KV once), China and Japan are read at once, the edge (caches.default) keeps each cell and each airspace under
   the AIRAC in force (a new AIRAC, or one uploaded again, is a new key), the EFB is sent private, max-age and an ETag
   (304), and ?cells= answers up to 16 cells in one request. The sign-in comes before anything is read or kept, and a
   storage error is still a 503 kept nowhere. src/index.js: /api/efb/fir is no longer no-store: public, max-age, an
   ETag and a 304, kept at the edge. KV, the edge cache and the clock are stood in for. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let NOW = Date.UTC(2026, 11, 11, 6, 0, 0);
Date.now = () => NOW;
/* past the AIRAC index's 60 s and the 8-degree cells' 10 minutes in the isolate */
const later = (ms = 11 * 60_000) => { NOW += ms; };
const realWarn = console.warn; console.warn = () => {};

let passed = 0;
async function test(name, fn) {
  try { later(); EDGE.clear(); EDGE.n = { match: 0, put: 0 }; globalThis.caches = CACHES; await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- the edge cache, stood in for: kept as long as the response's max-age says (public only) ---- */
const EDGE = new Map(); EDGE.n = { match: 0, put: 0 };
const CACHES = { default: {
  async match(r) { EDGE.n.match++; const e = EDGE.get(typeof r === 'string' ? r : r.url); if (!e || NOW > e.exp) return undefined; return new Response(e.body, { headers: e.headers }); },
  async put(r, res) {
    EDGE.n.put++;
    const cc = res.headers.get('Cache-Control') || '', m = /max-age=(\d+)/.exec(cc);
    if (/private|no-store/.test(cc)) throw new Error('the edge does not keep ' + cc);
    EDGE.set(typeof r === 'string' ? r : r.url, { body: await res.text(), headers: Object.fromEntries(res.headers), exp: NOW + (m ? +m[1] * 1000 : 0), cc });
  },
} };
globalThis.caches = CACHES;

/* ---- KV, stood in for: values kept as text; gets counted; fail: keys whose get throws; slow: ms a cell read takes ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, gets: [], fail: new Set(), slow: 0, open: 0, most: 0,
    async get(k, t) {
      kv.gets.push(k);
      if (kv.slow && /:c:/.test(k)) { kv.open++; kv.most = Math.max(kv.most, kv.open); await new Promise((r) => setTimeout(r, kv.slow)); kv.open--; }
      if (kv.fail.has(k)) throw new Error('KV GET failed (test)');
      const v = m.get(k); if (v == null) return null;
      const type = typeof t === 'string' ? t : t && t.type;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { m.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    count: (k) => kv.gets.filter((x) => x === k).length,
    cellGets: () => kv.gets.filter((x) => /:c:/.test(x)).length,
  };
  return kv;
}

/* ---- the data: an airway as the IFR map keeps it (r[9]: lines of [lon, lat]), a fix [.., .., lon, lat], a navaid
   [.., .., .., .., lon, lat] ---- */
const rt = (n, pts) => [n, 0, 0, 0, 0, 0, 0, 0, 0, [pts]];
const D = 86400_000;
const cell = (tag, la, lo) => ({
  routes: [rt(tag + 'SW', [[lo + 1, la + 1], [lo + 2, la + 2]]), rt(tag + 'NE', [[lo + 5, la + 5], [lo + 6, la + 6]])],
  fixes: [['F', tag + 'FSW', lo + 1, la + 1], ['F', tag + 'FNE', lo + 5, la + 5]],
  navs: [['V', tag + 'VSW', 0, 0, lo + 1.5, la + 1.5]],
});
let AT = 1000;
const cnIdx = (o = {}) => ({ at: 1, cycles: [
  { cycle: '2612', pub: '202612', eff: new Date(NOW - 5 * D).toISOString(), cells: ['32,112', '32,120', '40,112', '40,120'], at: o.at || 1000 },
  { cycle: '2613', pub: '202613', eff: new Date(o.nextEff || NOW + 20 * D).toISOString(), cells: ['32,112'], at: 2000 }] });
const jpIdx = () => ({ at: 1, cycles: [{ cycle: '2612', pub: '202612', eff: new Date(NOW - 5 * D).toISOString(), cells: ['32,120', '40,120'], at: 3000 }] });
/* a world of its own for each test: its own upload times, so nothing an earlier test kept in the isolate is its */
function world(o = {}) {
  AT += 10;
  const cn = cnIdx({ at: AT, ...o }), kv = mkKv({
    'cnaip:v1:idx': cn, 'jpaip:v1:idx': jpIdx(),
    'cnaip:v1:c:2612:32,112': cell('CA', 32, 112), 'cnaip:v1:c:2612:32,120': cell('CB', 32, 120),
    'cnaip:v1:c:2612:40,112': cell('CC', 40, 112), 'cnaip:v1:c:2612:40,120': cell('CD', 40, 120),
    'cnaip:v1:c:2613:32,112': cell('NX', 32, 112),
    'jpaip:v1:c:2612:32,120': cell('JB', 32, 120), 'jpaip:v1:c:2612:40,120': cell('JD', 40, 120),
    'cnaip:v1:asp:2612': { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { n: 'ZG(R)1' }, geometry: null }] },
    'jpaip:v1:asp:2612': { type: 'FeatureCollection', features: [] },
  });
  return { kv, env: { STORE: kv } };
}

const { cnPublic, aipPoints } = await import('../src/cnaip.js');
const ORIGIN = 'https://efb-api.test', CORS = { 'Access-Control-Allow-Origin': 'https://koz8738.com', Vary: 'Origin' };
const ME = { u: 'PAW0006', sid: 's1' };
const ctx = () => { const c = { waits: [], waitUntil(p) { c.waits.push(p); } }; return c; };
async function get(env, path, o = {}) {
  const c = ctx(), r = await cnPublic(new Request(ORIGIN + path, { headers: o.headers || {} }), new URL(ORIGIN + path), env, CORS, o.me === undefined ? ME : o.me, o.noCtx ? undefined : c);
  await Promise.all(c.waits);
  return r;
}
const names = (a) => a.map((x) => x[0] || x[1]);

await test('the isolate keeps a parsed 8-degree cell: four 4-degree quarters and the 8-degree cell read its KV key once (not 5 times)', async () => {
  delete globalThis.caches;                              /* the isolate alone (no edge cache) */
  const { kv, env } = world(), K = 'cnaip:v1:c:2612:32,112';
  const q = {};
  for (const c of ['32,112', '32,116', '36,112', '36,116']) { const r = await get(env, '/api/efb/aip/ifr?lv=L&cell=' + c); assert.equal(r.status, 200); q[c] = await r.json(); }
  const hi = await (await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112')).json();
  assert.equal(kv.count(K), 1, 'one KV read for the five answers: ' + kv.gets.join(' '));
  assert.equal(kv.cellGets(), 1);
  /* each quarter its own rows; the 8-degree cell all of them (the kept cell was not cut down by a quarter) */
  assert.deepEqual(names(q['32,112'].routes), ['CASW']); assert.deepEqual(names(q['32,112'].fixes), ['F']);
  assert.deepEqual(q['32,112'].fixes.map((f) => f[1]), ['CAFSW']); assert.deepEqual(q['32,112'].navs.map((n) => n[1]), ['CAVSW']);
  assert.deepEqual(names(q['36,116'].routes), ['CANE']); assert.deepEqual(q['36,116'].fixes.map((f) => f[1]), ['CAFNE']);
  assert.deepEqual(q['32,116'].routes, []); assert.deepEqual(q['36,112'].fixes, []);
  assert.deepEqual(names(hi.routes), ['CASW', 'CANE']); assert.deepEqual(hi.fixes.map((f) => f[1]), ['CAFSW', 'CAFNE']); assert.equal(hi.navs.length, 1);
  assert.equal(hi.cn, 'ok'); assert.equal(hi.cycle, '2612'); assert.deepEqual(hi.cycles, { cn: '2612' });
  /* the four quarters in one request: their reads share the one on its way */
  later();
  const b = await (await get(env, '/api/efb/aip/ifr?lv=L&cells=32,112;32,116;36,112;36,116')).json();
  assert.equal(kv.count(K), 2, 'one more read after the 10 minutes, for all four at once');
  assert.deepEqual(b.cells['32,112'], q['32,112']); assert.deepEqual(b.cells['36,116'], q['36,116']);
  /* kept for 10 minutes, a bounded number of cells */
  later(5 * 60_000); await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112'); assert.equal(kv.count(K), 2, 'still kept at 5 minutes');
  later(); await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112'); assert.equal(kv.count(K), 3, 'read again after 10 minutes');
  /* aipPoints (the charts' fixes) shares it */
  const before = kv.cellGets(), pts = await aipPoints(env, 33, 113, 120);
  assert.ok(pts.some((p) => p[0] === 'CAFSW'), 'the fix near by'); assert.equal(kv.cellGets(), before, 'aipPoints read nothing again');
});

await test('China and Japan are read at once (Promise.all) for a cell in both, and put together in the regions\' order', async () => {
  delete globalThis.caches;
  const { kv, env } = world(); kv.slow = 25;
  const r = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,120'), j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(kv.most, 2, 'both regions\' cells read at the same time');
  assert.deepEqual(names(j.routes), ['CBSW', 'CBNE', 'JBSW', 'JBNE'], 'China first, then Japan, as before');
  assert.equal(j.cn, 'ok'); assert.equal(j.cycle, '2612'); assert.deepEqual(j.cycles, { cn: '2612', jp: '2612' });
  /* a cell the AIRAC index does not name is not read at all (Japan's index has no 32,128) */
  kv.gets.length = 0; kv.most = 0;
  const j2 = await (await get(env, '/api/efb/aip/ifr?lv=H&cell=32,128')).json();
  assert.equal(kv.cellGets(), 0, 'no KV read for cells neither index names: ' + kv.gets.join(' '));
  assert.equal(j2.cn, 'ok'); assert.deepEqual(j2.routes, []); assert.deepEqual(j2.cycles, { cn: '2612', jp: '2612' });
});

await test('the edge keeps a cell under the AIRAC in force: a second ask reads nothing; a new AIRAC or a new upload of it is a new key', async () => {
  const { kv, env } = world({ nextEff: NOW + 20 * D }), path = '/api/efb/aip/ifr?lv=H&cell=32,112';
  const r1 = await get(env, path), b1 = await r1.text();
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('Cache-Control'), 'private, max-age=86400', 'the EFB may keep it a day (not no-store)');
  assert.match(r1.headers.get('ETag'), /^"aip-v1-aip-cn2612\.[0-9a-z]+-H-32_112"$/);
  assert.equal(r1.headers.get('Access-Control-Allow-Origin'), CORS['Access-Control-Allow-Origin']);
  assert.equal(r1.headers.get('Vary'), 'Origin, Authorization');
  assert.equal(EDGE.n.put, 1); const [ek, ev] = [...EDGE.entries()][0];
  assert.match(ek, /^https:\/\/cache\.polaris\.internal\/aip-ifr\/v1\/aip\/2612\.[0-9a-z]+\/-\/H\/32,112$/);
  assert.equal(ev.cc, 'public, max-age=604800', 'kept 7 days at the edge');
  assert.equal(kv.cellGets(), 1);
  later();                                               /* a new isolate's worth of time: the 8-degree cell is gone from it */
  const r2 = await get(env, path);
  assert.equal(await r2.text(), b1, 'the same answer'); assert.equal(r2.headers.get('ETag'), r1.headers.get('ETag'));
  assert.equal(kv.cellGets(), 1, 'from the edge: KV not read again');
  /* the same AIRAC uploaded again (a fix): a new key straight away (after the index's minute) */
  kv.m.set('cnaip:v1:idx', JSON.stringify(cnIdx({ at: AT + 5, nextEff: NOW + 20 * D })));
  kv.m.set('cnaip:v1:c:2612:32,112', JSON.stringify(cell('RE', 32, 112)));
  later(61_000);
  const r3 = await get(env, path), j3 = await r3.json();
  assert.deepEqual(names(j3.routes), ['RESW', 'RENE'], 'the new upload, not the kept one');
  assert.notEqual(r3.headers.get('ETag'), r1.headers.get('ETag'));
  /* the next AIRAC comes into force: a new key, read from KV, nothing purged */
  NOW += 21 * D;
  const r4 = await get(env, path), j4 = await r4.json();
  assert.equal(j4.cycle, '2613'); assert.deepEqual(names(j4.routes), ['NXSW', 'NXNE']);
  assert.match(r4.headers.get('ETag'), /cn2613\./);
  assert.ok([...EDGE.keys()].some((k) => k.includes('/aip/2613.')), 'kept under the new AIRAC');
  assert.equal(EDGE.n.put, 3);
});

await test('the EFB keeps an answer a day at most, and never past the next AIRAC\'s effective time', async () => {
  const { env } = world({ nextEff: NOW + 3600_000 });
  const r = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112');
  assert.equal(r.headers.get('Cache-Control'), 'private, max-age=3600');
  const a = await get(env, '/api/efb/cn/asp');
  assert.equal(a.headers.get('Cache-Control'), 'private, max-age=3600');
});

await test('the sign-in comes first: signed out, nothing is read from the edge or KV, nothing kept, no data (401 for airspace)', async () => {
  const { kv, env } = world(), path = '/api/efb/aip/ifr?lv=H&cell=32,112';
  assert.equal((await get(env, path)).status, 200);    /* now the edge has the cell */
  assert.equal(EDGE.size, 1);
  const m0 = EDGE.n.match, g0 = kv.gets.length;
  for (const p of [path, '/api/efb/aip/ifr?lv=H&cells=32,112;32,120']) {
    const r = await get(env, p, { me: null }), j = await r.json();
    assert.equal(r.status, 200, p);
    const one = j.cells ? j.cells['32,112'] : j;
    assert.equal(one.cn, 'signin'); assert.deepEqual(one.routes, []); assert.deepEqual(one.fixes, []); assert.equal(one.cycle, null);
    assert.match(r.headers.get('Cache-Control'), /no-store/, 'a signed-out answer is not kept'); assert.equal(r.headers.get('ETag'), null);
  }
  for (const p of ['/api/efb/cn/asp', '/api/efb/jp/asp', '/api/efb/cn/apt?icao=ZGSZ']) {
    const r = await get(env, p, { me: null }); assert.equal(r.status, 401, p); assert.equal((await r.json()).signin, true);
  }
  assert.equal(EDGE.n.match, m0, 'the edge was not read'); assert.equal(kv.gets.length, g0, 'KV was not read');
  /* the same through the Worker: no Authorization, no session, nothing read */
  const { default: worker } = await import('../src/index.js');
  for (const [p, st] of [['/api/efb/cn/asp', 401], ['/api/efb/jp/asp', 401], [path, 200]]) {
    const r = await worker.fetch(new Request(ORIGIN + p, { headers: { Origin: 'https://koz8738.com' } }), { STORE: kv }, ctx());
    assert.equal(r.status, st, p);
    if (st === 200) assert.equal((await r.json()).cn, 'signin');
  }
  /* a token that is not one: no session either */
  const r = await worker.fetch(new Request(ORIGIN + '/api/efb/cn/asp', { headers: { Authorization: 'Bearer nope' } }), { STORE: kv, SESSION_KEY: 'k' }, ctx());
  assert.equal(r.status, 401);
  assert.equal(EDGE.n.match, m0, 'the edge was not read through the Worker either');
  assert.ok(kv.gets.slice(g0).every((k) => !/aip:v1:/.test(k)), 'no AIP key was read: ' + kv.gets.slice(g0).join(' '));
});

await test('?cells=: up to 16 cells in one request, each as cell= answers it, with the AIRACs, an ETag and a 304', async () => {
  const { kv, env } = world(), q = '32,112;32,120;40,112;40,120';
  const r = await get(env, '/api/efb/aip/ifr?lv=H&cells=' + q), j = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(j), ['lv', 'cycle', 'cycles', 'cells']);
  assert.equal(j.lv, 'H'); assert.equal(j.cycle, '2612'); assert.deepEqual(j.cycles, { cn: '2612', jp: '2612' });
  assert.deepEqual(Object.keys(j.cells), q.split(';'));
  assert.equal(r.headers.get('Cache-Control'), 'private, max-age=86400');
  assert.match(r.headers.get('ETag'), /^"aip-v1-aip-cn2612\.[0-9a-z]+-jp2612\.[0-9a-z]+-H-n4-[0-9a-f]{16}"$/);
  assert.equal(kv.cellGets(), 6, 'four Chinese cells and two Japanese, each once');
  assert.equal(EDGE.n.put, 4, 'each cell kept at the edge on its own');
  /* each cell exactly what cell= says (cell= now from the edge, kept by the batch) */
  const g = kv.cellGets();
  for (const c of q.split(';')) {
    const one = await get(env, '/api/efb/aip/ifr?lv=H&cell=' + c), oj = await one.json();
    assert.deepEqual(j.cells[c], oj, c);
    assert.deepEqual(Object.keys(oj), ['lv', 'cell', 'routes', 'fixes', 'navs', 'cn', 'cycle', 'cycles'], 'cell= as before: ' + c);
  }
  assert.equal(kv.cellGets(), g, 'the single cells came from the edge');
  assert.deepEqual(names(j.cells['32,120'].routes), ['CBSW', 'CBNE', 'JBSW', 'JBNE']);
  /* the ETag: 304 with no body, nothing read but the index */
  const e = r.headers.get('ETag'), m0 = EDGE.n.match;
  for (const inm of [e, 'W/' + e, '"x", ' + e]) {
    const n = await get(env, '/api/efb/aip/ifr?lv=H&cells=' + q, { headers: { 'If-None-Match': inm } });
    assert.equal(n.status, 304, inm); assert.equal(await n.text(), ''); assert.equal(n.headers.get('ETag'), e);
    assert.equal(n.headers.get('Cache-Control'), 'private, max-age=86400'); assert.equal(n.headers.get('Access-Control-Allow-Origin'), CORS['Access-Control-Allow-Origin']);
  }
  assert.equal(EDGE.n.match, m0, 'a 304 reads neither the edge nor the cells');
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cells=' + q, { headers: { 'If-None-Match': '"aip-old"' } })).status, 200);
  const s = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112'), se = s.headers.get('ETag');
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112', { headers: { 'If-None-Match': se } })).status, 304, 'cell= has its ETag too');
  assert.notEqual(se, e);
  /* the same cells twice are one; a cell outside every region says so; 16 cells are fine */
  const d = await (await get(env, '/api/efb/aip/ifr?lv=H&cells=32,112;32,112;-80,0')).json();
  assert.deepEqual(Object.keys(d.cells), ['32,112', '-80,0']); assert.equal(d.cells['-80,0'].cn, 'outside'); assert.deepEqual(d.cycles, { cn: '2612' });
  const sixteen = []; for (let la = 0; la < 32; la += 8) for (let lo = 104; lo < 136; lo += 8) sixteen.push(la + ',' + lo);
  const big = await get(env, '/api/efb/aip/ifr?lv=H&cells=' + sixteen.join(';'));
  assert.equal(big.status, 200); assert.equal(Object.keys((await big.json()).cells).length, 16);
  /* low level: a 4-degree grid */
  const lo = await (await get(env, '/api/efb/aip/ifr?lv=L&cells=32,112;36,116')).json();
  assert.equal(lo.lv, 'L'); assert.deepEqual(names(lo.cells['36,116'].routes), ['CANE']);
  /* the old path for EFBs from before Japan: China only */
  const cn = await (await get(env, '/api/efb/cn/ifr?lv=H&cells=32,120;40,120')).json();
  assert.deepEqual(cn.cycles, { cn: '2612' }); assert.deepEqual(names(cn.cells['32,120'].routes), ['CBSW', 'CBNE']);
});

await test('?cells= refuses more than 16 cells, a malformed or off-grid cell, an empty one and one off the earth (400)', async () => {
  const { kv, env } = world();
  const seventeen = []; for (let i = 0; i < 17; i++) seventeen.push('0,' + (i * 8));
  for (const c of [seventeen.join(';'), '32,112;abc', '32,113', '33,112', '32,112;', ';32,112', '', '32;112', '32,112,1', '96,112', '88,112', '-96,0', '0,184', '0,-184', '32,112 ;40,112', '1e1,112', 'x'.repeat(401)]) {
    const r = await get(env, '/api/efb/aip/ifr?lv=H&cells=' + encodeURIComponent(c));
    assert.equal(r.status, 400, JSON.stringify(c)); assert.match((await r.json()).error, /cells=lat,lon/);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), CORS['Access-Control-Allow-Origin']);
  }
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=L&cells=32,114')).status, 400, 'off the 4-degree grid');
  assert.equal(kv.gets.length, 0, 'nothing read for a request refused');
  /* cell= as before */
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cell=32,113')).status, 400);
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cell=abc')).status, 400);
});

await test('a storage error is still a 503 (with CORS, no-store) and is kept nowhere: not at the edge, not in the isolate', async () => {
  const { kv, env } = world(), K = 'cnaip:v1:c:2612:32,112';
  kv.fail.add(K);
  for (const p of ['/api/efb/aip/ifr?lv=H&cell=32,112', '/api/efb/aip/ifr?lv=L&cell=36,116', '/api/efb/aip/ifr?lv=H&cells=40,112;32,112;40,120']) {
    const r = await get(env, p);
    assert.equal(r.status, 503, p); assert.match(r.headers.get('Cache-Control'), /no-store/, p); assert.equal(r.headers.get('ETag'), null);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), CORS['Access-Control-Allow-Origin']);
    assert.match((await r.json()).error, /China AIP data is temporarily unavailable/);
  }
  assert.ok(![...EDGE.keys()].some((k) => k.endsWith('/H/32,112') || k.endsWith('/L/36,116')), 'the failed cell was not kept at the edge');
  kv.fail.clear();
  const n = kv.count(K), ok = await (await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112')).json();
  assert.equal(kv.count(K), n + 1, 'read again: the failure was not kept in the isolate');
  assert.deepEqual(names(ok.routes), ['CASW', 'CANE']);
  /* the AIRAC index unreadable: 503 before anything is answered or kept */
  later(); EDGE.clear(); EDGE.n.put = 0; kv.fail.add('jpaip:v1:idx');
  const r = await get(env, '/api/efb/aip/ifr?lv=H&cells=32,112;32,120');
  assert.equal(r.status, 503); assert.match((await r.json()).error, /Japan AIP data is temporarily unavailable/);
  assert.equal(EDGE.n.put, 0, 'nothing kept');
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112')).status, 200, 'a cell in China only does not need Japan\'s index');
  /* a cell the index names but KV does not have yet (KV a minute behind an upload): answered empty, kept nowhere */
  later(); EDGE.clear(); EDGE.n.put = 0; kv.fail.clear(); kv.m.delete(K);
  const r1 = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112'), e1 = await r1.json();
  assert.equal(r1.status, 200); assert.equal(e1.cn, 'ok'); assert.deepEqual(e1.routes, []);
  assert.equal(EDGE.n.put, 0, 'an empty cell from a KV that is behind is not kept for 7 days');
  assert.equal(r1.headers.get('Cache-Control'), 'no-store', 'nor by the EFB for a day'); assert.equal(r1.headers.get('ETag'), null, 'nor answered 304 later');
  const rb = await get(env, '/api/efb/aip/ifr?lv=H&cells=40,112;32,112');
  assert.equal(rb.status, 200); assert.equal(rb.headers.get('Cache-Control'), 'no-store'); assert.equal(rb.headers.get('ETag'), null);
  assert.equal(EDGE.n.put, 1, 'the cell KV has is still kept at the edge');
  kv.m.set(K, JSON.stringify(cell('CA', 32, 112)));
  assert.deepEqual(names((await (await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112')).json()).routes), ['CASW', 'CANE'], 'there as soon as KV has it');
});

await test('airspace: kept at the edge under the AIRAC, private, max-age=86400 and an ETag (304); a failed read is a 503 kept nowhere', async () => {
  const { kv, env } = world(), K = 'cnaip:v1:asp:2612';
  kv.fail.add(K);
  const f = await get(env, '/api/efb/cn/asp');
  assert.equal(f.status, 503); assert.match(f.headers.get('Cache-Control'), /no-store/); assert.equal(EDGE.n.put, 0);
  kv.fail.clear();
  const r = await get(env, '/api/efb/cn/asp'), j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.cycle, '2612'); assert.equal(j.fc.features[0].properties.n, 'ZG(R)1');
  assert.equal(r.headers.get('Cache-Control'), 'private, max-age=86400');
  assert.match(r.headers.get('ETag'), /^"aip-v1-asp-cn2612\.[0-9a-z]+"$/);
  assert.equal(r.headers.get('Vary'), 'Origin, Authorization');
  assert.equal(EDGE.n.put, 1); const [ek, ev] = [...EDGE.entries()][0];
  assert.match(ek, /\/aip-asp\/v1\/cn\/2612\.[0-9a-z]+$/); assert.equal(ev.cc, 'public, max-age=604800');
  const n = kv.count(K);
  later();
  const r2 = await get(env, '/api/efb/cn/asp');
  assert.deepEqual(await r2.json(), j); assert.equal(kv.count(K), n, 'from the edge');
  const nm = await get(env, '/api/efb/cn/asp', { headers: { 'If-None-Match': r.headers.get('ETag') } });
  assert.equal(nm.status, 304); assert.equal(await nm.text(), '');
  /* Japan's own key; an airspace KV does not have (yet) is answered empty and not kept */
  const jp = await get(env, '/api/efb/jp/asp'); assert.equal(jp.status, 200); assert.match(jp.headers.get('ETag'), /asp-jp2612\./);
  kv.m.delete('jpaip:v1:asp:2612'); later(); EDGE.clear(); EDGE.n.put = 0;
  const jr2 = await get(env, '/api/efb/jp/asp'), jp2 = await jr2.json();
  assert.deepEqual(jp2.fc.features, []); assert.equal(EDGE.n.put, 0);
  assert.equal(jr2.headers.get('Cache-Control'), 'no-store'); assert.equal(jr2.headers.get('ETag'), null);
  /* airports unchanged */
  kv.m.set('cnaip:v1:apt:2612', JSON.stringify({ ZGSZ: { n: 'Shenzhen' } }));
  const apt = await get(env, '/api/efb/cn/apt?icao=ZGSZ'); assert.equal(apt.status, 200); assert.deepEqual((await apt.json()).apt, { n: 'Shenzhen' });
});

await test('without caches.default (or without ctx.waitUntil) everything still answers', async () => {
  delete globalThis.caches;
  const { env } = world();
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cells=32,112;32,120', { noCtx: true })).status, 200);
  assert.equal((await get(env, '/api/efb/cn/asp', { noCtx: true })).status, 200);
  globalThis.caches = CACHES;
  assert.equal((await get(env, '/api/efb/aip/ifr?lv=H&cell=40,112', { noCtx: true })).status, 200);
  assert.equal(EDGE.n.put, 1, 'kept without waitUntil (awaited)');
});

/* ---- /api/efb/fir through the Worker ---- */
const FC = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { id: 'ZGZU', src: 'openaip' }, geometry: { type: 'Polygon', coordinates: [[[110, 20], [115, 20], [115, 25], [110, 20]]] } }], stat: { oaip: 60, vatspy: 0, unnamed: 0, err: '' }, generated: '2026-12-01T00:00:00Z' };
const firEnv = (v) => { const kv = mkKv({ 'fir:v2b': { t: NOW, v } }); return { kv, env: { STORE: kv, ALLOWED_ORIGINS: 'https://koz8738.com' } }; };
let isolate = 0;
const freshWorker = async () => (await import('../src/index.js?isolate=' + (++isolate))).default;
async function fir(worker, env, q, headers = {}) {
  const c = ctx(), r = await worker.fetch(new Request(ORIGIN + '/api/efb/fir' + q, { headers: { Origin: 'https://koz8738.com', ...headers } }), env, c);
  await Promise.all(c.waits); return r;
}

await test('/api/efb/fir: public, max-age=86400 (not no-store), an ETag and a 304; kept at the edge for 6 hours and shared by isolates', async () => {
  const { kv, env } = firEnv(FC), w = await freshWorker();
  const r = await fir(w, env, '?v=2'), j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Cache-Control'), 'public, max-age=86400');
  assert.doesNotMatch(r.headers.get('Cache-Control'), /no-store/);
  assert.match(r.headers.get('ETag'), /^"fir-v2-[0-9a-f]{20}"$/);
  assert.equal(r.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://koz8738.com');
  assert.deepEqual(j, FC);
  assert.equal(EDGE.n.put, 1); const [ek, ev] = [...EDGE.entries()][0];
  assert.equal(ek, 'https://cache.polaris.internal/fir/v2'); assert.equal(ev.cc, 'public, max-age=21600');
  const e = r.headers.get('ETag');
  for (const inm of [e, 'W/' + e]) {
    const n = await fir(w, env, '?v=2', { 'If-None-Match': inm });
    assert.equal(n.status, 304); assert.equal(await n.text(), ''); assert.equal(n.headers.get('ETag'), e); assert.equal(n.headers.get('Cache-Control'), 'public, max-age=86400');
  }
  assert.equal((await fir(w, env, '?v=2', { 'If-None-Match': '"fir-v2-old"' })).status, 200);
  /* another isolate: from the edge, the same text and ETag, KV not read */
  const g = kv.gets.length, w2 = await freshWorker(), r2 = await fir(w2, env, '?v=2');
  assert.equal(r2.headers.get('ETag'), e); assert.deepEqual(await r2.json(), FC);
  assert.equal(kv.gets.length, g, 'not built again'); assert.equal(EDGE.n.put, 1);
  /* v=3 and the VATSpy outlines have their own keys */
  const r3 = await fir(w2, env, '?v=3'); assert.equal(r3.status, 200); assert.match(r3.headers.get('ETag'), /^"fir-v3-/); assert.equal((await r3.json()).trimmed, true);
  assert.ok(EDGE.has('https://cache.polaris.internal/fir/v3'));
});

await test('/api/efb/fir: an answer made while openAIP failed is not kept at the edge, and the EFB keeps it 10 minutes only', async () => {
  const bad = { ...FC, stat: { oaip: 0, vatspy: 300, unnamed: 0, err: 'openAIP airspaces 500' } };
  const { env } = firEnv(bad), w = await freshWorker();
  const r = await fir(w, env, '?v=2');
  assert.equal(r.status, 200); assert.equal(r.headers.get('Cache-Control'), 'public, max-age=600');
  assert.equal(EDGE.n.put, 0, 'not kept at the edge');
});

await test('wiring: the session is read before cnPublic, which is given ctx; /api/efb/fir answers through firAnswer, not json()', async () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /\{ const me = await sessionOf\(req, env\); return await cnPublic\(req, new URL\(req\.url\), env, h, me, ctx\); \}/);
  assert.match(src, /case '\/api\/efb\/fir': return await firAnswer\(req, env, ctx, h, url\.searchParams\.get\('v'\)\);/);
  assert.doesNotMatch(src, /case '\/api\/efb\/fir': return json\(/);
});

await test('re-uploaded active AIRAC: does not poison edge/MEMO during KV settle window (120 s), caches once settled', async () => {
  const { kv, env } = world({ at: NOW - 10_000 });
  const r1 = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('Cache-Control'), 'no-store');
  assert.equal(r1.headers.get('ETag'), null);
  assert.equal(EDGE.n.put, 0, 'fresh upload cell not pinned in edge yet');
  const a1 = await get(env, '/api/efb/cn/asp');
  assert.equal(a1.status, 200);
  assert.equal(a1.headers.get('Cache-Control'), 'no-store');
  assert.equal(a1.headers.get('ETag'), null);
  assert.equal(EDGE.n.put, 0, 'fresh upload airspace not pinned in edge yet');
  /* KV gets during settle window must not stay cached in MEMO either */
  const before = kv.cellGets();
  await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112');
  assert.equal(kv.cellGets(), before + 1, 'not kept in MEMO while settling');
  /* once 120 s have passed, normal edge + client caching resumes */
  NOW += 130_000;
  const r2 = await get(env, '/api/efb/aip/ifr?lv=H&cell=32,112');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('Cache-Control'), 'private, max-age=86400');
  assert.ok(r2.headers.get('ETag'));
  assert.equal(EDGE.n.put, 1);
  const a2 = await get(env, '/api/efb/cn/asp');
  assert.equal(a2.status, 200);
  assert.equal(a2.headers.get('Cache-Control'), 'private, max-age=86400');
  assert.ok(a2.headers.get('ETag'));
  assert.equal(EDGE.n.put, 2);
});

console.warn = realWarn;
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

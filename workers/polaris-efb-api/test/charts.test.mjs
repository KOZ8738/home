/* Chart PDFs only for what the Charts list shows now: AIP Japan / China uploaded on Nav Data (src/jpcharts.js) and the
   eAIP proxy (src/eaip.js). Plain Node 22, no npm packages.
     node workers/polaris-efb-api/test/charts.test.mjs
   Stood in for: KV (get, put, list), R2 (get, put), the State's eAIP site (fetch), and the clock. */
import assert from 'node:assert/strict';

const T0 = Date.parse('2026-11-30T12:00:00Z');
let NOW = T0, tick = 0;
const realNow = Date.now; Date.now = () => NOW;
const realFetch = globalThis.fetch;

const { jpChartPdf, jpChartsList, cnChartPdf } = await import('../src/jpcharts.js');
const { eaChartPdf, eaChartsList, eaStatus, EA } = await import('../src/eaip.js');

let passed = 0;
async function test(name, fn) {
  NOW = T0 + (++tick) * 60_000;   /* each test starts on 30 Nov, a minute after the last (past any scan's wait) */
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); process.exitCode = 1; }
}
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  const kv = {
    m, gets: [], lists: 0, puts: [],
    async get(k, t) { kv.gets.push(k); const v = m.get(k); if (v == null) return null; const type = typeof t === 'string' ? t : t && t.type; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { kv.puts.push(k); m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { kv.lists++; return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    set(k, v) { m.set(k, JSON.stringify(v)); },
  };
  return kv;
}
const PDF = new TextEncoder().encode('%PDF-1.7 test');
function mkR2(keys = []) {
  const r2 = { objs: new Map(keys.map((k) => [k, PDF])), gets: [], puts: [],
    async get(k) { r2.gets.push(k); return r2.objs.has(k) ? { body: r2.objs.get(k) } : null; },
    async put(k, v) { r2.puts.push(k); r2.objs.set(k, v); } };
  return r2;
}
const pilot = { u: 'PAW0006' };
const U = (q) => new URL('https://efb-api.example/api/efb/chart-pdf?' + q);

/* ================= AIP Japan / China ================= */
const JPI = 'jpch:v1:idx', LIST = (eff) => ({ eff, files: [{ i: 0, key: 'ADC', code: 'APD', group: 'Airport diagram', name: 'Aerodrome chart', d: eff }] });
function jpEnv() {
  const kv = mkKv({
    [JPI]: { at: 1, apts: { RJTT: [{ eff: '20261126', n: 1 }, { eff: '20261224', n: 1 }], RJAA: [{ eff: '20261224', n: 1 }, { eff: '20270121', n: 1 }] } },
    'jpch:v1:a:RJTT:20261126': LIST('20261126'), 'jpch:v1:a:RJTT:20261224': LIST('20261224'),
    'jpch:v1:a:RJAA:20261224': LIST('20261224'), 'jpch:v1:a:RJAA:20270121': LIST('20270121'),
  });
  const r2 = mkR2(['jp/RJTT/20261126/0.pdf', 'jp/RJTT/20261224/0.pdf', 'jp/RJAA/20261224/0.pdf', 'jp/RJAA/20270121/0.pdf']);
  return { STORE: kv, CHARTS: r2 };
}

await test('jpcharts: a pilot gets the PDF of the version the list shows; one committed ahead is refused (403) and never read from R2; after the change the old one opens for a day more', async () => {
  const env = jpEnv();
  const l = await jpChartsList('RJTT', env, pilot); assert.equal(l.cycle, 'JP20261126'); assert.equal(l.next.eff, '2026-12-24');
  const a = await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot);
  assert.equal(a.status, 200); assert.equal(a.headers.get('Content-Type'), 'application/pdf');
  const b = await jpChartPdf(U('cycle=JP20261224&file=RJTT/ADC'), env, { 'Access-Control-Allow-Origin': '*' }, pilot);
  assert.equal(b.status, 403); assert.match((await b.json()).error, /not in force yet/); assert.equal(b.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(env.CHARTS.gets.includes('jp/RJTT/20261224/0.pdf'), false, 'the next version\'s PDF is not read');
  /* on its date it is the one shown, and served */
  NOW = Date.parse('2026-12-24T00:00:01Z');
  assert.equal((await jpChartsList('RJTT', env, pilot)).cycle, 'JP20261224');
  assert.equal((await jpChartPdf(U('cycle=JP20261224&file=RJTT/ADC'), env, {}, pilot)).status, 200);
  /* the version before: for a day still, for a list opened before the change (its PDFs are still in R2) */
  assert.equal((await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot)).status, 200);
  NOW = Date.parse('2026-12-24T23:59:59Z');
  assert.equal((await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot)).status, 200);
  NOW = Date.parse('2026-12-25T00:00:01Z');
  const old = await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot);
  assert.equal(old.status, 404); assert.match((await old.json()).error, /no longer in AIP Japan/);
  NOW = Date.parse('2026-11-30T12:00:00Z');
});

await test('jpcharts: nothing in force yet: the first version to come is shown, and its PDFs served; the one after it is not', async () => {
  const env = jpEnv();
  const l = await jpChartsList('RJAA', env, pilot); assert.equal(l.cycle, 'JP20261224'); assert.equal(l.pending, true);
  assert.equal((await jpChartPdf(U('cycle=JP20261224&file=RJAA/ADC'), env, {}, pilot)).status, 200);
  assert.equal((await jpChartPdf(U('cycle=JP20270121&file=RJAA/ADC'), env, {}, pilot)).status, 403);
});

await test('jpcharts: staff on /admin ({ any }) still preview a version committed ahead; not signed in is still 401', async () => {
  const env = jpEnv();
  assert.equal((await jpChartPdf(U('cycle=JP20261224&file=RJTT/ADC'), env, {}, { u: 'staff' }, { any: true })).status, 200);
  assert.equal((await jpChartPdf(U('cycle=JP20261224&file=RJTT/ADC'), env, {}, null)).status, 401);
});

await test('jpcharts: the index this isolate kept says no, KV says yes (a version committed in force since): read once more and served', async () => {
  const env = jpEnv();
  assert.equal((await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot)).status, 200);   /* the index kept a minute */
  env.STORE.set(JPI, { at: 2, apts: { RJTT: [{ eff: '20261126', n: 1 }, { eff: '20261128', n: 1 }] } });
  env.STORE.set('jpch:v1:a:RJTT:20261128', LIST('20261128')); env.CHARTS.objs.set('jp/RJTT/20261128/0.pdf', PDF);
  assert.equal((await jpChartPdf(U('cycle=JP20261128&file=RJTT/ADC'), env, {}, pilot)).status, 200);
});

await test('cncharts: the same for AIP China (00:00 Beijing): the next AIRAC\'s PDF only from its date', async () => {
  const kv = mkKv({ 'cnch:v1:idx': { at: 1, apts: { ZBAA: [{ eff: '20261126', n: 1 }, { eff: '20261224', n: 1 }] } },
    'cnch:v1:a:ZBAA:20261126': LIST('20261126'), 'cnch:v1:a:ZBAA:20261224': LIST('20261224') });
  const env = { STORE: kv, CHARTS: mkR2(['cn/ZBAA/20261126/0.pdf', 'cn/ZBAA/20261224/0.pdf']) };
  assert.equal((await cnChartPdf(U('cycle=CN20261126&file=ZBAA/ADC'), env, {}, pilot)).status, 200);
  assert.equal((await cnChartPdf(U('cycle=CN20261224&file=ZBAA/ADC'), env, {}, pilot)).status, 403);
  NOW = Date.parse('2026-12-23T16:00:01Z');   /* 00:00:01 on the 24th in Beijing */
  assert.equal((await cnChartPdf(U('cycle=CN20261224&file=ZBAA/ADC'), env, {}, pilot)).status, 200);
  NOW = Date.parse('2026-11-30T12:00:00Z');
});

/* ================= the eAIP proxy ================= */
/* the UK's edition list (one in force, one to come) and its chart PDFs; FR's editions are worked out from the AIRAC dates */
const UK_HOME = ['2026-10-29', '2026-11-26', '2026-12-24'].map((d) => `<a href="https://www.aurora.nats.co.uk/htmlAIP/Publications/${d}-AIRAC/html/index-en-GB.html">${d}</a>`).join('\n');
function mkSite() {
  const site = { calls: [] };
  globalThis.fetch = async (u) => {
    const url = String(u instanceof Request ? u.url : u); site.calls.push(url);
    if (url.startsWith('https://nats-uk.ead-it.com/')) return new Response(UK_HOME, { status: 200 });
    if (url.endsWith('/eaip.html')) return new Response('<p>eAIP</p>', { status: 200 });   /* France's front page (its editions come from the AIRAC dates) */
    if (/\.pdf(\?|$)/.test(url)) return new Response(PDF, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    return new Response('not here', { status: 404 });
  };
  return site;
}
function mkDeps(env) {
  return {
    cached: async (k, ttl, fn) => fn(),
    edgeCache: async (k, ttl, fn) => fn(),
    kvStore: async (key, maxAge, fn, keep) => { const h = await env.STORE.get(key, 'json'); if (h && h.v) return h.v; const v = await fn(); if (!keep || keep(v)) await env.STORE.put(key, JSON.stringify({ t: Date.now(), v })); return v; },
  };
}
const chart = (pdf) => ({ code: 'APD', group: 'Airport diagram', name: 'Aerodrome chart', pdf, changed: false });
function eaEnv() {
  const kv = mkKv({
    'eacharts:v4:UK20261126:EGLL': { t: NOW, v: { airport: { icao: 'EGLL', name: 'London Heathrow' }, charts: [chart('graphics/1234.pdf')], notFound: false } },
    'eacharts:v4:UK20261126:EGKK': { t: NOW, v: { airport: { icao: 'EGKK', name: 'London Gatwick' }, charts: [chart('graphics/5678.pdf')], notFound: false } },
    'eacharts:v4:FR20261126:LFPG': { t: NOW, v: { airport: { icao: 'LFPG', name: 'Paris CDG' }, charts: [chart('html/eAIP/Cartes/LFPG/AD_2_LFPG_ADC_01.pdf')], notFound: false } },
  });
  return { STORE: kv, CHARTS: mkR2() };
}
const pdfs = (site) => site.calls.filter((u) => /\.pdf(\?|$)/.test(u));

await test('eaip: a listed chart of the edition in force is fetched from the State\'s site once, kept in R2, then served from R2', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  const r = await eaChartPdf(U('cycle=UK20261126&file=graphics/5678.pdf'), env, {}, pilot, d);
  assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Type'), 'application/pdf');
  assert.deepEqual(pdfs(site), ['https://www.aurora.nats.co.uk/htmlAIP/Publications/2026-11-26-AIRAC/graphics/5678.pdf']);
  assert.deepEqual(env.CHARTS.puts, ['ea/UK20261126/graphics/5678.pdf']);
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/5678.pdf'), env, {}, pilot, d)).status, 200);
  assert.equal(pdfs(site).length, 1, 'the second time from R2');
});

await test('eaip: a file on no list (a name walked) is refused: no fetch, no R2 put; a second one in a few seconds does not list KV again', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  NOW += 20_000;   /* past the last scan of this edition's lists */
  const r = await eaChartPdf(U('cycle=UK20261126&file=graphics/9999.pdf'), env, {}, pilot, d);
  assert.equal(r.status, 404); assert.match((await r.json()).error, /not on the UK AIP chart list/);
  assert.equal(pdfs(site).length, 0); assert.deepEqual(env.CHARTS.puts, []); assert.equal(env.STORE.lists, 1);
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/9998.pdf'), env, {}, pilot, d)).status, 404);
  assert.equal(env.STORE.lists, 1, 'listed at most once every few seconds');
  assert.equal(pdfs(site).length, 0); assert.deepEqual(env.CHARTS.puts, []);
});

await test('eaip: the next edition (published ahead) is refused until its date: no fetch, no R2 put, even for a file listed now', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  for (const f of ['graphics/1234.pdf', 'graphics/7777.pdf']) {
    const r = await eaChartPdf(U('cycle=UK20261224&file=' + f), env, {}, pilot, d);
    assert.equal(r.status, 403); assert.match((await r.json()).error, /not in force yet/);
  }
  assert.equal(pdfs(site).length, 0); assert.deepEqual(env.CHARTS.puts, []); assert.deepEqual(env.CHARTS.gets, []);
});

await test('eaip: an edition before the one in force: what R2 kept of it is still served, nothing else is fetched', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  env.CHARTS.objs.set('ea/UK20261029/graphics/1234.pdf', PDF);
  assert.equal((await eaChartPdf(U('cycle=UK20261029&file=graphics/1234.pdf'), env, {}, pilot, d)).status, 200);
  const r = await eaChartPdf(U('cycle=UK20261029&file=graphics/4321.pdf'), env, {}, pilot, d);
  assert.equal(r.status, 404); assert.match((await r.json()).error, /no longer in force/);
  assert.equal(pdfs(site).length, 0); assert.deepEqual(env.CHARTS.puts, []);
});

await test('eaip: a file naming its aerodrome is found on that list alone (no KV listing); a list served in this isolate counts at once', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  const r = await eaChartPdf(U('cycle=FR20261126&file=' + encodeURIComponent('html/eAIP/Cartes/LFPG/AD_2_LFPG_ADC_01.pdf')), env, {}, pilot, d);
  assert.equal(r.status, 200); assert.equal(env.STORE.lists, 0); assert.ok(env.STORE.gets.includes('eacharts:v4:FR20261126:LFPG'));
  assert.deepEqual(pdfs(site), ['https://www.sia.aviation-civile.gouv.fr/media/dvd/eAIP_26_NOV_2026/FRANCE/AIRAC-2026-11-26/html/eAIP/Cartes/LFPG/AD_2_LFPG_ADC_01.pdf']);
  /* the Charts list opened here: its files are known in this isolate before anything is read */
  env.STORE.set('eacharts:v4:UK20261126:EGPH', { t: NOW, v: { airport: { icao: 'EGPH', name: 'Edinburgh' }, charts: [chart('graphics/2468.pdf')], notFound: false } });
  const l = await eaChartsList('EGPH', env, pilot, d); assert.equal(l.cycle, 'UK20261126'); assert.equal(l.charts[0].pdf, 'graphics/2468.pdf');
  const lists = env.STORE.lists;
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/2468.pdf'), env, {}, pilot, d)).status, 200);
  assert.equal(env.STORE.lists, lists);
});

await test('eaip: a list read fails: 503, nothing fetched; not signed in: 401 before anything', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  NOW += 20_000;
  env.STORE.list = async () => { throw new Error('KV down (test)'); };
  const r = await eaChartPdf(U('cycle=UK20261126&file=graphics/1357.pdf'), env, {}, pilot, d);
  assert.equal(r.status, 503); assert.equal(pdfs(site).length, 0); assert.deepEqual(env.CHARTS.puts, []);
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/1234.pdf'), env, {}, null, d)).status, 401);
});

/* ---- a Charts list opened before the change (the EFB keeps the list it has): the version before, for a day ---- */
await test('jpcharts: for a day after a version takes over, only the one just before it still opens (not two back, not one to come)', async () => {
  const kv = mkKv({ [JPI]: { at: 1, apts: { RJTT: [{ eff: '20261029', n: 1 }, { eff: '20261126', n: 1 }, { eff: '20261224', n: 1 }] } },
    'jpch:v1:a:RJTT:20261029': LIST('20261029'), 'jpch:v1:a:RJTT:20261126': LIST('20261126'), 'jpch:v1:a:RJTT:20261224': LIST('20261224') });
  const env = { STORE: kv, CHARTS: mkR2(['jp/RJTT/20261029/0.pdf', 'jp/RJTT/20261126/0.pdf', 'jp/RJTT/20261224/0.pdf']) };
  NOW = Date.parse('2026-11-26T08:00:00Z');
  assert.equal((await jpChartPdf(U('cycle=JP20261029&file=RJTT/ADC'), env, {}, pilot)).status, 200, 'the day of the change: the one before');
  assert.equal((await jpChartPdf(U('cycle=JP20261224&file=RJTT/ADC'), env, {}, pilot)).status, 403, 'never one to come');
  NOW = Date.parse('2026-12-24T08:00:00Z');
  assert.equal((await jpChartPdf(U('cycle=JP20261126&file=RJTT/ADC'), env, {}, pilot)).status, 200);
  assert.equal((await jpChartPdf(U('cycle=JP20261029&file=RJTT/ADC'), env, {}, pilot)).status, 404, 'two back');
  assert.equal(env.CHARTS.gets.includes('jp/RJTT/20261029/0.pdf'), true);
  assert.equal(env.CHARTS.gets.filter((k) => k === 'jp/RJTT/20261029/0.pdf').length, 1, 'two back is not read from R2');
});

await test('eaip: for a day after an edition takes over, a file on the edition before\'s own stored list is still fetched (from that edition\'s folder) and kept; an unlisted one is not; after the day only R2', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  env.STORE.set('eacharts:v4:UK20261029:EGLL', { t: NOW, v: { airport: { icao: 'EGLL', name: 'London Heathrow' }, charts: [chart('graphics/1001.pdf'), chart('graphics/1002.pdf')], notFound: false } });
  NOW = Date.parse('2026-11-26T10:00:00Z');
  const r = await eaChartPdf(U('cycle=UK20261029&file=graphics/1001.pdf'), env, {}, pilot, d);
  assert.equal(r.status, 200);
  assert.deepEqual(pdfs(site), ['https://www.aurora.nats.co.uk/htmlAIP/Publications/2026-10-29-AIRAC/graphics/1001.pdf']);
  assert.deepEqual(env.CHARTS.puts, ['ea/UK20261029/graphics/1001.pdf']);
  const u = await eaChartPdf(U('cycle=UK20261029&file=graphics/1003.pdf'), env, {}, pilot, d);
  assert.equal(u.status, 404, 'not on that edition\'s list'); assert.equal(pdfs(site).length, 1);
  assert.equal((await eaChartPdf(U('cycle=UK20261224&file=graphics/1001.pdf'), env, {}, pilot, d)).status, 403, 'never one to come');
  NOW = Date.parse('2026-11-27T00:00:01Z');
  assert.equal((await eaChartPdf(U('cycle=UK20261029&file=graphics/1001.pdf'), env, {}, pilot, d)).status, 200, 'kept in R2');
  const late = await eaChartPdf(U('cycle=UK20261029&file=graphics/1002.pdf'), env, {}, pilot, d);
  assert.equal(late.status, 404); assert.match((await late.json()).error, /no longer in force/);
  assert.equal(pdfs(site).length, 1); assert.deepEqual(env.CHARTS.puts, ['ea/UK20261029/graphics/1001.pdf']);
});

/* ---- a list not in KV yet (written moments ago elsewhere) is not remembered as "no" ---- */
await test('eaip: a list missing at first and there a moment later: the PDF opens on the next request (named aerodrome at once, a scan a couple of seconds on)', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env);
  const fr = 'cycle=FR20261126&file=' + encodeURIComponent('html/eAIP/Cartes/LFMN/AD_2_LFMN_ADC_01.pdf');
  assert.equal((await eaChartPdf(U(fr), env, {}, pilot, d)).status, 404);
  env.STORE.set('eacharts:v4:FR20261126:LFMN', { t: NOW, v: { airport: { icao: 'LFMN', name: 'Nice' }, charts: [chart('html/eAIP/Cartes/LFMN/AD_2_LFMN_ADC_01.pdf')], notFound: false } });
  assert.equal((await eaChartPdf(U(fr), env, {}, pilot, d)).status, 200, 'read again at once');
  /* a file that names no aerodrome: the next scan, 2 s on */
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/3131.pdf'), env, {}, pilot, d)).status, 404);
  env.STORE.set('eacharts:v4:UK20261126:EGCC', { t: NOW, v: { airport: { icao: 'EGCC', name: 'Manchester' }, charts: [chart('graphics/3131.pdf')], notFound: false } });
  NOW += 2_500;
  assert.equal((await eaChartPdf(U('cycle=UK20261126&file=graphics/3131.pdf'), env, {}, pilot, d)).status, 200);
  assert.equal(pdfs(site).length, 2);
});

await test('eaip Denmark: its list is the one in force and its addresses name no edition, so the AIRAC before is R2 only, even the day of the change', async () => {
  const site = mkSite(), env = eaEnv(), d = mkDeps(env), f = 'media/files/abc123/EK_AD_2_EKCH_ADC.pdf';
  env.STORE.set('eadk:charts:v1:EKCH', { t: NOW, v: { airport: { icao: 'EKCH', name: 'Kastrup' }, charts: [chart(f)], notFound: false } });
  NOW = Date.parse('2026-11-26T10:00:00Z');
  /* the AIRAC in force: on the list, fetched from Naviair */
  assert.equal((await eaChartPdf(U('cycle=DK20261126&file=' + encodeURIComponent(f)), env, {}, pilot, d)).status, 200);
  assert.deepEqual(pdfs(site), ['https://aim.naviair.dk/' + f]);
  /* the one before, hours after the change: the current list does not let it fetch (that would be the new file) */
  const r = await eaChartPdf(U('cycle=DK20261029&file=' + encodeURIComponent(f)), env, {}, pilot, d);
  assert.equal(r.status, 404); assert.match((await r.json()).error, /no longer in force/);
  assert.equal(pdfs(site).length, 1); assert.deepEqual(env.CHARTS.puts, ['ea/DK20261126/' + f]);
  /* what R2 kept of it still opens */
  env.CHARTS.objs.set('ea/DK20261029/' + f, PDF);
  assert.equal((await eaChartPdf(U('cycle=DK20261029&file=' + encodeURIComponent(f)), env, {}, pilot, d)).status, 200);
  assert.equal(pdfs(site).length, 1);
});

/* Singapore (Nav Data incident nav:ext:ea-sg, Dec 2026): from the 10-DEC-2026 package the front page links the edition in
   a folder named "AIP-2", no longer "AIP"; at the old name the site sends its own 404 page with HTTP 200 */
const SG_FRONT = (pkg, dir) => `<ul style="padding-left: 20px;"><li>To view/download the latest AIP, AIP AMDT, AIP SUP in HTML/PDF, click
  <a href="/aim-content/uploads/aip/${pkg}/${dir}/2026-10-29-000000/html/index-en-GB.html"
    target="_blank" rel="noopener noreferrer">here.</a></li></ul>`;
const SG_PDF = 'pdf/SG-AD-2-WSSS-AD-2-WSSS-ADC-1.pdf';
const SG_AD = `<div class="Body"><h4 class="TitleSectionGrey"><span class="Numbering"> </span>  WSSS AD 2.24 CHARTS RELATED TO AN AERODROME</h4>
<table cellspacing="0" class="chartTable"><thead><tr><th>Chart Name</th><th>Page</th></tr></thead><tbody>
<tr><td>AERODROME CHART - ICAO</td><td>AD-2-WSSS-ADC-1<div><div class="Figure"><div class="graphic-box "><a target="_blank" href="../../${SG_PDF}">SG-AD-2-WSSS-AD-2-WSSS-ADC-1.pdf</a></div></div></div></td></tr>
</tbody></table></div><h4>WSSS AD 2.25 VISUAL SEGMENT SURFACE (VSS) PENETRATION</h4>`;
function sgSite(pkg, dir) {
  const site = { calls: [] }, ed = `https://aim-sg.caas.gov.sg/aim-content/uploads/aip/${pkg}/${dir}/2026-10-29-000000/`;
  globalThis.fetch = async (u) => {
    const url = String(u instanceof Request ? u.url : u); site.calls.push(url);
    if (url === 'https://aim-sg.caas.gov.sg/aip/') return new Response(SG_FRONT(pkg, dir), { status: 200 });
    if (url === ed + 'html/eAIP/SG-AD-2-WSSS-en-GB.html') return new Response(SG_AD, { status: 200 });
    if (url === ed + SG_PDF) return new Response(PDF, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    return new Response('<html><head><title>404 - Not Found</title></head><body>Page not found</body></html>', { status: 200 });
  };
  return site;
}

await test('eaip Singapore: the front page\'s edition in the "AIP-2" folder is found; Nav Data\'s check, the WSSS list and its chart PDF all use that folder', async () => {
  const site = sgSite('10-DEC-2026', 'AIP-2'), env = eaEnv(), d = mkDeps(env);
  const ed = 'https://aim-sg.caas.gov.sg/aim-content/uploads/aip/10-DEC-2026/AIP-2/2026-10-29-000000/';
  const s = await eaStatus('SG', d);
  assert.equal(s.eff, '2026-10-29'); assert.equal(s.eds, 1); assert.equal(s.err, ''); assert.equal(s.nf, false); assert.equal(s.n, 1);
  const l = await eaChartsList('WSSS', env, pilot, d);
  assert.equal(l.cycle, 'SG20261029'); assert.equal(l.aip, ed + 'html/index-en-GB.html');
  assert.deepEqual(l.charts.map((c) => [c.group, c.pdf]), [['Airport diagram', SG_PDF]]);
  const r = await eaChartPdf(U('cycle=SG20261029&file=' + encodeURIComponent(SG_PDF)), env, {}, pilot, d);
  assert.equal(r.status, 200); assert.deepEqual(pdfs(site), [ed + SG_PDF]);
  assert.equal(site.calls.some((u) => u.includes('/AIP/')), false, 'nothing asked at the old folder name');
});

await test('eaip Singapore: a front page in the earlier layout ("AIP") still gives its edition; other links under the package are not editions', async () => {
  assert.deepEqual(EA.SG.eds(SG_FRONT('16-NOV-2026', 'AIP')), [{ eff: '2026-10-29', pub: '16-NOV-2026',
    base: 'https://aim-sg.caas.gov.sg/aim-content/uploads/aip/16-NOV-2026/AIP/2026-10-29-000000/', index: 'html/index-en-GB.html' }]);
  assert.deepEqual(EA.SG.eds('<a href="/aim-content/uploads/aip/10-DEC-2026/AIP-2/2026-10-29-000000/pdf/SG-AD-2-WSSS.pdf">AD 2</a>'
    + '<a href="/aim-content/uploads/aip/10-DEC-2026/SUP/2026-10-29-000000/html/index-en-GB.html">SUP</a>'), []);
});

/* the files changed parse */
await test('syntax: jpcharts.js, eaip.js, index.js pass node --check', async () => {
  const { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  for (const f of ['jpcharts.js', 'eaip.js', 'index.js']) execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../src/' + f, import.meta.url))], { stdio: 'pipe' });
});

globalThis.fetch = realFetch; Date.now = realNow;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

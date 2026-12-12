/* Nav Data's hourly health check (src/navhealth.js): the probes A1–A12, fail-closed (a store that cannot be read is a
   failure, one with nothing in it yet is fine); the incidents' state (a P0 probe asked once more, an outside source's
   two bad readings, two good runs to resolve, escalation, reminders, flapping, many outside sources down at once as one
   incident, mute); the pull endpoint GET /api/health/navdata; and the two Nav Data page fixes it came with (the
   airports' 16-day warning, the chart cards' AIRAC in force). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/navhealth.test.mjs
   KV, R2, the ops ledger and GitHub are stood in for; time is the test's (deps.now). */
import assert from 'node:assert/strict';

const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };
const log0 = console.log; console.log = (...a) => { if (!/^\[navhealth\]/.test(String(a[0]))) log0(...a); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV, R2, the ledger and the network, stood in for ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, gets: [], lists: [], puts: [], fail: new Set(), failOnce: new Set(), listFail: false,
    async get(k, t) {
      kv.gets.push(k);
      if (kv.failOnce.has(k)) { kv.failOnce.delete(k); throw new Error('KV GET failed once (test)'); }
      if (kv.fail.has(k)) throw new Error('KV GET failed (test)');
      const v = m.get(k); if (v == null) return null;
      return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { kv.puts.push(k); m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix, limit }) {
      kv.lists.push({ prefix, limit }); if (kv.listFail) throw new Error('KV LIST failed (test)');
      return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit || 1000).map((name) => ({ name })), list_complete: true };
    },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
function mkR2(keys) {
  const r2 = { objs: new Set(keys), heads: [], fail: false,
    async head(k) { r2.heads.push(k); if (r2.fail) throw new Error('R2 down (test)'); return r2.objs.has(k) ? { key: k } : null; } };
  return r2;
}
/* the ops ledger: docGet answers the documents it is given; down: every call 503 */
function mkLedger(docs) {
  const L = { docs, down: false, calls: [],
    idFromName: (n) => n,
    get: (id) => ({ fetch: async (u, init) => {
      const a = JSON.parse(init.body); L.calls.push(a.op + ' ' + id);
      if (L.down) return new Response('{"error":"down (test)"}', { status: 503 });
      if (a.op === 'docGet') return Response.json({ v: L.docs[a.doc] || {}, ver: 1 });
      return Response.json({ error: 'not stood in for' }, { status: 400 });
    } }) };
  return L;
}
const NET = { status: 302, throws: false, asked: [] };
const exeFetch = async (u, init) => { NET.asked.push({ u, init }); if (NET.throws) throw new Error('connection reset (test)'); return new Response(null, { status: NET.status }); };

/* the AIRAC cycle in effect at t (index.js airac) */
const DAY = 86400_000, H = 3600_000;
function airac(t = Date.now()) {
  const ref = Date.UTC(2024, 0, 25, 9, 1), period = 28 * DAY;
  const k = Math.floor((t - ref) / period), eff = ref + k * period;
  const y = new Date(eff).getUTCFullYear();
  const first = ref + Math.ceil((Date.UTC(y, 0, 1) - ref) / period) * period;
  const n = Math.round((eff - first) / period) + 1;
  return { cycle: String(y % 100).padStart(2, '0') + String(n).padStart(2, '0'), from: new Date(eff).toISOString(), to: new Date(eff + period).toISOString() };
}
const ymd8 = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');

const { navHealth, navHealthApi, EXE_URL, ADMIN_URL } = await import('../src/navhealth.js');
const { CHECKS, navdataAdmin } = await import('../src/navdata.js');
const { AIPCH } = await import('../src/jpcharts.js');
const { StoreError } = await import('../src/kvread.js');

/* a world where everything is as it should be, 3 days into the AIRAC of 12 Dec 2026 */
const CUR = airac(Date.UTC(2026, 11, 12)), NEXT = airac(Date.parse(CUR.to) + 60_000), PREV = airac(Date.parse(CUR.from) - 60_000);
const T0 = Date.parse(CUR.from) + 3 * DAY;
const EFF = ymd8(Date.parse(CUR.from)), OLD_EFF = ymd8(Date.parse(PREV.from));
const aipIdx = (p, cycles, at) => ({ at, cycles: cycles.map((c) => ({ cycle: c.cycle, eff: c.from, cells: ['16,112'], at, st: {} })) });
const chIdx = (apt, eff, at) => ({ at, apts: { [apt]: [{ eff, n: 1, size: 9, at, by: 'boss' }] } });
const EXT = Object.keys(CHECKS).filter((i) => i !== 'layouts' && i !== 'navproc');
function goodChk(t) {
  const r = {};
  for (const id of Object.keys(CHECKS)) {
    r[id] = id === 'us-charts' ? { cur: airac(t).cycle, curOk: true, next: airac(Date.parse(airac(t).to) + 60_000).cycle, nextOk: true, nextFrom: airac(Date.parse(airac(t).to) + 60_000).from, at: t - H }
      : id.startsWith('ea-') ? { eff: '2026-11-26', n: 12, test: 'XXXX', at: t - H } : { bytes: 100, n: 1, of: 1, at: t - H };
  }
  return { at: t - H, r };
}
function world(o = {}) {
  const at = T0 - 5 * DAY, t = o.t || T0;
  const kv = mkKv({
    'cnaip:v1:idx': aipIdx('cnaip:v1:', [CUR], at), ['cnaip:v1:c:' + CUR.cycle + ':16,112']: { routes: [], fixes: [], navs: [] },
    'jpaip:v1:idx': aipIdx('jpaip:v1:', [CUR], at), ['jpaip:v1:c:' + CUR.cycle + ':16,112']: { routes: [], fixes: [], navs: [] },
    'jpch:v1:idx': chIdx('RJTT', EFF, at), ['jpch:v1:a:RJTT:' + EFF]: { eff: EFF, up: 'uuuuuuuu1', files: [{ i: 0, key: 'ADC', code: 'APD', group: 'Airport diagram', name: 'Aerodrome chart', d: EFF }] },
    'cnch:v1:idx': chIdx('ZBAA', EFF, at), ['cnch:v1:a:ZBAA:' + EFF]: { eff: EFF, files: [{ i: 0, key: '2-1', code: 'APD', group: 'Airport diagram', name: 'Aerodrome chart', d: '' }] },
    'nav:v1:chk': goodChk(t),
    'fir:v2b': '{"t":' + (t - 2 * DAY) + ',"v":{"type":"FeatureCollection","features":[]}}', 'apts:v1:t': String(t - 2 * DAY), 'aero:v1:t': String(t - 2 * DAY),
    'atc:v2:lk': { v: 2, id: 'abc', built: new Date(t - 2 * DAY).toISOString(), n: {}, fir: {} },
    ...(o.kv || {}),
  });
  const r2 = mkR2(['jp/RJTT/' + EFF + '/uuuuuuuu1/0.pdf', 'cn/ZBAA/' + EFF + '/0.pdf']);
  const env = { STORE: kv, CHARTS: r2 };
  if (o.ledger) env.LEDGER = mkLedger({ cnaip: { 'cnaip:v1:idx': kv.json('cnaip:v1:idx') }, jpaip: { 'jpaip:v1:idx': kv.json('jpaip:v1:idx') }, jpch: { 'jpch:v1:idx': kv.json('jpch:v1:idx') }, cnch: { 'cnch:v1:idx': kv.json('cnch:v1:idx') } });
  return { kv, r2, env };
}
const run = (env, t, x = {}) => navHealth(env, { airac, now: t, retryMs: 0, fetch: exeFetch, ...x });
const obsOf = (r, id) => r.obs.find((x) => x.id === id);
const evOf = (r, id) => r.events.filter((e) => e.id === id);
/* keep navCron's readings current, as the hourly cron does (else cron:nav says it stalled) */
const keepChk = (kv, t, edit) => { const c = goodChk(t); if (edit) edit(c.r, t); kv.m.set('nav:v1:chk', JSON.stringify(c)); };

/* ---------------- the probes ---------------- */

await test('all well: every probe answers ok, no incident, nothing told; the state is kept in health:v1:nav', async () => {
  const { kv, r2, env } = world({ ledger: true }); NET.status = 302; NET.asked.length = 0;
  const r = await run(env, T0);
  const ids = r.obs.map((x) => x.id);
  for (const id of ['kv', 'ledger', 'r2:jp', 'r2:cn', 'aip:cn', 'aip:jp', 'sync:cn', 'sync:jp', 'sync:jpch', 'sync:cnch', 'airac:cur', 'airac:next', 'faa', 'cron:nav', 'fir', 'apts', 'aero', 'atc', 'navdata:exe', 'ext:mass', 'ext:openaip', 'ext:us-charts'])
    assert.ok(ids.includes(id), 'probed: ' + id);
  assert.equal(ids.filter((i) => i.startsWith('ext:') && i !== 'ext:mass').length, EXT.length, 'one item per outside source');
  assert.deepEqual(r.obs.filter((x) => x.st !== 'ok').map((x) => x.id + ': ' + x.title), []);
  assert.deepEqual(r.events, []);
  const S = kv.json('health:v1:nav');
  assert.equal(S.v, 1); assert.equal(S.at, T0); assert.ok(Object.values(S.items).every((it) => it.st === 'ok' && !it.since));
  /* A3: the PDF's head, not the PDF; A4: a list of one key, never the cell itself */
  assert.deepEqual(r2.heads.sort(), ['cn/ZBAA/' + EFF + '/0.pdf', 'jp/RJTT/' + EFF + '/uuuuuuuu1/0.pdf']);
  assert.ok(kv.lists.some((l) => l.prefix === 'cnaip:v1:c:' + CUR.cycle + ':' && l.limit === 1));
  assert.ok(!kv.gets.some((k) => /^(cn|jp)aip:v1:c:/.test(k)), 'no cell read');
  /* A12: HEAD, not followed, with a time limit */
  assert.equal(NET.asked.length, 1); assert.equal(NET.asked[0].u, EXE_URL);
  assert.equal(NET.asked[0].init.method, 'HEAD'); assert.equal(NET.asked[0].init.redirect, 'manual'); assert.ok(NET.asked[0].init.signal instanceof AbortSignal);
});

await test('nothing uploaded or built yet (empty KV) is fine: no incident but the airports not built (P2)', async () => {
  const env = { STORE: mkKv(), CHARTS: mkR2([]) };
  const r = await run(env, T0);
  assert.deepEqual(r.obs.filter((x) => x.st !== 'ok' && x.st !== 'unknown').map((x) => x.id), ['apts']);
  assert.equal(obsOf(r, 'r2:jp').detail, 'Nothing in force yet');
  assert.equal(obsOf(r, 'kv').st, 'ok', 'keys not there yet are null, not a failure');
  assert.deepEqual(await AIPCH.jp.probe(env, T0), { ok: true, skipped: true });
});

await test('A1 kv: a KV read that fails is a P0 failure after one more try; what depends on nav:v1:chk is left as it was', async () => {
  const { kv, env } = world(); kv.fail.add('nav:v1:chk');
  const r = await run(env, T0);
  assert.equal(kv.gets.filter((k) => k === 'nav:v1:chk').length, 2, 'asked twice');
  const k = obsOf(r, 'kv'); assert.equal(k.st, 'fail'); assert.equal(k.sev, 'P0'); assert.match(k.detail, /nav:v1:chk/);
  assert.equal(evOf(r, 'kv').length, 1); assert.equal(evOf(r, 'kv')[0].transition, 'open');
  for (const id of ['faa', 'cron:nav', 'ext:mass', 'ext:openaip']) assert.equal(obsOf(r, id).st, 'unknown', id);
  assert.ok(!('faa' in r.items) && !('ext:mass' in r.items), 'not shown as fine either');
});

await test('A1 kv: a value that is not what is kept there (a list for an index) fails too; a read that fails once and then answers does not', async () => {
  const w = world({ kv: { 'jpch:v1:idx': [] } });
  assert.equal(obsOf(await run(w.env, T0), 'kv').st, 'fail');
  const { kv, env } = world(); kv.failOnce.add('nav:v1:chk'); const slept = [];
  const r = await run(env, T0, { retryMs: 3000, sleep: async (ms) => { slept.push(ms); } });
  assert.equal(obsOf(r, 'kv').st, 'ok'); assert.deepEqual(slept, [3000], 'asked again 3 s later'); assert.deepEqual(r.events, []);
});

await test('A2 ledger: the ledger not answering is P0 (docView\'s fall back to KV does not hide it); sync items are left as they were', async () => {
  const { env } = world({ ledger: true }); env.LEDGER.down = true;
  const r = await run(env, T0);
  const l = obsOf(r, 'ledger'); assert.equal(l.st, 'fail'); assert.equal(l.sev, 'P0'); assert.match(l.detail, /ledger \(doc:cnaip\)/);
  for (const id of ['sync:cn', 'sync:jp', 'sync:jpch', 'sync:cnch']) assert.equal(obsOf(r, id).st, 'unknown', id);
  assert.equal(evOf(r, 'ledger').length, 1);
});

await test('A2 ledger: an AIP or chart index that is not one (StoreError, not null) fails; without LEDGER the indexes are KV\'s', async () => {
  const w = world({ kv: { 'jpaip:v1:idx': { cycles: 'nope' } } });
  const r = await run(w.env, T0);
  assert.equal(obsOf(r, 'ledger').st, 'fail'); assert.match(obsOf(r, 'ledger').detail, /Japan AIP data is temporarily unavailable/);
  const ok = await run(world().env, T0);
  assert.equal(obsOf(ok, 'ledger').st, 'ok'); assert.match(obsOf(ok, 'ledger').detail, /No LEDGER binding/);
});

await test('A3 r2: a PDF the index sends pilots to, missing in R2, is P0 (asked twice); R2 not answering too; a list not in KV too', async () => {
  let w = world(); w.r2.objs.delete('jp/RJTT/' + EFF + '/uuuuuuuu1/0.pdf');
  let r = await run(w.env, T0);
  const o = obsOf(r, 'r2:jp'); assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P0'); assert.match(o.detail, /jp\/RJTT\/\d{8}\/uuuuuuuu1\/0\.pdf is not in R2/);
  assert.equal(w.r2.heads.filter((k) => k.startsWith('jp/')).length, 2, 'asked once more');
  assert.equal(obsOf(r, 'r2:cn').st, 'ok');
  w = world(); w.r2.fail = true; r = await run(w.env, T0);
  assert.match(obsOf(r, 'r2:cn').detail, /R2 did not answer/);
  w = world(); w.kv.m.delete('cnch:v1:a:ZBAA:' + EFF); r = await run(w.env, T0);
  assert.equal(obsOf(r, 'r2:cn').st, 'fail'); assert.match(obsOf(r, 'r2:cn').detail, /chart list is not in KV/);
  w = world(); delete w.env.CHARTS; r = await run(w.env, T0);
  assert.match(obsOf(r, 'r2:jp').detail, /not connected/);
});

await test('A3 probe(): a KV error on the chart index throws StoreError (never "nothing uploaded"); only a version in force is probed', async () => {
  const w = world(); w.kv.fail.add('cnch:v1:idx');
  await assert.rejects(AIPCH.cn.probe(w.env, T0), (e) => e instanceof StoreError && e.status === 503);
  const v = world({ kv: { 'jpch:v1:idx': chIdx('RJTT', ymd8(T0 + 9 * DAY), 1) } });
  assert.deepEqual(await AIPCH.jp.probe(v.env, T0), { ok: true, skipped: true }, 'only a version still to come');
  const p = await AIPCH.jp.probe(world().env, T0);
  assert.deepEqual(p, { ok: true, apt: 'RJTT', eff: EFF, key: 'jp/RJTT/' + EFF + '/uuuuuuuu1/0.pdf' });
});

await test('A4 aip: the AIRAC in force with no airway cell in KV is P1, found with a list of one key', async () => {
  const w = world(); w.kv.m.delete('cnaip:v1:c:' + CUR.cycle + ':16,112');
  const r = await run(w.env, T0);
  const o = obsOf(r, 'aip:cn'); assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P1'); assert.match(o.title, new RegExp('AIRAC ' + CUR.cycle + ' is in force but has no airways'));
  assert.equal(obsOf(r, 'aip:jp').st, 'ok');
  w.kv.listFail = true; assert.equal(obsOf(await run(w.env, T0 + H), 'aip:jp').st, 'fail', 'a list that fails is a failure');
});

await test('A5 sync: KV\'s copy serving another AIRAC than the ledger\'s is P1 fail; behind with the same in force is degraded; a fresh change is fine', async () => {
  let w = world({ ledger: true });
  w.env.LEDGER.docs.cnaip['cnaip:v1:idx'] = aipIdx('cnaip:v1:', [CUR], T0 - 2 * H);
  w.kv.m.set('cnaip:v1:idx', JSON.stringify(aipIdx('cnaip:v1:', [PREV], T0 - 9 * DAY)));
  let o = obsOf(await run(w.env, T0), 'sync:cn');
  assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P1'); assert.match(o.detail, new RegExp('ledger has AIRAC ' + CUR.cycle + ' in force, KV serves AIRAC ' + PREV.cycle));
  w = world({ ledger: true }); w.env.LEDGER.docs.jpaip['jpaip:v1:idx'] = { ...w.kv.json('jpaip:v1:idx'), at: T0 - 3 * H };
  o = obsOf(await run(w.env, T0), 'sync:jp'); assert.equal(o.st, 'degraded'); assert.equal(o.sev, 'P1');
  w = world({ ledger: true }); w.env.LEDGER.docs.jpaip['jpaip:v1:idx'] = aipIdx('jpaip:v1:', [CUR], T0 - 5 * 60_000);
  assert.equal(obsOf(await run(w.env, T0), 'sync:jp').st, 'ok', 'KV can be a minute or so behind');
  w = world({ ledger: true }); w.env.LEDGER.docs.jpch['jpch:v1:idx'] = { at: T0 - 2 * H, apts: { RJTT: [{ eff: OLD_EFF, n: 1, size: 9, at: 1 }, { eff: EFF, n: 1, size: 9, at: 1 }], RJAA: [{ eff: EFF, n: 1, size: 9, at: 1 }] } };
  w.kv.m.set('jpch:v1:idx', JSON.stringify({ at: T0 - 9 * DAY, apts: { RJTT: [{ eff: OLD_EFF, n: 1, size: 9, at: 1 }] } }));
  o = obsOf(await run(w.env, T0), 'sync:jpch'); assert.equal(o.st, 'fail'); assert.match(o.detail, /2 aerodromes differ \(ledger \/ KV\): RJAA \d{8} \/ none, RJTT \d{8} \/ \d{8}/);
});

await test('A6 airac:cur: the AIRAC in force not uploaded (China\'s data set has only the one before) is P1', async () => {
  const w = world({ kv: { 'cnaip:v1:idx': aipIdx('cnaip:v1:', [PREV], T0 - 30 * DAY), ['cnaip:v1:c:' + PREV.cycle + ':16,112']: { routes: [] } } });
  const r = await run(w.env, T0);
  const o = obsOf(r, 'airac:cur'); assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P1');
  assert.match(o.title, new RegExp('AIRAC ' + CUR.cycle + ' .* is not uploaded: China · AIP data set$'));
  assert.equal(evOf(r, 'airac:cur')[0].codeFixableHint.split(':')[0], 'manual');
});

await test('A7 airac:next: missing 7–14 days ahead is P2, then 7 days ahead it escalates to P1 at once (same incident)', async () => {
  const t1 = Date.parse(NEXT.from) - 10 * DAY, t2 = Date.parse(NEXT.from) - 5 * DAY;
  const w = world({ t: t1 });
  let r = await run(w.env, t1);
  let e = evOf(r, 'airac:next'); assert.equal(e.length, 1); assert.equal(e[0].transition, 'open'); assert.equal(e[0].sev, 'P2');
  assert.match(e[0].title, new RegExp('AIRAC ' + NEXT.cycle + ' starts in 10 days'));
  keepChk(w.kv, t2); r = await run(w.env, t2);
  e = evOf(r, 'airac:next'); assert.equal(e.length, 1); assert.equal(e[0].transition, 'escalate'); assert.equal(e[0].sev, 'P1');
  assert.equal(e[0].incidentId, 'nav:airac:next:' + t1);
  assert.equal(obsOf(await run(world().env, Date.parse(NEXT.from) - 20 * DAY), 'airac:next').st, 'ok', 'more than 14 days ahead');
});

await test('A8 faa: the AIRAC in force not on the FAA server is P1; the next one 7 days ahead and unpublished is P2; a check that failed says nothing', async () => {
  let w = world(); keepChk(w.kv, T0, (r) => { r['us-charts'].curOk = false; });
  let o = obsOf(await run(w.env, T0), 'faa'); assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P1');
  const t = Date.parse(NEXT.from) - 3 * DAY; w = world({ t }); keepChk(w.kv, t, (r) => { r['us-charts'].nextOk = false; });
  o = obsOf(await run(w.env, t), 'faa'); assert.equal(o.st, 'degraded'); assert.equal(o.sev, 'P2');
  w = world(); keepChk(w.kv, T0, (r) => { r['us-charts'] = { err: 'no answer in time', at: T0 - H }; });
  assert.equal(obsOf(await run(w.env, T0), 'faa').st, 'unknown');
});

await test('A9 derived data: FIR over 14 days, airports missing or over 16, aero over 16, the ATC index over 10 are P2; a KV error is a failure', async () => {
  const w = world({ kv: { 'fir:v2b': '{"t":' + (T0 - 15 * DAY) + ',"v":{}}', 'apts:v1:t': String(T0 - 17 * DAY), 'aero:v1:t': String(T0 - 17 * DAY), 'atc:v2:lk': { v: 2, id: 'x', built: new Date(T0 - 11 * DAY).toISOString() } } });
  let r = await run(w.env, T0);
  for (const id of ['fir', 'apts', 'aero', 'atc']) { const o = obsOf(r, id); assert.equal(o.st, 'degraded', id); assert.equal(o.sev, 'P2', id); }
  const v = world({ kv: { 'fir:v2b': '{"t":' + (T0 - 13 * DAY) + ',"v":{}}', 'apts:v1:t': String(T0 - 15 * DAY), 'aero:v1:t': String(T0 - 15 * DAY), 'atc:v2:lk': { v: 2, id: 'x', built: new Date(T0 - 9 * DAY).toISOString() } } });
  r = await run(v.env, T0);
  for (const id of ['fir', 'apts', 'aero', 'atc']) assert.equal(obsOf(r, id).st, 'ok', id);
  v.kv.m.delete('apts:v1:t'); assert.match(obsOf(await run(v.env, T0), 'apts').title, /not built/);
  v.kv.fail.add('aero:v1:t'); const a = obsOf(await run(v.env, T0), 'aero'); assert.equal(a.st, 'fail'); assert.equal(a.sev, 'P2');
});

await test('A10 cron:nav: a source navCron has not checked for over 12 hours is P1 (navCron stalled)', async () => {
  const w = world(); keepChk(w.kv, T0, (r) => { r['tw-charts'].at = T0 - 13 * H; });
  const o = obsOf(await run(w.env, T0), 'cron:nav');
  assert.equal(o.st, 'fail'); assert.equal(o.sev, 'P1'); assert.match(o.title, /1 of \d+ sources not checked for over 12 h/); assert.match(o.detail, /tw-charts/);
});

await test('A11 ext:openaip: openAIP refusing the key (HTTP 401) is P1 at the first reading', async () => {
  const w = world(); keepChk(w.kv, T0, (r) => { r.openaip = { err: 'openAIP refused the key (HTTP 401)', at: T0 - H }; });
  const r = await run(w.env, T0);
  const e = evOf(r, 'ext:openaip'); assert.equal(e.length, 1); assert.equal(e[0].sev, 'P1'); assert.equal(e[0].transition, 'open');
  assert.match(e[0].codeFixableHint, /OPENAIP_API_KEY/);
});

await test('A11 ext:<id>: one outside source opens P2 only on its second bad reading (the same reading read again is not one), resolves on two good readings', async () => {
  const w = world(); let t = T0;
  const set = (at, err) => keepChk(w.kv, t, (r) => { r['ea-hk'] = err ? { err, at } : { eff: '2026-11-26', n: 9, test: 'VHHH', at }; });
  set(t - H, 'HTTP 500');
  let r = await run(w.env, t); assert.deepEqual(evOf(r, 'ext:ea-hk'), []); assert.equal(r.items['ext:ea-hk'].fails, 1);
  t += H; set(T0 - H, 'HTTP 500'); r = await run(w.env, t); assert.deepEqual(evOf(r, 'ext:ea-hk'), [], 'the same reading an hour later'); assert.equal(r.items['ext:ea-hk'].fails, 1);
  t += H; set(t - 10 * 60_000, 'no answer in time'); r = await run(w.env, t);
  const e = evOf(r, 'ext:ea-hk'); assert.equal(e.length, 1); assert.equal(e[0].sev, 'P2'); assert.equal(e[0].transition, 'open');
  t += H; set(t - 10 * 60_000); r = await run(w.env, t); assert.deepEqual(evOf(r, 'ext:ea-hk'), []);
  t += H; set(T0 + 2 * H + 50 * 60_000); r = await run(w.env, t); assert.deepEqual(evOf(r, 'ext:ea-hk'), [], 'the same good reading again'); assert.equal(r.items['ext:ea-hk'].oks, 1);
  t += H; set(t - 20 * 60_000); r = await run(w.env, t); assert.equal(evOf(r, 'ext:ea-hk')[0].transition, 'resolve');
});

await test('A11 ext:mass: over half of the outside sources down at once is one P0 incident, not one per source', async () => {
  const w = world(), down = EXT.slice(0, Math.floor(EXT.length / 2) + 1);
  keepChk(w.kv, T0, (r) => { for (const i of down) r[i] = { err: 'fetch failed', at: T0 - H }; });
  let r = await run(w.env, T0);
  assert.deepEqual(r.events.map((e) => e.id + ' ' + e.sev + ' ' + e.transition), ['ext:mass P0 open']);
  assert.match(r.events[0].title, new RegExp(down.length + ' of ' + EXT.length + ' outside Nav Data sources fail at once'));
  /* a second bad run: still one incident, and no source of its own */
  keepChk(w.kv, T0 + H, (x) => { for (const i of down) x[i] = { err: 'fetch failed', at: T0 }; });
  r = await run(w.env, T0 + H); assert.deepEqual(r.events, []);
  assert.ok(!Object.keys(r.items).some((k) => k.startsWith('ext:') && k !== 'ext:mass' && r.items[k].since));
  /* a few down is not "at once": each waits for its own two readings */
  const v = world(); keepChk(v.kv, T0, (x) => { for (const i of EXT.slice(0, 3)) x[i] = { err: 'fetch failed', at: T0 - H }; });
  r = await run(v.env, T0); assert.deepEqual(r.events, []); assert.equal(obsOf(r, 'ext:mass').st, 'ok');
});

await test('A12 navdata:exe: the download not answering 2xx/3xx is P2 on the second run in a row; a redirect is fine', async () => {
  const { env } = world(); NET.status = 404;
  let r = await run(env, T0); assert.deepEqual(evOf(r, 'navdata:exe'), []); assert.match(obsOf(r, 'navdata:exe').title, /HTTP 404/);
  r = await run(env, T0 + H); const e = evOf(r, 'navdata:exe'); assert.equal(e.length, 1); assert.equal(e[0].sev, 'P2');
  assert.match(e[0].codeFixableHint, /Build Polaris Navdata/);
  NET.status = 200; NET.throws = true; assert.match(obsOf(await run(env, T0 + 2 * H), 'navdata:exe').title, /does not answer/);
  NET.throws = false; NET.status = 302; assert.equal(obsOf(await run(env, T0 + 3 * H), 'navdata:exe').st, 'ok');
  NET.status = 302;
});

/* ---------------- the incidents ---------------- */

const JPKEY = 'jp/RJTT/' + EFF + '/uuuuuuuu1/0.pdf';
await test('state: a P0 resolves only after two good runs in a row; the events name the same incident; seq only grows', async () => {
  const { kv, r2, env } = world(); r2.objs.delete(JPKEY);
  const r1 = await run(env, T0), open = evOf(r1, 'r2:jp')[0];
  assert.equal(open.transition, 'open'); assert.equal(open.incidentId, 'nav:r2:jp:' + T0); assert.equal(open.adminUrl, ADMIN_URL); assert.equal(open.at, T0);
  assert.deepEqual(Object.keys(open).sort(), ['adminUrl', 'at', 'codeFixableHint', 'detail', 'id', 'incidentId', 'seq', 'sev', 'title', 'transition']);
  r2.objs.add(JPKEY); keepChk(kv, T0 + H);
  const r2r = await run(env, T0 + H); assert.deepEqual(evOf(r2r, 'r2:jp'), [], 'one good run is not enough'); assert.equal(r2r.items['r2:jp'].oks, 1);
  keepChk(kv, T0 + 2 * H); const r3 = await run(env, T0 + 2 * H), res = evOf(r3, 'r2:jp')[0];
  assert.equal(res.transition, 'resolve'); assert.equal(res.incidentId, open.incidentId); assert.equal(res.sev, 'P0'); assert.ok(res.seq > open.seq);
  assert.equal(r3.items['r2:jp'].st, 'ok'); assert.equal(r3.items['r2:jp'].since, 0);
  /* a bad run between good ones starts the count again */
  r2.objs.delete(JPKEY); keepChk(kv, T0 + 3 * H); await run(env, T0 + 3 * H);
  r2.objs.add(JPKEY); keepChk(kv, T0 + 4 * H); await run(env, T0 + 4 * H);
  r2.objs.delete(JPKEY); keepChk(kv, T0 + 5 * H); const rb = await run(env, T0 + 5 * H);
  assert.equal(rb.items['r2:jp'].oks, 0); assert.deepEqual(evOf(rb, 'r2:jp'), [], 'still open: nothing new');
});

await test('state: reminders for the same problem: P0 every 6 h, P1 every 24 h, P2 never; a change of what is wrong is told at once', async () => {
  const w = world({ kv: { 'cnaip:v1:idx': aipIdx('cnaip:v1:', [PREV], T0 - 30 * DAY), ['cnaip:v1:c:' + PREV.cycle + ':16,112']: { routes: [] } } }); w.r2.objs.delete(JPKEY); w.kv.m.delete('apts:v1:t');
  const at = (h) => { keepChk(w.kv, T0 + h * H); return run(w.env, T0 + h * H); };
  const tr = (r) => r.events.filter((e) => ['r2:jp', 'airac:cur', 'apts'].includes(e.id)).map((e) => e.id + ' ' + e.transition).sort();
  assert.deepEqual(tr(await at(0)), ['airac:cur open', 'apts open', 'r2:jp open']);
  assert.deepEqual(tr(await at(1)), []);
  assert.deepEqual(tr(await at(5)), []);
  assert.deepEqual(tr(await at(6)), ['r2:jp reminder']);
  assert.deepEqual(tr(await at(11)), []);
  assert.deepEqual(tr(await at(12)), ['r2:jp reminder']);
  assert.deepEqual(tr(await at(23)), ['r2:jp reminder']);
  assert.deepEqual(tr(await at(24)), ['airac:cur reminder'], 'P1: a day after it opened');
  assert.deepEqual(tr(await at(47)), ['r2:jp reminder']);
  assert.deepEqual(tr(await at(48)), ['airac:cur reminder'], 'P2 (apts) never on its own');
  /* Japan's data set goes missing too: the P1's content changed, told now */
  w.kv.m.set('jpaip:v1:idx', JSON.stringify(aipIdx('jpaip:v1:', [PREV], T0 - 30 * DAY))); w.kv.m.set('jpaip:v1:c:' + PREV.cycle + ':16,112', '{}');
  const r = await at(49); assert.deepEqual(tr(r), ['airac:cur reminder']); assert.match(evOf(r, 'airac:cur')[0].title, /China · AIP data set, Japan · AIP map data/);
});

await test('state: flapping: the 5th open or resolve in 24 h is told once (flapping: true), then nothing until 6 h still, then brought up to date', async () => {
  const { kv, r2, env } = world(); let h = 0;
  const at = (bad) => { if (bad) r2.objs.delete(JPKEY); else r2.objs.add(JPKEY); keepChk(kv, T0 + h * H); return run(env, T0 + (h++) * H).then((r) => evOf(r, 'r2:jp')); };
  const seq = [];
  for (const bad of [1, 0, 0, 1, 0, 0, 1]) seq.push(...(await at(bad)).map((e) => e.transition + (e.flapping ? '!' : '')));
  assert.deepEqual(seq, ['open', 'resolve', 'open', 'resolve', 'open!']);
  assert.ok((await (async () => { const r = kv.json('health:v1:nav'); return r.events.at(-1).detail; })()).includes('[flapping'));
  for (const bad of [0, 0, 1]) assert.deepEqual(await at(bad), [], 'held back while flapping');
  for (let i = 0; i < 5; i++) assert.deepEqual(await at(1), [], 'not still for 6 h yet');
  const e = await at(1);
  assert.deepEqual(e.map((x) => x.transition), ['open'], 'still for 6 h: the incident open now, which the puller has not seen');
  assert.equal(e[0].incidentId, 'nav:r2:jp:' + (T0 + 9 * H));
  assert.equal(kv.json('health:v1:nav').items['r2:jp'].flapping, 0);
});

await test('state: health:v1:mute:<id> keeps the item\'s events back while the state moves on; told once the key is gone', async () => {
  const { kv, r2, env } = world(); r2.objs.delete(JPKEY); kv.m.set('health:v1:mute:r2:jp', '1');
  let r = await run(env, T0);
  assert.deepEqual(evOf(r, 'r2:jp'), []); assert.equal(r.items['r2:jp'].since, T0); assert.equal(r.items['r2:jp'].st, 'fail');
  assert.ok(kv.gets.includes('health:v1:mute:r2:jp'));
  keepChk(kv, T0 + 7 * H); r = await run(env, T0 + 7 * H); assert.deepEqual(evOf(r, 'r2:jp'), [], 'no reminder either');
  kv.m.delete('health:v1:mute:r2:jp'); keepChk(kv, T0 + 8 * H); r = await run(env, T0 + 8 * H);
  assert.deepEqual(evOf(r, 'r2:jp').map((e) => e.transition + ' ' + e.incidentId), ['open nav:r2:jp:' + T0]);
});

await test('state: a record that is not one starts afresh, with seq counting on from the time (a cursor never hides events)', async () => {
  const { kv, r2, env } = world({ kv: { 'health:v1:nav': '{"v":1,"items":[]}' } }); r2.objs.delete(JPKEY);
  const r = await run(env, T0);
  assert.equal(r.events[0].seq, Math.floor(T0 / 1000) + 1);
  kv.fail.add('health:v1:nav');
  await assert.rejects(run(env, T0 + H), /health state cannot be read/);
  assert.equal(kv.puts.filter((k) => k === 'health:v1:nav').length, 1, 'nothing written over a record it could not read');
});

/* ---------------- GET /api/health/navdata ---------------- */

const TOKEN = 'h3alth-t0ken-' + 'x'.repeat(24);
const get = (q = '', auth = 'Bearer ' + TOKEN, method = 'GET') => new Request('https://efb-api.koz8738.com/api/health/navdata' + q, { method, headers: auth ? { Authorization: auth } : {} });
await test('GET /api/health/navdata: 503 while HEALTH_TOKEN is not set; 401 without the right Bearer token; never cached', async () => {
  const { env } = world();
  let res = await navHealthApi(get(), env);
  assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: 'Health endpoint not configured' }); assert.equal(res.headers.get('Cache-Control'), 'no-store');
  env.HEALTH_TOKEN = TOKEN;
  for (const a of [null, 'Bearer', 'Bearer wrong', 'Bearer ' + TOKEN.slice(0, -1), 'Bearer ' + TOKEN + 'x', 'Basic ' + TOKEN, TOKEN]) {
    res = await navHealthApi(get('', a), env);
    assert.equal(res.status, 401, String(a)); assert.deepEqual(await res.json(), { error: 'Unauthorized' }); assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }
  assert.equal((await navHealthApi(get('', 'Bearer ' + TOKEN, 'POST'), env)).status, 405);
  assert.equal((await navHealthApi(get('?since=abc'), env)).status, 400);
  assert.equal((await navHealthApi(get(), env)).status, 200, 'the right token');
});

await test('GET /api/health/navdata: the summary, the items and only the events after ?since=; nothing secret in the answer', async () => {
  const w = world({ kv: { 'cnaip:v1:idx': aipIdx('cnaip:v1:', [PREV], T0 - 30 * DAY), ['cnaip:v1:c:' + PREV.cycle + ':16,112']: { routes: [] } } }); w.r2.objs.delete(JPKEY); w.kv.m.delete('apts:v1:t');
  const SECRETS = { HEALTH_TOKEN: TOKEN, OPENAIP_API_KEY: 'oaip-secret-key-123', VAMSYS_CLIENT_SECRET: 'vamsys-secret-456', SESSION_KEY: 'session-key-789' };
  Object.assign(w.env, SECRETS); w.kv.m.set('admin:v1:roles', JSON.stringify({ people: { 'boss@p.test': 'admin' } }));
  await run(w.env, T0);
  /* something else kept in the record is never passed on */
  const S = w.kv.json('health:v1:nav'); S.secret = 'kv-secret-000'; S.items['r2:jp'].secret = 'kv-secret-000'; S.events[0].secret = 'kv-secret-000'; w.kv.m.set('health:v1:nav', JSON.stringify(S));
  let res = await navHealthApi(get(), w.env); const all = await res.json(), text = JSON.stringify(all);
  assert.equal(res.status, 200); assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(Object.keys(all).sort(), ['at', 'events', 'items', 'ok', 'seq', 'summary']);
  assert.equal(all.ok, false); assert.deepEqual(all.summary, { p0: 1, p1: 1, p2: 1, total: 3 });
  assert.equal(all.items['r2:jp'].incidentId, 'nav:r2:jp:' + T0); assert.equal(all.items.kv.st, 'ok'); assert.equal(all.items.kv.incidentId, null);
  assert.equal(all.events.length, 3); assert.equal(all.seq, Math.max(...all.events.map((e) => e.seq)));
  for (const s of [...Object.values(SECRETS), 'kv-secret-000', 'boss@p.test']) assert.ok(!text.includes(s), 'leaked: ' + s);
  const mid = all.events[0].seq;
  res = await navHealthApi(get('?since=' + mid), w.env); const after = await res.json();
  assert.deepEqual(after.events.map((e) => e.seq), all.events.filter((e) => e.seq > mid).map((e) => e.seq)); assert.equal(after.events.length, 2);
  assert.deepEqual((await (await navHealthApi(get('?since=' + all.seq), w.env)).json()).events, []);
  w.kv.fail.add('health:v1:nav'); res = await navHealthApi(get(), w.env);
  assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: 'Health state is unavailable' });
});

await test('index.js: the route answers through the Worker, and the hourly cron runs the health check after the Nav Data checks', async () => {
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  const realFetch = globalThis.fetch; globalThis.fetch = async () => new Response('not here (test)', { status: 404 });
  try {
    const Worker = (await import('../src/index.js')).default;
    const kv = mkKv();
    let res = await Worker.fetch(get(), { STORE: kv }, { waitUntil() {} });
    assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: 'Health endpoint not configured' });
    res = await Worker.fetch(get('/'), { STORE: kv, HEALTH_TOKEN: TOKEN }, { waitUntil() {} });
    assert.equal(res.status, 200); assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'no CORS');
    const ps = []; await Worker.scheduled({ cron: '7 * * * *', scheduledTime: Date.now() }, { STORE: kv }, { waitUntil: (p) => ps.push(p) });
    assert.equal(ps.length, 2, 'still two: the health check follows navCron in the same promise');
    await Promise.allSettled(ps);
    const S = kv.json('health:v1:nav'); assert.ok(S && S.v === 1 && S.at > 0, 'the health record was written');
    assert.ok(kv.gets.indexOf('nav:v1:chk') < kv.gets.lastIndexOf('health:v1:nav'), 'after navCron read its record');
    assert.ok(S.items.kv && S.items['cron:nav'], 'probed');
  } finally { globalThis.fetch = realFetch; }
});

/* ---------------- the Nav Data page fixes ---------------- */

const page = async (env) => {
  const d = { airac, twEdition: async () => { throw new Error('no (test)'); }, major: async () => ({ airports: [] }), layouts: async () => ({ airports: [] }), ea: {} };
  const res = await navdataAdmin(new Request('https://efb-api.koz8738.com/admin/api/navdata'), '/admin/api/navdata', env, d, 'boss@p.test');
  assert.equal(res.status, 200); return (await res.json()).src;
};
await test('Nav Data page: the airports warn once over 16 days old (they are kept 30, so the old 30-day warning never showed)', async () => {
  const now = Date.now();
  let card = (await page({ STORE: mkKv({ 'apts:v1:t': String(now - 17 * DAY) }) })).find((s) => s.id === 'apts');
  assert.equal(card.state, 'warn'); assert.match(card.line, /Not rebuilt for 17 days/);
  card = (await page({ STORE: mkKv({ 'apts:v1:t': String(now - 15 * DAY) }) })).find((s) => s.id === 'apts');
  assert.equal(card.state, 'ok');
});

await test('Nav Data page: a chart card is bad when the AIRAC in force is not uploaded, as the AIP cards are', async () => {
  const now = Date.now(), cur = airac(now), prev = airac(Date.parse(cur.from) - 60_000);
  const env = (eff) => ({ STORE: mkKv({ 'jpch:v1:idx': chIdx('RJTT', eff, now - DAY), 'cnch:v1:idx': chIdx('ZBAA', eff, now - DAY) }), CHARTS: mkR2([]) });
  let src = await page(env(ymd8(Date.parse(prev.from))));
  for (const id of ['jp-charts', 'cn-charts']) {
    const c = src.find((s) => s.id === id);
    assert.equal(c.state, 'bad', id); assert.match(c.line, new RegExp('^AIRAC ' + cur.cycle + ' is not uploaded: pilots still get the charts of before it'));
    assert.ok(c.rows.some((r) => r[0] === 'In use'), 'the card still shows what is there');
  }
  src = await page(env(ymd8(Date.parse(cur.from))));
  for (const id of ['jp-charts', 'cn-charts']) assert.notEqual(src.find((s) => s.id === id).state, 'bad', id);
  src = await page({ STORE: mkKv(), CHARTS: mkR2([]) });
  assert.equal(src.find((s) => s.id === 'jp-charts').state, 'off', 'nothing uploaded yet: off, as before');
});

await test('node --check: the files this changed', async () => {
  const { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  for (const f of ['navhealth.js', 'navdata.js', 'jpcharts.js', 'index.js']) execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../src/' + f, import.meta.url))], { stdio: 'pipe' });
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));

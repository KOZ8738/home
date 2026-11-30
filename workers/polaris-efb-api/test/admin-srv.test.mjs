/* The admin review's server fixes (Dec 2026), one test or more per fix. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/admin-srv.test.mjs
   1. Nav Data: a source id is only one of the checks' own names ("constructor" kept every secret in nav:v1:chk), and a
      record polluted so is cleaned on the next write.
   2. Charts: a re-upload goes to a folder of its own and the commit switches the list, so a pilot never opens one chart
      under another's name, before, during or after; an upload that fails changes nothing; the old folder goes later.
   3. Documents: the index through the ledger (a cover arriving while someone renames keeps both), ver and base/409,
      the room counted on every piece, the sweep never deleting a recent cover, old pieces kept until the commit.
   4. The chart and AIRAC indexes through the ledger: two commits at once both stay.
   5. AIP data set: Content-Length checked before reading, cells only in the region's box, the index only once every
      part is kept.
   6. ver and base/409: an AOC message's wording, a task (and who on it is kept from a form that did not change it),
      the broadcast desk's settings.
   7. Calendar: /admin reads the ledger's, and an entry's ver and base/409; Flight Watch reads the ledger's.
   8. The JSON type check anchored everywhere in these modules.
   R2 (the second review): a task's edit after its person moved or left; two uploads of one document's version; what
      a change lets go kept while KV's copy of the index is behind (documents, charts, the AIP data set).
   The ledger runs its own code over a stand-in storage; KV, R2 and the crew object are stood in for; time is the test's. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let NOW = Date.UTC(2026, 11, 1, 12, 0);
const realNow = Date.now; Date.now = () => NOW;
const warned = []; const realWarn = console.warn; console.warn = (...a) => { warned.push(a.join(' ')); };
process.removeAllListeners('warning');   // (node:sqlite's "experimental" note)

let passed = 0;
async function test(name, fn) {
  NOW += 61_000;
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV: frozen keys answer what they held when frozen (a location whose copy is behind); fail / failPut throw ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])), meta = new Map();
  const kv = {
    m, meta, ttl: new Map(), frozen: new Map(), fail: new Set(), failPut: new Set(), puts: [], dels: [],
    freeze(k) { kv.frozen.set(k, m.get(k)); },
    async get(k, t) {
      const v = kv.frozen.has(k) ? kv.frozen.get(k) : m.get(k);
      if (kv.fail.has(k)) throw new Error('KV GET failed (test)');
      if (v == null) return null;
      const type = typeof t === 'string' ? t : t && t.type;
      return type === 'json' ? JSON.parse(v) : type === 'arrayBuffer' ? new TextEncoder().encode(v).buffer : v;
    },
    async put(k, v, o) {
      if (kv.failPut.has(k)) throw new Error('KV PUT failed (test)');
      kv.puts.push(k); m.set(k, typeof v === 'string' ? v : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? new TextDecoder().decode(v) : String(v));
      if (o && o.metadata) meta.set(k, o.metadata); else meta.delete(k);
      if (o && o.expirationTtl) kv.ttl.set(k, o.expirationTtl); else kv.ttl.delete(k);
    },
    async getWithMetadata(k, t) { const value = await kv.get(k, t); return { value, metadata: value == null ? null : meta.get(k) || null }; },
    async delete(k) { kv.dels.push(k); m.delete(k); meta.delete(k); kv.ttl.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, ...(meta.has(name) ? { metadata: meta.get(name) } : {}) })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const { OpsLedger } = await import('../src/ledger.js');
function mkLedger(env) {
  const L = { objs: new Map(), down: false };
  const obj = (name) => {
    if (!L.objs.has(name)) {
      const store = new Map(), storage = {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); },
        setAlarm: async () => {}, delete: async (k) => { store.delete(k); },
      };
      L.objs.set(name, { store, o: new OpsLedger({ storage }, env) });
    }
    return L.objs.get(name);
  };
  L.obj = obj;
  L.ns = { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => (L.down ? new Response('{"error":"down (test)"}', { status: 503 }) : obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body }))) }) };
  return L;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
const mkCrew = () => ({ idFromName: () => 'crew', get: () => ({ fetch: async () => jsonResp({ ok: true, acks: {} }) }) });
/* a world: KV with these keys, and (ledger: true) the ops ledger, seeded from KV on first use */
function world(init = {}, { ledger = true } = {}) {
  const kv = mkKv(init), env = { STORE: kv, CREW: mkCrew() };
  if (!ledger) return { kv, env };
  const L = mkLedger(env); env.LEDGER = L.ns;
  /* settle: past the seed's wait, each object's alarm run, so KV has the ledger's copy (as a minute and a half later) */
  const settle = async () => { NOW += 91_000; for (const [, x] of L.objs) await x.o.alarm(); };
  return { kv, env, L, settle, part: (doc, k) => structuredClone(L.obj('doc:' + doc).store.get('p:' + k)) };
}
/* R2, stood in for: objects with the time they were uploaded */
function mkR2() {
  const r2 = { objs: new Map(), deleted: [],
    async put(k, v) { r2.objs.set(k, { body: typeof v === 'string' ? v : new TextDecoder().decode(v), uploaded: new Date(NOW) }); },
    async head(k) { return r2.objs.has(k) ? { key: k } : null; },
    async get(k) { const o = r2.objs.get(k); return o ? { body: o.body } : null; },
    async list({ prefix }) { return { objects: [...r2.objs.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, uploaded: o.uploaded })), truncated: false }; },
    async delete(ks) { for (const k of [].concat(ks)) { r2.deleted.push(k); r2.objs.delete(k); } } };
  return r2;
}
const ORIGIN = 'https://efb-api.example';
const post = (path, body, method = 'POST') => new Request(ORIGIN + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

/* ================= 1. Nav Data ================= */
const { navdataAdmin, navCheck, isCheck } = await import('../src/navdata.js');
await test('1 Nav Data: "constructor", "__proto__", "toString" are no source (400, nothing kept); a record holding the Worker\'s variables is cleaned on the next write', async () => {
  const SECRET = 'sk-test-not-a-real-secret';
  const { kv, env } = world({}, { ledger: false }); env.OPENAIP_API_KEY = SECRET;
  const d = { layouts: async () => ({ airports: [{ icao: 'KSFO', layoutAt: NOW }] }) };
  for (const body of [{ id: 'constructor' }, { ids: ['__proto__'] }, { id: 'toString' }, { ids: ['layouts', 'hasOwnProperty'] }]) {
    const r = await navdataAdmin(post('/admin/api/navdata/check', body), '/admin/api/navdata/check', env, d, 'boss@p.test');
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(kv.m.has('nav:v1:chk'), false, 'nothing kept');
  assert.equal(isCheck('constructor'), false); assert.equal(isCheck('layouts'), true);
  /* what the bug kept: every variable of the Worker under r.constructor (and junk beside it) */
  kv.m.set('nav:v1:chk', JSON.stringify({ at: 5, r: { constructor: { ...env, STORE: 'x', OPENAIP_API_KEY: SECRET, at: 5 }, __proto__x: { a: 1 }, layouts: { n: 0, at: 1 } }, leak: SECRET }));
  await navCheck(env, d, ['layouts']);
  const raw = kv.m.get('nav:v1:chk'), chk = JSON.parse(raw);
  assert.doesNotMatch(raw, new RegExp(SECRET), 'the secret is gone from KV');
  assert.deepEqual(Object.keys(chk.r), ['layouts']); assert.deepEqual(Object.keys(chk).sort(), ['at', 'r']);
  assert.equal(chk.r.layouts.n, 1, 'the check itself ran and was kept');
});

/* ================= 2. Charts: re-uploads in a folder of their own ================= */
const { jpChartsAdmin, jpChartPdf, jpChartsList } = await import('../src/jpcharts.js');
const putPdf = async (env, i, text, up) => { const path = '/admin/api/navdata/jpcharts/put', q = '?apt=RJTT&eff=20261126&i=' + i + (up ? '&up=' + up : '');
  const r = await jpChartsAdmin(new Request(ORIGIN + path + q, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-' + text }), path, env, 'boss@p.test'); return { status: r.status, j: await r.json() }; };
const commit = async (env, files, up) => { const path = '/admin/api/navdata/jpcharts/commit', r = await jpChartsAdmin(post(path, { apt: 'RJTT', eff: '20261126', ...(up !== undefined ? { up } : {}), files }), path, env, 'boss@p.test'); return { status: r.status, j: await r.json() }; };
const chart = async (env, key) => { const r = await jpChartPdf(new URL(ORIGIN + '/api/efb/chart-pdf?cycle=JP20261126&file=RJTT/' + key), env, {}, { u: 'PAW0006' }); return r.status === 200 ? r.text() : r.status; };
const ADC = 'RJTT__ADC_20261126.pdf', GMC = 'RJTT__GMC (ALL)_20261126.pdf';

await test('2 charts: sending an aerodrome again never changes what pilots open until the commit, which switches every chart at once; a failed upload changes nothing; the old folder goes later', async () => {
  const { kv, env, settle } = world(); env.CHARTS = mkR2();
  /* the first upload (up: aaaaaaaa1) */
  for (const [i, t] of [[0, 'A-ADC'], [1, 'A-GMC']]) assert.equal((await putPdf(env, i, t, 'aaaaaaaa1')).status, 200);
  assert.equal((await commit(env, [{ i: 0, file: ADC, s: 9 }, { i: 1, file: GMC, s: 9 }], 'aaaaaaaa1')).status, 200);
  await settle();   // (pilots read the index's KV copy)
  assert.equal(await chart(env, 'ADC'), '%PDF-A-ADC'); assert.equal(await chart(env, 'GMC (ALL)'), '%PDF-A-GMC');
  /* the next AIP: the same aerodrome, its files in another order. Before: the PDFs went over jp/RJTT/20261126/0.pdf,
     so the Aerodrome chart opened the GMC from the moment it arrived */
  for (const [i, t] of [[0, 'B-GMC'], [1, 'B-ADC']]) assert.equal((await putPdf(env, i, t, 'bbbbbbbb2')).status, 200);
  assert.equal(await chart(env, 'ADC'), '%PDF-A-ADC', 'still the chart of its name while the upload goes on');
  /* a commit that finds a PDF missing: 409, nothing switched */
  assert.equal((await commit(env, [{ i: 0, file: GMC, s: 9 }, { i: 1, file: ADC, s: 9 }, { i: 2, file: 'RJTT__SID (ABC)_20261126.pdf', s: 9 }], 'bbbbbbbb2')).status, 409);
  assert.equal(await chart(env, 'ADC'), '%PDF-A-ADC'); assert.equal(await chart(env, 'GMC (ALL)'), '%PDF-A-GMC');
  const c = await commit(env, [{ i: 0, file: GMC, s: 9 }, { i: 1, file: ADC, s: 9 }], 'bbbbbbbb2');
  assert.equal(c.status, 200);
  assert.equal(await chart(env, 'ADC'), '%PDF-B-ADC'); assert.equal(await chart(env, 'GMC (ALL)'), '%PDF-B-GMC');
  const L = kv.json('jpch:v1:a:RJTT:20261126');
  assert.equal(L.up, 'bbbbbbbb2'); assert.deepEqual(L.old.map((o) => o.up), ['aaaaaaaa1']);
  assert.ok(env.CHARTS.objs.has('jp/RJTT/20261126/aaaaaaaa1/0.pdf'), 'the folder replaced is kept a while (a list read a moment before)');
  /* two hours on, the next commit of this aerodrome and date drops it, and an upload never committed once two days old */
  await putPdf(env, 0, 'X', 'zzzzzzzz9');
  NOW += 2 * 86400_000 + 3600_000;
  for (const [i, t] of [[0, 'C-ADC'], [1, 'C-GMC']]) await putPdf(env, i, t, 'cccccccc3');
  assert.equal((await commit(env, [{ i: 0, file: ADC, s: 9 }, { i: 1, file: GMC, s: 9 }], 'cccccccc3')).status, 200);
  const keys = [...env.CHARTS.objs.keys()].sort();
  assert.deepEqual(keys, ['jp/RJTT/20261126/bbbbbbbb2/0.pdf', 'jp/RJTT/20261126/bbbbbbbb2/1.pdf', 'jp/RJTT/20261126/cccccccc3/0.pdf', 'jp/RJTT/20261126/cccccccc3/1.pdf']);
  assert.equal((await jpChartsList('RJTT', env, { u: 'PAW0006' })).charts.length, 2);
});

await test('2 charts: a page from before (no up): its first list goes to the folder of old as before; once there is a list, a put lands in a new folder (its up answered) and a commit without up is refused', async () => {
  const { kv, env, settle } = world(); env.CHARTS = mkR2();
  let p = await putPdf(env, 0, 'A-ADC'); assert.equal(p.status, 200); assert.equal(p.j.up, undefined);
  assert.equal((await commit(env, [{ i: 0, file: ADC, s: 9 }])).status, 200);
  await settle();
  assert.equal(await chart(env, 'ADC'), '%PDF-A-ADC');
  p = await putPdf(env, 0, 'B-GMC'); assert.equal(p.status, 200); assert.match(p.j.up, /^[a-z0-9]{8,24}$/);
  assert.equal(env.CHARTS.objs.get('jp/RJTT/20261126/0.pdf').body, '%PDF-A-ADC', 'the PDF in use is not written over');
  const c = await commit(env, [{ i: 0, file: GMC, s: 9 }]);
  assert.equal(c.status, 409); assert.match(c.j.error, /reload/);
  assert.equal(await chart(env, 'ADC'), '%PDF-A-ADC');
  /* a page that sends the up it was given on goes on */
  assert.equal((await commit(env, [{ i: 0, file: GMC, s: 9 }], p.j.up)).status, 200);
  assert.equal(await chart(env, 'GMC (ALL)'), '%PDF-B-GMC'); assert.equal(kv.json('jpch:v1:a:RJTT:20261126').old[0].up, '');
});

/* ================= 3. Documents ================= */
const { docsAdmin } = await import('../src/docs.js');
const DIDX = 'docs:v1:index', MB = 1048576;
const docsCall = async (env, path, { method = 'GET', body, ct, q = '' } = {}) => {
  const u = new URL(ORIGIN + path + q), headers = ct ? { 'Content-Type': ct } : body !== undefined && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {};
  const r = await docsAdmin(new Request(u, { method, headers, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body) }), u, path, env, 'ops@example.test', null);
  return { status: r.status, j: r.headers.get('Content-Type') && r.headers.get('Content-Type').startsWith('application/json') ? await r.json() : null };
};
const D1 = { id: 'doc00001', title: 'SOP', folder: 'Ops', v: 1, n: 1, size: 9, cover: false, t: 1000 };

await test('3 documents: the sweep deletes only covers a day old that the ledger\'s index lacks: a cover just written for an upload under way stays, one without its time is given one', async () => {
  const { kv, env } = world({ [DIDX]: [D1] });
  kv.m.set('docs:v1:c:doc00001:1', 'live'); kv.meta.set('docs:v1:c:doc00001:1', { t: NOW - 5 * 86400_000 });
  kv.m.set('docs:v1:c:newdoc01:1', 'under way'); kv.meta.set('docs:v1:c:newdoc01:1', { t: NOW - 60_000 });
  kv.m.set('docs:v1:c:gonedoc1:3', 'left'); kv.meta.set('docs:v1:c:gonedoc1:3', { t: NOW - 2 * 86400_000 });
  kv.m.set('docs:v1:c:olddoc01:2', 'from before');
  assert.equal((await docsCall(env, '/admin/api/docs')).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(kv.m.has('docs:v1:c:doc00001:1')); assert.ok(kv.m.has('docs:v1:c:newdoc01:1'), 'an upload under way keeps its cover');
  assert.equal(kv.m.has('docs:v1:c:gonedoc1:3'), false, 'a day old and in no document: gone');
  assert.ok(kv.m.has('docs:v1:c:olddoc01:2') && kv.meta.get('docs:v1:c:olddoc01:2').t === NOW, 'stamped now: it goes a day later');
});

await test('3 documents: through the ledger, a cover arriving while someone renames the document keeps both (KV a minute behind is never written back)', async () => {
  const { kv, env, part } = world({ [DIDX]: [D1] });
  kv.freeze(DIDX);   // KV's copy as another location still has it
  assert.equal((await docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'SOP rev 2', folder: 'Ops' } })).status, 200);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
  assert.equal((await docsCall(env, '/admin/api/docs/cover', { method: 'POST', body: jpeg, ct: 'image/jpeg', q: '?id=doc00001&v=1' })).status, 200);
  const d = part('docs', DIDX)[0];
  assert.equal(d.title, 'SOP rev 2'); assert.equal(d.cover, true);
  const g = await docsCall(env, '/admin/api/docs');
  assert.equal(g.j.docs[0].title, 'SOP rev 2', '/admin reads the ledger\'s'); assert.equal(g.j.docs[0].cover, true);
});

await test('3 documents: ver and base: a save on what the page opened goes; one after another change is 409 with the document as it is now, nothing changed', async () => {
  const { env, part } = world({ [DIDX]: [D1] });
  const v0 = (await docsCall(env, '/admin/api/docs')).j.docs[0].ver;
  assert.equal(v0, 1000, 'a document from before: the time of its last change');
  const a = await docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'By A', base: v0 } });
  assert.equal(a.status, 200); assert.ok(a.j.doc.ver > v0);
  const b = await docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'By B', base: v0 } });
  assert.equal(b.status, 409); assert.match(b.j.error, /Someone else changed this document/); assert.equal(b.j.current.title, 'By A'); assert.equal(b.j.current.ver, a.j.doc.ver);
  assert.equal(part('docs', DIDX)[0].title, 'By A');
  assert.equal((await docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'Old page' } })).status, 200, 'without base: as before');
});

await test('3 documents: the room is counted on every piece (a piece sent without the first one is refused when it would not fit)', async () => {
  const { env } = world({ [DIDX]: [{ ...D1, size: 680 * MB }] });
  const piece = (i, size) => docsCall(env, '/admin/api/docs/piece', { method: 'POST', body: new Uint8Array(1024).fill(37), ct: 'application/octet-stream', q: '?id=newdoc01&v=1&i=' + i + '&size=' + size + '&up=upload001' });
  assert.equal((await piece(1, 30 * MB)).status, 413, 'piece 1 of a 30 MB file: no room (680 + 30 > 700)');
  assert.equal((await piece(3, 20 * MB)).status, 400, 'a 20 MB file has three pieces');
  assert.equal((await piece(1, 9 * MB)).status, 200);
});

await test('3 documents: replacing a file: the old version\'s pieces go only once the index is committed, and KV\'s copy of it too (the ledger down: 503, the version in use whole); another upload\'s pieces are not this one\'s', async () => {
  const { kv, env, L, part, settle } = world({ [DIDX]: [{ ...D1, size: 5 }] });
  await docsCall(env, '/admin/api/docs'); await settle();   // the ledger seeded, and its KV copy caught up
  kv.m.set('docs:v1:f:doc00001:1:0', 'old!!'); kv.meta.set('docs:v1:f:doc00001:1:0', { s: 5, t: 1 });
  kv.m.set('docs:v1:f:doc00001:2:upload002:0', 'new!!'); kv.meta.set('docs:v1:f:doc00001:2:upload002:0', { s: 5, t: NOW, up: 'upload002' });
  const fin = (up) => docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'SOP', file: { v: 2, size: 5, n: 1, name: 'sop.pdf', up } } });
  L.down = true;
  assert.equal((await fin('upload002')).status, 503);
  assert.ok(kv.m.has('docs:v1:f:doc00001:1:0'), 'the version in use is whole');
  L.down = false;
  const x = await fin('upload003'); assert.equal(x.status, 400, 'upload003 sent no pieces: upload002\'s are not taken for it'); assert.match(x.j.error, /not complete/);
  assert.equal((await fin('upload002')).status, 200);
  assert.equal(part('docs', DIDX)[0].v, 2); assert.equal(part('docs', DIDX)[0].upId, 'upload002');
  assert.equal(kv.m.has('docs:v1:f:doc00001:1:0'), false, 'KV\'s copy had it: deleted at once'); assert.ok(kv.m.has('docs:v1:f:doc00001:2:upload002:0'));
});
/* ================= 4. the chart and AIRAC indexes through the ledger ================= */
await test('4 chart index: two commits of different aerodromes, each read from a KV copy behind, both stay (the ledger\'s index), and /admin shows both', async () => {
  const { kv, env, part } = world({ 'jpch:v1:idx': { at: 1, apts: { RJAA: [{ eff: '20261126', n: 1, size: 9, at: 1, by: 'x' }] } } }); env.CHARTS = mkR2();
  kv.freeze('jpch:v1:idx');
  for (const apt of ['RJTT', 'RJBB']) {
    const path = '/admin/api/navdata/jpcharts/put';
    await jpChartsAdmin(new Request(ORIGIN + path + '?apt=' + apt + '&eff=20261126&i=0&up=uuuuuuuu1', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-x' }), path, env, 'boss@p.test');
    const r = await jpChartsAdmin(post('/admin/api/navdata/jpcharts/commit', { apt, eff: '20261126', up: 'uuuuuuuu1', files: [{ i: 0, file: apt + '__ADC_20261126.pdf', s: 9 }] }), '/admin/api/navdata/jpcharts/commit', env, 'boss@p.test');
    assert.equal(r.status, 200);
  }
  assert.deepEqual(Object.keys(part('jpch', 'jpch:v1:idx').apts).sort(), ['RJAA', 'RJBB', 'RJTT']);
  const g = await jpChartsAdmin(new Request(ORIGIN + '/admin/api/navdata/jpcharts'), '/admin/api/navdata/jpcharts', env, 'boss@p.test');
  assert.deepEqual(Object.keys((await g.json()).apts).sort(), ['RJAA', 'RJBB', 'RJTT']);
});

/* ================= 5. AIP data set ================= */
const { cnAdmin } = await import('../src/cnaip.js');
const CNI = 'cnaip:v1:idx';
const upload = (pub, cells) => ({ meta: { pub, eff: new Date(NOW + 36 * 86400_000).toISOString(), product: 'AIP-DS', issue: 'x' }, apt: { ZGSZ: { n: 'Shenzhen' } }, asp: { type: 'FeatureCollection', features: [] }, cells });
const cnUp = async (env, b) => { const r = await cnAdmin(post('/admin/api/navdata/cn', b), '/admin/api/navdata/cn', env, 'boss@p.test'); return { status: r.status, j: await r.json() }; };

await test('5 AIP data set: over 12 MB by its Content-Length is 413 without the body being read', async () => {
  const { env } = world();
  let read = false;
  const req = { method: 'POST', headers: new Headers({ 'Content-Type': 'application/json', 'Content-Length': '13000000' }), text: async () => { read = true; return '{}'; }, json: async () => { read = true; return {}; } };
  const r = await cnAdmin(req, '/admin/api/navdata/cn', env, 'boss@p.test');
  assert.equal(r.status, 413); assert.equal(read, false);
});

await test('5 AIP data set: cells outside the region\'s box are not kept; a part that cannot be kept stops the upload before the index names it; two uploads at once both stay in the index', async () => {
  const { kv, env, part } = world();
  const cell = { routes: [], fixes: [], navs: [] };
  let r = await cnUp(env, upload('202613', { '16,112': cell, '64,0': cell, '-40,-80': cell }));
  assert.equal(r.status, 200); assert.deepEqual(part('cnaip', CNI).cycles[0].cells, ['16,112']);
  assert.equal([...kv.m.keys()].some((k) => /c:2613:(64,0|-40,-80)$/.test(k)), false, 'nothing kept outside China\'s box');
  assert.equal((await cnUp(env, upload('202614', { '64,0': cell }))).status, 400, 'only cells outside: no airways');
  kv.failPut.add('cnaip:v1:c:2701:24,112');
  r = await cnUp(env, upload('202701', { '16,112': cell, '24,112': cell }));
  assert.equal(r.status, 503); assert.match(r.j.error, /nothing was changed/);
  assert.deepEqual(part('cnaip', CNI).cycles.map((c) => c.cycle), ['2613'], 'the index does not name a half-kept upload');
  kv.failPut.clear(); kv.freeze(CNI);
  assert.equal((await cnUp(env, upload('202701', { '16,112': cell }))).status, 200);
  assert.deepEqual(part('cnaip', CNI).cycles.map((c) => c.cycle), ['2613', '2701']);
});

/* ================= 6. ver and base/409 ================= */
const { aocTplAdmin } = await import('../src/aoctpl.js');
await test('6 AOC wording: each message has its ver; a save on what was opened goes, one after another save of the same message is 409 with the wording now; another message is not held up', async () => {
  const { env } = world({ 'aoc:v1:tpl': { at: 1, by: 'x', m: {} } });
  const call = async (path, b) => { const r = await aocTplAdmin(b ? post(path, b) : new Request(ORIGIN + path), path, env, 'ops@example.test'); return { status: r.status, j: await r.json() }; };
  const g = await call('/admin/api/aoctpl');
  assert.equal(g.j.tpl.rel.ver, 0); assert.equal(g.j.tpl.gate.ver, 0);
  const rel = (title, base) => call('/admin/api/aoctpl', { kind: 'rel', v: 2, fields: { ...g.j.tpl.rel, title }, base });
  const a = await rel('BY A', 0); assert.equal(a.status, 200); assert.ok(a.j.fields.ver > 0);
  const b = await rel('BY B', 0); assert.equal(b.status, 409); assert.match(b.j.error, /Someone else saved/); assert.equal(b.j.current.fields.title, 'BY A'); assert.equal(b.j.current.fields.ver, a.j.fields.ver);
  assert.equal((await call('/admin/api/aoctpl', { kind: 'gate', v: 2, fields: g.j.tpl.gate, base: 0 })).status, 200, 'the gate message: its own ver');
  assert.equal((await rel('BY B', a.j.fields.ver)).status, 200);
  assert.equal((await call('/admin/api/aoctpl', { kind: 'constructor', v: 2, fields: {} })).status, 400, 'no such message');
  assert.equal((await call('/admin/api/aoctpl/preview', { kind: '__proto__' })).status, 400);
});

const { Taskboard } = await import('../src/tasks.js');
const { DatabaseSync } = await import('node:sqlite');
function mkBoard() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...b) { const s = db.prepare(q), rows = /^\s*SELECT/i.test(q) ? s.all(...b) : (s.run(...b), []); return { toArray: () => rows }; } };
  const t = new Taskboard({ storage: { sql } });
  return async (a) => { const r = await t.fetch(new Request('https://tasks/', { method: 'POST', body: JSON.stringify(a) })); return { status: r.status, j: await r.json() }; };
}
await test('6 tasks: ver counts the edit form\'s changes; an edit on a stale form is 409 with the task now; who is kept when the form leaves it out, and a note does not count', async () => {
  const call = mkBoard(), ppl = { 'a@p.test': 'ops', 'b@p.test': 'ops', 'c@p.test': 'crew' }, depts = ['ops', 'crew', 'admin'];
  const t = (await call({ op: 'new', title: 'Brief', dept: 'ops', who: '', by: 'boss@p.test', ppl, depts })).j.task;
  assert.equal(t.ver, 0);
  /* b takes it (who changes: ver 1), then a note (ver stays) */
  assert.equal((await call({ op: 'who', id: t.id, who: 'b@p.test', by: 'b@p.test', ppl })).j.task.ver, 1);
  assert.equal((await call({ op: 'note', id: t.id, text: 'on it', by: 'b@p.test' })).j.task.ver, 1);
  /* the publisher's form, opened before b took it, sends who '' with its old ver: refused */
  const x = await call({ op: 'edit', id: t.id, title: 'Brief v2', dept: 'ops', who: '', base: 0, by: 'boss@p.test', ppl, depts });
  assert.equal(x.status, 409); assert.match(x.j.error, /Someone else changed this task/); assert.equal(x.j.current.who, 'b@p.test'); assert.equal(x.j.current.ver, 1);
  /* a form that leaves who out keeps b on it */
  const y = await call({ op: 'edit', id: t.id, title: 'Brief v2', dept: 'ops', base: 1, by: 'boss@p.test', ppl, depts });
  assert.equal(y.status, 200); assert.equal(y.j.task.who, 'b@p.test'); assert.equal(y.j.task.title, 'Brief v2'); assert.equal(y.j.task.ver, 2);
  /* moved to a department b is not in, who left out: nobody on it (not an error) */
  const z = await call({ op: 'edit', id: t.id, title: 'Brief v2', dept: 'crew', base: 2, by: 'boss@p.test', ppl, depts });
  assert.equal(z.status, 200); assert.equal(z.j.task.who, ''); assert.equal(z.j.task.dept, 'crew');
});

const { LiveDesk } = await import('../src/desk.js');
await test('6 broadcast desk: the settings carry ver; a Save with an older base is 409 with the settings now, nothing changed; without base, as before', async () => {
  const store = new Map(), ctx = { storage: { get: async (k) => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); } }, getWebSockets: () => [], setWebSocketAutoResponse() {} };
  const desk = new LiveDesk(ctx, {});
  const cfg = async (b) => { const r = await desk.fetch(new Request('https://desk/cfg', { method: 'POST', body: JSON.stringify({ who: 'dir@p.test', ...b }) })); return { status: r.status, j: await r.json() }; };
  const s0 = await (await desk.fetch(new Request('https://desk/state?role=dir'))).json();
  const v0 = s0.cfg.ver;
  const a = await cfg({ cfg: { title: 'By A' }, base: v0 }); assert.equal(a.status, 200); assert.equal(a.j.cfg.ver, v0 + 1);
  const b = await cfg({ cfg: { title: 'By B' }, base: v0 }); assert.equal(b.status, 409); assert.equal(b.j.current.title, 'By A'); assert.equal(b.j.current.ver, v0 + 1);
  assert.equal(store.get('cfg').title, 'By A');
  assert.equal((await cfg({ cfg: { sub: 'old page' } })).status, 200);
});

/* ================= 7. calendar and Flight Watch ================= */
const { calAdmin } = await import('../src/cal.js');
const { oooAdmin } = await import('../src/ooo.js');
await test('7 calendar: /admin reads the ledger\'s (an entry saved a moment ago with KV behind is there); each entry has ver; a save on a stale editor is 409 with the entry now', async () => {
  const { kv, env, part } = world({ 'cal:v1:index': [], 'cal:v1:vam': {} });
  kv.freeze('cal:v1:index');
  const calPost = async (b) => { const r = await calAdmin(post('/admin/api/cal', b), new URL(ORIGIN + '/admin/api/cal'), '/admin/api/cal', env, 'ops@example.test', null); return { status: r.status, j: await r.json() }; };
  const s = Date.UTC(2027, 0, 10, 9);
  const n = await calPost({ title: 'Group flight', type: 'group', s }); assert.equal(n.status, 200);
  const g = await (await calAdmin(new Request(ORIGIN + '/admin/api/cal'), new URL(ORIGIN + '/admin/api/cal'), '/admin/api/cal', env, 'ops@example.test', null)).json();
  assert.equal(g.items.length, 1, 'the ledger\'s, not KV\'s copy'); const v0 = g.items[0].ver; assert.ok(v0 > 0);
  const a = await calPost({ id: n.j.item.id, title: 'By A', s, base: v0 }); assert.equal(a.status, 200);
  const b = await calPost({ id: n.j.item.id, title: 'By B', s, base: v0 });
  assert.equal(b.status, 409); assert.match(b.j.error, /Someone else changed this entry/); assert.equal(b.j.current.title, 'By A'); assert.equal(b.j.current.ver, a.j.item.ver);
  assert.equal(part('cal', 'cal:v1:index')[0].title, 'By A');
});

await test('7 Flight Watch: /admin reads the ledger\'s watch list and log; a flight key "__proto__" or "constructor" is no flight (404)', async () => {
  const row = { k: 'PAW1:KSFO:KLAX', cs: 'PAW1', first: NOW - 3600_000, dep: 'KSFO', arr: 'KLAX' };
  const { kv, env } = world({ 'ooo:v1:live': {}, 'ooo:v1:log': [] });
  kv.freeze('ooo:v1:live');
  const reason = async (k) => (await oooAdmin(post('/admin/api/ooo/reason', { k, first: row.first, reason: 'wx' }), null, '/admin/api/ooo/reason', env, 'ops@example.test')).status;
  /* the cron's row, in the ledger only (KV behind) */
  const { docEdit } = await import('../src/ledger.js');
  await docEdit(env, 'ooo', () => ({ put: { 'ooo:v1:live': { [row.k]: row } } }));
  const g = await (await oooAdmin(new Request(ORIGIN + '/admin/api/ooo'), null, '/admin/api/ooo', env, 'ops@example.test')).json();
  assert.deepEqual(g.live.map((r) => r.k), [row.k]);
  for (const k of ['__proto__', 'constructor', 'toString']) assert.equal(await reason(k), 404, k);
  assert.equal(await reason(row.k), 200);
});

/* ================= 8. the JSON type check ================= */
await test('8 the JSON type check: anchored (and any case) in every module here; "text/plain; application/json" is refused', async () => {
  for (const f of ['aoc', 'aoctpl', 'cnaip', 'navdata', 'ooo', 'pm', 'stands', 'tasks', 'cal', 'desk', 'docs', 'jpcharts']) {
    const src = readFileSync(new URL('../src/' + f + '.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\/application\\\/json\/\.test\(/, f + '.js has an unanchored check');
  }
  const { env } = world();
  const bad = (path) => new Request(ORIGIN + path, { method: 'POST', headers: { 'Content-Type': 'text/plain; application/json' }, body: '{}' });
  assert.equal((await aocTplAdmin(bad('/admin/api/aoctpl'), '/admin/api/aoctpl', env, 'x')).status, 415);
  assert.equal((await oooAdmin(bad('/admin/api/ooo/reason'), null, '/admin/api/ooo/reason', env, 'x')).status, 415);
  assert.equal((await cnAdmin(bad('/admin/api/navdata/cn'), '/admin/api/navdata/cn', env, 'x')).status, 415);
  assert.equal((await navdataAdmin(bad('/admin/api/navdata/check'), '/admin/api/navdata/check', env, {}, 'x')).status, 415);
  assert.equal((await aocTplAdmin(new Request(ORIGIN + '/admin/api/aoctpl/preview', { method: 'POST', headers: { 'Content-Type': 'Application/JSON; charset=utf-8' }, body: '{"kind":"gate"}' }), '/admin/api/aoctpl/preview', env, 'x')).status !== 415, true, 'any case, with a charset');
});

/* ================= the second review (Dec 2026) ================= */
await test('R2-3 tasks: an edit that leaves who out, after the person on it moved to another role or left People, goes through with nobody on it (it was refused, 400)', async () => {
  const call = mkBoard(), depts = ['ops', 'crew', 'admin'];
  let ppl = { 'a@p.test': 'ops' };
  const t = (await call({ op: 'new', title: 'Brief', dept: 'ops', who: 'a@p.test', by: 'boss@p.test', ppl, depts })).j.task;
  assert.equal(t.who, 'a@p.test');
  ppl = { 'a@p.test': 'crew' };   // a moved to crew
  const x = await call({ op: 'edit', id: t.id, title: 'Brief v2', dept: 'ops', base: t.ver, by: 'boss@p.test', ppl, depts });
  assert.equal(x.status, 200); assert.equal(x.j.task.who, ''); assert.equal(x.j.task.title, 'Brief v2');
  const t2 = (await call({ op: 'new', title: 'Two', dept: 'ops', who: '', by: 'boss@p.test', ppl: { 'b@p.test': 'ops' }, depts })).j.task;
  await call({ op: 'who', id: t2.id, who: 'b@p.test', by: 'b@p.test', ppl: { 'b@p.test': 'ops' } });
  const y = await call({ op: 'edit', id: t2.id, title: 'Two v2', dept: 'ops', by: 'boss@p.test', ppl: {}, depts });   // b left People
  assert.equal(y.status, 200); assert.equal(y.j.task.who, '');
  const z = await call({ op: 'edit', id: t2.id, title: 'Two v3', dept: 'ops', by: 'boss@p.test', ppl: { 'c@p.test': 'ops' }, depts, who: 'c@p.test' });
  assert.equal(z.j.task.who, 'c@p.test');
  assert.equal((await call({ op: 'edit', id: t2.id, title: 'Two v4', dept: 'ops', by: 'boss@p.test', ppl: { 'c@p.test': 'ops' }, depts })).j.task.who, 'c@p.test', 'still in the department: kept');
});

await test('R2-4 documents: two staff replacing one document both send version 2: each upload has its own piece keys, a late piece of the one that lost never lands on the file in use, and the file opens as committed', async () => {
  const { kv, env, part, settle } = world({ [DIDX]: [{ ...D1, size: 5 }] });
  await docsCall(env, '/admin/api/docs'); await settle();
  kv.m.set('docs:v1:f:doc00001:1:0', 'old!!'); kv.meta.set('docs:v1:f:doc00001:1:0', { s: 5, t: 1 });
  const piece = (up, text) => docsCall(env, '/admin/api/docs/piece', { method: 'POST', body: new TextEncoder().encode(text), ct: 'application/octet-stream', q: '?id=doc00001&v=2&i=0&size=' + text.length + '&up=' + up });
  assert.equal((await piece('uploadaa', '%PDF-AAAA')).status, 200);
  assert.equal((await piece('uploadbb', '%PDF-BBBB')).status, 200, 'B, at the same time, under its own key');
  assert.ok(kv.m.has('docs:v1:f:doc00001:2:uploadaa:0') && kv.m.has('docs:v1:f:doc00001:2:uploadbb:0'));
  const fin = (up) => docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'SOP', file: { v: 2, size: 9, n: 1, name: 'sop.pdf', up } } });
  assert.equal((await fin('uploadaa')).status, 200);
  assert.equal(part('docs', DIDX)[0].upId, 'uploadaa');
  assert.equal((await piece('uploadbb', '%PDF-LATE')).status, 409, 'B\'s late piece: version 2 is in');
  assert.equal((await fin('uploadbb')).status, 409, 'B\'s finish: refused');
  const u = new URL(ORIGIN + '/admin/api/docs/file?id=doc00001'), f = await docsAdmin(new Request(u), u, '/admin/api/docs/file', env, 'ops@example.test', null);
  assert.equal(f.status, 200); assert.equal(await f.text(), '%PDF-AAAA', 'A\'s file, whole');
});

await test('R2-5 documents: while KV\'s copy of the index has not caught up (the ledger\'s first use), a replace keeps the old version\'s pieces (pilots are still sent to them); the sweep takes them once neither index names them', async () => {
  const { kv, env, part, settle } = world({ [DIDX]: [{ ...D1, size: 5 }] });
  kv.m.set('docs:v1:f:doc00001:1:0', 'old!!'); kv.meta.set('docs:v1:f:doc00001:1:0', { s: 5, t: 1 });
  kv.m.set('docs:v1:f:doc00001:2:uploadcc:0', '%PDF-'); kv.meta.set('docs:v1:f:doc00001:2:uploadcc:0', { s: 5, t: NOW, up: 'uploadcc' });
  const r = await docsCall(env, '/admin/api/docs', { method: 'POST', body: { id: 'doc00001', title: 'SOP', file: { v: 2, size: 5, n: 1, name: 'sop.pdf', up: 'uploadcc' } } });
  assert.equal(r.status, 200); assert.equal(part('docs', DIDX)[0].v, 2);
  assert.equal(kv.json(DIDX)[0].v, 1, 'KV\'s copy still has version 1 ...');
  assert.ok(kv.m.has('docs:v1:f:doc00001:1:0'), '... so its pieces stay');
  /* the copy catches up, and a sweep (an hour on) finds them in neither index */
  await settle(); assert.equal(kv.json(DIDX)[0].v, 2);
  NOW += 3600_000; assert.equal((await docsCall(env, '/admin/api/docs')).status, 200); await new Promise((res) => setTimeout(res, 20));
  assert.equal(kv.m.has('docs:v1:f:doc00001:1:0'), false); assert.ok(kv.m.has('docs:v1:f:doc00001:2:uploadcc:0'));
});

await test('R2-5 charts: a version taken out while KV\'s copy of the index is behind keeps its PDFs (in the index\'s drop list); a commit an hour later drops them', async () => {
  const { kv, env, part, settle } = world(); env.CHARTS = mkR2();
  for (const eff of ['20261126', '20261201']) {
    const path = '/admin/api/navdata/jpcharts/put';
    await jpChartsAdmin(new Request(ORIGIN + path + '?apt=RJTT&eff=' + eff + '&i=0&up=uuuuuuuu1', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-' + eff }), path, env, 'boss@p.test');
    assert.equal((await jpChartsAdmin(post('/admin/api/navdata/jpcharts/commit', { apt: 'RJTT', eff, up: 'uuuuuuuu1', files: [{ i: 0, file: ADC, s: 9 }] }), '/admin/api/navdata/jpcharts/commit', env, 'boss@p.test')).status, 200);
  }
  /* 20261201 is in force: 20261126 goes, but not yet */
  assert.deepEqual(part('jpch', 'jpch:v1:idx').apts.RJTT.map((v) => v.eff), ['20261201']);
  assert.ok(env.CHARTS.objs.has('jp/RJTT/20261126/uuuuuuuu1/0.pdf'), 'its PDF stays while the copy is behind');
  assert.deepEqual(part('jpch', 'jpch:v1:idx').drop.map((d) => d.eff), ['20261126']);
  await settle(); NOW += 3600_000;
  const path = '/admin/api/navdata/jpcharts/put';
  await jpChartsAdmin(new Request(ORIGIN + path + '?apt=RJBB&eff=20261201&i=0&up=uuuuuuuu2', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-x' }), path, env, 'boss@p.test');
  assert.equal((await jpChartsAdmin(post('/admin/api/navdata/jpcharts/commit', { apt: 'RJBB', eff: '20261201', up: 'uuuuuuuu2', files: [{ i: 0, file: 'RJBB__ADC_20261201.pdf', s: 9 }] }), '/admin/api/navdata/jpcharts/commit', env, 'boss@p.test')).status, 200);
  assert.equal(env.CHARTS.objs.has('jp/RJTT/20261126/uuuuuuuu1/0.pdf'), false, 'dropped an hour on');
  assert.ok(env.CHARTS.objs.has('jp/RJTT/20261201/uuuuuuuu1/0.pdf')); assert.equal(part('jpch', 'jpch:v1:idx').drop, undefined);
});

await test('R2-5 AIP data set: a deleted AIRAC\'s keys expire within the hour while KV\'s copy of the index is behind; deleted at once once it has caught up', async () => {
  const cell = { routes: [], fixes: [], navs: [] };
  const { kv, env, settle } = world();
  assert.equal((await cnUp(env, upload('202613', { '16,112': cell }))).status, 200);
  assert.equal((await cnUp(env, upload('202701', { '16,112': cell }))).status, 200);
  const del = async (cycle) => (await cnAdmin(post('/admin/api/navdata/cn/delete', { cycle }), '/admin/api/navdata/cn/delete', env, 'boss@p.test')).status;
  assert.equal(await del('2613'), 200);
  assert.ok(kv.m.has('cnaip:v1:c:2613:16,112')); assert.equal(kv.ttl.get('cnaip:v1:c:2613:16,112'), 3600, 'goes by itself within the hour');
  await settle();
  assert.equal(await del('2701'), 200);
  assert.equal(kv.m.has('cnaip:v1:c:2701:16,112'), false); assert.equal(kv.m.has('cnaip:v1:asp:2701'), false);
});

Date.now = realNow; console.warn = realWarn;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

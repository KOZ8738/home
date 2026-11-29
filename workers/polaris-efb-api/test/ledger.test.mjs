/* The ops ledger (src/ledger.js, Workers Paid): the AOC index written in order from every isolate, and the stands
   held per airport, so neither a stale KV copy in another location nor two isolates at once can lose a message or
   give one stand to two arrivals. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/ledger.test.mjs
   The Durable Object runs its own code over a stand-in storage; KV (with "another location" copies that answer
   with an old value), the crew object and the aircraft are stood in for; time is the test's. */
import assert from 'node:assert/strict';

let NOW = Date.UTC(2026, 10, 29, 12, 0);
const realNow = Date.now; Date.now = () => NOW;
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- KV, stood in for. frozen: keys whose get always answers with what they held at the start (a location whose
   copy has not caught up); lag: ms a get takes (so read-change-writes meet); fail: keys whose put throws ---- */
function mkKv(init = {}, { lag = 0 } = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, frozen: new Map(), fail: new Set(), puts: [],
    freeze(k) { kv.frozen.set(k, m.get(k)); },
    async get(k, t) { await wait(lag); const v = kv.frozen.has(k) ? kv.frozen.get(k) : m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { if (kv.fail.has(k)) throw new Error('KV PUT failed (test)'); kv.puts.push(k); m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
const { OpsLedger } = await import('../src/ledger.js');
/* the ledger: one object per name ("aoc", "stands"), each over its own stand-in storage (get, put of one key or of
   several at once, setAlarm). down: every call answers 503; failPut: the storage refuses writes */
function mkLedger(env) {
  const L = { objs: new Map(), down: false, failPut: false, calls: [], alarms: [] };
  const obj = (name) => {
    if (!L.objs.has(name)) {
      const store = new Map(), storage = {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { if (L.failPut) throw new Error('storage refused (test)'); if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); },
        setAlarm: async (t) => { L.alarms.push({ name, t }); },
        delete: async (k) => { store.delete(k); },
      };
      L.objs.set(name, { store, storage, o: new OpsLedger({ storage }, env) });
    }
    return L.objs.get(name);
  };
  L.obj = obj;
  /* the object taken out of memory and woken again (hibernation): its storage stays, its memory does not */
  L.wake = (name) => { const x = obj(name); x.o = new OpsLedger({ storage: x.storage }, env); return x.o; };
  Object.defineProperty(L, 'store', { get: () => obj('aoc').store });     // the AOC instance's storage
  Object.defineProperty(L, 'hstore', { get: () => obj('stands').store }); // the stands instance's storage
  L.ns = { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => { const a = JSON.parse(init.body); L.calls.push({ ...a, on: n }); if (L.down) return new Response('{"error":"down (test)"}', { status: 503 }); return obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body })); } }) };
  return L;
}
const mkCrew = () => ({ idFromName: () => 'crew', get: () => ({ fetch: async (u, init) => { const a = JSON.parse(init.body); return jsonResp(a.op === 'ciList' ? { list: [] } : a.op === 'jobClaim' ? { r: 'ok' } : { ok: true }); } }) });
globalThis.fetch = async () => new Response('not here (test)', { status: 404 });
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

const { aocSend, aocSendMany, aocAdmin, aocAutoSince, aocPublic, aocAckPublic } = await import('../src/aoc.js');
const { standWatch, standsAdmin } = await import('../src/stands.js');
const AOCI = 'aoc:v1:index';
/* seed (default): the ledger as it is once settled (seeded from KV an hour ago); seed: false, its very first use */
function world(init = {}, opts = {}) {
  const kv = mkKv(init, opts), env = { STORE: kv, CREW: mkCrew() }, L = mkLedger(env); env.LEDGER = L.ns;
  if (opts.seed !== false) { const st = L.obj('aoc').store, v = init[AOCI]; st.set('aoc', Array.isArray(v) ? structuredClone(v) : []); st.set('aocVer', 1); st.set('aocKvVer', 1); st.set('aocSeed', NOW - 3600_000); st.set('aocDel', {}); }
  return { kv, env, L };
}
const msg = (i) => ({ title: 'T' + i, body: 'body ' + i, to: { crew: 1, cs: 'PAW' + (100 + i), m: [] }, push: false, by: 'AUTO', auto: 'gate' });

/* ================= 5. the AOC index ================= */
await test('control: without the ledger, two isolates whose KV copy is a minute old each write back the list without the other\'s message', async () => {
  const kv = mkKv({ [AOCI]: [] }); kv.freeze(AOCI);
  await aocSend({ STORE: kv, CREW: mkCrew() }, msg(1)); NOW += 1000;
  /* the second "isolate": this module's own memory of what it wrote is no help to another isolate, so it is cleared by
     using a second KV binding object over the same store (the per-binding memory in aoc.js) */
  const other = { ...kv, get: kv.get, put: kv.put }; await aocSend({ STORE: other, CREW: mkCrew() }, msg(2));
  assert.equal(kv.json(AOCI).length, 1, 'one message lost');
});

await test('with the ledger: the same two isolates, a stale KV copy, and twelve sends at once all keep their messages; KV gets the whole list', async () => {
  const W = world({ [AOCI]: [{ id: 'old', t: NOW - 5000, title: 'OLD', body: 'X', to: null, by: 'x' }] }, { lag: 2 }); W.kv.freeze(AOCI);
  const other = { ...W.kv, get: W.kv.get, put: W.kv.put }, env2 = { ...W.env, STORE: other };
  const sent = await Promise.all(Array.from({ length: 12 }, (_, i) => aocSend(i % 2 ? env2 : W.env, msg(i))));
  W.kv.frozen.clear();
  const L = W.kv.json(AOCI);
  assert.equal(L.length, 13, 'the twelve and the one KV had');
  assert.deepEqual(new Set(L.map((m) => m.id)), new Set(['old', ...sent.map((m) => m.id)]));
  assert.deepEqual(L.map((m) => m.t), [...L.map((m) => m.t)].sort((a, b) => b - a), 'newest first');
  assert.deepEqual(W.L.store.get('aoc').map((m) => m.id), L.map((m) => m.id), 'the ledger and KV agree');
  /* seeded from KV once, never again */
  assert.equal(W.L.calls.filter((a) => a.op === 'aocIdx').length, 12);
});

await test('with the ledger: a delete (staff) and a send at the same moment both stand; deleting one that is gone is 404', async () => {
  const W = world({ [AOCI]: [] });
  const a = await aocSend(W.env, msg(1));
  const del = new Request('https://efb-api.example/admin/api/aoc?id=' + a.id, { method: 'DELETE' });
  const [r] = await Promise.all([aocAdmin(del, new URL(del.url), W.env, 'ops@example.test'), aocSend(W.env, msg(2))]);
  assert.equal(r.status, 200);
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T2']);
  const again = await aocAdmin(new Request(del.url, { method: 'DELETE' }), new URL(del.url), W.env, 'ops@example.test');
  assert.equal(again.status, 404);
});

await test('with the ledger: KV refusing its copy does not fail the send (the ledger has it, at once and without waiting); the alarm copies it later', async () => {
  const W = world({ [AOCI]: [] });
  await aocSend(W.env, msg(1));
  W.kv.fail.add(AOCI);
  const t0 = realNow();
  await aocSend(W.env, msg(2));
  assert.ok(realNow() - t0 < 500, 'no waiting for KV');
  assert.deepEqual(W.L.store.get('aoc').map((m) => m.title), ['T2', 'T1']); assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T1'], 'KV a little behind');
  assert.ok(W.L.alarms.some((a) => a.name === 'aoc'), 'the alarm is set to copy it again');
  W.kv.fail.clear();
  await W.L.obj('aoc').o.alarm();
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T2', 'T1']);
  /* and a later change copies it too, even without the alarm */
  W.kv.fail.add(AOCI); await aocSend(W.env, msg(3)); W.kv.fail.clear(); await aocSend(W.env, msg(4));
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T4', 'T3', 'T2', 'T1']);
});

await test('with the ledger: its own storage refusing the change fails the send with a clear 503, and nothing that was kept is lost (KV untouched)', async () => {
  const W = world({ [AOCI]: [] });
  await aocSend(W.env, msg(1));
  W.L.failPut = true;
  await assert.rejects(aocSend(W.env, msg(2)), (e) => e.status === 503 && /temporarily unavailable/.test(e.message));
  W.L.failPut = false;
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T1']); assert.deepEqual(W.L.store.get('aoc').map((m) => m.title), ['T1']);
  /* staff sending from /admin while the ledger is down: 503 with the plain message */
  W.L.down = true;
  const req = new Request('https://efb-api.example/admin/api/aoc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Staff', body: 'hello' }) });
  const r = await aocAdmin(req, new URL(req.url), W.env, 'ops@example.test');
  assert.equal(r.status, 503); assert.match((await r.json()).error, /AOC messages are temporarily unavailable/);
  W.L.down = false;
});

await test('with the ledger: seeded from a stale KV read, nothing KV has is ever dropped (merged in on the next copies); a message deleted here is not brought back', async () => {
  const older = { id: 'a1', t: NOW - 9000, title: 'A1', body: 'X', to: null, by: 'x' }, newer = { id: 'a2', t: NOW - 3000, title: 'A2', body: 'Y', to: null, by: 'x' };
  const W = world({ [AOCI]: [older] }, { seed: false }); W.kv.freeze(AOCI);   // the ledger's first read is a minute old: only A1
  W.kv.m.set(AOCI, JSON.stringify([newer, older]));                    // meanwhile KV has A2 too (written before the deploy)
  await aocSend(W.env, msg(1));
  assert.equal(W.L.store.get('aoc').length, 2, 'seeded from the stale read: T1 and A1 (A2 not seen yet)');
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.id), ['a2', 'a1'], 'KV not written over from a read that may be stale');
  await aocSend(W.env, msg(2));
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.id), ['a2', 'a1'], 'not within the first 90 s either');
  assert.ok(W.L.alarms.some((x) => x.name === 'aoc' && x.t >= NOW + 89_000), 'the alarm set for when the read is fresh');
  NOW += 91_000; W.kv.frozen.clear();                                   // the cache has run out: KV as it is now
  await W.L.obj('aoc').o.alarm();
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T2', 'T1', 'A2', 'A1'], 'A2 merged in, never overwritten');
  /* a delete here stays deleted, though KV still had it when the next copy read KV */
  const del = new Request('https://efb-api.example/admin/api/aoc?id=a2', { method: 'DELETE' });
  W.kv.freeze(AOCI);
  assert.equal((await aocAdmin(del, new URL(del.url), W.env, 'ops@example.test')).status, 200);
  W.kv.frozen.clear(); await aocSend(W.env, msg(3));
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T3', 'T2', 'T1', 'A1']);
  /* after the merge window KV is no longer read: the ledger alone is the list */
  NOW += 31 * 60_000; const gets = W.kv.gets || 0; await aocSend(W.env, msg(4));
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T4', 'T3', 'T2', 'T1', 'A1']);
});

await test('with the ledger: "was an arrival report sent?" is answered from the ledger, even while KV\'s copy is old', async () => {
  const W = world({ [AOCI]: [] }); W.kv.freeze(AOCI);
  await aocSend(W.env, { ...msg(1), to: { crew: 1, cs: 'PAW202', m: [] }, auto: 'inr' });
  assert.equal(await aocAutoSince(W.env, 'inr', 'PAW202', NOW - 60_000), true);
  assert.equal(await aocAutoSince(W.env, 'inr', 'PAW203', NOW - 60_000), false);
  const other = { ...W.kv, get: W.kv.get, put: W.kv.put };   // another isolate, reading the stale copy
  assert.equal(await aocAutoSince({ STORE: other }, 'inr', 'PAW202', NOW - 60_000), false, 'KV alone (the stale copy) would not know');
});

await test('with the ledger: a KV the ledger cannot read the first time is an error, never an empty list kept', async () => {
  const W = world({ [AOCI]: '{"not":"a list"}' }, { seed: false });
  await assert.rejects(aocSendMany(W.env, [msg(1)]), (e) => e.status === 503);
  assert.equal(W.L.store.has('aoc'), false); assert.equal(W.kv.m.get(AOCI), '{"not":"a list"}');
});

/* ================= 6. stand holds ================= */
const PLAN = { on: true, dep: false, ls: true, sig: false, inr: false, lead: 30, miss: 'skip', apts: { KLAX: [{ stands: 'D1-D10', fl: 'all', ac: 'all', term: 'T4' }] }, at: 1, swAt: 1, aptsAt: 1, by: 'x' };
const flight = (cs, remain = 50) => ({ cs, dep: 'KSFO', arr: 'KLAX', ac: 'A21N', gs: 300, alt: 12000, remain, pilot: '', cid: '1' });
/* the stand deps as index.js gives them (standDeps), over the ledger */
const holdDeps = (W, flights) => ({ live: async () => ({ flights, apts: {} }), vatsim: async () => null, layout: async () => null, plan: PLAN,
  holds: async (icao) => (await (await W.L.ns.get('stands').fetch('', { body: JSON.stringify({ op: 'standHolds', apt: icao }) })).json()).holds || [],
  hold: async (a) => { const r = await W.L.ns.get('stands').fetch('', { body: JSON.stringify({ op: 'standHold', ...a }) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return !!j.ok; } });
const gates = (kv) => (kv.json(AOCI) || []).filter((m) => m.auto === 'gate').map((m) => [m.to.cs, (m.body.match(/\bD\d+\b/) || [])[0]]).sort();

await test('control: without the ledger, two runs that each read an empty gate log give two arrivals the same stand', async () => {
  const kv = mkKv({ 'stands:v1:plan': PLAN }), env = { STORE: kv, CREW: mkCrew() };
  await standWatch(env, { ...holdDeps({}, [flight('PAW1')]), holds: null, hold: null });
  kv.m.delete('stands:v1:log'); NOW += 60_000;   // the next minute, in a location whose copy of the log is empty
  await standWatch(env, { ...holdDeps({}, [flight('PAW2', 55)]), holds: null, hold: null });
  assert.deepEqual(gates(kv), [['PAW1', 'D1'], ['PAW2', 'D1']]);
});

await test('with the ledger: the same two runs give D1 and D2; a flight\'s own hold does not block it', async () => {
  const W = world({ 'stands:v1:plan': PLAN });
  await standWatch(W.env, holdDeps(W, [flight('PAW1')]));
  W.kv.m.delete('stands:v1:log'); NOW += 60_000;
  await standWatch(W.env, holdDeps(W, [flight('PAW2', 55)]));
  assert.deepEqual(gates(W.kv), [['PAW1', 'D1'], ['PAW2', 'D2']]);
  assert.deepEqual(W.L.hstore.get('hold:KLAX').map((h) => [h.k, h.stand]), [['PAW1:KLAX', 'D1'], ['PAW2:KLAX', 'D2']]);
  /* re-holding the same flight (a later pick for it) replaces its own hold */
  const again = await holdDeps(W).hold({ apt: 'KLAX', stand: 'D1', k: 'PAW1:KLAX', eta: NOW + 10 * 60_000, gap: 45 * 60_000 });
  assert.equal(again, true); assert.equal(W.L.hstore.get('hold:KLAX').length, 2);
});

await test('with the ledger: two isolates picking at the same moment (neither sees the other\'s hold yet) still end on two stands', async () => {
  const W = world({ 'stands:v1:plan': PLAN }); W.kv.freeze('stands:v1:log');   // and neither sees the other's gate log
  /* both read the holds before either has held (their first read is empty); a pick after a refused hold reads again */
  const d = holdDeps(W, []), stale = () => { let n = 0; return { ...d, holds: async (icao) => (n++ ? d.holds(icao) : []) }; };
  await Promise.all([standWatch(W.env, { ...stale(), live: async () => ({ flights: [flight('PAW7')], apts: {} }) }), standWatch(W.env, { ...stale(), live: async () => ({ flights: [flight('PAW8', 52)], apts: {} }) })]);
  const g = gates(W.kv);
  assert.equal(g.length, 2); assert.ok(g.every((x) => /^D\d+$/.test(x[1] || '')), 'both got a stand: ' + JSON.stringify(g));
  assert.equal(new Set(g.map((x) => x[1])).size, 2, 'two different stands: ' + JSON.stringify(g));
  assert.ok(W.L.calls.some((a) => a.op === 'standHold') && W.L.calls.filter((a) => a.op === 'standHold').length >= 3, 'one hold was refused and the flight picked again');
});

await test('with the ledger: a stand held by staff (Flight Watch) is left alone by the automatic assignment; a ledger that does not answer leaves the flight for the next minute', async () => {
  const W = world({ 'stands:v1:plan': PLAN, 'admin:v1:roles': { people: {}, roles: {} } });
  /* staff give PAW5 D1 by hand */
  await standsAdminAssign(W, { kind: 'arr', cs: 'PAW5', dep: 'KSFO', arr: 'KLAX', stand: 'D1', eta: NOW + 14 * 60_000 });
  assert.deepEqual(W.L.hstore.get('hold:KLAX').map((h) => [h.k, h.stand]), [['PAW5:KLAX', 'D1']]);
  W.kv.m.delete('stands:v1:log');
  await standWatch(W.env, holdDeps(W, [flight('PAW6')]));
  assert.deepEqual(gates(W.kv).filter((x) => x[0] === 'PAW6'), [['PAW6', 'D2']]);
  /* the ledger down: PAW9 gets nothing this minute (and no stand that may be someone else's); next minute it does */
  W.L.down = true; NOW += 60_000;
  await standWatch(W.env, holdDeps(W, [flight('PAW9', 40)]));
  assert.deepEqual(gates(W.kv).filter((x) => x[0] === 'PAW9'), []);
  assert.ok(warned.some((w) => /no hold for PAW9:KLAX/.test(w)));
  W.L.down = false; NOW += 60_000;
  await standWatch(W.env, holdDeps(W, [flight('PAW9', 35)]));
  assert.deepEqual(gates(W.kv).filter((x) => x[0] === 'PAW9'), [['PAW9', 'D3']]);
});
/* staff's Flight Watch "assign" (stands.js standsAdmin), as the admin page posts it */
async function standsAdminAssign(W, b) {
  const req = new Request('https://efb-api.example/admin/api/stands/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const r = await standsAdmin(req, new URL(req.url), '/admin/api/stands/assign', W.env, 'ops@example.test', holdDeps(W, []), null);
  assert.equal(r.status, 200, await r.clone().text());
}

await test('with the ledger: a slow KV copy never holds up stand holds (another instance) or the next change (no wait inside the serial section)', async () => {
  const W = world({ [AOCI]: [] });
  await aocSend(W.env, msg(1));
  let release; const slow = new Promise((r) => { release = r; }); const put0 = W.kv.put;
  W.kv.put = async (k, v) => { if (k === AOCI) await slow; return put0(k, v); };
  const sending = aocSend(W.env, msg(2));
  await wait(20);
  const t0 = realNow();
  const held = await holdDeps(W).hold({ apt: 'KLAX', stand: 'D1', k: 'PAW1:KLAX', eta: NOW + 600_000, gap: 45 * 60_000 });
  assert.equal(held, true); assert.ok(realNow() - t0 < 200, 'the hold did not wait for KV');
  assert.deepEqual(W.L.store.get('aoc').map((m) => m.title), ['T2', 'T1'], 'committed before the KV copy');
  assert.equal(await aocAutoSince({ ...W.env }, 'gate', 'PAW102', NOW - 60_000), true, 'and readable at once from the ledger');
  release(); await sending; W.kv.put = put0;
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.title), ['T2', 'T1']);
});

/* ================= third review: readers, deletes in the merge window, the copy's tries ================= */
const toMe = (i) => ({ title: 'GATE ' + i, body: 'gate ' + i, to: { crew: 1, cs: 'PAW606', m: [{ pilot: 'PAW0006', cid: '', name: '' }] }, push: false, by: 'AUTO', auto: 'gate' });
const efb = async (env) => (await (await aocPublic(new Request('https://efb-api.example/api/efb/aoc'), env, {}, { u: 'PAW0006', c: '' }, null)).json()).msgs;
const ack = (env, id) => aocAckPublic(new Request('https://efb-api.example/api/efb/aoc/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, at: NOW }) }), env, {}, { u: 'PAW0006', c: '' }, null);

await test('readers: while KV\'s copy is behind (its write failing), the EFB sees the new message at once, ACCEPT on it works, and /admin lists it', async () => {
  const W = world({ [AOCI]: [] });
  W.kv.fail.add(AOCI);
  const m = await aocSend(W.env, toMe(1));
  assert.deepEqual(W.kv.json(AOCI), [], 'not in KV yet');
  NOW += 6000;                                                      // past the pilots' short copy in this isolate
  assert.deepEqual((await efb(W.env)).map((x) => x.id), [m.id], 'the EFB has it');
  assert.equal((await ack(W.env, m.id)).status, 200, 'ACCEPT is not a 404');
  const adm = await aocAdmin(new Request('https://efb-api.example/admin/api/aoc'), new URL('https://efb-api.example/admin/api/aoc'), W.env, 'ops@example.test');
  assert.deepEqual((await adm.json()).msgs.map((x) => x.id), [m.id]);
  /* the ledger not answering: KV, as before */
  W.kv.fail.clear(); await W.L.obj('aoc').o.alarm(); W.L.down = true; NOW += 6000;
  assert.deepEqual((await efb(W.env)).map((x) => x.id), [m.id], 'from KV when the ledger is down');
  W.L.down = false;
});

await test('seeded by a reader alone (an EFB poll, no send after it): the alarm still merges what the stale seed missed and copies it', async () => {
  const kvOnly = { id: 'r1', t: NOW - 4000, title: 'MISSED', body: 'X', to: null, by: 'x' }, seen = { id: 'r0', t: NOW - 9000, title: 'SEEN', body: 'Y', to: null, by: 'x' };
  const W = world({ [AOCI]: [seen] }, { seed: false }); W.kv.freeze(AOCI);   // the seed read: a minute old
  W.kv.m.set(AOCI, JSON.stringify([kvOnly, seen]));
  W.L.alarms.length = 0;
  const j = await (await W.L.ns.get('aoc').fetch('', { body: JSON.stringify({ op: 'aocList' }) })).json();
  assert.deepEqual(j.list.map((m) => m.id), ['r0'], 'seeded from the stale read');
  assert.ok(W.L.alarms.some((a) => a.name === 'aoc' && a.t >= NOW + 89_000), 'the alarm is armed by the seed itself');
  NOW += 91_000; W.kv.frozen.clear(); await W.L.obj('aoc').o.alarm();
  const j2 = await (await W.L.ns.get('aoc').fetch('', { body: JSON.stringify({ op: 'aocList' }) })).json();
  assert.deepEqual(j2.list.map((m) => m.id), ['r1', 'r0'], 'the missed message merged in for the readers');
  assert.deepEqual(W.kv.json(AOCI).map((m) => m.id), ['r1', 'r0'], 'and KV keeps it');
});

await test('merge window: deleting a message that is in KV but not yet in the ledger (a stale seed) is a success, and the merge never brings it back', async () => {
  const kvOnly = { id: 'k1', t: NOW - 4000, title: 'KV ONLY', body: 'X', to: null, by: 'x' };
  const W = world({ [AOCI]: [] }, { seed: false }); W.kv.freeze(AOCI);   // the seed reads an empty list
  W.kv.m.set(AOCI, JSON.stringify([kvOnly]));
  await aocSend(W.env, msg(1));
  const del = new Request('https://efb-api.example/admin/api/aoc?id=k1', { method: 'DELETE' });
  assert.equal((await aocAdmin(del, new URL(del.url), W.env, 'ops@example.test')).status, 200, 'not a 404');
  assert.ok(W.L.store.get('aocDel').k1, 'kept as deleted');
  NOW += 91_000; W.kv.frozen.clear(); await W.L.obj('aoc').o.alarm();
  assert.deepEqual(W.kv.json(AOCI).map((x) => x.title), ['T1'], 'k1 not merged back');
  /* after the window, a delete of an id that is nowhere is 404 again */
  NOW += 31 * 60_000;
  assert.equal((await aocAdmin(new Request('https://efb-api.example/admin/api/aoc?id=nope', { method: 'DELETE' }), new URL('https://efb-api.example/admin/api/aoc?id=nope'), W.env, 'ops@example.test')).status, 404);
});

await test('the KV copy\'s tries survive the object sleeping (2 s, 10 s, 30 s, then every 2 minutes), stop after an hour (logged once), and the next change copies again', async () => {
  const W = world({ [AOCI]: [] });
  W.kv.fail.add(AOCI); W.L.alarms.length = 0; warned.length = 0;
  await aocSend(W.env, msg(1));
  const gaps = () => W.L.alarms.map((a) => Math.round((a.t - a.at) / 1000));
  const step = async () => { const a = W.L.alarms[W.L.alarms.length - 1]; NOW = Math.max(NOW, a.t); W.L.wake('aoc'); await W.L.obj('aoc').o.alarm(); };
  W.L.alarms.forEach((a) => { a.at = NOW; });
  for (let i = 0; i < 4; i++) { const n = W.L.alarms.length; await step(); assert.equal(W.L.alarms.length, n + 1); W.L.alarms[W.L.alarms.length - 1].at = NOW; }
  assert.deepEqual(gaps(), [2, 10, 30, 120, 120], 'growing, though woken fresh each time');
  assert.equal(W.L.store.get('aocFail').n, 5);
  /* an hour of failures: no more alarms, one line in the log */
  NOW += 61 * 60_000; const n = W.L.alarms.length; W.L.wake('aoc'); await W.L.obj('aoc').o.alarm();
  assert.equal(W.L.alarms.length, n, 'no new alarm'); assert.equal(warned.filter((w) => /failing for an hour/.test(w)).length, 1);
  await W.L.obj('aoc').o.alarm(); assert.equal(warned.filter((w) => /failing for an hour/.test(w)).length, 1, 'logged once');
  /* KV back: the next change copies everything and the tries are forgotten */
  W.kv.fail.clear(); await aocSend(W.env, msg(2));
  assert.deepEqual(W.kv.json(AOCI).map((x) => x.title), ['T2', 'T1']); assert.equal(W.L.store.has('aocFail'), false);
});

Date.now = realNow;
console.log(process.exitCode ? 'FAILED' : passed + ' passed, all passed');

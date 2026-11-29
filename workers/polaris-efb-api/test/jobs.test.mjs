/* The jobs queue (src/jobs.js, Workers Paid): the arrival (IN) report goes on a Cloudflare Queue and is tried again
   until it is sent, never twice. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/jobs.test.mjs
   The queue (producer binding and the consumer's messages), KV, the crew Durable Object, VATSIM's feed and the
   weather service are stood in for; time is the test's. */
import assert from 'node:assert/strict';

let NOW = Math.ceil(Date.now() / 600_000) * 600_000 + 600_000;
const realNow = Date.now; Date.now = () => NOW;
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV, stood in for (fail: keys whose put throws) ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, puts: [], opts: new Map(), fail: new Set(),
    async get(k, t) { const v = m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; },
    async put(k, v, o) { if (kv.fail.has(k)) throw new Error('KV PUT failed (test)'); kv.puts.push(k); m.set(k, String(v)); kv.opts.set(k, o || null); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { if (kv.listFail) throw new Error('KV LIST failed (test)'); return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
/* the crew Durable Object: no check-ins; pushes noted; the jobs' once-only marks run in the object's own code
   (Crew.jobClaim / jobSet) over a stand-in of its kv table. fail: ops to refuse (500) */
const { Crew } = await import('../src/crew.js');
function mkCrew() {
  const calls = [], table = new Map(), fail = new Set();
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
    if (fail.has(a.op)) return new Response(JSON.stringify({ error: 'down (test)' }), { status: 500 });
    if (a.op === 'jobClaim') return jsonResp(Crew.prototype.jobClaim.call(me, a));
    if (a.op === 'jobSet') return jsonResp(Crew.prototype.jobSet.call(me, a));
    return jsonResp(a.op === 'ciList' ? { list: [] } : { ok: true });
  } }) };
  return { ns, calls, table, fail };
}
/* the queue's producer binding: what was put on it */
function mkQueue() { const sent = []; return { sent, send: async (body, o) => { sent.push({ body: JSON.parse(JSON.stringify(body)), o }); } }; }
/* a batch as the consumer gets it: each message's ack / retry noted */
function mkBatch(bodies, attempts = 1) {
  const messages = bodies.map((body, i) => ({ id: 'm' + i, body, attempts, acked: false, retried: null, ack() { this.acked = true; }, retry(o) { this.retried = o || {}; } }));
  return { queue: 'polaris-efb-jobs', messages };
}

const NET = { feed: null, asked: [] };
globalThis.fetch = async (u) => {
  const s = String(u && u.url ? u.url : u); NET.asked.push(s);
  if (s === 'https://data.vatsim.net/v3/vatsim-data.json') return jsonResp(NET.feed);
  if (s.startsWith('https://aviationweather.gov/api/data/metar')) return jsonResp([{ rawOb: 'KSFO 291756Z 28012KT 10SM FEW020 16/09 A3002' }]);
  if (/^https:\/\/aviationweather\.gov\/api\/data\/(isigmet|airsigmet|gairmet|cwa)/.test(s)) return jsonResp([]);
  throw new Error('no network in these tests: ' + s);
};
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

const { inrRun, inrJob, jobsRun, backoff, INR_SENT, inrMsg } = await import('../src/jobs.js');
const Worker = (await import('../src/index.js')).default;
const { opsTick } = await import('../src/index.js');
const AOCI = 'aoc:v1:index', OLOG = 'ooo:v1:log';

/* one flight at its gate: the OOOI record as the log keeps it */
const rec = (o = {}) => ({ k: 'PAW202:KSEA:KSFO', cs: 'PAW202', pilot: 'PAW0202', cid: '1000202', name: 'Pilot', dep: 'KSEA', arr: 'KSFO', ac: 'A21N', src: 'VATSIM',
  first: NOW - 3 * 3600e3, out: NOW - 2.6 * 3600e3, off: NOW - 2.5 * 3600e3, on: NOW - 12 * 60e3, in: NOW - 60e3, sta: NOW - 20 * 60e3, done: NOW, ...o });
const PLAN = { on: true, dep: false, ls: true, sig: false, inr: true, lead: 30, miss: 'skip', apts: {}, at: 1, swAt: 1, aptsAt: 1, by: 'x' };
const world = (more = {}) => { const kv = mkKv({ 'stands:v1:plan': PLAN, ...more }), crew = mkCrew(), q = mkQueue(); return { kv, crew, q, env: { STORE: kv, CREW: crew.ns, JOBS: q } }; };
const inrs = (kv) => (kv.json(AOCI) || []).filter((m) => m.auto === 'inr');
/* the cron's arrival hook as opsTick calls it (index.js), for one record */
async function opsInline(W, r) {
  const crewCall = async (a) => { const res = await W.crew.ns.get().fetch('', { body: JSON.stringify(a) }), j = await res.json(); if (!res.ok) throw new Error(j.error); return j; };   // as crew.js crew() does
  const once = { claim: async (k) => (await crewCall({ op: 'jobClaim', k })).r, done: (k) => crewCall({ op: 'jobSet', k, done: true }), free: (k) => crewCall({ op: 'jobSet', k }) };
  const { inReport } = await import('../src/inreport.js'), { aocAutoSince } = await import('../src/aoc.js');
  return inrJob(W.env, r, { once, plan: async () => PLAN, record: async () => null, sentBefore: (cs, since) => aocAutoSince(W.env, 'inr', cs, since), send: (x) => inReport(W.env, x, {}) });
}

await test('backoff: 30 s, then doubling, at most 10 minutes', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(backoff), [30, 60, 120, 240, 480, 600, 600]);
  assert.equal(backoff(undefined), 30);
});

/* the consumer's deps as index.js gives them, over a world */
const depsOf = (W, send) => ({ plan: async () => PLAN, record: async () => null, sentBefore: async () => false, send, once: W && W.crew ? {
  claim: async (k) => (await (await W.crew.ns.get().fetch('', { body: JSON.stringify({ op: 'jobClaim', k }) })).json()).r,
  done: async (k) => { await W.crew.ns.get().fetch('', { body: JSON.stringify({ op: 'jobSet', k, done: true }) }); },
  free: async (k) => { await W.crew.ns.get().fetch('', { body: JSON.stringify({ op: 'jobSet', k }) }); } } : undefined });

await test('inrJob: with the queue, the ids and the few values the report needs go on it (small), and nothing is sent now', async () => {
  const W = world(); let sent = 0;
  const r = { ...rec(), ac: 'A21N', src: 'VATSIM', schedTried: 2, reason: 'wx' };
  assert.equal(await inrJob(W.env, r, depsOf(W, async () => { sent++; return true; })), true);
  assert.equal(sent, 0);
  const b = W.q.sent[0].body;
  assert.deepEqual(Object.keys(b).sort(), ['first', 'k', 'r', 't']);
  assert.deepEqual(Object.keys(b.r).sort(), ['arr', 'cid', 'cs', 'dep', 'in', 'name', 'off', 'on', 'out', 'pilot', 'sta']);
  assert.ok(JSON.stringify(b).length < 400, 'a small message: ' + JSON.stringify(b).length);
});

await test('inrJob: without the queue binding, or when the queue refuses, the report is sent at once, once (through the same claim)', async () => {
  let sent = 0; const send = async () => { sent++; return true; };
  assert.equal(await inrJob({ STORE: mkKv() }, rec(), depsOf(null, send)), true);
  assert.equal(sent, 1);
  const W = world(); W.env.JOBS = { send: async () => { throw new Error('queue down'); } };
  assert.equal(await inrJob(W.env, rec(), depsOf(W, send)), true);
  assert.equal(sent, 2); assert.ok(warned.some((w) => /queue send/.test(w)));
  assert.equal(JSON.parse(W.crew.table.get('job:' + rec().k + ':' + rec().first)).s, 'done', 'marked done like the consumer does');
});

await test('inrJob: the queue took the message but its send threw: the direct send and the queued copy send one report between them', async () => {
  const r = rec(), W = world({ 'ooo:v1:log': [] }); let took = null;
  W.env.JOBS = { send: async (body) => { took = JSON.parse(JSON.stringify(body)); throw new Error('timed out (but kept)'); } };
  await opsInline(W, r);
  assert.equal(inrs(W.kv).length, 1, 'sent directly');
  const b = mkBatch([took]);
  await Worker.queue(b, W.env, { waitUntil() {} });
  assert.equal(b.messages[0].acked, true); assert.equal(inrs(W.kv).length, 1, 'the queued copy sends nothing');
});

await test('inrJob fallback: the queue refused and the claim call fails: nothing is sent (the queue may have kept it), and the cron is told to try again', async () => {
  const r = rec(), W = world(); W.env.JOBS = { send: async () => { throw new Error('queue down'); } };
  W.crew.fail.add('jobClaim');
  await assert.rejects(opsInline(W, r));
  assert.equal(inrs(W.kv).length, 0, 'not sent without a claim');
});

await test('inrJob fallback: the claim is busy (the consumer has the queued copy): nothing is sent here, and it is not counted as done', async () => {
  const r = rec(), W = world(); W.env.JOBS = { send: async () => { throw new Error('queue down'); } };
  await W.crew.ns.get().fetch('', { body: JSON.stringify({ op: 'jobClaim', k: r.k + ':' + r.first }) });   // the consumer's claim
  assert.equal(await opsInline(W, r), false);
  assert.equal(inrs(W.kv).length, 0);
});

/* ---- the OOOI watch's arrival hand-over (ooo.js): kept until it goes through ---- */
const { oooWatch } = await import('../src/ooo.js');
const QP = 'ooo:v1:inrq:';
const atGate = () => ({ 'ooo:v1:live': { 'PAW202:KSEA:KSFO': { ...rec({ in: undefined }), still: NOW - 4 * 60e3 } } });
const parked = { flights: [{ cs: 'PAW202', dep: 'KSEA', arr: 'KSFO', gs: 0, alt: 13 }], sources: {} };
const handOver = () => { const d = { asked: [], answer: false }; d.arrived = async (x) => { d.asked.push(x.k + ':' + x.first); if (d.answer === 'throw') throw new Error('down'); return d.answer; }; return d; };

await test('OOOI: an arrival report that could not be handed over is kept in its own KV key and tried again each minute until it goes through, for an hour', async () => {
  const kv = mkKv(atGate()), env = { STORE: kv }, d = handOver();
  await oooWatch(env, parked, d, NOW);
  assert.equal(d.asked.length, 1); assert.equal(kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'].tomb, 1, 'finished: its report is safe in its key');
  const key = [...kv.m.keys()].find((k) => k.startsWith(QP));
  assert.equal(key, QP + rec().k + ':' + rec().first); assert.equal(kv.json(key).r.cs, 'PAW202'); assert.ok(kv.json(key).r.in > 0);
  assert.equal(kv.opts.get(key).expirationTtl, 2 * 3600);
  d.answer = 'throw'; await oooWatch(env, parked, d, NOW + 60_000);
  assert.equal(d.asked.length, 2, 'tried again the next minute'); assert.ok(kv.m.has(key));
  d.answer = true; await oooWatch(env, parked, d, NOW + 120_000);
  assert.equal(d.asked.length, 3); assert.equal(kv.m.has(key), false, 'handed over: the key is gone');
  await oooWatch(env, parked, d, NOW + 180_000); assert.equal(d.asked.length, 3, 'never asked again');
  /* one that never goes through is given up after an hour */
  kv.m.set(QP + 'X:Y:Z:1', JSON.stringify({ r: rec(), at: NOW })); d.answer = false;
  await oooWatch(env, parked, d, NOW + 61 * 60_000);
  assert.equal(kv.m.has(QP + 'X:Y:Z:1'), false); assert.ok(warned.some((w) => /given up X:Y:Z:1/.test(w)));
});

await test('OOOI: a pending row (its only copy) is left untouched by a minute that has no hand-over (arrived: null), and handed over by the next that has', async () => {
  const kv = mkKv(atGate()), env = { STORE: kv }, d = handOver(), key = QP + rec().k + ':' + rec().first;
  kv.fail.add(key);
  await oooWatch(env, parked, d, NOW);
  const before = kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'];
  assert.ok(before.pend && !before.tomb);
  /* a minute whose gate plan could not be read: opsTick passes no arrived */
  await oooWatch(env, parked, { arrived: null }, NOW + 60_000);
  await oooWatch(env, { flights: [], sources: {} }, {}, NOW + 20 * 60_000);   // and one long after the flight left the map
  const { miss, ...still } = kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'] || {};   // only noted as missing from the map
  assert.deepEqual(still, before, 'untouched: not tombstoned, not dropped');
  d.answer = true; await oooWatch(env, parked, d, NOW + 21 * 60_000);
  assert.equal(d.asked.length, 2, 'handed over once a minute has arrived again');
  const after = kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'];
  assert.ok(!after || after.tomb, 'finished after the hand-over');
});

await test('OOOI: hand-over refused AND its key cannot be written: the flight stays in the watch list (not finished) and is handed over from there the next minute', async () => {
  const kv = mkKv(atGate()), env = { STORE: kv }, d = handOver(), key = QP + rec().k + ':' + rec().first;
  kv.fail.add(key);
  await oooWatch(env, parked, d, NOW);
  const row = kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'];
  assert.ok(!row.tomb && row.pend === NOW && row.in > 0, 'kept, marked pending: ' + JSON.stringify(row));
  assert.equal(kv.json('ooo:v1:log').filter((x) => x.k === 'PAW202:KSEA:KSFO').length, 1, 'its times logged once');
  d.answer = true; await oooWatch(env, parked, d, NOW + 60_000);
  assert.equal(d.asked.length, 2); assert.equal(kv.json('ooo:v1:live')['PAW202:KSEA:KSFO'].tomb, 1, 'handed over, then finished');
  assert.equal(kv.json('ooo:v1:log').filter((x) => x.k === 'PAW202:KSEA:KSFO').length, 1, 'not logged twice');
  assert.equal(kv.m.has(key), false);
});

await test('OOOI: the retry keys cannot be listed: nothing is written over them (each waits for a run that can read them)', async () => {
  const kv = mkKv({ [QP + 'A:B:C:1']: { r: rec({ k: 'A:B:C', cs: 'PAWA' }), at: NOW }, [QP + 'D:E:F:2']: { r: rec({ k: 'D:E:F', cs: 'PAWD' }), at: NOW } }), env = { STORE: kv }, d = handOver();
  d.answer = true; kv.listFail = true;
  await oooWatch(env, parked, d, NOW + 60_000);
  assert.deepEqual(d.asked, []); assert.ok(kv.m.has(QP + 'A:B:C:1') && kv.m.has(QP + 'D:E:F:2'));
  kv.listFail = false;
  await oooWatch(env, parked, d, NOW + 120_000);
  assert.deepEqual(d.asked.sort(), ['A:B:C:' + rec().first, 'D:E:F:' + rec().first].sort());
});

await test('OOOI: two runs that overlap each keep their own waiting report (one key each, never one list written over)', async () => {
  const kv = mkKv({ 'ooo:v1:live': { 'PAW202:KSEA:KSFO': { ...rec({ in: undefined }), still: NOW - 4 * 60e3 }, 'PAW303:KSEA:KSFO': { ...rec({ k: 'PAW303:KSEA:KSFO', cs: 'PAW303', in: undefined, first: NOW - 2 * 3600e3 }), still: NOW - 4 * 60e3 } } }), env = { STORE: kv };
  const both = { flights: [{ cs: 'PAW202', dep: 'KSEA', arr: 'KSFO', gs: 0, alt: 13 }, { cs: 'PAW303', dep: 'KSEA', arr: 'KSFO', gs: 0, alt: 13 }], sources: {} };
  /* two overlapping runs: each refuses one of them */
  await Promise.all([oooWatch(env, both, { arrived: async (x) => x.cs !== 'PAW202' }, NOW), oooWatch(env, both, { arrived: async (x) => x.cs !== 'PAW303' }, NOW)]);
  const keys = [...kv.m.keys()].filter((k) => k.startsWith(QP)).sort();
  assert.equal(keys.length, 2, 'both kept: ' + keys.join(', '));
});

await test('consumer: the report comes from the message itself, so a stale OOOI log (without the row) never holds it up or dead-letters it', async () => {
  const r = rec(), W = world({ 'ooo:v1:log': [] });   // another minute's run wrote the log back without this flight
  const b = mkBatch([inrMsg(r)]);
  await Worker.queue(b, W.env, { waitUntil() {} });
  assert.equal(b.messages[0].acked, true); assert.equal(inrs(W.kv).length, 1);
  assert.match(inrs(W.kv)[0].body, /KSFO/);
  /* a message from before the record was carried, with no row anywhere: tried, then dropped on its third try (logged) */
  const W2 = world({ 'ooo:v1:log': [] }), old = { t: 'inr', k: 'PAW9:KSEA:KSFO', first: 5 };
  const b1 = mkBatch([old], 1); await Worker.queue(b1, W2.env, { waitUntil() {} }); assert.deepEqual(b1.messages[0].retried, { delaySeconds: 30 });
  const b3 = mkBatch([old], 3); await Worker.queue(b3, W2.env, { waitUntil() {} }); assert.equal(b3.messages[0].acked, true);
  assert.ok(warned.some((w) => /no OOOI record for PAW9/.test(w)));
});

const jobKey = (r) => 'job:' + r.k + ':' + r.first;
await test('consumer: a report is sent once; the same message again (a retry, or the queue handing it over twice) sends nothing', async () => {
  const r = rec(), W = world({ [OLOG]: [r] });
  const b1 = mkBatch([{ t: 'inr', k: r.k, first: r.first }]);
  await Worker.queue(b1, W.env, { waitUntil() {} });
  assert.equal(b1.messages[0].acked, true);
  assert.equal(inrs(W.kv).length, 1, 'one arrival report in the AOC index');
  const m = inrs(W.kv)[0];
  assert.equal(m.to.cs, 'PAW202'); assert.match(m.body, /KSFO/);
  assert.equal(W.crew.calls.filter((a) => a.op === 'notify').length, 1, 'one push');
  assert.equal(JSON.parse(W.crew.table.get(jobKey(r))).s, 'done', 'marked done in the crew object');
  const b2 = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 2);
  await Worker.queue(b2, W.env, { waitUntil() {} });
  assert.equal(b2.messages[0].acked, true); assert.equal(b2.messages[0].retried, null);
  assert.equal(inrs(W.kv).length, 1, 'still one');
  assert.equal(W.crew.calls.filter((a) => a.op === 'notify').length, 1, 'still one push');
});

await test('consumer: the same message delivered twice at once (two consumers): one sends, the other finds it claimed and waits', async () => {
  const r = rec(), W = world({ [OLOG]: [r] });
  const a = mkBatch([{ t: 'inr', k: r.k, first: r.first }]), b = mkBatch([{ t: 'inr', k: r.k, first: r.first }]);
  await Promise.all([Worker.queue(a, W.env, { waitUntil() {} }), Worker.queue(b, W.env, { waitUntil() {} })]);
  assert.equal(inrs(W.kv).length, 1, 'one report');
  const ms = [a.messages[0], b.messages[0]];
  assert.equal(ms.filter((x) => x.acked).length, 1); assert.deepEqual(ms.find((x) => !x.acked).retried, { delaySeconds: 30 });
  /* its retry finds it done */
  const c = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 2);
  await Worker.queue(c, W.env, { waitUntil() {} });
  assert.equal(c.messages[0].acked, true); assert.equal(inrs(W.kv).length, 1);
});

await test('consumer: the done mark could not be kept, but the report is in the AOC index: once the claim runs out, a retry still sends nothing', async () => {
  const r = rec({ cs: 'PAW404', k: 'PAW404:KSEA:KSFO' }), W = world({ [OLOG]: [r] });
  W.crew.fail.add('jobSet');
  const b1 = mkBatch([{ t: 'inr', k: r.k, first: r.first }]);
  await Worker.queue(b1, W.env, { waitUntil() {} });
  assert.equal(b1.messages[0].acked, true, 'it was sent: not tried again for the mark alone');
  assert.equal(inrs(W.kv).length, 1); assert.equal(JSON.parse(W.crew.table.get(jobKey(r))).s, 'busy');
  W.crew.fail.delete('jobSet');
  const b2 = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 2);
  await Worker.queue(b2, W.env, { waitUntil() {} });
  assert.deepEqual(b2.messages[0].retried, { delaySeconds: 60 }, 'still claimed: later');
  NOW += 2 * 60_000 + 1000;
  const b3 = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 3);
  await Worker.queue(b3, W.env, { waitUntil() {} });
  assert.equal(b3.messages[0].acked, true);
  assert.equal(inrs(W.kv).length, 1, 'found in the index, not sent again');
  assert.equal(JSON.parse(W.crew.table.get(jobKey(r))).s, 'done', 'and now marked done');
});

await test('consumer without the crew object: a KV marker stands in', async () => {
  const r = rec(), kv = mkKv({ [OLOG]: [r] }); let sent = 0;
  const deps = { plan: async () => PLAN, record: async () => r, send: async () => { sent++; return true; } };
  assert.equal(await inrRun({ STORE: kv }, { k: r.k, first: r.first }, deps), 'sent');
  assert.equal(kv.opts.get(INR_SENT + r.k + ':' + r.first).expirationTtl, 14 * 86400);
  assert.equal(await inrRun({ STORE: kv }, { k: r.k, first: r.first }, deps), 'already');
  assert.equal(sent, 1);
});

await test('consumer: the AOC index cannot be written: tried again later (backoff), the claim given up; the next try sends it once', async () => {
  const r = rec(), W = world({ [OLOG]: [r] });
  W.kv.fail.add(AOCI);
  const b1 = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 3);
  await Worker.queue(b1, W.env, { waitUntil() {} });
  assert.equal(b1.messages[0].acked, false); assert.deepEqual(b1.messages[0].retried, { delaySeconds: 120 });
  assert.equal(W.crew.table.has(jobKey(r)), false, 'no claim left behind');
  W.kv.fail.delete(AOCI);
  const b2 = mkBatch([{ t: 'inr', k: r.k, first: r.first }], 4);
  await Worker.queue(b2, W.env, { waitUntil() {} });
  assert.equal(b2.messages[0].acked, true); assert.equal(inrs(W.kv).length, 1);
});

await test('consumer: a record not in the log yet (KV behind in this location) is tried again; a report turned off, or hours old, is dropped', async () => {
  const r = rec(), W = world({ [OLOG]: [] });
  const b = mkBatch([{ t: 'inr', k: r.k, first: r.first }]);
  await Worker.queue(b, W.env, { waitUntil() {} });
  assert.deepEqual(b.messages[0].retried, { delaySeconds: 30 });
  /* turned off on /admin meanwhile */
  const off = world({ [OLOG]: [r], 'stands:v1:plan': { ...PLAN, inr: false } });
  assert.equal(await inrRun(off.env, { k: r.k, first: r.first }, { plan: async () => ({ inr: false }), record: async () => r, send: async () => { throw new Error('must not send'); } }), 'off');
  /* still on the queue hours later */
  const old = rec({ in: NOW - 7 * 3600e3 });
  assert.equal(await inrRun(world().env, { k: old.k, first: old.first }, { plan: async () => PLAN, record: async () => old, send: async () => { throw new Error('must not send'); } }), 'stale');
});

await test('consumer: one bad message never holds up the others in the batch', async () => {
  const r = rec(), W = world({ [OLOG]: [r] });
  const out = await jobsRun(mkBatch([{ t: 'nope' }, { t: 'inr', k: 'X:Y:Z', first: 1 }, { t: 'inr', k: r.k, first: r.first }]), W.env, {
    inr: { plan: async () => PLAN, record: async (k) => (k === r.k ? r : null), send: async () => true } });
  assert.deepEqual(out, ['unknown', 'retry', 'sent']);
});

await test('opsTick → queue → consumer: the cron puts the arrival on the queue (it sends nothing itself), the consumer sends it once', async () => {
  NOW = Math.ceil((NOW + 1) / 600_000) * 600_000 + 60_000;   // not on a 10-minute mark: no SIGMET watch
  NET.feed = { general: { update_timestamp: new Date(NOW).toISOString() }, controllers: [], atis: [], pilots: [
    { callsign: 'PAW202', cid: 1000202, name: 'Pilot PAW202', latitude: 37.6155, longitude: -122.3896, altitude: 13, groundspeed: 0, heading: 280, transponder: '2000', logon_time: new Date(NOW - 3 * 3600e3).toISOString(),
      flight_plan: { aircraft_short: 'A21N', departure: 'KSEA', arrival: 'KSFO', altitude: 'FL360', flight_rules: 'I', route: 'DCT' } }] };
  const live = { 'PAW202:KSEA:KSFO': { k: 'PAW202:KSEA:KSFO', cs: 'PAW202', pilot: '', cid: '1000202', name: 'Pilot PAW202', dep: 'KSEA', arr: 'KSFO', ac: 'A21N', src: 'VATSIM', first: NOW - 3 * 3600e3, out: NOW - 2.6 * 3600e3, off: NOW - 2.5 * 3600e3, on: NOW - 12 * 60e3, still: NOW - 4 * 60e3, schedTried: 2 } };
  const W = world({ 'ooo:v1:live': live });
  await opsTick(W.env, { waitUntil() {} });
  assert.equal(inrs(W.kv).length, 0, 'nothing sent by the cron');
  assert.equal(W.q.sent.length, 1); assert.deepEqual(Object.keys(W.q.sent[0].body).sort(), ['first', 'k', 'r', 't']);
  assert.ok(W.kv.json(OLOG).some((r) => r.k === 'PAW202:KSEA:KSFO' && r.in), 'the IN time is logged before the job runs');
  const batch = mkBatch([W.q.sent[0].body, W.q.sent[0].body]);   // delivered twice
  await Worker.queue(batch, W.env, { waitUntil() {} });
  assert.ok(batch.messages.every((m) => m.acked));
  assert.equal(inrs(W.kv).length, 1, 'one report');
});

Date.now = realNow;
console.log(process.exitCode ? 'FAILED' : passed + ' passed, all passed');

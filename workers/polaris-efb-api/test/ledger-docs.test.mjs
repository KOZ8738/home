/* The five documents read, changed and written back whole, now changed through the ops ledger (src/ledger.js, its
   "doc:<name>" objects, Dec 2026): the OOOI watch and log (ooo.js), the calendar (cal.js), the admin's roles (mail.js),
   the AOC wording (aoctpl.js) and the gate plan (stands.js). For each, a control that loses an update without the
   ledger (KV alone: two read-change-writes that meet) and the same case kept with it; for the roles, a read that fails
   never writes back and a removed person loses access at once. Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/ledger-docs.test.mjs
   The Durable Object runs its own code over a stand-in storage; KV (slow reads, so two changes meet; "another
   location" copies that answer with an old value; puts that fail), Cloudflare Access and the crew object are stood in
   for; time is the test's. */
import assert from 'node:assert/strict';

let NOW = Date.UTC(2026, 11, 1, 12, 0);
const realNow = Date.now; Date.now = () => NOW;
const warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

let passed = 0;
async function test(name, fn) {
  NOW += 61_000;   // past every short cache in the code under test (roles 10 s, wording 60 s)
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- KV, stood in for. lag: ms a get takes to come back with what was there when it was asked (so two
   read-change-writes meet); frozen: keys whose get answers with what they held when frozen (a location whose copy has
   not caught up); fail / failPut: keys whose get / put throws ---- */
function mkKv(init = {}, { lag = 0 } = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, frozen: new Map(), fail: new Set(), failPut: new Set(), puts: [], lag,
    freeze(k) { kv.frozen.set(k, m.get(k)); },
    async get(k, t) {
      const v = kv.frozen.has(k) ? kv.frozen.get(k) : m.get(k);
      await wait(kv.lag);
      if (kv.fail.has(k)) throw new Error('KV GET failed (test)');
      if (v == null) return null;
      return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { if (kv.failPut.has(k)) throw new Error('KV PUT failed (test)'); kv.puts.push(k); m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
  };
  return kv;
}
const { OpsLedger } = await import('../src/ledger.js');
/* the ledger: one object per name, each over its own stand-in storage. down: every call answers 503 */
function mkLedger(env) {
  const L = { objs: new Map(), down: false, calls: [], alarms: [] };
  const obj = (name) => {
    if (!L.objs.has(name)) {
      const store = new Map(), storage = {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); },
        setAlarm: async (t) => { L.alarms.push({ name, t }); },
        delete: async (k) => { store.delete(k); },
      };
      L.objs.set(name, { store, storage, o: new OpsLedger({ storage }, env) });
    }
    return L.objs.get(name);
  };
  L.obj = obj;
  L.ns = { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => { const a = JSON.parse(init.body); L.calls.push({ ...a, on: n }); if (L.down) return new Response('{"error":"down (test)"}', { status: 503 }); return obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body })); } }) };
  return L;
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
const mkCrew = () => ({ idFromName: () => 'crew', get: () => ({ fetch: async () => jsonResp({ ok: true }) }) });
/* a world: KV with these keys, and (ledger, the default) the ops ledger. seed: the document objects as they are once
   settled (seeded from KV an hour ago); seed: false, their very first use */
const DOC_KEYS = { ooo: ['ooo:v1:live', 'ooo:v1:log'], cal: ['cal:v1:index', 'cal:v1:vam'], roles: ['admin:v1:roles'], aoctpl: ['aoc:v1:tpl'], plan: ['stands:v1:plan'] };
function world(init = {}, { ledger = true, seed = true, lag = 0 } = {}) {
  const kv = mkKv(init, { lag }), env = { STORE: kv, CREW: mkCrew(), ...AUTH };
  if (!ledger) return { kv, env };
  const L = mkLedger(env); env.LEDGER = L.ns;
  if (seed) for (const [doc, keys] of Object.entries(DOC_KEYS)) {
    const st = L.obj('doc:' + doc).store; st.set('doc', doc); st.set('ver', 1); st.set('full', 1); st.set('keyVer', {}); st.set('kvVer', {}); st.set('seedAt', NOW - 3600_000);
    for (const k of keys) st.set('p:' + k, init[k] == null ? null : structuredClone(typeof init[k] === 'string' ? JSON.parse(init[k]) : init[k]));
  }
  return { kv, env, L, part: (doc, k) => L.obj('doc:' + doc).store.get('p:' + k) };
}
/* "another isolate": its own KV binding over the same store (each isolate keeps its own queue of changes, ledger.js) */
const twin = (env) => ({ ...env, STORE: { ...env.STORE, get: env.STORE.get, put: env.STORE.put } });

/* ---- Cloudflare Access, stood in for (as admin-p0.test.mjs): a key made here signs the test sign-ins ---- */
const TEAM = 'docs.cloudflareaccess.com', AUD = 'docs-aud', AUTH = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
globalThis.fetch = async (u) => (String(u) === 'https://' + TEAM + '/cdn-cgi/access/certs' ? jsonResp({ keys: [jwk] }) : new Response('not here (test)', { status: 404 }));
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
async function signIn(email) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })), p = b64u(JSON.stringify({ aud: [AUD], iss: 'https://' + TEAM, email, exp: Math.floor(realNow() / 1000) + 7 * 86400 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(new Uint8Array(sig));
}
const ORIGIN = 'https://efb-api.example';
const post = (path, body, method = 'POST') => new Request(ORIGIN + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const { mailAdmin } = await import('../src/mail.js');
async function admin(env, email, path, { method = 'GET', body } = {}) {
  const headers = { 'Cf-Access-Jwt-Assertion': await signIn(email) };
  if (body) headers['Content-Type'] = 'application/json';
  const req = new Request(ORIGIN + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return mailAdmin(req, new URL(req.url), env, {});
}

/* ================= 1. OOOI: the minute's cron and a delay reason staff give meanwhile ================= */
const { oooWatch, oooAdmin } = await import('../src/ooo.js');
const LIVE = 'ooo:v1:live', LOG = 'ooo:v1:log';
/* A at its gate (finished this minute: logged), C in the air, and B new (no schedule: the cron asks for the check-ins,
   which is when staff save their reasons, the cron's read already made) */
const T0 = Date.UTC(2026, 11, 1, 8, 0);
const rowA = { k: 'PAW1:KSFO:KLAX', cs: 'PAW1', pilot: 'PAW0001', cid: '1', name: '', dep: 'KSFO', arr: 'KLAX', ac: 'A21N', src: 'vAMSYS', first: T0, out: T0 + 60e3, off: T0 + 600e3, on: T0 + 5000e3, in: T0 + 5400e3, std: T0, sta: T0 + 5000e3, schedTried: 1 };
const rowC = { k: 'PAW3:KSEA:KSFO', cs: 'PAW3', pilot: 'PAW0003', cid: '3', name: '', dep: 'KSEA', arr: 'KSFO', ac: 'A21N', src: 'vAMSYS', first: T0, out: T0 + 1800e3, off: T0 + 2400e3, std: T0, sta: T0 + 7200e3, schedTried: 1 };
const oooInit = () => ({ [LIVE]: { [rowA.k]: { ...rowA }, [rowC.k]: { ...rowC } }, [LOG]: [] });
const flights = { sources: {}, flights: [
  { cs: 'PAW1', dep: 'KSFO', arr: 'KLAX', gs: 0, alt: 100, vphase: 'Arrived', pilot: 'PAW0001' },
  { cs: 'PAW3', dep: 'KSEA', arr: 'KSFO', gs: 450, alt: 35000, vphase: 'Cruise', pilot: 'PAW0003' },
  { cs: 'PAW2', dep: 'KLAX', arr: 'KSFO', gs: 0, alt: 100, vphase: 'Boarding', pilot: 'PAW0002' }] };
const reason = (env, r, why) => oooAdmin(post('/admin/api/ooo/reason', { k: r.k, first: r.first, reason: why }), null, '/admin/api/ooo/reason', env, 'ops@example.test');
/* the cron's run, with staff giving A (finishing now) and C (still flying) their reasons while it runs */
async function runWithReasons(env) {
  const said = [];
  const deps = { checkins: async () => { said.push(await reason(env, rowA, 'wx'), await reason(env, rowC, 'atc')); return []; } };
  const r = await oooWatch(env, flights, deps, NOW);
  for (const s of said) assert.equal(s.status, 200, 'the reason was saved');
  return r;
}

await test('control: without the ledger, the cron writes back the watch list and the log as it read them: both reasons saved meanwhile are lost, even C\'s', async () => {
  const W = world(oooInit(), { ledger: false });
  await runWithReasons(W.env);
  assert.equal(W.kv.json(LOG).find((r) => r.k === rowA.k).reason, undefined, "A's reason lost");
  assert.equal(W.kv.json(LIVE)[rowC.k].reason, undefined, "C's reason lost");
});

await test('with the ledger: the same run keeps both reasons (A\'s goes into the log with it, C\'s stays on its row), in the ledger and in KV', async () => {
  const W = world(oooInit());
  const r = await runWithReasons(W.env);
  assert.equal(r.logged, 1);
  for (const log of [W.kv.json(LOG), W.part('ooo', LOG)]) { const a = log.find((x) => x.k === rowA.k); assert.equal(a.reason, 'wx'); assert.equal(a.reasonBy, 'ops@example.test'); }
  for (const live of [W.kv.json(LIVE), W.part('ooo', LIVE)]) { assert.equal(live[rowC.k].reason, 'atc'); assert.equal(live[rowA.k].tomb, 1); assert.ok(live['PAW2:KLAX:KSFO'], 'the new flight is watched'); }
  /* a reason given once it is in the log changes the log row */
  assert.equal((await reason(W.env, rowA, 'tech')).status, 200);
  assert.equal(W.kv.json(LOG).find((x) => x.k === rowA.k).reason, 'tech');
  /* a flight no longer listed is 404, nothing written */
  const ver = W.L.obj('doc:ooo').store.get('ver');
  assert.equal((await reason(W.env, { k: 'PAW9:KSFO:KLAX', first: 1 }, 'wx')).status, 404);
  assert.equal(W.L.obj('doc:ooo').store.get('ver'), ver);
});

await test('with the ledger: a run that another run wrote after (two crons at once) is refused, and leaves the other\'s minute as it is', async () => {
  const W = world(oooInit());
  let inner = null;
  const r = await oooWatch(W.env, flights, { checkins: async () => { if (!inner) inner = await oooWatch(W.env, flights, { checkins: async () => [] }, NOW); return []; } }, NOW);
  assert.equal(inner.logged, 1); assert.equal(r.stale, true);
  assert.equal(W.part('ooo', LOG).filter((x) => x.k === rowA.k).length, 1, 'logged once');
  assert.ok(warned.some((w) => /another run wrote first/.test(w)));
});

/* ================= 2. The calendar ================= */
const { calAdmin } = await import('../src/cal.js');
const CAL = 'cal:v1:index';
const entry = (title, d) => ({ title, type: 'meeting', s: NOW + d * 86400_000, e: NOW + d * 86400_000 + 3600_000, efb: true });
const calPost = (env, b) => calAdmin(post('/admin/api/cal', b), new URL(ORIGIN + '/admin/api/cal'), '/admin/api/cal', env, 'ops@example.test', null);
const calDel = (env, id) => { const u = new URL(ORIGIN + '/admin/api/cal?id=' + id); return calAdmin(new Request(u, { method: 'DELETE' }), u, '/admin/api/cal', env, 'ops@example.test', null); };

await test('control: without the ledger, two staff saving entries at once each write back the calendar without the other\'s', async () => {
  const W = world({ [CAL]: [] }, { ledger: false, lag: 5 });
  const [a, b] = await Promise.all([calPost(W.env, entry('Briefing', 1)), calPost(twin(W.env), entry('Training', 2))]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(W.kv.json(CAL).length, 1, 'one entry lost');
});

await test('with the ledger: the same two saves, an edit and a delete at once all stand; KV gets the calendar in order', async () => {
  const W = world({ [CAL]: [] }, { lag: 5 });
  const first = await (await calPost(W.env, entry('Old', 3))).json(), gone = await (await calPost(W.env, entry('Gone', 4))).json();
  const r = await Promise.all([calPost(W.env, entry('Briefing', 1)), calPost(twin(W.env), entry('Training', 2)), calPost(W.env, { ...entry('Old, moved', 5), id: first.item.id }), calDel(W.env, gone.item.id)]);
  assert.deepEqual(r.map((x) => x.status), [200, 200, 200, 200]);
  assert.deepEqual(W.kv.json(CAL).map((v) => v.title), ['Briefing', 'Training', 'Old, moved']);
  assert.deepEqual(W.part('cal', CAL).map((v) => v.title), ['Briefing', 'Training', 'Old, moved']);
  assert.equal((await calDel(W.env, gone.item.id)).status, 404, 'deleted already');
});

/* the calendar's size: a part is one Durable Object value (2 MB at most) */
const big = (n) => Array.from({ length: n }, (_, i) => ({ id: 'b' + i, title: 'Long ' + i, type: 'notice', s: NOW + (i + 1) * 3600_000, e: NOW + (i + 2) * 3600_000, body: 'x'.repeat(4000), to: null, efb: true, t: 1, by: 'x' }));
await test('with the ledger: a calendar write that would pass ~1.5 MB is refused ("the calendar is full"), nothing written; a delete still goes', async () => {
  const W = world({ [CAL]: big(380) }), before = W.kv.m.get(CAL);
  const r = await calPost(W.env, entry('One more', 1));
  assert.equal(r.status, 409); assert.equal((await r.json()).error, 'The calendar is full: shorten or delete old entries');
  assert.equal(W.kv.m.get(CAL), before); assert.equal(W.part('cal', CAL).length, 380);
  assert.equal((await calDel(W.env, 'b0')).status, 200);
  assert.equal(W.part('cal', CAL).length, 379); assert.equal(W.kv.json(CAL).length, 379);
});

await test('with the ledger: a KV calendar too big for the ledger is not seeded (503, logged), nothing cut, KV left for its readers', async () => {
  const W = world({ [CAL]: big(480) }, { seed: false }), before = W.kv.m.get(CAL);
  const r = await calPost(W.env, entry('One more', 1));
  assert.equal(r.status, 503); assert.match((await r.json()).error, /calendar is temporarily unavailable/);
  assert.equal(W.L.obj('doc:cal').store.has('doc'), false, 'nothing kept'); assert.equal(W.kv.m.get(CAL), before);
  assert.ok(warned.some((w) => /cal:v1:index is \d+ bytes, more than the ledger keeps/.test(w)));
  /* made smaller in KV (the dashboard), the next use seeds */
  W.kv.m.set(CAL, JSON.stringify(big(10)));
  assert.equal((await calPost(W.env, entry('One more', 1))).status, 200);
  assert.equal(W.part('cal', CAL).length, 11);
});

/* ================= 3. The roles ================= */
const ROLES = 'admin:v1:roles';
const ROLES_ON = { people: { 'boss@example.test': { role: 'admin' }, 'chief@example.test': { role: 'admin' }, 'ops@example.test': { role: 'ops' } }, roles: { ops: { name: 'Operations', pages: ['fw'], can: ['msg'] } }, at: 1, by: 'boss@example.test' };
const rolesPost = (env, who, body) => admin(env, who, '/admin/api/roles', { method: 'POST', body });

await test('control: without the ledger, a person removed while another administrator adds someone comes back (each wrote the roles as read)', async () => {
  const W = world({ [ROLES]: ROLES_ON }, { ledger: false, lag: 5 });
  const [a, b] = await Promise.all([rolesPost(W.env, 'boss@example.test', { email: 'ops@example.test', role: null }), rolesPost(twin(W.env), 'chief@example.test', { email: 'new@example.test', role: 'ops' })]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  const R = W.kv.json(ROLES);
  assert.ok(R.people['ops@example.test'] || !R.people['new@example.test'], 'one change lost: ' + JSON.stringify(Object.keys(R.people)));
});

await test('with the ledger: the same two changes both stand; the removed person is turned away at once in another isolate whose KV copy still lists them', async () => {
  const W = world({ [ROLES]: ROLES_ON }, { lag: 5 });
  W.kv.freeze(ROLES);   // "another location": its KV copy is the one from before both changes
  const [a, b] = await Promise.all([rolesPost(W.env, 'boss@example.test', { email: 'ops@example.test', role: null }), rolesPost(twin(W.env), 'chief@example.test', { email: 'new@example.test', role: 'ops' })]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  for (const R of [W.part('roles', ROLES), JSON.parse(W.kv.m.get(ROLES))]) { assert.equal(R.people['ops@example.test'], undefined, 'stays removed'); assert.equal(R.people['new@example.test'].role, 'ops'); }
  NOW += 11_000;   // past the 10-second copy: an isolate that last read before the change
  const me = await admin(W.env, 'ops@example.test', '/admin/api/me');
  assert.equal(me.status, 403, 'no role any more'); assert.match((await me.json()).error, /has no role/);
  assert.equal((await admin(W.env, 'new@example.test', '/admin/api/me')).status, 200);
  /* the same KV copy without the ledger (KV alone) would still have let them in */
  NOW += 11_000;
  assert.equal((await admin({ ...W.env, LEDGER: undefined }, 'ops@example.test', '/admin/api/me')).status, 200, 'control: the stale KV copy still lists them');
  /* the ledger not answering: 503 for everyone (no owners here), never KV's copy, which may be behind, nor "roles off" */
  NOW += 11_000; W.kv.frozen.clear(); W.L.down = true;
  for (const who of ['ops@example.test', 'stranger@example.test', 'boss@example.test']) {
    const r = await admin(W.env, who, '/admin/api/me'); assert.equal(r.status, 503, who); assert.match((await r.json()).error, /Roles are temporarily unavailable/);
  }
  assert.equal((await admin(W.env, 'boss@example.test', '/admin')).status, 503, 'the page too');
  /* a change while the ledger is down is refused (503), never made on KV behind its back */
  const c = await rolesPost(W.env, 'boss@example.test', { email: 'x@example.test', role: 'ops' });
  assert.equal(c.status, 503); assert.equal(JSON.parse(W.kv.m.get(ROLES)).people['x@example.test'], undefined);
});

await test('with the ledger: "keep one administrator" is checked again on the newer roles: two administrators each removing the other cannot leave none', async () => {
  const W = world({ [ROLES]: { ...ROLES_ON, people: { 'boss@example.test': { role: 'admin' }, 'chief@example.test': { role: 'admin' } } } }, { lag: 5 });
  const r = await Promise.all([rolesPost(W.env, 'boss@example.test', { email: 'chief@example.test', role: null }), rolesPost(W.env, 'chief@example.test', { email: 'boss@example.test', role: null })]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 403], 'the second is no administrator any more');
  const P = W.part('roles', ROLES).people;
  assert.equal(Object.values(P).filter((p) => p.role === 'admin').length, 1);
});

await test('with the ledger: a failed read never writes back: KV failing at the first use is 503, nothing kept in the ledger or written to KV, no way in', async () => {
  const W = world({ [ROLES]: ROLES_ON }, { seed: false }); W.kv.fail.add(ROLES);
  for (const who of ['stranger@example.test', 'boss@example.test']) assert.equal((await admin(W.env, who, '/admin/api/me')).status, 503, who);
  const w = await rolesPost(W.env, 'stranger@example.test', { email: 'stranger@example.test', role: 'admin' });
  assert.equal(w.status, 503);
  assert.equal(W.L.obj('doc:roles').store.has('doc'), false, 'the ledger kept nothing'); assert.equal(W.kv.puts.includes(ROLES), false);
  /* stored roles that are not a roles record: 503, left as they were */
  NOW += 11_000;
  const W2 = world({ [ROLES]: '{"roles":{}}' }, { seed: false });
  assert.equal((await admin(W2.env, 'stranger@example.test', '/admin/api/me')).status, 503);
  assert.equal((await rolesPost(W2.env, 'stranger@example.test', { email: 'stranger@example.test', role: 'admin' })).status, 503);
  assert.equal(W2.kv.m.get(ROLES), '{"roles":{}}');
  /* KV answers again: seeded, and the roles are obeyed */
  NOW += 11_000; W.kv.fail.clear();
  assert.equal((await admin(W.env, 'stranger@example.test', '/admin/api/me')).status, 403);
  assert.equal((await admin(W.env, 'boss@example.test', '/admin/api/me')).status, 200);
});

await test('with the ledger: seeded from a stale KV read, what KV gained or lost meanwhile is merged in (a removal by an isolate on the old code is not undone); the change made here stands', async () => {
  const W = world({ [ROLES]: ROLES_ON }, { seed: false }); W.kv.freeze(ROLES);
  /* meanwhile, KV (another location, or an isolate still on the old code) lost ops@ and gained late@ */
  const theirs = structuredClone(ROLES_ON); delete theirs.people['ops@example.test']; theirs.people['late@example.test'] = { role: 'ops' };
  W.kv.m.set(ROLES, JSON.stringify(theirs));
  assert.equal((await rolesPost(W.env, 'boss@example.test', { email: 'new@example.test', role: 'ops' })).status, 200);
  assert.equal(JSON.parse(W.kv.m.get(ROLES)).people['new@example.test'], undefined, 'KV not written from a read that may be stale');
  NOW += 91_000; W.kv.frozen.clear();
  await W.L.obj('doc:roles').o.alarm();
  const P = JSON.parse(W.kv.m.get(ROLES)).people;
  assert.deepEqual(Object.keys(P).sort(), ['boss@example.test', 'chief@example.test', 'late@example.test', 'new@example.test']);
  assert.deepEqual(W.part('roles', ROLES).people, P);
  NOW += 11_000;
  assert.equal((await admin(W.env, 'ops@example.test', '/admin/api/me')).status, 403, 'the removal holds');
});

/* ---- the owners (ADMIN_OWNERS): the break-glass ---- */
const NO_ADMIN = { people: { 'ops@example.test': { role: 'ops' } }, roles: ROLES_ON.roles, at: 1, by: 'x' };   // nobody listed can get back in as administrator
const OWN = 'owner@example.test';
await test('owners: an owner is an administrator with a roles record that has none, and with the ledger down; everyone else is not', async () => {
  const W = world({ [ROLES]: NO_ADMIN }), env = { ...W.env, ADMIN_OWNERS: ' ' + OWN.toUpperCase() + ' , not-an-email ' };
  const me = await admin(env, OWN, '/admin/api/me'); assert.equal(me.status, 200);
  const mj = await me.json(); assert.equal(mj.role, 'admin'); assert.ok(mj.can.includes('roles'));
  assert.equal((await admin(env, 'boss@example.test', '/admin/api/me')).status, 403, 'not an owner, not listed');
  assert.equal((await admin(env, 'ops@example.test', '/admin/api/roles')).status, 403, 'a role that is not administrator');
  /* the roles page shows the owner as an administrator, marked owner, with where it is set */
  const g = await (await admin(env, OWN, '/admin/api/roles')).json();
  const o = g.people.find((p) => p.email === OWN);
  assert.equal(o.role, 'admin'); assert.equal(o.owner, true); assert.match(o.note, /Cloudflare › Workers › polaris-efb-api › Settings › Variables and Secrets/);
  assert.equal(g.roles.find((r) => r.id === 'admin').n, 1);
  /* the owner gives the admin back to someone: saved (through the ledger) */
  assert.equal((await rolesPost(env, OWN, { email: 'boss@example.test', role: 'admin' })).status, 200);
  NOW += 11_000;
  assert.equal((await admin(env, 'boss@example.test', '/admin/api/me')).status, 200);
  /* the ledger down: the owner still gets in (the page and the API), a non-owner gets 503 */
  NOW += 11_000; W.L.down = true;
  assert.equal((await admin(env, OWN, '/admin')).status, 200);
  const me2 = await admin(env, OWN, '/admin/api/me'); assert.equal(me2.status, 200); assert.equal((await me2.json()).role, 'admin');
  assert.equal((await admin(env, 'boss@example.test', '/admin/api/me')).status, 503);
  /* but roles are never changed on what cannot be read, owner or not */
  assert.equal((await rolesPost(env, OWN, { email: 'x@example.test', role: 'ops' })).status, 503);
});

await test('owners: cannot be removed or demoted on the roles page; "keep at least one administrator" counts them', async () => {
  const W = world({ [ROLES]: ROLES_ON }), env = { ...W.env, ADMIN_OWNERS: OWN + ',chief@example.test' };
  for (const b of [{ email: 'chief@example.test', role: null }, { email: 'chief@example.test', role: 'ops' }, { email: OWN, role: 'ops' }]) {
    const r = await rolesPost(env, 'boss@example.test', b); assert.equal(r.status, 409, JSON.stringify(b)); assert.match((await r.json()).error, /is an owner.*ADMIN_OWNERS/);
  }
  assert.equal(W.part('roles', ROLES).people['chief@example.test'].role, 'admin', 'unchanged');
  /* a pilot ID for an owner, keeping administrator, is fine */
  assert.equal((await rolesPost(env, 'boss@example.test', { email: 'chief@example.test', role: 'admin', pilot: 'PAW0009' })).status, 200);
  /* with owners, the last listed administrator may go (the owners stay administrators) */
  const W2 = world({ [ROLES]: { ...ROLES_ON, people: { 'boss@example.test': { role: 'admin' }, 'ops@example.test': { role: 'ops' } } } });
  assert.equal((await rolesPost(W2.env, 'boss@example.test', { email: 'boss@example.test', role: 'ops' })).status, 409, 'no owners: kept');
  assert.equal((await rolesPost({ ...W2.env, ADMIN_OWNERS: OWN }, 'boss@example.test', { email: 'boss@example.test', role: 'ops' })).status, 200);
});

await test('owners: ADMIN_OWNERS empty (or not emails) widens nothing; an owner still needs Cloudflare Access (and passes ADMIN_EMAILS)', async () => {
  const W = world({ [ROLES]: NO_ADMIN });
  for (const owners of [undefined, '', ' , ', 'owner', '@example.test']) {
    NOW += 11_000;
    const env = { ...W.env, ADMIN_OWNERS: owners };
    assert.equal((await admin(env, OWN, '/admin/api/me')).status, 403, String(owners));
    assert.equal((await rolesPost(env, OWN, { email: OWN, role: 'admin' })).status, 403, String(owners));
    NOW += 11_000; W.L.down = true; assert.equal((await admin(env, OWN, '/admin/api/me')).status, 503, String(owners)); W.L.down = false;
  }
  assert.equal(W.part('roles', ROLES).people[OWN], undefined);
  /* no Access sign-in: locked, owner or not */
  const env = { ...W.env, ADMIN_OWNERS: OWN };
  const r = await mailAdmin(new Request(ORIGIN + '/admin/api/me'), new URL(ORIGIN + '/admin/api/me'), env, {});
  assert.equal(r.status, 401);
  const bad = await mailAdmin(new Request(ORIGIN + '/admin/api/me', { headers: { 'Cf-Access-Jwt-Assertion': (await signIn(OWN)).slice(0, -4) + 'AAAA' } }), new URL(ORIGIN + '/admin/api/me'), env, {});
  assert.ok(bad.status === 401 || bad.status === 403, 'a token that does not verify: ' + bad.status);
  /* ADMIN_EMAILS (the extra allow list) lets an owner through, and no one else it does not list */
  NOW += 11_000;
  const env2 = { ...env, ADMIN_EMAILS: 'ops@example.test' };
  assert.equal((await admin(env2, OWN, '/admin/api/me')).status, 200);
  assert.equal((await admin(env2, 'boss@example.test', '/admin/api/me')).status, 403);
});

/* ================= 4. The wording of the automatic AOC messages ================= */
const { aocTplAdmin } = await import('../src/aoctpl.js');
const TPL = 'aoc:v1:tpl';
const tplSave = (env, b) => aocTplAdmin(post('/admin/api/aoctpl', { v: 2, ...b }), '/admin/api/aoctpl', env, 'ops@example.test');
const lsSave = { kind: 'ls', fields: { title: 'LOADSHEET', body: 'LOADSHEET {FLIGHT} {ZFW:9}' } };
const inrSave = { kind: 'inr', fields: { title: 'IN REPORT', body: '{CALLSIGN} IN {IN}' } };

await test('control: without the ledger, two wording saves at once: one message\'s wording is erased by the other\'s save', async () => {
  const W = world({ [TPL]: { at: 1, by: 'x', m: {} } }, { ledger: false, lag: 5 });
  const r = await Promise.all([tplSave(W.env, lsSave), tplSave(twin(W.env), inrSave)]);
  assert.deepEqual(r.map((x) => x.status), [200, 200]);
  assert.equal(Object.keys(W.kv.json(TPL).m).length, 1, 'one wording lost');
});

await test('with the ledger: the same two saves and a reset at once all stand', async () => {
  const W = world({ [TPL]: { at: 1, by: 'x', m: { gate: { title: 'STAND', titleChg: 'STAND CHANGE', body: '{GATE}', bodyNone: 'NONE' } } } }, { lag: 5 });
  const r = await Promise.all([tplSave(W.env, lsSave), tplSave(twin(W.env), inrSave), tplSave(W.env, { kind: 'gate', reset: true })]);
  assert.deepEqual(r.map((x) => x.status), [200, 200, 200]);
  for (const m of [W.kv.json(TPL).m, W.part('aoctpl', TPL).m]) assert.deepEqual(Object.keys(m).sort(), ['inr', 'ls']);
});

/* ================= 5. The gate plan ================= */
const { standsAdmin } = await import('../src/stands.js');
const PLAN = 'stands:v1:plan';
const PLAN0 = { on: true, dep: false, ls: true, sig: true, inr: true, lead: 30, miss: 'skip', apts: { KLAX: [{ stands: 'D1-D10', fl: 'all', ac: 'all', term: 'T4' }] }, at: 1000, swAt: 1000, aptsAt: 1000, by: 'boss@example.test' };
const JFK = { KJFK: [{ stands: 'B20-B30', fl: 'intl', ac: 'wide', term: '1' }] }, SFO = { KSFO: [{ stands: 'A1-A5', fl: 'dom', ac: 'narrow', term: '' }] };
async function stPost(env, body, who = 'ann@example.test') { const r = await standsAdmin(post('/admin/api/stands', body), new URL(ORIGIN + '/admin/api/stands'), '/admin/api/stands', env, who, {}, null); return { status: r.status, j: await r.json() }; }

await test('control: without the ledger, two saves of the gates from the same base both pass, and the first is lost without a word', async () => {
  const W = world({ [PLAN]: PLAN0 }, { ledger: false, lag: 5 });
  const r = await Promise.all([stPost(W.env, { part: 'apts', base: 1000, apts: JFK }), stPost(twin(W.env), { part: 'apts', base: 1000, apts: SFO }, 'bo@example.test')]);
  assert.deepEqual(r.map((x) => x.status), [200, 200], 'both told it was saved');
  assert.deepEqual(W.kv.json(PLAN).apts, SFO, "Ann's gates gone, though she was told they were saved");
});

await test('with the ledger: of the same two saves one is saved and the other gets "changed while you had it open" (409, with the plan now); the other half saved at once is kept', async () => {
  const W = world({ [PLAN]: PLAN0 }, { lag: 5 });
  const r = await Promise.all([stPost(W.env, { part: 'apts', base: 1000, apts: JFK }), stPost(twin(W.env), { part: 'apts', base: 1000, apts: SFO }, 'bo@example.test'), stPost(W.env, { part: 'sw', base: 1000, dep: true })]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 200, 409]);
  const lost = r.find((x) => x.status === 409), won = r.slice(0, 2).find((x) => x.status === 200);
  assert.equal(lost.j.conflict, true); assert.match(lost.j.error, /changed the gate plan/);
  const p = W.kv.json(PLAN);
  assert.deepEqual(p.apts, won.j.plan.apts); assert.deepEqual(lost.j.plan.apts, p.apts, 'the 409 carries the plan as it is');
  assert.equal(p.dep, true, 'the switches saved at the same moment are kept'); assert.deepEqual(W.part('plan', PLAN), p);
  /* a save without base (an older page) is not checked, but still keeps the other half as it is then */
  const n = await Promise.all([stPost(W.env, { part: 'sw', ls: false }), stPost(W.env, { part: 'apts', apts: JFK })]);
  assert.deepEqual(n.map((x) => x.status), [200, 200]);
  assert.equal(W.kv.json(PLAN).ls, false); assert.deepEqual(W.kv.json(PLAN).apts, JFK);
  /* the pages read the plan (and so their base) from the ledger, even where KV's copy is behind */
  W.kv.freeze(PLAN); await stPost(W.env, { part: 'sw', base: W.kv.json(PLAN).swAt, sig: false });
  const g = await standsAdmin(new Request(ORIGIN + '/admin/api/stands'), new URL(ORIGIN + '/admin/api/stands'), '/admin/api/stands', W.env, 'ann@example.test', {}, null);
  assert.equal((await g.json()).plan.sig, false);
});

const { autoPlan } = await import('../src/stands.js');
await test('with the ledger: the cron goes by the ledger\'s plan (gates or arrival reports turned off hold at once), KV\'s only when the ledger does not answer', async () => {
  const W = world({ [PLAN]: PLAN0 });
  /* turned off on Automatic messages; KV's copy not written yet (the seed's first 90 s, or a copy that failed) */
  W.kv.failPut.add(PLAN);
  assert.equal((await stPost(W.env, { part: 'sw', base: 1000, on: false, inr: false })).status, 200);
  assert.equal(W.kv.json(PLAN).on, true, "KV's copy still says on");
  const p = await autoPlan(W.env); assert.equal(p.on, false); assert.equal(p.inr, false);
  W.L.down = true; assert.equal((await autoPlan(W.env)).on, true, 'the ledger down: KV, as before'); W.L.down = false;
  assert.equal((await autoPlan({ STORE: W.kv })).on, true, 'no ledger: KV');
});

/* ================= 6. The seed's merge and the KV copy ================= */
const { merge3, DOCS } = await import('../src/ledger.js');
await test('the seed\'s merge of a list (the calendar): what KV gained, changed or lost since the seed is taken, unless changed here; the order kept', () => {
  const sp = DOCS.cal[CAL], e = (id, s, x = '') => ({ id, s, title: id + x });
  const seed = [e('a', 1), e('b', 2), e('c', 3)];
  const ours = [e('a', 1, ' (edited here)'), e('c', 3), e('n', 4)];                  // a edited, b deleted, n added here
  const kv = [e('a', 1, ' (edited there)'), e('b', 2), e('k', 5), e('c', 3, ' (edited there)')];   // and there: a, c edited, k added
  const m = merge3(sp, seed, ours, kv);
  assert.equal(m.took, true);
  assert.deepEqual(m.v.map((x) => x.title), ['a (edited here)', 'c (edited there)', 'n', 'k']);
  /* KV deleted one this object left alone: deleted */
  assert.deepEqual(merge3(sp, seed, seed, [e('a', 1), e('c', 3)]).v.map((x) => x.id), ['a', 'c']);
  /* nothing new in KV: this object's as it is */
  assert.equal(merge3(sp, seed, ours, seed).took, false);
});

await test('with the ledger: a first use (calendar) writes nothing to KV until its seed is merged; an entry the stale seed missed is kept', async () => {
  const W = world({ [CAL]: [] }, { seed: false }); W.kv.freeze(CAL);
  W.kv.m.set(CAL, JSON.stringify([{ ...entry('Missed', 6), id: 'm1', t: NOW }]));   // KV has it; the seed's read does not
  assert.equal((await calPost(W.env, entry('Briefing', 1))).status, 200);
  assert.deepEqual(W.kv.json(CAL).map((v) => v.title), ['Missed'], 'not written over from a read that may be stale');
  NOW += 91_000; W.kv.frozen.clear(); await W.L.obj('doc:cal').o.alarm();
  assert.deepEqual(W.kv.json(CAL).map((v) => v.title), ['Briefing', 'Missed']);
  assert.equal(W.L.obj('doc:cal').store.has('b:' + CAL), false, 'the seed let go');
});

await test('with the ledger: KV refusing its copy does not fail the change (the ledger has it); the alarm copies it later', async () => {
  const W = world({ [CAL]: [] });
  W.kv.failPut.add(CAL);
  assert.equal((await calPost(W.env, entry('Briefing', 1))).status, 200);
  assert.deepEqual(W.part('cal', CAL).map((v) => v.title), ['Briefing']); assert.deepEqual(W.kv.json(CAL), []);
  assert.ok(W.L.alarms.some((a) => a.name === 'doc:cal'), 'the alarm is set');
  W.kv.failPut.clear(); await W.L.obj('doc:cal').o.alarm();
  assert.deepEqual(W.kv.json(CAL).map((v) => v.title), ['Briefing']);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? '' : ', all passed'));

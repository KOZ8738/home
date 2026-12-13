/* The Worker's P2 fixes of Dec 2026 (the EFB audit):
     P2-10  push subscriptions belong to their pilot: unsub takes off only the pilot's own (no pilot named: refused, and
            /api/efb/push/unsub names the pilot signed in); sub does not take another pilot's device over by its
            endpoint alone (403), only with the same keys (the same browser, another pilot signed in there: what was
            held for the pilot before is dropped); the same pilot subscribing again is as before.
     P2-7   the admin page in the EFB's Admin app posts to the EFB only, never "*": the parent's origin from
            location.ancestorOrigins (nothing when it is not the EFB's), else document.referrer when it is the EFB's,
            else each of the EFB's origins (the browser delivers to the parent's only).
     P2-14  a browser's WebSocket ticket (wt) is good for one connection: it carries a nonce, the Worker passes its id to
            the pilot's PfdRelay, which keeps the ids it has let in for 90 s in memory and answers one seen again 401
            before any socket is made or replaced. No KV write.
     Grok P2-1  airport-layout?warm=1 says whether the map is ready: { ok, ready: true } 200 when it is kept (or known to
            have none), { ok, ready: false } 202 when its build has only just started.
     P1 review polish: Photos' 503 (the sign-in not checked) has Retry-After and retry: true; desk, Polaris Cam and
            Cabin (and Navdata) answer the same 503, not 500; /auth/logout whose record cannot be written still revokes
            the PFD sockets and takes push off, then 503.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/efb-p2-worker.test.mjs
   KV, the Durable Objects (the crew object over node:sqlite, PfdRelay's sockets), the browser and Overpass are stood in
   for. */
process.env.TZ = 'UTC';
process.removeAllListeners('warning');   /* node:sqlite says it is experimental: not a test failure */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHmac } from 'node:crypto';
import { authRoute, wsTicket, wsTicketInfo, wsTicketOnce, navWsTicket, RecUnavailable } from '../src/auth.js';
import { PfdRelay, pfdRoute } from '../src/pfd.js';
import { Crew } from '../src/crew.js';
import { ADMIN_HTML } from '../src/admin.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 6).join('\n     ')); process.exitCode = 1; }
}
const realWarn = console.warn, warned = []; console.warn = (...a) => { warned.push(a.join(' ')); };

/* a clock that can be moved on (auth.js keeps a pilot record read in the last 30 s in memory) */
const realNow = Date.now; let SHIFT = 0;
Date.now = () => realNow() + SHIFT;
const later = (ms) => { SHIFT += ms; };

/* KV: a Map; fail = true makes every read throw, failPut every write */
function mkKv() {
  const m = new Map();
  const kv = { m, fail: false, failPut: false, gets: 0, puts: 0,
    async get(k, t) { kv.gets++; if (kv.fail) throw new Error('KV GET failed: 500'); const v = m.get(k); if (v == null) return null; const type = t && typeof t === 'object' ? t.type : t; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { if (kv.failPut) throw new Error('KV PUT failed: 500'); kv.puts++; m.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
  return kv;
}
const KEY = 'test-key';
function mint(u, sid, exp = Date.now() + 30 * 86400_000) {
  const body = Buffer.from(JSON.stringify({ u, pid: 1, n: 'Test', r: 'Captain', c: '1234567', sid, iat: Date.now(), exp })).toString('base64url');
  return 'v1.' + body + '.' + createHmac('sha256', KEY).update('v1.' + body).digest('base64url');
}
const recPut = (kv, u, sids) => kv.m.set('auth:p:' + u, JSON.stringify({ u, pid: 1, name: 'Test', s: sids.map((sid) => ({ sid, t: Date.now(), exp: Date.now() + 30 * 86400_000 })), nk: [] }));
const recOf = (kv, u) => JSON.parse(kv.m.get('auth:p:' + u));
const bearer = (t, init = {}) => ({ ...init, headers: { Authorization: 'Bearer ' + t, ...(init.headers || {}) } });
const ORIGIN = 'https://koz8738.com';
const mkEnv = (extra) => ({ STORE: mkKv(), SESSION_KEY: KEY, ALLOWED_ORIGINS: ORIGIN + ',https://www.koz8738.com', EFB_URL: ORIGIN + '/efb/', VAMSYS_PILOT_CLIENT_ID: '1388', ...extra });
const deps = (extra) => ({ cors: () => ({}), json: (b, s, h) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h } }), display: async () => null, ...extra });
const authCall = (env, path, init, d) => { const url = new URL('https://efb-api.koz8738.com' + path); return authRoute(new Request(url, init), url, env, d || deps()); };
/* a Durable Object namespace that notes every call; answer(r) or throw(r) for what it does */
function mkNs(answer) {
  const ns = { calls: [], idFromName: (n) => 'id:' + n,
    get: (id) => ({ fetch: async (u, init) => { const r = u instanceof Request ? u : new Request(u, init); const t = r.method === 'GET' || r.method === 'HEAD' ? '' : await r.clone().text().catch(() => ''); let body = null; try { body = t ? JSON.parse(t) : null; } catch (e) { body = t; } ns.calls.push({ id, url: r.url, body }); return answer ? answer(r) : new Response('{"ok":true}'); } }) };
  return ns;
}
/* Cloudflare's edge cache, stood in for (index.js's edgeCache) */
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const ctx = { waitUntil() {} };
const { default: worker, layoutTake } = await import('../src/index.js');
const wfetch = (env, path, init = {}, c = ctx) => worker.fetch(new Request('https://efb-api.koz8738.com' + path, { ...init, headers: { Origin: ORIGIN, ...(init.headers || {}) } }), env, c);

/* the crew object over node:sqlite, and a namespace that reaches it */
async function mkCrew() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
  const crew = new Crew({ storage: { sql, getAlarm: async () => null, setAlarm: async () => {} } }, {});
  const rows = () => sql.exec('SELECT ep, u, p256dh, auth, cats FROM subs ORDER BY ep').toArray().map((r) => ({ ...r }));
  const ns = { idFromName: (n) => n, get: () => ({ fetch: (u, init) => crew.fetch(u instanceof Request ? u : new Request(u, init)) }) };
  return { crew, sql, rows, ns };
}
const EP1 = 'https://fcm.googleapis.com/fcm/send/dev-1', EP2 = 'https://web.push.apple.com/dev-2';
const K1 = { p256dh: 'BKEY-one', auth: 'AUTH-one' }, K2 = { p256dh: 'BKEY-two', auth: 'AUTH-two' }, K3 = { p256dh: 'BKEY-evil', auth: 'AUTH-evil' };

/* ================= P2-10: push subscriptions belong to their pilot ================= */

await test('P2-10 crew sub: a new endpoint, and the same pilot again (new keys, cats, Do Not Disturb): as before', async () => {
  const { crew, rows } = await mkCrew();
  assert.deepEqual(await crew.call({ op: 'sub', u: 'PAW0201', sub: { endpoint: EP1, keys: K1 } }), { ok: true, cats: ['mail', 'brief'], dnd: false, dndFlight: true });
  assert.deepEqual(await crew.call({ op: 'sub', u: 'PAW0201', sub: { endpoint: EP1, keys: K2 }, cats: ['mail'], dnd: true }), { ok: true, cats: ['mail'], dnd: true, dndFlight: true });
  assert.deepEqual(rows(), [{ ep: EP1, u: 'PAW0201', ...K2, cats: 'mail' }]);
  await assert.rejects(crew.call({ op: 'sub', sub: { endpoint: EP2, keys: K1 } }), (e) => e.status === 400, 'no pilot named: refused');
  assert.equal(rows().length, 1);
});

await test('P2-10 crew sub: another pilot\'s device is not taken over by its endpoint (403, nothing changed, nothing held dropped)', async () => {
  const { crew, sql, rows } = await mkCrew();
  await crew.call({ op: 'sub', u: 'PAW0202', sub: { endpoint: EP1, keys: K1 }, cats: ['mail'] });
  sql.exec('INSERT INTO held (ep, payload, at) VALUES (?, ?, ?)', EP1, '{"title":"for PAW0202"}', Date.now());
  await assert.rejects(crew.call({ op: 'sub', u: 'PAW0299', sub: { endpoint: EP1, keys: K3 } }), (e) => e.status === 403 && /another pilot/.test(e.message));
  await assert.rejects(crew.call({ op: 'sub', u: 'PAW0299', sub: { endpoint: EP1, keys: { p256dh: K1.p256dh, auth: K3.auth } } }), (e) => e.status === 403, 'one key right is not enough');
  assert.deepEqual(rows(), [{ ep: EP1, u: 'PAW0202', ...K1, cats: 'mail' }], 'still the first pilot\'s, with their keys');
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM held').toArray()[0].n, 1);
  /* the same pilot subscribing again keeps what is held for them */
  await crew.call({ op: 'sub', u: 'PAW0202', sub: { endpoint: EP1, keys: K1 } });
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM held').toArray()[0].n, 1);
});

await test('P2-10 crew sub: the same keys (the same browser, another pilot signed in there) take it over; what was held for the first pilot is dropped', async () => {
  const { crew, sql, rows } = await mkCrew();
  await crew.call({ op: 'sub', u: 'PAW0203', sub: { endpoint: EP1, keys: K1 } });
  sql.exec('INSERT INTO held (ep, payload, at) VALUES (?, ?, ?)', EP1, '{"title":"for PAW0203"}', Date.now());
  assert.equal((await crew.call({ op: 'sub', u: 'PAW0204', sub: { endpoint: EP1, keys: K1 } })).ok, true);
  assert.deepEqual(rows().map((r) => [r.ep, r.u]), [[EP1, 'PAW0204']]);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM held').toArray()[0].n, 0, 'the first pilot\'s held messages not shown to the second');
  assert.deepEqual((await crew.call({ op: 'subGet', u: 'PAW0203', endpoint: EP1 })).sub, null);
  assert.ok((await crew.call({ op: 'subGet', u: 'PAW0204', endpoint: EP1 })).sub);
});

await test('P2-10 crew unsub: only the pilot\'s own subscription; another pilot\'s left (same answer); no pilot named refused', async () => {
  const { crew, rows } = await mkCrew();
  await crew.call({ op: 'sub', u: 'PAW0205', sub: { endpoint: EP1, keys: K1 } });
  await crew.call({ op: 'sub', u: 'PAW0206', sub: { endpoint: EP2, keys: K2 } });
  assert.deepEqual(await crew.call({ op: 'unsub', u: 'PAW0206', endpoint: EP1 }), { ok: true }, 'nothing to learn about someone else\'s endpoint');
  assert.deepEqual(rows().map((r) => r.u), ['PAW0205', 'PAW0206']);
  await assert.rejects(crew.call({ op: 'unsub', endpoint: EP1 }), (e) => e.status === 400);
  await assert.rejects(crew.call({ op: 'unsub', u: '', endpoint: EP1 }), (e) => e.status === 400);
  assert.equal(rows().length, 2);
  await crew.call({ op: 'unsub', u: 'PAW0205', endpoint: EP1 });
  assert.deepEqual(rows().map((r) => r.ep), [EP2]);
});

await test('P2-10 the Worker: /api/efb/push/sub and /unsub act as the pilot signed in; another pilot gets 403 on sub and cannot take a device off', async () => {
  const C = await mkCrew(), env = mkEnv({ CREW: C.ns });
  recPut(env.STORE, 'PAW0207', ['sid-a']); recPut(env.STORE, 'PAW0208', ['sid-b']);
  const A = mint('PAW0207', 'sid-a'), B = mint('PAW0208', 'sid-b');
  const post = (t, path, b) => wfetch(env, path, bearer(t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }));
  let r = await post(A, '/api/efb/push/sub', { sub: { endpoint: EP1, keys: K1 }, cats: ['mail', 'brief'] });
  assert.equal(r.status, 200);
  r = await post(B, '/api/efb/push/sub', { sub: { endpoint: EP1, keys: K3 } });
  assert.equal(r.status, 403); assert.match((await r.json()).error, /another pilot/);
  r = await post(B, '/api/efb/push/unsub', { endpoint: EP1 });
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true });
  assert.deepEqual(C.rows().map((x) => [x.ep, x.u]), [[EP1, 'PAW0207']], 'still A\'s');
  assert.ok((await (await post(A, '/api/efb/push/state', { endpoint: EP1 })).json()).sub, 'A still has push on that device');
  r = await post(A, '/api/efb/push/unsub', { endpoint: EP1 });
  assert.equal(r.status, 200); assert.deepEqual(C.rows(), []);
  /* the same browser, B signed in there now (same keys): B may have it */
  await post(A, '/api/efb/push/sub', { sub: { endpoint: EP1, keys: K1 } });
  assert.equal((await post(B, '/api/efb/push/sub', { sub: { endpoint: EP1, keys: K1 } })).status, 200);
  assert.deepEqual(C.rows().map((x) => x.u), ['PAW0208']);
});

/* ================= P2-7: the admin page posts to the EFB only ================= */

const HEAD_JS = ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
/* the admin page's first script in a stand-in browser: framed (or not), with the parent's origin as the browser gives
   it (ancestorOrigins: Chrome, Safari) or only the referrer (Firefox); -> [[message, targetOrigin]] */
function adminPosts({ ancestors, referrer = '', origin = 'https://efb-api.koz8738.com', theme = 'dark', framed = true } = {}) {
  const posts = [];
  const parentWin = { postMessage(m, o) { posts.push([JSON.parse(JSON.stringify(m)), o]); } };
  const g = {
    localStorage: { getItem: () => null },
    document: { documentElement: { classList: { add() {} }, dataset: {} }, referrer, querySelector: (s) => (s === 'header' ? {} : null), addEventListener() {} },
    location: { origin, search: theme ? '?theme=' + theme : '', hash: '', ...(ancestors ? { ancestorOrigins: ancestors } : {}) },
    URL, URLSearchParams, setTimeout: (f) => { f(); return 1; }, clearTimeout() {},
    getComputedStyle: () => ({ backgroundColor: 'rgb(26, 26, 28)' }), matchMedia: () => ({ addEventListener() {} }), addEventListener() {},
  };
  g.window = g; g.parent = framed ? parentWin : g;
  vm.createContext(g); vm.runInContext(HEAD_JS, g);
  return posts;
}
const ADM = { pmAdmin: 1 }, TOP = { pmTop: 'rgb(26, 26, 28)' };

await test('P2-7 admin page: no postMessage with "*" anywhere in it', () => {
  assert.doesNotMatch(ADMIN_HTML, /postMessage\([^)]*,\s*["'`]\*["'`]\s*\)/);
  assert.doesNotThrow(() => new vm.Script(HEAD_JS), 'the first script parses');
});

await test('P2-7 admin page: the parent\'s origin from ancestorOrigins: the EFB\'s gets pmAdmin and pmTop; any other gets nothing', () => {
  assert.deepEqual(adminPosts({ ancestors: [ORIGIN] }), [[ADM, ORIGIN], [TOP, ORIGIN]]);
  assert.deepEqual(adminPosts({ ancestors: ['https://www.koz8738.com'] }), [[ADM, 'https://www.koz8738.com'], [TOP, 'https://www.koz8738.com']]);
  assert.deepEqual(adminPosts({ ancestors: ['https://evil.example'], referrer: ORIGIN + '/efb/' }), [], 'ancestorOrigins says who the parent is: a referrer cannot override it');
  assert.deepEqual(adminPosts({ ancestors: ['https://koz8738.com.evil.example'] }), []);
  assert.deepEqual(adminPosts({ ancestors: ['https://efb-api.koz8738.com'] }), [[ADM, 'https://efb-api.koz8738.com'], [TOP, 'https://efb-api.koz8738.com']], 'its own origin (location.origin)');
});

await test('P2-7 admin page: no ancestorOrigins (Firefox): the referrer when it is the EFB\'s; else each of the EFB\'s origins, never "*"', () => {
  assert.deepEqual(adminPosts({ referrer: 'https://www.koz8738.com/efb/' }), [[ADM, 'https://www.koz8738.com'], [TOP, 'https://www.koz8738.com']]);
  const all = [ORIGIN, 'https://www.koz8738.com', 'https://efb-api.koz8738.com'];
  for (const referrer of ['', 'https://polaris.cloudflareaccess.com/cdn-cgi/access/login', 'not a url', 'https://evil.example/']) {
    const p = adminPosts({ referrer });
    assert.deepEqual(p.map((x) => x[1]), [...all, ...all], referrer || '(no referrer)');
    assert.ok(p.every(([, o]) => o !== '*'));
  }
  assert.deepEqual(adminPosts({ framed: false, ancestors: [] }), [], 'not in a frame: nothing posted');
  assert.deepEqual(adminPosts({ ancestors: [ORIGIN], theme: '' }), [[ADM, ORIGIN]], 'no theme given: only pmAdmin at once');
});

/* ================= P2-14: one connection per browser ticket ================= */

/* PfdRelay over stand-in sockets (the hibernation API), and the Workers runtime's WebSocketPair and 101 answer */
function relayCtx() {
  const socks = [], store = new Map();
  return { socks, getWebSockets: (tag) => socks.filter((w) => !tag || w.tags.includes(tag)), getTags: (w) => w.tags,
    acceptWebSocket(w, tags) { w.tags = tags; socks.push(w); },
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, setAlarm: async () => {} } };
}
function mkSock() {
  return { readyState: 1, sent: [], closed: null, att: null,
    send(m) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(typeof m === 'string' ? m : JSON.stringify(m)); },
    close(code, why) { if (this.readyState !== 1) throw new Error('closed already'); this.closed = [code, why]; this.readyState = 2; },
    serializeAttachment(v) { this.att = structuredClone(v); }, deserializeAttachment() { return this.att; } };
}
let pairs = 0;
async function withRuntime(fn) {
  const RealResponse = globalThis.Response, hadPair = 'WebSocketPair' in globalThis;
  globalThis.WebSocketPair = class { constructor() { pairs++; return { 0: { client: true }, 1: mkSock() }; } };
  globalThis.Response = class extends RealResponse {
    constructor(body, init) { if (init && init.status === 101) { super(null, { status: 200 }); this.upgraded = true; } else super(body, init); }
  };
  try { return await fn(); } finally { globalThis.Response = RealResponse; if (!hadPair) delete globalThis.WebSocketPair; }
}

await test('P2-14 wsTicket: a nonce in each ticket (two for the same sign-in differ); wsTicketOnce gives its id; wsTicketInfo as before', async () => {
  const env = mkEnv(), s = { sid: 'sid-t', exp: Date.now() + 86400_000 };
  const a = await wsTicket(env, 'PAW0210', s), b = await wsTicket(env, 'PAW0210', s);
  assert.notEqual(a, b);
  const ia = await wsTicketOnce(env, a), ib = await wsTicketOnce(env, b);
  assert.equal(ia.u, 'PAW0210'); assert.equal(ia.sid, 'sid-t'); assert.equal(ia.sx, s.exp);
  assert.match(ia.id, /^[A-Za-z0-9_-]{16}$/); assert.notEqual(ia.id, ib.id);
  assert.ok(ia.exp > Date.now() && ia.exp <= Date.now() + 60_000);
  assert.deepEqual(await wsTicketInfo(env, a), { u: 'PAW0210', sid: 'sid-t', sx: s.exp });
  assert.equal(await wsTicketOnce(env, a.slice(0, -3) + 'AAA'), null, 'bad signature');
  assert.equal(await wsTicketOnce(env, await navWsTicket(env, 'PAW0210', 'kid')), null, 'a Navdata ticket is not a browser one');
  /* a ticket made before the nonce (no n): its signature is its id */
  const body = Buffer.from(JSON.stringify({ u: 'PAW0210', exp: Date.now() + 60_000 })).toString('base64url');
  const old = 'wt.' + body + '.' + createHmac('sha256', KEY).update('wt.' + body).digest('base64url');
  const io = await wsTicketOnce(env, old);
  assert.ok(io); assert.equal(io.id, old.split('.')[2]);
});

await test('P2-14 PfdRelay.takeWt: true once, false again within 90 s, pruned after; bounded', () => {
  const R = new PfdRelay(relayCtx(), mkEnv()), t0 = Date.now();
  assert.equal(R.takeWt('x', t0), true);
  assert.equal(R.takeWt('x', t0 + 1_000), false);
  assert.equal(R.takeWt('x', t0 + 89_000), false, 'past the ticket\'s 60 s, still remembered');
  assert.equal(R.takeWt('y', t0 + 91_000), true);
  assert.equal(R.usedWt.has('x'), false, 'pruned at 90 s');
  for (let i = 0; i < 2500; i++) R.takeWt('n' + i, t0 + 91_000);
  assert.ok(R.usedWt.size <= 2000);
});

await test('P2-14 a browser ticket opens one socket: used again it is 401 before anything is made, and a PC\'s socket is not replaced', async () => {
  await withRuntime(async () => {
    const env = mkEnv(), c = relayCtx(), R = new PfdRelay(c, env), seen = [];
    env.PFD = { idFromName: (n) => n, get: () => ({ fetch: (r) => { seen.push(new URL(r.url).searchParams.get('wt')); return R.fetch(r); } }) };
    const t = mint('PAW0211', 'sid-w'); recPut(env.STORE, 'PAW0211', ['sid-w']);
    const ticket = async () => (await (await pfdRoute(new Request('https://efb-api.koz8738.com/api/efb/pfd/ticket', bearer(t, { method: 'POST' })), new URL('https://efb-api.koz8738.com/api/efb/pfd/ticket'), env, {})).json()).ticket;
    const open = (role, tk) => { const u = new URL('https://efb-api.koz8738.com/api/efb/pfd/ws?role=' + role + '&ticket=' + encodeURIComponent(tk)); return pfdRoute(new Request(u, { headers: { Upgrade: 'websocket', Origin: ORIGIN } }), u, env, {}); };
    const tp = await ticket(), p0 = pairs;
    const r1 = await open('pub', tp);
    assert.equal(r1.upgraded, true); assert.equal(pairs, p0 + 1);
    assert.equal(seen[0], (await wsTicketOnce(env, tp)).id, 'the ticket\'s id passed to the relay');
    const pc = c.socks[0];
    const r2 = await open('pub', tp);
    assert.equal(r2.status, 401); assert.match(await r2.text(), /used/);
    assert.equal(pairs, p0 + 1, 'no socket made for it');
    assert.equal(pc.closed, null, 'the PC\'s socket not replaced by a replayed ticket');
    assert.equal((await open('sub', tp)).status, 401, 'nor as the other role');
    /* a new ticket: in, as before */
    const r3 = await open('sub', await ticket());
    assert.equal(r3.upgraded, true); assert.equal(c.socks.length, 2);
    assert.deepEqual(c.socks.map((w) => w.tags[0]), ['pub', 'sub']);
    assert.equal(env.STORE.puts, 0, 'no KV write for it');
  });
});

await test('P2-14 Polaris Navdata\'s tickets (nav=1): no wt passed (used up in KV as before); a relay call without wt (from before) is let in', async () => {
  await withRuntime(async () => {
    const env = mkEnv(), c = relayCtx(), R = new PfdRelay(c, env), urls = [];
    env.PFD = { idFromName: (n) => n, get: () => ({ fetch: (r) => { urls.push(r.url); return R.fetch(r); } }) };
    const nt = await navWsTicket(env, 'PAW0212', 'kid-1');
    const u = new URL('https://efb-api.koz8738.com/api/efb/pfd/ws?nav=1&ticket=' + nt);
    assert.equal((await pfdRoute(new Request(u, { headers: { Upgrade: 'websocket' } }), u, env, {})).upgraded, true);
    assert.equal(new URL(urls[0]).searchParams.get('wt'), null);
    assert.equal((await pfdRoute(new Request(u, { headers: { Upgrade: 'websocket' } }), u, env, {})).status, 401, 'a Navdata ticket used again: refused as before');
    assert.equal((await R.fetch(new Request('https://pfd/ws?role=sub&u=PAW0212', { headers: { Upgrade: 'websocket' } }))).upgraded, true);
  });
});

/* ================= Grok P2-1: warm=1 says whether the map is ready ================= */

/* the network for a map build: where the airport is, and one runway there */
function layoutNet(builds) {
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const s = String(u && u.url ? u.url : u);
    let m = s.match(/^https:\/\/aviationweather\.gov\/api\/data\/airport\?ids=([A-Z0-9]+)/);
    if (m) return Response.json([{ lat: 30, lon: 120, name: m[1] + ' Intl' }]);
    if (/overpass|maps\.mail\.ru/.test(s)) {
      const q = decodeURIComponent(String((init && init.body) || '').replace(/^data=/, ''));
      if (/\["icao"="/.test(q) || /"aeroway"="aerodrome"\];relation/.test(q)) return Response.json({ elements: [] });
      builds.push(q);
      return Response.json({ elements: [{ type: 'way', tags: { aeroway: 'runway', ref: '09/27' }, bounds: { minlat: 30, maxlat: 30, minlon: 119.99, maxlon: 120.01 }, geometry: [{ lat: 30, lon: 119.99 }, { lat: 30, lon: 120.01 }] }] });
    }
    return new Response('not here (test)', { status: 404 });
  };
  return () => { globalThis.fetch = real; };
}
async function warm(env, icao, ip = 'efb-ip') {
  const ps = [], r = await wfetch(env, '/api/efb/airport-layout?icao=' + icao + '&warm=1', { headers: { 'CF-Connecting-IP': ip } }, { waitUntil: (p) => ps.push(p) });
  return { status: r.status, body: await r.json(), done: () => Promise.allSettled(ps) };
}

await test('Grok P2-1 warm=1: a map kept is ready (200); one just started is not (202), then ready once built', async () => {
  const builds = [], undo = layoutNet(builds);
  try {
    const env = mkEnv();
    env.STORE.m.set('layout:v11:KWRK', JSON.stringify({ t: Date.now(), v: { airport: { icao: 'KWRK' }, runways: [{ pts: [] }], taxiways: [] } }));
    const a = await warm(env, 'KWRK');
    assert.equal(a.status, 200); assert.deepEqual(a.body, { ok: true, warm: true, ready: true });
    assert.equal(builds.length, 0);
    const b = await warm(env, 'KWNB');
    assert.equal(b.status, 202); assert.deepEqual(b.body, { ok: true, warm: true, ready: false });
    await b.done();
    assert.equal(builds.length, 1); assert.ok(env.STORE.m.has('layout:v11:KWNB'), 'built and kept in the background');
    const c = await warm(env, 'KWNB');
    assert.equal(c.status, 200); assert.equal(c.body.ready, true);
    assert.equal(builds.length, 1, 'not built again');
  } finally { undo(); }
});

await test('Grok P2-1 warm=1: a code OpenStreetMap is known to have no map for is ready (notFound); the limit still 429', async () => {
  const builds = [], undo = layoutNet(builds);
  try {
    const env = mkEnv();
    env.STORE.m.set('layout:nf:v1:KWNF', JSON.stringify({ icao: 'KWNF' }));
    const a = await warm(env, 'KWNF');
    assert.equal(a.status, 200); assert.deepEqual(a.body, { ok: true, warm: true, ready: true, notFound: true });
    for (let i = 0; i < 40; i++) layoutTake('drained-ip');
    const b = await warm(env, 'KWLM', 'drained-ip');
    assert.equal(b.status, 429); assert.equal(b.body.ready, undefined);
    assert.equal(builds.length, 0);
  } finally { undo(); }
});

/* ================= P1 review polish ================= */

const wait503 = async (r, what) => {
  assert.equal(r.status, 503, what);
  assert.equal(r.headers.get('Cache-Control'), 'no-store', what);
  assert.ok(+r.headers.get('Retry-After') > 0, what + ': Retry-After');
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN, what + ': CORS');
  const j = await r.json(); assert.equal(j.retry, true, what + ': retry');
};

await test('polish: Photos with the sign-in not checked (KV failing) is 503 with Retry-After and retry: true', async () => {
  const env = mkEnv(), t = mint('PAW0220', 'sid-p');
  recPut(env.STORE, 'PAW0220', ['sid-p']);
  env.STORE.fail = true;
  await wait503(await wfetch(env, '/api/efb/photos', bearer(t)), '/api/efb/photos');
  await wait503(await wfetch(env, '/api/efb/photos/del', bearer(t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })), '/api/efb/photos/del');
});

await test('polish: desk, Polaris Cam, Cabin and Navdata routes: RecUnavailable is 503 with retry, not 500; another error is as before', async () => {
  const boom = (e) => ({ idFromName: (n) => n, get: () => ({ fetch: async () => { throw e; } }) });
  const ws = { headers: { Upgrade: 'websocket' } };
  const routes = [
    ['DESK', '/live/o/' + 'a'.repeat(28) + '/ws', ws],
    ['CAM', '/live/cam/p/PAW0221/tok123/ws', ws],
    ['CABIN', '/live/cabin/ABCDEF12/state', { headers: { 'CF-Connecting-IP': 'cab-ip' } }],
  ];
  for (const [bind, path, init] of routes) {
    await wait503(await wfetch(mkEnv({ [bind]: boom(new RecUnavailable(new Error('KV GET failed'))) }), path, init), path);
    const r = await wfetch(mkEnv({ [bind]: boom(new Error('object down')) }), path, init);
    assert.equal(r.status, 500, path + ': another error as before');
  }
  /* Navdata's routes (navRoute): the sign-in not checked is the same 503 */
  const env = mkEnv(), t = mint('PAW0222', 'sid-n'); recPut(env.STORE, 'PAW0222', ['sid-n']); env.STORE.fail = true;
  await wait503(await wfetch(env, '/api/efb/nav/pairs', bearer(t)), '/api/efb/nav/pairs');
});

await test('polish: /auth/logout whose record cannot be written still revokes the PFD sockets and takes push off, then 503 (and the sign-in stays for the retry)', async () => {
  const PFD = mkNs(), env = mkEnv({ PFD }), unsubs = [];
  recPut(env.STORE, 'PAW0223', ['sid-x', 'sid-y']);
  const t = mint('PAW0223', 'sid-x'), ep = 'https://fcm.googleapis.com/fcm/send/out-1';
  const init = () => bearer(t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: ep }) });
  const d = deps({ unsub: async (u, e) => { unsubs.push([u, e]); } });
  env.STORE.failPut = true;
  await assert.rejects(authCall(env, '/auth/logout', init(), d), (e) => e instanceof RecUnavailable && e.status === 503);
  assert.deepEqual(PFD.calls.map((c) => [c.id, c.url, c.body]), [['id:PAW0223', 'https://pfd/revoke', { sid: 'sid-x' }]]);
  assert.deepEqual(unsubs, [['PAW0223', ep]]);
  assert.deepEqual(recOf(env.STORE, 'PAW0223').s.map((x) => x.sid), ['sid-x', 'sid-y'], 'nothing written');
  /* the Worker: 503 with retry, the crew object told (with the pilot) */
  const CREW = mkNs(); env.CREW = CREW; PFD.calls.length = 0;
  await wait503(await wfetch(env, '/auth/logout', init()), '/auth/logout');
  assert.deepEqual(CREW.calls.map((c) => c.body), [{ op: 'unsub', u: 'PAW0223', endpoint: ep }]);
  assert.equal(PFD.calls.length, 1);
  /* KV back: the retry signs out */
  env.STORE.failPut = false;
  const r = await wfetch(env, '/auth/logout', init());
  assert.equal(r.status, 200); assert.deepEqual(recOf(env.STORE, 'PAW0223').s.map((x) => x.sid), ['sid-y']);
  /* the PFD and push failing as well: still 503, never a crash */
  env.STORE.failPut = true; recPut(env.STORE, 'PAW0223', ['sid-z']); later(31_000);
  const bad = { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error('away'); } }) };
  await assert.rejects(authCall({ ...env, PFD: bad }, '/auth/logout', bearer(mint('PAW0223', 'sid-z'), { method: 'POST', body: JSON.stringify({ endpoint: ep }) }), deps({ unsub: async () => { throw new Error('crew away'); } })), (e) => e instanceof RecUnavailable);
});

Date.now = realNow; console.warn = realWarn;
console.log(`\n${passed} passed, ${failed} failed`);

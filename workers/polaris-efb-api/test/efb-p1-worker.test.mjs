/* The Worker's P1 fixes of Dec 2026 (the EFB audit):
     P1-6   the pilot record that cannot be read just now (KV failing) is 503 (no-store) wherever a sign-in is checked,
            never 401: the EFB signs the pilot out on a 401 and drops what the device keeps for them. A token that is
            bad, or a sign-in that has ended, is still 401.
     P1-5   signing out (POST /auth/logout) ends the device's backup PFD sockets (PfdRelay /revoke, closed 4401) and,
            given { endpoint }, takes that push subscription off (only the pilot's own); staff signing a pilot out and
            removing a Navdata key close the relay's sockets too. The relay also checks for itself: a socket whose
            sign-in has run out is closed on its next message, and once a minute the pilot's record is read and a socket
            whose sign-in or key is gone is closed (not one opened in the last 2 minutes; nothing when KV fails).
     P1-16  a flight first seen already in the air gets OUT (when first seen, oe: 1) instead of none; OUT, OFF, ON and
            IN of a flight seen from the gate are as before.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/efb-p1-worker.test.mjs
   KV, the Durable Objects (PfdRelay's sockets, the crew object over node:sqlite) and the vAMSYS sign-in are stood in for. */
process.env.TZ = 'UTC';
process.removeAllListeners('warning');   /* node:sqlite says it is experimental: not a test failure */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { authRoute, sessionOf, signOutPilot, navPair, navUnpair, navWsTicket, wsTicketInfo, pilotLive, RecUnavailable } from '../src/auth.js';
import { PfdRelay, pfdRoute } from '../src/pfd.js';
import { oooStep, oooWatch } from '../src/ooo.js';
import { inVars } from '../src/inreport.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 6).join('\n     ')); process.exitCode = 1; }
}

/* a clock that can be moved on (auth.js keeps a pilot record read in the last 30 s in memory) */
const realNow = Date.now; let SHIFT = 0;
Date.now = () => realNow() + SHIFT;
const later = (ms) => { SHIFT += ms; };

/* KV: a Map; fail = true makes every read throw (as KV does for a moment), gets counts the reads */
function mkKv() {
  const m = new Map();
  const kv = { m, fail: false, gets: 0,
    async get(k, t) { kv.gets++; if (kv.fail) throw new Error('KV GET failed: 500'); const v = m.get(k); if (v == null) return null; const type = t && typeof t === 'object' ? t.type : t; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
  return kv;
}
const KEY = 'test-key';
/* a sign-in token as auth.js makes it (v1.<payload>.<HMAC-SHA256 with SESSION_KEY>) */
function mint(u, sid, exp = Date.now() + 30 * 86400_000) {
  const body = Buffer.from(JSON.stringify({ u, pid: 1, n: 'Test', r: 'Captain', c: '1234567', sid, iat: Date.now(), exp })).toString('base64url');
  return 'v1.' + body + '.' + createHmac('sha256', KEY).update('v1.' + body).digest('base64url');
}
/* a pilot record with these sign-ins (and Navdata keys) */
const recPut = (kv, u, sids, kids = []) => kv.m.set('auth:p:' + u, JSON.stringify({ u, pid: 1, name: 'Test', s: sids.map((sid) => ({ sid, t: Date.now(), exp: Date.now() + 30 * 86400_000 })), nk: kids.map((kid) => ({ kid, name: 'Sim PC', t: Date.now() })) }));
const recOf = (kv, u) => JSON.parse(kv.m.get('auth:p:' + u));
const bearer = (t, init = {}) => ({ ...init, headers: { Authorization: 'Bearer ' + t, ...(init.headers || {}) } });
const ORIGIN = 'https://koz8738.com';
const mkEnv = (extra) => ({ STORE: mkKv(), SESSION_KEY: KEY, ALLOWED_ORIGINS: ORIGIN + ',https://www.koz8738.com', EFB_URL: ORIGIN + '/efb/', VAMSYS_PILOT_CLIENT_ID: '1388', ...extra });
const deps = (extra) => ({ cors: () => ({}), json: (b, s, h) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h } }), display: async () => null, ...extra });
const authCall = (env, path, init, d) => { const url = new URL('https://efb-api.koz8738.com' + path); return authRoute(new Request(url, init), url, env, d || deps()); };
/* a Durable Object namespace that notes every call: { calls: [{ id, url, body }] } */
function mkNs(answer) {
  const ns = { calls: [], fail: false, idFromName: (n) => 'id:' + n,
    get: (id) => ({ fetch: async (u, init) => { const r = u instanceof Request ? u : new Request(u, init); const t = r.method === 'GET' || r.method === 'HEAD' ? '' : await r.text(); ns.calls.push({ id, url: r.url, body: t ? JSON.parse(t) : null }); if (ns.fail) throw new Error('DO away'); return answer ? answer(r) : new Response('{"ok":true}'); } }) };
  return ns;
}
const ctx = { waitUntil() {} };
const { default: worker } = await import('../src/index.js');
const wfetch = (env, path, init = {}) => worker.fetch(new Request('https://efb-api.koz8738.com' + path, { ...init, headers: { Origin: ORIGIN, ...(init.headers || {}) } }), env, ctx);

/* ================= P1-6: KV failing is 503, never 401 ================= */

await test('P1-6 sessionOf: KV failing throws RecUnavailable (503), never null; no record, a sign-in not listed, a bad token: null', async () => {
  const env = mkEnv(), t = mint('PAW0101', 'sid-a');
  recPut(env.STORE, 'PAW0101', ['sid-a']);
  const rq = () => new Request('https://x/', bearer(t));
  assert.equal((await sessionOf(rq(), env, true)).u, 'PAW0101', 'signed in');
  env.STORE.fail = true;
  await assert.rejects(sessionOf(rq(), env, true), (e) => e instanceof RecUnavailable && e.status === 503 && e.unavailable === true);
  later(31_000);
  await assert.rejects(sessionOf(rq(), env), (e) => e instanceof RecUnavailable, 'past the 30 s memory: read again, and it fails');
  /* a token that is no good is 401 whatever KV does: it is not read */
  assert.equal(await sessionOf(new Request('https://x/', bearer(t.slice(0, -4) + 'AAAA')), env, true), null, 'bad signature');
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('PAW0101', 'sid-a', Date.now() - 1))), env, true), null, 'run out');
  assert.equal(await sessionOf(new Request('https://x/'), env, true), null, 'no token');
  env.STORE.fail = false;
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('PAW0101', 'sid-gone'))), env, true), null, 'a sign-in that has ended');
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('PAW0199', 'sid-x'))), env, true), null, 'no record at all');
});

await test('P1-6 sessionOf: the signing key kept in KV (no SESSION_KEY) that cannot be read is 503 too, not a bad signature', async () => {
  const env = { STORE: mkKv() }; env.STORE.fail = true;
  await assert.rejects(sessionOf(new Request('https://x/', bearer('v1.e30.AAAA')), env), (e) => e instanceof RecUnavailable);
});

await test('P1-6 /auth/me and /auth/logout: KV failing rejects with RecUnavailable (nothing written); the record gone: 401', async () => {
  const env = mkEnv(), t = mint('PAW0102', 'sid-b');
  recPut(env.STORE, 'PAW0102', ['sid-b']);
  assert.equal((await authCall(env, '/auth/me', bearer(t))).status, 200);
  const before = env.STORE.m.get('auth:p:PAW0102');
  env.STORE.fail = true;
  await assert.rejects(authCall(env, '/auth/me', bearer(t)), (e) => e instanceof RecUnavailable);
  await assert.rejects(authCall(env, '/auth/logout', bearer(t, { method: 'POST' })), (e) => e instanceof RecUnavailable);
  env.STORE.fail = false;
  assert.equal(env.STORE.m.get('auth:p:PAW0102'), before, 'the sign-in left as it was');
  env.STORE.m.delete('auth:p:PAW0102');
  assert.equal((await authCall(env, '/auth/me', bearer(t))).status, 401, 'a record that is gone is a sign-in that has ended');
});

await test('P1-6 the Worker: KV failing is 503 no-store with CORS and retry on every kind of route that checks a sign-in; KV fine: as before', async () => {
  const env = mkEnv({ VAMSYS_CLIENT_ID: 'id', VAMSYS_CLIENT_SECRET: 'secret' }), t = mint('PAW0103', 'sid-c');
  recPut(env.STORE, 'PAW0103', ['sid-c']);
  /* KV fine: signed in (mapnotes: nothing drawn yet, 404), a bad token 401 */
  assert.equal((await wfetch(env, '/api/efb/mapnotes', bearer(t))).status, 404);
  assert.equal((await wfetch(env, '/api/efb/mapnotes', bearer(t.slice(0, -4) + 'AAAA'))).status, 401);
  later(31_000); env.STORE.fail = true;
  const routes = [
    ['/auth/me', {}], ['/auth/logout', { method: 'POST' }],                       // authRoute (its catch was 500)
    ['/api/efb/mapnotes', {}],                                                     // sessionOf outside any try
    ['/api/efb/pilot', {}],                                                        // the GET switch's try
    ['/api/efb/pfd/ticket', { method: 'POST' }],                                   // pfdRoute (its catch was 500)
    ['/api/efb/share', {}],                                                        // shareRoute (its catch was 500)
    ['/api/efb/push/state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ];
  for (const [path, init] of routes) {
    const r = await wfetch(env, path, bearer(t, init));
    assert.equal(r.status, 503, path);
    assert.equal(r.headers.get('Cache-Control'), 'no-store', path);
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN, path + ': CORS, so the EFB can read it');
    assert.ok(+r.headers.get('Retry-After') > 0, path);
    const j = await r.json(); assert.equal(j.retry, true, path); assert.doesNotMatch(j.error, /KV GET/, path + ': no store error text');
  }
  env.STORE.fail = false;
  assert.equal((await wfetch(env, '/api/efb/mapnotes', bearer(t))).status, 404, 'back: signed in as before');
});

await test('P1-6 staff signing a pilot out: KV failing is RecUnavailable, never "has not signed in"; no record: false', async () => {
  const env = mkEnv();
  recPut(env.STORE, 'PAW0104', ['sid-d']);
  env.STORE.fail = true;
  await assert.rejects(signOutPilot(env, 'PAW0104'), (e) => e instanceof RecUnavailable);
  env.STORE.fail = false;
  assert.equal(recOf(env.STORE, 'PAW0104').s.length, 1, 'nothing written');
  assert.equal(await signOutPilot(env, 'PAW0198'), false);
});

/* ================= P1-5: signing out closes the PFD relay and takes push off ================= */

await test('P1-5 POST /auth/logout { endpoint }: the sign-in ended, that push subscription off (for this pilot), its PFD sockets revoked', async () => {
  const PFD = mkNs(), env = mkEnv({ PFD }), unsubs = [];
  recPut(env.STORE, 'PAW0105', ['sid-e', 'sid-other']);
  const t = mint('PAW0105', 'sid-e'), ep = 'https://fcm.googleapis.com/fcm/send/abc123';
  const r = await authCall(env, '/auth/logout', bearer(t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: ep }) }), deps({ unsub: async (u, e) => { unsubs.push([u, e]); } }));
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true });
  assert.deepEqual(recOf(env.STORE, 'PAW0105').s.map((x) => x.sid), ['sid-other'], 'only this device signed out');
  assert.deepEqual(unsubs, [['PAW0105', ep]]);
  assert.deepEqual(PFD.calls, [{ id: 'id:PAW0105', url: 'https://pfd/revoke', body: { sid: 'sid-e' } }]);
  assert.equal((await authCall(env, '/auth/me', bearer(t))).status, 401, 'and the token is no good now');
});

await test('P1-5 POST /auth/logout: no body (an EFB from before), not JSON, or not an https endpoint: no unsub, the PFD still revoked; either failing: still signed out', async () => {
  const PFD = mkNs(), env = mkEnv({ PFD }), unsubs = [], d = deps({ unsub: async (u, e) => { unsubs.push([u, e]); } });
  const bodies = [undefined, 'not json', JSON.stringify({ endpoint: 'http://push.example/x' }), JSON.stringify({ endpoint: 42 }), JSON.stringify({ endpoint: 'https://' + 'a'.repeat(1001) })];
  for (let i = 0; i < bodies.length; i++) {
    recPut(env.STORE, 'PAW0106', ['sid-' + i]);
    const r = await authCall(env, '/auth/logout', bearer(mint('PAW0106', 'sid-' + i), { method: 'POST', ...(bodies[i] !== undefined ? { body: bodies[i] } : {}) }), d);
    assert.equal(r.status, 200, String(bodies[i]));
    assert.deepEqual(recOf(env.STORE, 'PAW0106').s, [], String(bodies[i]));
  }
  assert.deepEqual(unsubs, [], 'nothing taken off');
  assert.equal(PFD.calls.length, bodies.length, 'the relay told each time');
  /* the relay and the push call failing: the sign-in has ended all the same */
  PFD.fail = true; recPut(env.STORE, 'PAW0106', ['sid-f']);
  const r = await authCall(env, '/auth/logout', bearer(mint('PAW0106', 'sid-f'), { method: 'POST', body: JSON.stringify({ endpoint: 'https://push.services.mozilla.com/x' }) }), deps({ unsub: async () => { throw new Error('crew away'); } }));
  assert.equal(r.status, 200); assert.deepEqual(recOf(env.STORE, 'PAW0106').s, []);
  /* no sign-in: nothing told, nothing taken off */
  PFD.calls.length = 0;
  assert.equal((await authCall(env, '/auth/logout', { method: 'POST', body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/x' }) }, d)).status, 200);
  assert.equal(PFD.calls.length, 0); assert.deepEqual(unsubs, []);
});

await test('P1-5 the Worker wires /auth/logout to the crew object (unsub with the pilot) and the pilot\'s PFD relay', async () => {
  const PFD = mkNs(), CREW = mkNs(), env = mkEnv({ PFD, CREW });
  recPut(env.STORE, 'PAW0107', ['sid-g']);
  const ep = 'https://web.push.apple.com/QABC';
  const r = await wfetch(env, '/auth/logout', bearer(mint('PAW0107', 'sid-g'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: ep }) }));
  assert.equal(r.status, 200);
  assert.deepEqual(CREW.calls.map((c) => c.body), [{ op: 'unsub', u: 'PAW0107', endpoint: ep }]);
  assert.deepEqual(PFD.calls.map((c) => [c.id, c.url, c.body]), [['id:PAW0107', 'https://pfd/revoke', { sid: 'sid-g' }]]);
});

await test('P1-5 the crew object: unsub with a pilot takes off only that pilot\'s subscription; without one, refused (P2)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
  const { Crew } = await import('../src/crew.js');
  const crew = new Crew({ storage: { sql, getAlarm: async () => null, setAlarm: async () => {} } }, {});
  const add = (ep, u) => sql.exec('INSERT INTO subs (ep, u, p256dh, auth, at) VALUES (?, ?, ?, ?, ?)', ep, u, 'k', 'a', Date.now());
  const eps = () => sql.exec('SELECT ep, u FROM subs ORDER BY ep').toArray().map((r) => r.ep + '=' + r.u);
  add('https://fcm.googleapis.com/1', 'PAW0001'); add('https://fcm.googleapis.com/2', 'PAW0002');
  /* the device was taken by another pilot since (PAW0002 signed in there): PAW0001 signing out leaves it */
  await crew.call({ op: 'unsub', u: 'PAW0001', endpoint: 'https://fcm.googleapis.com/2' });
  assert.deepEqual(eps(), ['https://fcm.googleapis.com/1=PAW0001', 'https://fcm.googleapis.com/2=PAW0002']);
  await crew.call({ op: 'unsub', u: 'PAW0001', endpoint: 'https://fcm.googleapis.com/1' });
  assert.deepEqual(eps(), ['https://fcm.googleapis.com/2=PAW0002']);
  /* no pilot named: refused since P2 (Dec 2026; /api/efb/push/unsub names the pilot signed in), nothing taken off */
  await assert.rejects(crew.call({ op: 'unsub', endpoint: 'https://fcm.googleapis.com/2' }), (e) => e.status === 400);
  assert.deepEqual(eps(), ['https://fcm.googleapis.com/2=PAW0002']);
  await crew.call({ op: 'unsub', u: 'PAW0002', endpoint: 'https://fcm.googleapis.com/2' });
  assert.deepEqual(eps(), [], 'its own pilot: taken off');
});

await test('P1-5 staff signing a pilot out closes every PFD socket of theirs; removing a Navdata key (or a fifth pushing one out) closes its own', async () => {
  const PFD = mkNs(), env = mkEnv({ PFD });
  recPut(env.STORE, 'PAW0108', ['sid-h']);
  const k = await navPair(env, 'PAW0108', 'Sim PC');
  assert.equal(await navUnpair(env, 'PAW0108', k.kid), true);
  assert.deepEqual(PFD.calls.pop(), { id: 'id:PAW0108', url: 'https://pfd/revoke', body: { kid: k.kid } });
  const ks = []; for (let i = 0; i < 4; i++) ks.push(await navPair(env, 'PAW0108', 'PC ' + i));
  PFD.calls.length = 0;
  await navPair(env, 'PAW0108', 'PC 4');
  assert.deepEqual(PFD.calls, [{ id: 'id:PAW0108', url: 'https://pfd/revoke', body: { kid: ks[0].kid } }], 'the oldest key pushed out');
  assert.equal(await signOutPilot(env, 'PAW0108'), true);
  assert.deepEqual(PFD.calls.pop().body, { all: true });
  PFD.fail = true; recPut(env.STORE, 'PAW0108', ['sid-i']);
  assert.equal(await signOutPilot(env, 'PAW0108'), true, 'the relay failing does not fail the sign-out');
});

await test('P1-5 the PFD ticket carries the sign-in; the socket is opened on the pilot\'s relay with it (Navdata\'s with its key)', async () => {
  const seen = [], PFD = { idFromName: (n) => 'id:' + n, get: (id) => ({ fetch: async (r) => { seen.push({ id, url: r.url }); return new Response('upgraded'); } }) };
  const env = mkEnv({ PFD }), t = mint('PAW0109', 'sid-j'), exp = JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).exp;
  recPut(env.STORE, 'PAW0109', ['sid-j']);
  const url = new URL('https://efb-api.koz8738.com/api/efb/pfd/ticket');
  const tk = await (await pfdRoute(new Request(url, bearer(t, { method: 'POST' })), url, env, {})).json();
  assert.deepEqual(await wsTicketInfo(env, tk.ticket), { u: 'PAW0109', sid: 'sid-j', sx: exp });
  const ws = new URL('https://efb-api.koz8738.com/api/efb/pfd/ws?role=sub&ticket=' + tk.ticket);
  assert.equal(await (await pfdRoute(new Request(ws, { headers: { Upgrade: 'websocket', Origin: ORIGIN } }), ws, env, {})).text(), 'upgraded');
  const q = new URL(seen[0].url).searchParams;
  assert.equal(seen[0].id, 'id:PAW0109');
  assert.deepEqual({ role: q.get('role'), u: q.get('u'), sid: q.get('sid'), sx: +q.get('sx'), kid: q.get('kid') }, { role: 'sub', u: 'PAW0109', sid: 'sid-j', sx: exp, kid: null });
  const nt = await navWsTicket(env, 'PAW0109', 'kid-1');
  const nws = new URL('https://efb-api.koz8738.com/api/efb/pfd/ws?nav=1&ticket=' + nt);
  await pfdRoute(new Request(nws, { headers: { Upgrade: 'websocket' } }), nws, env, {});
  const nq = new URL(seen[1].url).searchParams;
  assert.deepEqual({ role: nq.get('role'), u: nq.get('u'), sid: nq.get('sid'), kid: nq.get('kid') }, { role: 'pub', u: 'PAW0109', sid: null, kid: 'kid-1' });
});

/* PfdRelay over stand-in sockets (hibernation API: tags for the role, the attachment for who the socket is) */
function relayCtx() {
  const socks = [], store = new Map();
  return { socks, getWebSockets: (tag) => socks.filter((w) => !tag || w.tags.includes(tag)), getTags: (w) => w.tags,
    acceptWebSocket(w, tags) { w.tags = tags; socks.push(w); },
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, setAlarm: async () => {} } };
}
function sock(c, role, who) {
  const w = { tags: [role], att: who, readyState: 1, sent: [], closed: null,
    send(m) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(typeof m === 'string' ? m : JSON.stringify(m)); },
    close(code, why) { if (this.readyState !== 1) throw new Error('closed already'); this.closed = [code, why]; this.readyState = 2; },
    serializeAttachment(v) { this.att = structuredClone(v); }, deserializeAttachment() { return this.att; } };
  c.acceptWebSocket(w, [role]); return w;
}
const relayReq = (b) => new Request('https://pfd/revoke', { method: 'POST', body: JSON.stringify(b) });

await test('P1-5 PfdRelay /revoke: { sid } closes that device\'s sockets 4401, { kid } Navdata\'s, { all } the rest; the others told at once', async () => {
  const c = relayCtx(), R = new PfdRelay(c, mkEnv()), now = Date.now();
  const pub = sock(c, 'pub', { u: 'PAW0110', kid: 'kid-1', at: now }), a = sock(c, 'sub', { u: 'PAW0110', sid: 'sid-a', sx: now + 86400_000, at: now }),
    a2 = sock(c, 'sub', { u: 'PAW0110', sid: 'sid-a', sx: now + 86400_000, at: now }), b = sock(c, 'sub', { u: 'PAW0110', sid: 'sid-b', sx: now + 86400_000, at: now });
  let r = await (await R.fetch(relayReq({ sid: 'sid-a' }))).json();
  assert.deepEqual(r, { ok: true, closed: 2 });
  assert.deepEqual(a.closed, [4401, 'Signed out']); assert.deepEqual(a2.closed, [4401, 'Signed out']);
  assert.equal(b.closed, null); assert.equal(pub.closed, null);
  assert.deepEqual(JSON.parse(pub.sent.at(-1)), { subs: 1 }, 'the PC told one device still watches');
  r = await (await R.fetch(relayReq({ kid: 'kid-1' }))).json();
  assert.equal(r.closed, 1); assert.deepEqual(pub.closed, [4401, 'Signed out']);
  assert.deepEqual(JSON.parse(b.sent.at(-1)), { pub: false }, 'the device told the PC is gone');
  assert.equal((await (await R.fetch(relayReq({ sid: 'nobody' }))).json()).closed, 0);
  assert.equal((await (await R.fetch(relayReq({ all: true }))).json()).closed, 1); assert.deepEqual(b.closed, [4401, 'Signed out']);
});

await test('P1-5 PfdRelay: a socket whose sign-in has run out is closed on its next message, and what it sends goes nowhere', async () => {
  const c = relayCtx(), R = new PfdRelay(c, mkEnv()), now = Date.now();
  R.chkAt = now;   /* (the minute's record check is the next test's) */
  const pub = sock(c, 'pub', { u: 'PAW0111', sid: 'sid-pc', sx: now - 1, at: now - 600_000 }), sub = sock(c, 'sub', { u: 'PAW0111', sid: 'sid-pad', sx: now + 86400_000, at: now });
  await R.webSocketMessage(pub, '{"la":25.1,"lo":121.2,"alt":3000}');
  assert.deepEqual(pub.closed, [4401, 'Your sign-in has ended']);
  assert.deepEqual(sub.sent.map((m) => JSON.parse(m)), [{ pub: false }], 'the frame not passed on; the device told the PC is gone');
  await R.webSocketMessage(sub, '{"ping":7}');
  assert.deepEqual(sub.sent.at(-1), '{"pong":7}', 'a sign-in still good: as before');
});

await test('P1-5 PfdRelay: once a minute the pilot\'s record is read; a socket whose sign-in or key is gone is closed, not one just opened, nothing when KV fails', async () => {
  const env = mkEnv(), c = relayCtx(), R = new PfdRelay(c, env), now = Date.now(), old = now - 5 * 60_000, day = now + 86400_000;
  recPut(env.STORE, 'PAW0112', ['sid-ok'], ['kid-ok']);
  const pc = sock(c, 'pub', { u: 'PAW0112', kid: 'kid-ok', at: old }), ok = sock(c, 'sub', { u: 'PAW0112', sid: 'sid-ok', sx: day, at: old }),
    gone = sock(c, 'sub', { u: 'PAW0112', sid: 'sid-gone', sx: day, at: old }), fresh = sock(c, 'sub', { u: 'PAW0112', sid: 'sid-new', sx: day, at: now - 30_000 }),
    before = sock(c, 'sub', {});   /* (a socket from before this change: nothing to check it by) */
  /* KV failing: nothing closed */
  env.STORE.fail = true; await R.recheck(now);
  assert.ok([pc, ok, gone, fresh, before].every((w) => w.closed === null), 'the store away closes nothing');
  env.STORE.fail = false; await R.recheck(now);
  assert.deepEqual(gone.closed, [4401, 'Signed out']);
  assert.ok([pc, ok, fresh, before].every((w) => w.closed === null), 'listed, just opened (KV may lag) or unknown: left open');
  /* the key removed: Navdata's socket closed at the next check */
  recPut(env.STORE, 'PAW0112', ['sid-ok', 'sid-new'], []);
  await R.recheck(now + 61_000);
  assert.deepEqual(pc.closed, [4401, 'Signed out']); assert.equal(ok.closed, null); assert.equal(fresh.closed, null);
  /* pilotLive: as it reads the record */
  const live = await pilotLive(env, 'PAW0112');
  assert.deepEqual([[...live.sids], [...live.kids]], [['sid-ok', 'sid-new'], []]);
  assert.deepEqual([[...(await pilotLive(env, 'PAW0197')).sids]], [[]], 'no record: nothing good');
});

await test('P1-5 PfdRelay: messages check the record at most once a minute (one KV read), frames still relayed', async () => {
  const env = mkEnv(), c = relayCtx(), R = new PfdRelay(c, env), now = Date.now(), old = now - 5 * 60_000, day = now + 86400_000;
  recPut(env.STORE, 'PAW0113', ['sid-pc', 'sid-pad']);
  const pc = sock(c, 'pub', { u: 'PAW0113', sid: 'sid-pc', sx: day, at: old }), pad = sock(c, 'sub', { u: 'PAW0113', sid: 'sid-pad', sx: day, at: old });
  const reads = () => env.STORE.gets;
  const g0 = reads();
  for (let i = 0; i < 20; i++) await R.webSocketMessage(pc, JSON.stringify({ la: 25, lo: 121, alt: 1000 + i }));
  assert.equal(pad.sent.filter((m) => m.startsWith('{"la"')).length, 20, 'every frame relayed');
  assert.equal(reads() - g0, 1, 'one record read for 20 frames');
  /* the iPad signed out elsewhere (its sid gone from the record); a minute later the next frame closes it */
  recPut(env.STORE, 'PAW0113', ['sid-pc']);
  later(61_000);
  await R.webSocketMessage(pc, JSON.stringify({ la: 25, lo: 121, alt: 2000 }));
  assert.deepEqual(pad.closed, [4401, 'Signed out']); assert.equal(pc.closed, null);
  assert.deepEqual(JSON.parse(pc.sent.at(-1)), { subs: 0 }, 'the PC told nobody watches now (it stops reading)');
});

/* ================= P1-16: a flight first seen in the air gets OUT ================= */

const T = Date.UTC(2026, 11, 13, 8, 0), MIN = 60_000;

await test('P1-16 oooStep: first seen in the air: OUT when first seen (oe: 1), OFF 0; then ON and IN as before', async () => {
  const r = { first: T };
  assert.equal(oooStep(r, { gs: 450, alt: 35000 }, T), true);
  assert.equal(r.out, T); assert.equal(r.oe, 1); assert.equal(r.off, 0);
  assert.equal(oooStep(r, { gs: 440, alt: 33000 }, T + MIN), false, 'cruise: nothing new');
  oooStep(r, { gs: 60, alt: 0 }, T + 90 * MIN); assert.equal(r.on, T + 90 * MIN, 'ON at once (off 0)');
  oooStep(r, { gs: 0, alt: 0 }, T + 98 * MIN); oooStep(r, { gs: 0, alt: 0 }, T + 101 * MIN);
  assert.equal(r.in, T + 98 * MIN);
  assert.equal(r.out, T); assert.equal(r.off, 0, 'OUT and OFF unchanged');
});

await test('P1-16 oooStep: from the gate (push, taxi, takeoff, landing, gate): OUT/OFF/ON/IN as before, no oe', async () => {
  const r = { first: T };
  oooStep(r, { gs: 0, alt: 0 }, T); assert.equal(r.out, undefined);
  oooStep(r, { gs: 2, alt: 0, vphase: 'Pushback' }, T + 10 * MIN); assert.equal(r.out, T + 10 * MIN);
  oooStep(r, { gs: 15, alt: 0, vphase: 'Taxi' }, T + 15 * MIN);
  oooStep(r, { gs: 160, alt: 300 }, T + 25 * MIN); assert.equal(r.off, T + 25 * MIN);
  oooStep(r, { gs: 450, alt: 35000 }, T + 60 * MIN);
  oooStep(r, { gs: 70, alt: 0 }, T + 120 * MIN); assert.equal(r.on, T + 120 * MIN);
  oooStep(r, { gs: 0, alt: 0, vphase: 'Arrived' }, T + 128 * MIN); assert.equal(r.in, T + 128 * MIN);
  assert.equal(r.out, T + 10 * MIN, 'OUT kept'); assert.equal(r.oe, undefined);
  /* airborne after a long sit at the gate (not first seen flying): OUT at takeoff, as before */
  const s = { first: T }; oooStep(s, { gs: 0, alt: 0 }, T); oooStep(s, { gs: 170, alt: 800 }, T + 20 * MIN);
  assert.equal(s.out, T + 20 * MIN); assert.equal(s.off, T + 20 * MIN); assert.equal(s.oe, undefined);
});

await test('P1-16 oooStep: a row kept before the fix (off 0, no OUT) gets OUT when first seen on its next step', async () => {
  const r = { first: T, off: 0 };
  assert.equal(oooStep(r, { gs: 440, alt: 33000 }, T + 30 * MIN), true, 'written');
  assert.equal(r.out, T); assert.equal(r.oe, 1); assert.equal(r.off, 0);
  assert.equal(oooStep(r, { gs: 440, alt: 33000 }, T + 31 * MIN), false, 'once');
});

await test('P1-16 oooWatch: a flight first seen in the air is logged with OUT, and its arrival report has OUT and block time', async () => {
  const env = { STORE: mkKv() }, reports = [];
  const tick = (f, now) => oooWatch(env, { flights: f ? [{ cs: 'PAW301', dep: 'RCTP', arr: 'RJAA', ac: 'A21N', src: 'vAMSYS', pilot: 'PAW0301', ...f }] : [], sources: {} }, { arrived: async (r) => { reports.push(r); return true; } }, now);
  await tick({ gs: 460, alt: 36000 }, T);
  let L = JSON.parse(env.STORE.m.get('ooo:v1:live'));
  assert.deepEqual([L['PAW301:RCTP:RJAA'].out, L['PAW301:RCTP:RJAA'].oe, L['PAW301:RCTP:RJAA'].off], [T, 1, 0]);
  await tick({ gs: 55, alt: 0 }, T + 150 * MIN);
  await tick({ gs: 0, alt: 0 }, T + 158 * MIN);
  await tick({ gs: 0, alt: 0 }, T + 161 * MIN);
  const log = JSON.parse(env.STORE.m.get('ooo:v1:log'));
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].out, log[0].oe, log[0].off, log[0].on, log[0].in], [T, 1, 0, T + 150 * MIN, T + 158 * MIN]);
  assert.equal(reports.length, 1);
  const v = inVars(reports[0]);
  assert.equal(v.OUT, '0800Z'); assert.equal(v.OFF, '', 'OFF not seen'); assert.equal(v.BLOCK, '2:38');
  L = JSON.parse(env.STORE.m.get('ooo:v1:live')); assert.deepEqual(L['PAW301:RCTP:RJAA'], { k: 'PAW301:RCTP:RJAA', tomb: 1 });
});

Date.now = realNow;
console.log(`\n${passed} passed, ${failed} failed`);

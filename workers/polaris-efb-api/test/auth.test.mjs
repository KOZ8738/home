/* Pilot sign-in (src/auth.js): the home-screen EFB's paired sign-in and where a sign-in may return to.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/auth.test.mjs
   vAMSYS (token and user endpoints) and KV are stood in for. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authRoute, sessionOf, navPair, navList, navUnpair, navUser, navWsTicket, navWsTicketUser, navWsTicketInfo, signOutPilot, RecUnavailable } from '../src/auth.js';
import { navRoute } from '../src/nav.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', n, name); };
const kv = new Map();
let failGet = false; // (KV failing for a moment)
const env = { STORE: { async get(k, t) { if (failGet) throw new Error('KV GET failed: 500'); const v = kv.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); } },
  SESSION_KEY: 'test-key', VAMSYS_PILOT_CLIENT_ID: '1388', ALLOWED_ORIGINS: 'https://koz8738.com,https://www.koz8738.com', EFB_URL: 'https://koz8738.com/efb/' };
const deps = { cors: () => ({}), json: (b, s, h) => new Response(JSON.stringify(b), { status: s, headers: h }), display: async () => ({ name: 'Test Pilot', rank: 'Captain' }) };
globalThis.fetch = async (u) => {
  const s = String(u);
  if (s === 'https://vamsys.io/oauth/token') return new Response(JSON.stringify({ access_token: 'vam' }));
  if (s === 'https://vamsys.io/api/v3/pilot/user') return new Response(JSON.stringify({ data: { first_name: 'Test', pilot: { id: 6, username: 'PAW0006' }, networks: { vatsim_id: '123' } } }));
  throw new Error('unexpected fetch ' + s);
};
const call = (path, init = {}) => { const url = new URL('https://efb-api.koz8738.com' + path); return authRoute(new Request(url, init), url, env, deps); };
const cookies = (r) => (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('Set-Cookie')]).map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
const sha = (t) => createHash('sha256').update(t).digest('hex');

/* start, then come back from vAMSYS with the same browser's cookie */
async function signIn(query, extraCookie) {
  const s = await call('/auth/start?' + query);
  if (s.status !== 302) return { start: s };
  const state = new URL(s.headers.get('Location')).searchParams.get('state');
  const c = await call('/auth/callback?code=abc&state=' + state, { headers: { Cookie: cookies(s) + (extraCookie || '') } });
  return { start: s, cb: c };
}
const pid = 'a'.repeat(30), code = '482917';

await test('a waiting EFB: the token waits until its code is typed in the browser that signed in', async () => {
  const { cb } = await signIn(`return=https://koz8738.com/efb/&pair=${pid}&pc=${sha(pid + ':' + code)}`);
  assert.equal(cb.status, 200);
  assert.match(await cb.text(), /Enter the code from your EFB/);
  assert.equal((await call('/auth/pair?id=' + pid)).status, 202, 'not handed over yet');
  const wrong = await call('/auth/confirm', { method: 'POST', headers: { Cookie: cookies(cb), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=111111' });
  assert.equal(wrong.status, 400); assert.match(await wrong.text(), /doesn’t match/);
  const ok = await call('/auth/confirm', { method: 'POST', headers: { Cookie: cookies(cb), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=482+917' });
  assert.equal(ok.status, 200); assert.match(await ok.text(), /signed in/);
  const p = await call('/auth/pair?id=' + pid);
  assert.equal(p.status, 200);
  const { token } = await p.json();
  const me = await sessionOf(new Request('https://x/', { headers: { Authorization: 'Bearer ' + token } }), env);
  assert.equal(me.u, 'PAW0006');
  assert.equal((await call('/auth/pair?id=' + pid)).status, 202, 'handed over once');
});

await test('a link someone else made: their pair id gets nothing without the code from the victim\'s browser', async () => {
  const evil = 'e'.repeat(30), evilCode = '000111';
  const { cb } = await signIn(`return=https://koz8738.com/efb/&pair=${evil}&pc=${sha(evil + ':' + evilCode)}`);
  assert.equal(cb.status, 200);
  /* the attacker knows the id and the code, but not the cookie of the browser that signed in */
  const r = await call('/auth/confirm', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=' + evilCode });
  assert.equal(r.status, 400); assert.match(await r.text(), /expired/);
  assert.equal((await call('/auth/pair?id=' + evil)).status, 202);
});

await test('five wrong codes end the waiting sign-in', async () => {
  const id = 'b'.repeat(30);
  const { cb } = await signIn(`return=https://koz8738.com/efb/&pair=${id}&pc=${sha(id + ':123456')}`);
  let last;
  for (let i = 0; i < 5; i++) last = await call('/auth/confirm', { method: 'POST', headers: { Cookie: cookies(cb), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=999999' });
  assert.match(await last.text(), /too many times/);
  const after = await call('/auth/confirm', { method: 'POST', headers: { Cookie: cookies(cb), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=123456' });
  assert.match(await after.text(), /expired/);
  assert.equal((await call('/auth/pair?id=' + id)).status, 202);
});

await test('a waiting EFB from before the code is asked to update', async () => {
  const { start } = await signIn(`return=https://koz8738.com/efb/&pair=${'c'.repeat(30)}`);
  assert.equal(start.status, 400); assert.match(await start.text(), /Update the EFB/);
});

await test('a sign-in returns to the EFB only', async () => {
  for (const [ret, want] of [['https://koz8738.com/efb/', 'https://koz8738.com/efb/'], ['https://www.koz8738.com/efb/index.html', 'https://www.koz8738.com/efb/index.html'],
    ['https://koz8738.com/flights.html', 'https://koz8738.com/efb/'], ['https://evil.example/efb/', 'https://koz8738.com/efb/'], ['http://koz8738.com/efb/', 'https://koz8738.com/efb/']]) {
    const { cb } = await signIn('return=' + encodeURIComponent(ret));
    assert.equal(cb.status, 302, ret);
    assert.equal(cb.headers.get('Location').split('#')[0], want, ret);
    assert.match(cb.headers.get('Location'), /#auth=v1\./);
  }
});

/* ---- Polaris Navdata's keys (navPair, navUser) and the record around them ---- */
const navReq = (key, path = '/api/nav/ticket') => { const url = new URL('https://efb-api.koz8738.com' + path); return [new Request(url, { method: 'POST', headers: { Authorization: 'Bearer ' + key } }), url]; };
const navCall = async (key, path) => { const [r, u] = navReq(key, path); const res = await navRoute(r, u, env, {}); return { status: res.status, body: await res.json() }; };
const recOf = (u) => JSON.parse(kv.get('auth:p:' + u));

await test('signing in again keeps Polaris Navdata\'s keys (and any other field of the record)', async () => {
  const { cb } = await signIn('return=https://koz8738.com/efb/');
  assert.equal(cb.status, 302);
  const k = await navPair(env, 'PAW0006', 'Sim PC');
  assert.ok(k && k.key && k.kid);
  kv.set('auth:p:PAW0006', JSON.stringify({ ...recOf('PAW0006'), extra: { kept: 1 } }));
  const before = recOf('PAW0006');
  assert.equal((await signIn('return=https://koz8738.com/efb/')).cb.status, 302);
  const after = recOf('PAW0006');
  assert.deepEqual(after.nk, before.nk, 'the Navdata keys stay');
  assert.deepEqual(after.extra, { kept: 1 }, 'a field the sign-in does not own stays');
  assert.equal(after.s.length, Math.min(8, before.s.length + 1), 'the new sign-in added to the others');
  assert.deepEqual(after.s.slice(1).map((x) => x.sid), before.s.slice(0, after.s.length - 1).map((x) => x.sid));
  const r = await navCall(k.key);
  assert.equal(r.status, 200, 'the key still works after the sign-in'); assert.match(r.body.ticket, /^wn\./);
});

await test('a Navdata key in use: its last use under its own key, the pilot record never rewritten for it', async () => {
  const k = await navPair(env, 'PAW0006', 'Sim PC 2');
  const raw = kv.get('auth:p:PAW0006');
  assert.equal((await navCall(k.key)).status, 200);
  assert.equal(kv.get('auth:p:PAW0006'), raw, 'the record untouched');
  const last = +kv.get('auth:nkl:' + k.kid);
  assert.ok(last > Date.now() - 5000, 'last use kept under auth:nkl:<kid>');
  assert.equal((await navList(env, 'PAW0006')).find((x) => x.kid === k.kid).last, last, 'and listed for the EFB');
  kv.delete('auth:nkl:' + k.kid);
  assert.equal((await navCall(k.key)).status, 200);
  assert.equal(kv.get('auth:nkl:' + k.kid), undefined, 'written at most once an hour');
});

await test('a removed or bad Navdata key: 401 with unpaired:true; the store failing: 503, never unpaired', async () => {
  const k = await navPair(env, 'PAW0006', 'Sim PC 3');
  assert.equal(await navUnpair(env, 'PAW0006', k.kid), true);
  assert.equal(kv.get('auth:nkl:' + k.kid), undefined);
  let r = await navCall(k.key);
  assert.equal(r.status, 401); assert.equal(r.body.unpaired, true, 'a removed key');
  r = await navCall('nk.e30.AAAA');
  assert.equal(r.status, 401); assert.equal(r.body.unpaired, true, 'a key that is not signed');
  /* the store fails: the record cannot be read (a key that is fine, past the 30 s the record is kept in memory) */
  const good = await navPair(env, 'PAW0006', 'Sim PC 4');
  const now0 = Date.now; Date.now = () => now0() + 60_000; failGet = true;
  try {
    r = await navCall(good.key);
    assert.equal(r.status, 503, 'the store away: 503'); assert.ok(!r.body.unpaired);
    await assert.rejects(navUser(navReq(good.key)[0], env), (e) => e instanceof RecUnavailable);
    /* and a sign-in then is refused, not taken for a first one (which would drop the keys and the other sign-ins) */
    const before = kv.get('auth:p:PAW0006');
    const { cb } = await signIn('return=https://koz8738.com/efb/');
    assert.equal(cb.status, 503); assert.equal(kv.get('auth:p:PAW0006'), before, 'nothing written');
  } finally { failGet = false; Date.now = now0; }
  assert.equal((await navCall(good.key)).status, 200, 'back: the key works again');
});

await test('a Navdata WebSocket ticket is good for one connection', async () => {
  const t = await navWsTicket(env, 'PAW0006');
  assert.equal(await navWsTicketUser(env, t), 'PAW0006');
  assert.equal(await navWsTicketUser(env, t), null, 'used once already');
  assert.equal(await navWsTicketUser(env, await navWsTicket(env, 'PAW0006')), 'PAW0006', 'a new one works');
});

await test('a ticket carries the Navdata key it was bought with', async () => {
  const k = await navPair(env, 'PAW0006', 'Sim PC 5');
  const r = await navCall(k.key);
  assert.deepEqual(await navWsTicketInfo(env, r.body.ticket), { u: 'PAW0006', kid: k.kid });
});

await test('unpairing a Navdata key, or staff signing the pilot out: Polaris Cam\'s ticket sockets closed, best effort', async () => {
  const calls = []; let fail = false;
  env.CAM = { idFromName: (nm) => 'id:' + nm, get: (id) => ({ fetch: async (u, init) => { calls.push({ id, u: String(u), method: init.method, body: JSON.parse(init.body) }); if (fail) throw new Error('DO away'); return new Response('{"ok":true}'); } }) };
  try {
    const k = await navPair(env, 'PAW0006', 'Sim PC 6');
    assert.equal(await navUnpair(env, 'PAW0006', k.kid), true);
    assert.deepEqual(calls.pop(), { id: 'id:pilot:PAW0006', u: 'https://cam/revoke-pub?pilot=PAW0006', method: 'POST', body: { pilot: 'PAW0006', kid: k.kid } });
    assert.equal(await navUnpair(env, 'PAW0006', k.kid), false); assert.equal(calls.length, 0, 'nothing removed: nothing told');
    fail = true;
    const k2 = await navPair(env, 'PAW0006', 'Sim PC 7');
    assert.equal(await navUnpair(env, 'PAW0006', k2.kid), true, 'Cam failing does not fail the unpairing');
    assert.equal(await signOutPilot(env, 'PAW0006'), true, 'nor the sign-out');
    assert.deepEqual(calls.pop().body, { pilot: 'PAW0006' }, 'signed out: every ticket socket of the pilot');
    assert.deepEqual(recOf('PAW0006').nk, []);
  } finally { delete env.CAM; }
});

console.log(`\n${n} tests passed`);

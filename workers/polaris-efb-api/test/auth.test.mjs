/* Pilot sign-in (src/auth.js): the home-screen EFB's paired sign-in and where a sign-in may return to.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/auth.test.mjs
   vAMSYS (token and user endpoints) and KV are stood in for. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authRoute, sessionOf } from '../src/auth.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', n, name); };
const kv = new Map();
const env = { STORE: { async get(k, t) { const v = kv.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); } },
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

console.log(`\n${n} tests passed`);

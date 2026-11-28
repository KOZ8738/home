/* A crew's callsign reaches only the pilot it belongs to (src/crew.js csMine, src/aoc.js, src/mail.js).
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/cs.test.mjs
   The crew Durable Object, KV and vAMSYS's live map are stood in for. */
import assert from 'node:assert/strict';
import { csMine, toMatch } from '../src/crew.js';
import { aocPublic } from '../src/aoc.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', n, name); };
const checkins = { PAW0006: { callsign: 'PAW123', flight: 'PW123' } };
const CREW = { idFromName: () => 'crew', get: () => ({ fetch: async (u, init) => { const a = JSON.parse(init.body);
  if (a.op === 'ciGet') return new Response(JSON.stringify({ checkin: checkins[a.u] || null }));
  if (a.op === 'aocSeen') return new Response(JSON.stringify({ r: {} }));
  return new Response('{}', { status: 400 }); } }) };
const live = { flights: [{ callsign: 'PAW777', pilot: 'paw0009' }] };   // vAMSYS may write the username in lower case
const env = { CREW };
const me = { u: 'PAW0006', c: '1111111' }, other = { u: 'PAW0009', c: '2222222' }, third = { u: 'PAW0042', c: '3333333' };

await test('the callsign of the flight the pilot checked in for is theirs', async () => {
  assert.equal(await csMine(env, me, 'PAW123', async () => live), true);
  assert.equal(await csMine(env, me, 'pw 123', async () => live), true);
});
await test('a flight on vAMSYS\'s live map is its own pilot\'s, nobody else\'s', async () => {
  assert.equal(await csMine(env, other, 'PAW777', async () => live), true);
  assert.equal(await csMine(env, third, 'PAW777', async () => live), false);
  assert.equal(await csMine(env, third, 'PAW123', async () => live), false);
});
await test('a crew message reaches the named crew, and the callsign only when checked', async () => {
  const to = { crew: 1, cs: 'PAW123', m: [{ pilot: 'PAW0006' }] }, now = Date.now(), at = now - 60_000;
  assert.equal(toMatch(to, at, me, '', now), true, 'named in the crew');
  assert.equal(toMatch({ crew: 1, cs: 'PAW123', m: [] }, at, third, '', now), false, 'callsign not passed: not theirs');
});
await test('GET /api/efb/aoc?cs= of another flight shows nothing of that crew', async () => {
  const msg = { id: 'a1', t: Date.now() - 60_000, title: 'GATE', body: 'Stand 12', to: { crew: 1, cs: 'PAW123', m: [] } };
  const kv = { async get(k) { return k === 'aoc:v1:index' ? [msg] : null; } };
  const csOk = (s, cs) => csMine(env, s, cs, async () => live);
  const read = async (sess) => (await (await aocPublic(new Request('https://x/api/efb/aoc?cs=PAW123'), { ...env, STORE: kv }, {}, sess, csOk)).json()).msgs || [];
  assert.equal((await read(third)).length, 0, 'another pilot naming the callsign');
  assert.equal((await read(me)).length, 1, 'the pilot checked in for it');
});

console.log(`\n${n} tests passed`);

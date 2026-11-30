/* Clock alarms from two devices are merged by alarm id, not replaced (src/crew.js alarmSync, and the EFB's alarm code
   in efb/app-*.js). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/alarms.test.mjs
   The crew Durable Object runs its own code over SQLite (node:sqlite). The EFB's own alarm functions are read out of
   the app script named in efb/index.html and run in a stand-in page per device (vm), whose fetch goes to the Worker
   route (crewPublic) and so to the same object. Time is the test's; the time zone is UTC. */
process.env.TZ = 'UTC';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let NOW = Date.UTC(2026, 10, 30, 6, 0);
const realNow = Date.now; Date.now = () => NOW;
process.removeAllListeners('warning');   /* node:sqlite says it is experimental: not a test failure */

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
const MIN = 60_000, DAY = 86_400_000;

/* ---- the crew object over SQLite ---- */
const { DatabaseSync } = await import('node:sqlite');
function mkSql() {
  const db = new DatabaseSync(':memory:');
  return { db, exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
}
const { Crew, crewPublic, alarmNext } = await import('../src/crew.js');
const mkCrew = () => new Crew({ storage: { sql: mkSql(), getAlarm: async () => null, setAlarm: async () => {} } }, {});
const U = 'PAW0001';
const sync = (c, b, u = U) => c.call({ op: 'alarmSync', u, ...b });
/* an alarm as the EFB sends it (every weekday at hm unless rep is given) */
const al = (id, hm, upd, more = {}) => ({ id, hm, rep: [1, 2, 3, 4, 5], label: '', on: true, snooze: true, upd, tz: 'UTC', at: 0, ...more });
const ids = (r) => r.alarms.map((a) => a.id).sort();
const byId = (r, id) => r.alarms.find((a) => a.id === id);
const jobIds = (c, u = U) => c.rows("SELECT id FROM jobs WHERE u = ? AND kind = 'alarm' ORDER BY id", u).map((j) => j.id);
const got = (c) => c.call({ op: 'alarmGet', u: U });

await test('control: the old alarmSync replaced every alarm with the last device\'s list', async () => {
  /* what alarmSync did before: delete all the pilot's alarm jobs, insert the posted list */
  const c = mkCrew();
  const oldSync = (list) => { c.sql.exec("DELETE FROM jobs WHERE u = ? AND kind = 'alarm'", U); for (const x of list) { const at = alarmNext(x, NOW); if (at) c.job('alarm:' + U + ':' + x.id, at, 'alarm', U, x); } };
  oldSync([{ id: 'ipad1', kind: 'alarm', hm: '07:00', tz: 'UTC', rep: [1, 2, 3, 4, 5] }]);
  oldSync([{ id: 'phone1', kind: 'alarm', hm: '08:00', tz: 'UTC', rep: [1, 2, 3, 4, 5] }]);
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':phone1'], 'the iPad\'s alarm is gone: the closed EFB rings only the phone\'s');
  /* the same two saves now */
  const n = mkCrew();
  await sync(n, { alarms: [al('ipad1', '07:00', NOW)], dead: [], dev: 'dA', eph: [] });
  const r = await sync(n, { alarms: [al('phone1', '08:00', NOW + 1000)], dead: [], dev: 'dB', eph: [] });
  assert.deepEqual(ids(r), ['ipad1', 'phone1']); assert.deepEqual(jobIds(n), ['alarm:' + U + ':ipad1', 'alarm:' + U + ':phone1']);
});

await test('two devices interleaved: each alarm\'s newest version wins, an older post is ignored for that id only', async () => {
  const c = mkCrew(), t0 = NOW;
  await sync(c, { alarms: [al('a1', '07:00', t0, { label: 'first' })], dead: [], dev: 'dA', eph: [] });
  let r = await sync(c, { alarms: [al('b1', '08:00', t0 + 1000)], dead: [], dev: 'dB', eph: [] });   // B has not heard of a1
  assert.deepEqual(ids(r), ['a1', 'b1']); assert.equal(r.n, 2);
  /* B adopted a1 and changed it at t0+3s; A changed it at t0+2s but posts after B, with a new alarm a2 */
  NOW += 3000; await sync(c, { alarms: [al('a1', '07:00', t0 + 3000, { label: 'from B' }), al('b1', '08:00', t0 + 1000)], dead: [], dev: 'dB', eph: [] });
  NOW += 1000; r = await sync(c, { alarms: [al('a1', '07:15', t0 + 2000, { label: 'from A' }), al('a2', '09:00', t0 + 4000)], dead: [], dev: 'dA', eph: [] });
  assert.deepEqual(ids(r), ['a1', 'a2', 'b1'], 'b1 not in A\'s post: kept');
  assert.equal(byId(r, 'a1').label, 'from B'); assert.equal(byId(r, 'a1').hm, '07:00'); assert.equal(byId(r, 'a1').upd, t0 + 3000);
  /* the same time again is not newer either */
  r = await sync(c, { alarms: [al('a1', '07:30', t0 + 3000, { label: 'same time' })], dead: [], dev: 'dA', eph: [] });
  assert.equal(byId(r, 'a1').label, 'from B');
  /* a newer one wins, and a switched-off alarm stays in the list without a push */
  r = await sync(c, { alarms: [al('a1', '07:30', t0 + 9000, { label: 'newest', on: false })], dead: [], dev: 'dA', eph: [] });
  assert.equal(byId(r, 'a1').label, 'newest'); assert.equal(byId(r, 'a1').on, false);
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':a2', 'alarm:' + U + ':b1']);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('a delete is not brought back by a device that has not heard of it; the tombstone goes after a month', async () => {
  const c = mkCrew(), t0 = NOW;
  await sync(c, { alarms: [al('a1', '07:00', t0), al('b1', '08:00', t0)], dead: [], dev: 'dA', eph: [] });
  NOW += MIN; let r = await sync(c, { alarms: [al('a1', '07:00', t0)], dead: [{ id: 'b1', del: NOW }], dev: 'dA', eph: [] });
  assert.deepEqual(ids(r), ['a1']); assert.deepEqual(r.dead, [{ id: 'b1', del: NOW }]); assert.deepEqual(jobIds(c), ['alarm:' + U + ':a1']);
  /* B still has b1 (changed before the delete) and posts its whole list */
  NOW += MIN; r = await sync(c, { alarms: [al('a1', '07:00', t0), al('b1', '08:30', t0 + 30_000)], dead: [], dev: 'dB', eph: [] });
  assert.deepEqual(ids(r), ['a1'], 'b1 stays deleted'); assert.deepEqual(jobIds(c), ['alarm:' + U + ':a1']);
  /* a delete at the very time of a change wins */
  r = await sync(c, { alarms: [], dead: [{ id: 'a1', del: t0 }], dev: 'dB', eph: [] });
  assert.deepEqual(ids(r), []);
  /* a month on, the tombstones go */
  NOW += 31 * DAY; r = await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [] });
  assert.deepEqual(r.dead, []);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('an old EFB\'s plain list does not wipe the other device\'s alarms, and cannot bring back a delete', async () => {
  const c = mkCrew(), t0 = NOW;
  await sync(c, { alarms: [al('a1', '07:00', t0), al('b1', '08:00', t0)], dead: [{ id: 'x1', del: t0 }], dev: 'dA', eph: [{ id: 'timer', kind: 'timer', at: NOW + 20 * MIN }] });
  /* the old EFB: switched-on alarms only, a deleted one (x1) among them, and its timer; no times, no device id */
  const old = (list) => sync(c, { list });
  NOW += MIN; let r = await old([{ id: 'c1', kind: 'alarm', hm: '06:30', tz: 'UTC', rep: [1], label: 'old' }, { id: 'x1', kind: 'alarm', hm: '05:00', tz: 'UTC', rep: [1], label: '' }, { id: 'timer', kind: 'timer', at: NOW + 5 * MIN, label: '' }]);
  assert.deepEqual(ids(r), ['a1', 'b1', 'c1']); assert.ok(r.dead.some((x) => x.id === 'x1'), 'x1 stays deleted');
  assert.equal(byId(r, 'c1').upd, NOW, 'an old EFB\'s alarm counts as changed now');
  assert.deepEqual(jobIds(c), ['alarm:' + U + '::timer', 'alarm:' + U + ':a1', 'alarm:' + U + ':b1', 'alarm:' + U + ':c1', 'alarm:' + U + ':dA:timer'], 'both devices\' timers ring');
  /* it posts the same list again later: nothing changed on it, so c1 keeps its time */
  const t1 = NOW; NOW += MIN; r = await old([{ id: 'c1', kind: 'alarm', hm: '06:30', tz: 'UTC', rep: [1], label: 'old' }]);
  assert.equal(byId(r, 'c1').upd, t1);
  /* a new EFB changes c1; the old one's stale copy does not undo that */
  NOW += MIN; await sync(c, { alarms: [al('c1', '06:45', NOW, { rep: [1], label: 'renamed' })], dead: [], dev: 'dB', eph: [] });
  NOW += MIN; r = await old([{ id: 'c1', kind: 'alarm', hm: '06:30', tz: 'UTC', rep: [1], label: 'old' }, { id: 'd1', kind: 'alarm', hm: '10:00', tz: 'UTC', rep: [2], label: '' }]);
  assert.equal(byId(r, 'c1').label, 'renamed'); assert.equal(byId(r, 'd1').on, true);
  /* it switches off d1 (its own) and lists nothing: d1 goes off, nothing is deleted, the new EFB's alarms stay on */
  NOW += MIN; r = await old([]);
  assert.deepEqual(ids(r), ['a1', 'b1', 'c1', 'd1']); assert.equal(byId(r, 'd1').on, false);
  assert.equal(byId(r, 'a1').on, true); assert.equal(byId(r, 'c1').on, true);
  assert.ok(!jobIds(c).includes('alarm:' + U + '::timer'), 'its own timer went'); assert.ok(jobIds(c).includes('alarm:' + U + ':dA:timer'), 'the other device\'s timer stays');
  /* switched on again on the old EFB: on again */
  NOW += MIN; r = await old([{ id: 'd1', kind: 'alarm', hm: '10:00', tz: 'UTC', rep: [2], label: '' }]);
  assert.equal(byId(r, 'd1').on, true);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('an alarm made before the device kept times (the old EFB\'s own) is taken over the old EFB\'s copy once it updates', async () => {
  const c = mkCrew();
  await sync(c, { list: [{ id: 'm1', kind: 'alarm', hm: '07:00', tz: 'UTC', rep: [1], label: '' }] });
  NOW += MIN; let r = await sync(c, { alarms: [al('m1', '07:00', 0, { rep: [1], snooze: false }), al('m2', '09:00', 0, { on: false })], dead: [], dev: 'dA', eph: [] });
  assert.equal(byId(r, 'm1').snooze, false, 'this device\'s full copy'); assert.equal(byId(r, 'm2').on, false, 'a switched-off alarm the old EFB never sent');
  /* a later device without times does not beat a stamped version */
  r = await sync(c, { alarms: [al('m1', '11:11', 0)], dead: [], dev: 'dB', eph: [] });
  assert.equal(byId(r, 'm1').hm, '07:00');
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('a clock that runs ahead wins for a minute at most', async () => {
  const c = mkCrew();
  let r = await sync(c, { alarms: [al('k1', '07:00', NOW + DAY, { label: 'ahead' })], dead: [], dev: 'dA', eph: [] });
  assert.equal(byId(r, 'k1').upd, NOW + MIN);
  NOW += 2 * MIN; r = await sync(c, { alarms: [al('k1', '07:00', NOW, { label: 'right' })], dead: [], dev: 'dB', eph: [] });
  assert.equal(byId(r, 'k1').label, 'right');
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('snoozes and timers are each device\'s: another device\'s post leaves them', async () => {
  const c = mkCrew();
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'za1', kind: 'alarm', at: NOW + 9 * MIN, hm: '06:09', label: 'Snoozed' }] });
  await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] });
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':dA:za1']);
  /* a post without eph (none sent) leaves this device's too */
  await sync(c, { alarms: [al('a1', '07:00', NOW)], dead: [], dev: 'dA' });
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':a1', 'alarm:' + U + ':dA:za1']);
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [] });
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':a1']);
  /* one already past is not taken */
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'timer', kind: 'timer', at: NOW - 1000 }] });
  assert.equal(c.rows('SELECT * FROM aleph').length, 0);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

/* the pushes the object sends, counted (the outbox needs devices; what matters here is how often it is asked) */
const counted = (c) => { const sent = []; const e = c.enqueue.bind(c); c.enqueue = (to, cat, p) => { sent.push(p); return e(to, cat, p); }; return sent; };

await test('a timer or snooze rings once: a sync in the minute after it rang does not book it again', async () => {
  const c = mkCrew(), sent = counted(c), at = NOW + 5 * MIN;
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'timer', kind: 'timer', at, label: 'Tea' }] });
  NOW = at; await c.alarm();
  assert.equal(sent.length, 1); assert.equal(c.rows('SELECT * FROM aleph').length, 0, 'it left the device\'s list');
  /* within the minute: the other device syncs, and this one re-sends its (ended) timer */
  NOW += 20_000; await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] });
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'timer', kind: 'timer', at, label: 'Tea' }] });
  await c.alarm(); assert.equal(sent.length, 1, 'rang once'); assert.deepEqual(jobIds(c), []);
  /* a snooze already due but not sent yet when another sync comes in still rings, once */
  const z = NOW + MIN; await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'za1', kind: 'alarm', at: z, hm: '06:06' }] });
  NOW = z + 2000; await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] });
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':dA:za1']);
  await c.alarm(); assert.equal(sent.length, 2);
  await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] }); await c.alarm(); assert.equal(sent.length, 2);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('a repeating alarm due but not sent yet when a sync comes in still rings, then books its next day', async () => {
  const c = mkCrew(), sent = counted(c);
  await sync(c, { alarms: [al('r1', '06:20', NOW, { rep: [0, 1, 2, 3, 4, 5, 6] })], dead: [], dev: 'dA', eph: [] });
  NOW = Date.UTC(2026, 10, 30, 6, 20, 30); await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] });
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':r1').at, Date.UTC(2026, 10, 30, 6, 20), 'not moved to tomorrow');
  await c.alarm(); assert.equal(sent.length, 1);
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':r1').at, Date.UTC(2026, 11, 1, 6, 20));
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('an old EFB that stops listing an alarm a new EFB changed, then lists its stale copy again, does not undo the change', async () => {
  const c = mkCrew(), old = (list) => sync(c, { list }), a07 = { id: 'a1', kind: 'alarm', hm: '07:00', tz: 'UTC', rep: [1], label: '' };
  await old([a07]);
  NOW += MIN; await sync(c, { alarms: [al('a1', '08:00', NOW, { rep: [1] })], dead: [], dev: 'dB', eph: [] });
  NOW += MIN; let r = await old([]);
  assert.equal(byId(r, 'a1').hm, '08:00'); assert.equal(byId(r, 'a1').on, true, 'not the old EFB\'s to switch off');
  NOW += MIN; r = await old([a07]);
  assert.equal(byId(r, 'a1').hm, '08:00', 'the old EFB\'s 07:00 is what it sent before: unchanged there');
  /* the old EFB really changing it is still taken */
  NOW += MIN; r = await old([{ ...a07, hm: '09:00' }]);
  assert.equal(byId(r, 'a1').hm, '09:00');
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('each alarm keeps the zone its time was set in; the push rings at that zone\'s hh:mm', async () => {
  const c = mkCrew();
  let r = await sync(c, { alarms: [al('t1', '07:00', NOW, { tz: 'Asia/Tokyo', rep: [0, 1, 2, 3, 4, 5, 6] }), al('t2', '07:00', NOW, { tz: 'Not/AZone' })], dead: [], dev: 'dA', eph: [] });
  assert.equal(byId(r, 't1').tz, 'Asia/Tokyo'); assert.equal(byId(r, 't2').tz, 'UTC', 'not a zone: UTC, as its push');
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':t2').at, Date.UTC(2026, 10, 30, 7, 0));
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':t1').at, Date.UTC(2026, 10, 30, 22, 0), '07:00 in Tokyo');
  r = await sync(c, { list: [{ id: 'o9', kind: 'alarm', at: NOW + 3600_000, hm: '07:00', label: '' }] });
  assert.equal(byId(r, 'o9').tz, '', 'an old EFB\'s one-off: zone not known');
});

await test('a device signed in as another pilot stops the timer the pilot before left running on it', async () => {
  const c = mkCrew();
  await sync(c, { alarms: [], dead: [], dev: 'dX', eph: [{ id: 'timer', kind: 'timer', at: NOW + 10 * MIN }] });
  assert.deepEqual(jobIds(c), ['alarm:' + U + ':dX:timer']);
  await sync(c, { alarms: [], dead: [], dev: 'dX', eph: [] }, 'PAW0002');
  assert.deepEqual(jobIds(c), []); assert.equal(c.rows('SELECT * FROM aleph').length, 0);
});

await test('a one-off alarm the server rang is switched off in the list, and a stale device does not switch it on again', async () => {
  const c = mkCrew(), at = NOW + 10 * MIN;
  await sync(c, { alarms: [al('o1', '06:10', NOW, { rep: [], at })], dead: [], dev: 'dA', eph: [] });
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':o1').at, at);
  NOW = at; await c.alarm();
  let r = await got(c); assert.equal(byId(r, 'o1').on, false); assert.ok(byId(r, 'o1').upd >= at);
  r = await sync(c, { alarms: [al('o1', '06:10', Date.UTC(2026, 10, 30, 6, 0), { rep: [], at: at + DAY })], dead: [], dev: 'dB', eph: [] });
  assert.equal(byId(r, 'o1').on, false); assert.deepEqual(jobIds(c), []);
  /* a repeating alarm rings and is booked again for its next day */
  await sync(c, { alarms: [al('r1', '06:20', NOW, { rep: [0, 1, 2, 3, 4, 5, 6] })], dead: [], dev: 'dA', eph: [] });
  NOW = Date.UTC(2026, 10, 30, 6, 20); await c.alarm();
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':r1').at, Date.UTC(2026, 11, 1, 6, 20));
  assert.equal(byId(await got(c), 'r1').on, true);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('each pilot\'s list is their own', async () => {
  const c = mkCrew();
  await sync(c, { alarms: [al('a1', '07:00', NOW)], dead: [], dev: 'dA', eph: [] });
  const r = await sync(c, { alarms: [], dead: [{ id: 'a1', del: NOW + 1 }], dev: 'dZ', eph: [] }, 'PAW0002');
  assert.deepEqual(ids(r), []); assert.deepEqual(ids(await got(c)), ['a1']);
});

/* ---- the Worker route, and the EFB's own code ---- */
const server = mkCrew();
const CREW = { idFromName: () => 'crew', get: () => ({ fetch: (u, init) => server.fetch(new Request(u, init)) }) };
const route = (url, init, u) => { const req = new Request(url, init); return crewPublic(req, new URL(req.url), { CREW }, {}, { u }, {}); };

await test('the route: POST merges and answers with the list, GET reads it', async () => {
  const post = (b) => route('https://efb.example.test/api/efb/crew/alarms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }, 'PAW0099');
  let r = await (await post({ v: 2, dev: 'dA', alarms: [al('a1', '07:00', NOW)], dead: [], eph: [] })).json();
  assert.deepEqual(ids(r), ['a1']);
  r = await (await post({ list: [{ id: 'c1', kind: 'alarm', hm: '06:30', tz: 'UTC', rep: [1] }] })).json();
  assert.deepEqual(ids(r), ['a1', 'c1'], 'an old EFB\'s post through the route');
  r = await (await route('https://efb.example.test/api/efb/crew/alarms', { method: 'GET' }, 'PAW0099')).json();
  assert.deepEqual(ids(r), ['a1', 'c1']);
  const no = await route('https://efb.example.test/api/efb/crew/alarms', { method: 'GET' }, '');
  assert.equal(no.status, 400);
});

/* the EFB's alarm code, read out of the app script the page loads */
const efb = new URL('../../../efb/', import.meta.url);
const app = readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
const SRC = readFileSync(new URL(app, efb), 'utf8');
/* one statement of the script: a line, or a function / call to its closing bracket */
function grab(start) {
  const i = SRC.indexOf(start); assert.ok(i >= 0, 'not in ' + app + ': ' + start);
  if (/^(const|let) /.test(start)) {   // to the end of the line where every bracket is closed
    let d = 0, q = '', k = i;
    for (; k < SRC.length; k++) {
      const ch = SRC[k];
      if (q) { if (ch === '\\') k++; else if (ch === q) q = ''; continue; }
      if (ch === '/' && SRC[k + 1] === '*') { k = SRC.indexOf('*/', k + 2) + 1; continue; }   // a comment: its apostrophes are not quotes
      if (ch === '"' || ch === "'" || ch === '`') q = ch; else if ('({['.includes(ch)) d++; else if (')}]'.includes(ch)) d--; else if (ch === '\n' && d === 0) break;
    }
    return SRC.slice(i, k);
  }
  const open = start.startsWith('setInterval') ? '(' : '{', close = open === '(' ? ')' : '}';
  let k = SRC.indexOf(open, start.startsWith('setInterval') ? i : SRC.indexOf(')', i)), d = 0, q = '';
  for (; k < SRC.length; k++) {
    const ch = SRC[k];
    if (q) { if (ch === '\\') k++; else if (ch === q) q = ''; continue; }
    if (ch === '/' && SRC[k + 1] === '*') { k = SRC.indexOf('*/', k + 2) + 1; continue; }   // a comment: its apostrophes are not quotes
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if (ch === open) d++;
    else if (ch === close && --d === 0) break;
  }
  return SRC.slice(i, k + 1) + ';';
}
const PARTS = ['function tzP(', 'const AL_DEAD_MS=', 'const alGet=', 'const alDeadGet=', 'const alRk=', 'const alAnch=', 'const alShowHm=', 'const alSame=', 'function alStamp(', 'const alSet=', 'function alSheetMerge(', 'function alMerge(', 'function alAdopt(',
  'function alWall(', 'const alArm=', 'const alNextLocal=', 'const alOn=', 'const alUser=', 'const alDev=', 'const AL_OWNER0=', 'const alRedraw=', 'const alStop=', 'function alOwn(', 'let ckSyncT=0;', 'function ckSync(', 'let alPullAt=0', 'async function alPull(',
  'setInterval(()=>{if(document.hidden||CK.ring)return;const cm='];
const CODE = PARTS.map(grab).join('\n');
/* a device: its own storage, page state, zone and clock (skew: how far its clock runs ahead), its fetch going to the
   route as the signed-in pilot (u). synU: the pilot who last synced a plan on it (before this build); local: what its
   storage already holds (by default the sign-in of u, as when the page loads signed in) */
function mkDevice(name, { tz = 'UTC', skew = 0, synU = '', local = {}, u = U } = {}) {
  const mem = new Map(Object.entries({ synU, auth: { u, t: 'tok' }, ...local }).map(([k, v]) => [k, JSON.stringify(v)])), dev = { name, timers: [], pending: [], rang: [], renders: 0, push: false };
  const sb = {
    __now: () => NOW + skew, console,
    store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => { mem.set(k, JSON.stringify(v)); } },
    CK: { edit: false, sheet: null, del: -1, ring: null, fired: {}, lastSync: '' },
    AUTH: { tok: { u, t: 'tok', exp: Infinity } }, LOCAL_TZ: tz, cd: { dur: 300, end: null, remain: null }, cur: 'timer', clockTab: 'alarm',
    synOn: () => true, pushOn: () => dev.push, authSrv: () => 'https://efb.example.test',
    render: () => { dev.renders++; }, ckRing: (r) => { sb.CK.ring = r; dev.rang.push(r); }, toast: () => {}, pad: (n) => String(n).padStart(2, '0'), document: { hidden: false },
    setTimeout: (f) => { dev.timers.push(f); return dev.timers.length; }, clearTimeout: () => {}, setInterval: (f) => { dev.tick = f; return 1; },
    fetch: (url, init) => { const p = route(url, init || {}, sb.AUTH.tok.u); dev.pending.push(p); return p; },
  };
  const ctx = vm.createContext(sb);
  vm.runInContext('{const D=Date;globalThis.Date=class extends D{constructor(...a){a.length?super(...a):super(__now())}static now(){return __now()}}}', ctx);
  dev.api = vm.runInContext(CODE + '\n;({alGet,alSet,alDeadGet,alAdopt,ckSync,alPull,alSheetMerge,alNextLocal})', ctx);
  dev.sb = sb; dev.mem = mem;
  /* the sync that was asked for (ckSyncSoon), and its answer */
  dev.settle = async () => { for (let n = 0; n < 4; n++) { const T = dev.timers.splice(0); T.forEach((f) => f()); await Promise.allSettled(dev.pending.splice(0)); for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); } };
  dev.list = () => dev.api.alGet().map((a) => a.id).sort();
  dev.get = (id) => dev.api.alGet().find((a) => a.id === id);
  return dev;
}
const every = [0, 1, 2, 3, 4, 5, 6];

await test('the EFB: two devices end up with the same alarms, a delete reaches the other, a switch-off too', async () => {
  NOW = Date.UTC(2026, 10, 30, 6, 0);
  /* B had an alarm from before this build (no time), made by this pilot (the last to sync a plan on it) */
  const A = mkDevice('iPad'), B = mkDevice('phone', { synU: U, local: { alarms: [{ id: 'b1', hm: '08:00', rep: [], label: '', snooze: true, on: false }] } });
  A.api.alSet([{ id: 'a1', hm: '07:00', rep: every, label: 'Wake', snooze: true, on: true }]);
  assert.equal(A.get('a1').upd, NOW, 'a new alarm gets its time');
  await A.settle();
  NOW += 1000; await B.api.alPull(true); await B.settle();
  assert.deepEqual(B.list(), ['a1', 'b1']);
  NOW += 1000; await A.api.alPull(true); await A.settle();
  assert.deepEqual(A.list(), ['a1', 'b1']); assert.ok(A.renders > 0, 'the open list is drawn again');
  /* A deletes b1; B, not told yet, switches a1 off and syncs its whole list (b1 in it) */
  NOW += MIN; A.api.alSet(A.api.alGet().filter((a) => a.id !== 'b1')); await A.settle();
  assert.deepEqual(A.api.alDeadGet().map((x) => x.id), ['b1']);
  NOW += MIN; const L = B.api.alGet(); L.find((a) => a.id === 'a1').on = false; B.api.alSet(L); await B.settle();
  assert.deepEqual(B.list(), ['a1'], 'B adopted the delete'); assert.equal(B.get('a1').on, false);
  NOW += MIN; await A.api.alPull(true); await A.settle();
  assert.deepEqual(A.list(), ['a1']); assert.equal(A.get('a1').on, false, 'the switch-off reached A');
  assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: U })), ['a1']);
});

await test('the EFB: an alarm merged in from the other device rings here; one made there this very minute does not', async () => {
  NOW = Date.UTC(2026, 10, 30, 6, 30);
  const A = mkDevice('iPad'), B = mkDevice('phone');
  await A.api.alPull(true); await A.settle(); await B.api.alPull(true); await B.settle();
  B.api.alSet(B.api.alGet().concat([{ id: 'b2', hm: '07:00', rep: every, label: 'From the phone', snooze: true, on: true }])); await B.settle();
  NOW += 1000; await A.api.alPull(true); await A.settle();
  NOW = Date.UTC(2026, 10, 30, 7, 0, 5); A.tick();
  assert.equal(A.rang.length, 1); assert.equal(A.rang[0].id, 'b2'); assert.equal(A.rang[0].label, 'From the phone');
  A.sb.CK.ring = null;
  /* made on the phone at 07:05:10 for 07:05, merged in at 07:05:20: that minute has begun, so it rings next time */
  NOW = Date.UTC(2026, 10, 30, 7, 5, 10); B.api.alSet(B.api.alGet().concat([{ id: 'b3', hm: '07:05', rep: every, label: '', snooze: true, on: true }])); await B.settle();
  NOW = Date.UTC(2026, 10, 30, 7, 5, 20); await A.api.alPull(true); await A.settle(); A.tick();
  assert.equal(A.rang.length, 1, 'not now');
  NOW = Date.UTC(2026, 11, 1, 7, 0, 3); A.tick(); assert.equal(A.rang.at(-1).id, 'b2'); A.sb.CK.ring = null;
  /* the catch-up: a second alarm missed in the same sleep rings after the first */
  NOW = Date.UTC(2026, 11, 1, 7, 5, 3); A.tick(); assert.equal(A.rang.at(-1).id, 'b3');
});

await test('the EFB: a one-off that rang here goes off on both devices; a change made while a sync was on its way is kept', async () => {
  NOW = Date.UTC(2026, 10, 30, 9, 0);
  const A = mkDevice('iPad'), B = mkDevice('phone');
  await A.api.alPull(true); await A.settle(); await B.api.alPull(true); await B.settle();
  A.api.alSet(A.api.alGet().concat([{ id: 'o1', hm: '09:30', rep: [], label: '', snooze: true, on: true }])); await A.settle();
  NOW += 1000; await B.api.alPull(true); await B.settle(); assert.equal(B.get('o1').on, true);
  NOW = Date.UTC(2026, 10, 30, 9, 30, 2); A.tick(); assert.equal(A.rang.at(-1).id, 'o1'); assert.equal(A.get('o1').on, false); await A.settle();
  NOW += 1000; await B.api.alPull(true); await B.settle(); assert.equal(B.get('o1').on, false);
  /* an answer that left the server before this device's latest change: the change stays, and goes up again */
  const stale = await server.call({ op: 'alarmGet', u: U });
  NOW += MIN; const L = B.api.alGet(); L.find((a) => a.id === 'o1').label = 'newer here'; B.sb.store.set('alarms', L.map((a) => (a.id === 'o1' ? { ...a, upd: NOW } : a)));
  assert.equal(B.api.alAdopt(stale), true, 'this device has something the server has not'); assert.equal(B.get('o1').label, 'newer here');
});

await test('the EFB: snoozes and the timer go up only while push is on; another pilot signing in gets their own list', async () => {
  NOW = Date.UTC(2026, 10, 30, 10, 0);
  const A = mkDevice('iPad');
  await A.api.alPull(true); await A.settle();
  A.sb.store.set('alSnooze', [{ id: 'a1', at: NOW + 9 * MIN, hm: '07:00', label: '' }]);
  A.api.ckSync(); await A.settle();
  assert.equal(server.rows("SELECT * FROM jobs WHERE id LIKE '%:za1'").length, 0, 'push off: no snooze push');
  A.push = true; A.api.ckSync(); await A.settle();
  assert.equal(server.rows("SELECT * FROM jobs WHERE id LIKE '%:za1'").length, 1);
  const mine = A.list(); assert.ok(mine.length > 0);
  A.sb.AUTH.tok.u = 'PAW0002'; await A.api.alPull(true); await A.settle();
  assert.deepEqual(A.list(), [], 'the other pilot\'s list, not this one\'s'); assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: U })).length, mine.length);
});

const plain = (v) => JSON.parse(JSON.stringify(v));   // out of the page's realm, for deepEqual
/* the object sends every push that is due (its alarm takes ten at a time) */
const sendDue = async () => { for (let i = 0; i < 50 && server.one('SELECT COUNT(*) AS n FROM jobs WHERE at <= ?', NOW + 1000).n; i++) await server.alarm(); };
const jobAt = (id) => (server.one('SELECT at FROM jobs WHERE id = ?', id) || {}).at;

await test('the EFB: a device whose clock runs fast takes the server\'s time for its change, so the other device\'s later edit still wins there', async () => {
  NOW = Date.UTC(2026, 11, 2, 9, 0);
  const F = mkDevice('fast clock', { skew: 10 * MIN, u: 'PAW0020' }), S = mkDevice('right clock', { u: 'PAW0020' });
  await F.api.alPull(true); await F.settle(); await S.api.alPull(true); await S.settle();
  F.api.alSet([{ id: 'k1', hm: '10:00', rep: every, label: 'fast', snooze: true, on: true }]);
  assert.equal(F.get('k1').upd, NOW + 10 * MIN, 'stamped by its own clock');
  await F.settle(); assert.equal(F.get('k1').upd, NOW + MIN, 'then the server\'s (kept a minute ahead at most)');
  NOW += 2 * MIN; await S.api.alPull(true); await S.settle();
  const L = S.api.alGet(); L[0].label = 'right'; S.api.alSet(L); await S.settle();
  NOW += 1000; await F.api.alPull(true); await F.settle();
  assert.equal(F.get('k1').label, 'right', 'the later edit, made on the other device, is shown on the fast one');
});

await test('the EFB: an alarm rings at its own zone\'s hh:mm on every device and in the push; only setting its time moves it to this zone', async () => {
  NOW = Date.UTC(2026, 11, 2, 12, 0);
  const T = 'PAW0021', B = mkDevice('Tokyo phone', { tz: 'Asia/Tokyo', u: T }), A = mkDevice('UTC iPad', { u: T });
  await B.api.alPull(true); await B.settle(); await A.api.alPull(true); await A.settle();
  B.api.alSet([{ id: 'j1', hm: '07:00', rep: every, label: 'Tokyo', snooze: true, on: true }]); await B.settle();
  assert.equal(B.get('j1').tz, 'Asia/Tokyo'); assert.equal(jobAt('alarm:' + T + ':j1'), Date.UTC(2026, 11, 2, 22, 0), 'the push: 07:00 in Tokyo');
  NOW += 1000; await A.api.alPull(true); await A.settle();
  assert.equal(A.get('j1').tz, 'Asia/Tokyo'); assert.equal(A.api.alNextLocal(A.get('j1')), Date.UTC(2026, 11, 2, 22, 0));
  /* switched off and on on the UTC device: still Tokyo's 07:00, here and in the push */
  let L = A.api.alGet(); L[0].on = false; A.api.alSet(L); await A.settle(); L = A.api.alGet(); L[0].on = true; A.api.alSet(L); await A.settle();
  assert.equal(A.get('j1').tz, 'Asia/Tokyo'); assert.equal(jobAt('alarm:' + T + ':j1'), Date.UTC(2026, 11, 2, 22, 0));
  NOW = Date.UTC(2026, 11, 3, 7, 0, 5); A.tick(); assert.equal(A.rang.length, 0, 'not at 07:00 here');
  NOW = Date.UTC(2026, 11, 3, 22, 0, 5); A.tick(); assert.equal(A.rang.at(-1).id, 'j1', 'at 07:00 in Tokyo');
  await sendDue();   // the object sends what is due (the pushes of these days)
  assert.equal(jobAt('alarm:' + T + ':j1'), Date.UTC(2026, 11, 4, 22, 0));
  /* its time set here: now this device's zone */
  A.sb.CK.ring = null; L = A.api.alGet(); L[0].hm = '08:00'; A.api.alSet(L); await A.settle();
  assert.equal(A.get('j1').tz, 'UTC'); assert.equal(jobAt('alarm:' + T + ':j1'), Date.UTC(2026, 11, 4, 8, 0));
  NOW += 1000; await B.api.alPull(true); await B.settle(); assert.equal(B.get('j1').tz, 'UTC');
});

await test('the EFB: alarms from before this build go up only for the pilot they belong to', async () => {
  NOW = Date.UTC(2026, 11, 2, 13, 0);
  const pre = (id) => ({ id, hm: '06:00', rep: [], label: 'from before', snooze: true, on: true });
  /* the device was last synced by PAW0031; PAW0032 signs in */
  const P = mkDevice('shared', { u: 'PAW0032', synU: 'PAW0031', local: { alarms: [pre('p1')] } });
  await P.api.alPull(true); await P.settle();
  assert.deepEqual(P.list(), []); assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: 'PAW0032' })), [], 'not sent as PAW0032\'s');
  assert.equal(P.sb.store.get('alKeep').u, 'PAW0031');
  /* their pilot signs in on it again: back, and up as theirs */
  P.sb.AUTH.tok.u = 'PAW0031'; await P.api.alPull(true); await P.settle();
  assert.deepEqual(P.list(), ['p1']); assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: 'PAW0031' })), ['p1']);
  /* no plan ever synced here (offline, say), but the page loaded with this pilot signed in: theirs, still ringing */
  const M = mkDevice('one pilot', { u: 'PAW0034', local: { alarms: [pre('m1')] } });
  await M.api.alPull(true); await M.settle();
  assert.deepEqual(M.list(), ['m1']); assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: 'PAW0034' })), ['m1']);
  NOW = Date.UTC(2026, 11, 3, 6, 0, 4); M.tick(); assert.equal(M.rang.at(-1).id, 'm1', 'still rings');
  /* no plan synced, the page loaded with PAW0037 signed in, PAW0038 signs in instead: PAW0037's, set aside */
  const N = mkDevice('handed over', { u: 'PAW0038', local: { auth: { u: 'PAW0037', t: 'tok' }, alarms: [pre('n1')] } });
  await N.api.alPull(true); await N.settle();
  assert.deepEqual(N.list(), []); assert.equal(N.sb.store.get('alKeep').u, 'PAW0037'); assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: 'PAW0038' })), []);
  /* nobody known at all (no plan synced, nobody signed in when the page loaded): they stay and go up for the pilot who signs in */
  NOW = Date.UTC(2026, 11, 2, 13, 0);
  const Q = mkDevice('unknown', { u: 'PAW0033', local: { auth: null, alarms: [pre('q1'), { ...pre('q2'), upd: NOW - MIN }] } });
  await Q.api.alPull(true); await Q.settle();
  assert.deepEqual(Q.list(), ['q1', 'q2']); assert.equal(Q.sb.store.get('alKeep', null), null);
  assert.deepEqual(ids(await server.call({ op: 'alarmGet', u: 'PAW0033' })), ['q1', 'q2']);
});

await test('the EFB: on a device another pilot used, the first sign-in stops their snooze and countdown before anything is sent', async () => {
  NOW = Date.UTC(2026, 11, 2, 13, 30);
  const P = mkDevice('shared', { u: 'PAW0036', synU: 'PAW0035', local: { alarms: [{ id: 'x1', hm: '06:00', rep: [], label: '', snooze: true, on: true }], alSnooze: [{ id: 'x1', at: NOW + 5 * MIN, hm: '06:00', label: '' }] } });
  P.push = true; P.sb.cd = { dur: 600, end: NOW + 8 * MIN, remain: null, label: '' };
  await P.api.alPull(true); await P.settle();
  assert.equal(P.sb.cd.end, null); assert.deepEqual(P.sb.store.get('alSnooze'), []);
  assert.equal(server.rows("SELECT * FROM jobs WHERE u = 'PAW0036'").length, 0, 'nothing of PAW0035\'s rings for PAW0036');
});

await test('the EFB: another pilot signing in stops the countdown left running, and it is not sent as theirs', async () => {
  NOW = Date.UTC(2026, 11, 2, 14, 0);
  const R = mkDevice('crew room', { u: 'PAW0041' }); R.push = true;
  await R.api.alPull(true); await R.settle();
  R.sb.cd = { dur: 600, end: NOW + 10 * MIN, remain: null, label: 'Tea' }; R.api.ckSync(); await R.settle();
  const dev = R.sb.store.get('alDev'); assert.ok(jobAt('alarm:PAW0041:' + dev + ':timer'));
  R.sb.AUTH.tok.u = 'PAW0042'; R.api.ckSync(); await R.settle();
  assert.equal(R.sb.cd.end, null, 'stopped here');
  assert.equal(jobAt('alarm:PAW0042:' + dev + ':timer'), undefined, 'not PAW0042\'s'); assert.equal(jobAt('alarm:PAW0041:' + dev + ':timer'), undefined, 'and PAW0041\'s push from it stops');
});

await test('the EFB: saving the edit sheet keeps what the other device changed meanwhile, where it was not touched here', async () => {
  NOW = Date.UTC(2026, 11, 2, 15, 0);
  const D = mkDevice('sheet', { u: 'PAW0051' }), o = { id: 's1', hm: '07:00', rep: [1], label: 'old', snooze: true, on: true, upd: NOW - 2 * MIN, tz: 'UTC' };
  const kept = { ...o, label: 'renamed there', rep: [1, 2], upd: NOW - MIN };
  let r = plain(D.api.alSheetMerge(kept, o, { ...o, hm: '07:30' }));
  assert.equal(r.hm, '07:30', 'the time set here'); assert.equal(r.label, 'renamed there'); assert.deepEqual(r.rep, [1, 2]);
  r = plain(D.api.alSheetMerge({ ...o }, o, { ...o, label: 'mine' })); assert.equal(r.label, 'mine', 'not changed meanwhile: the sheet as it is');
  r = plain(D.api.alSheetMerge(kept, o, { ...o, label: 'mine too' })); assert.equal(r.label, 'mine too'); assert.deepEqual(r.rep, [1, 2]);
  /* saved: newer than the other device's change */
  D.sb.store.set('alarms', [kept]); const m = D.api.alSheetMerge(D.api.alGet()[0], o, { ...o, hm: '07:30' }); D.api.alSet([m]);
  assert.ok(D.get('s1').upd > kept.upd); assert.equal(D.get('s1').label, 'renamed there');
});

await test('a repeating alarm whose time changed while its push was due books its next day from the list as it is now', async () => {
  NOW = Date.UTC(2026, 10, 30, 6, 0);
  const c = mkCrew();
  await sync(c, { alarms: [al('r1', '06:20', NOW, { rep: every }), al('r2', '06:20', NOW, { rep: every })], dead: [], dev: 'dA', eph: [] });
  /* due at 06:20, the object's alarm not run yet: r1 moves to 09:45 on weekdays, r2 is switched off */
  NOW = Date.UTC(2026, 10, 30, 6, 20, 30);
  await sync(c, { alarms: [al('r1', '09:45', NOW, { rep: [1, 2, 3, 4, 5] }), al('r2', '06:20', NOW, { rep: every, on: false })], dead: [], dev: 'dB', eph: [] });
  await c.alarm();
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':r1').at, Date.UTC(2026, 10, 30, 9, 45), 'the new time, today');
  assert.equal(c.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':r2'), null, 'switched off: not booked again');
  NOW = Date.UTC(2026, 10, 30, 6, 0);
});

await test('an old EFB\'s one-off takes the zone its repeating alarms name; with none it keeps only its instant', async () => {
  const c = mkCrew(), at = Date.UTC(2026, 10, 30, 12, 0);
  let r = await sync(c, { list: [{ id: 'w1', kind: 'alarm', hm: '21:00', tz: 'Asia/Tokyo', rep: [1], label: '' }, { id: 'o1', kind: 'alarm', at, hm: '21:00', label: '' }] });
  assert.equal(byId(r, 'o1').tz, 'Asia/Tokyo');
  const d = mkCrew();
  r = await sync(d, { list: [{ id: 'o2', kind: 'alarm', at, hm: '21:00', label: '' }] });
  assert.equal(byId(r, 'o2').tz, ''); assert.equal(byId(r, 'o2').at, at, 'its instant goes out with it');
  assert.equal(d.one('SELECT at FROM jobs WHERE id = ?', 'alarm:' + U + ':o2').at, at);
});

await test('the EFB: a one-off with no zone rings at its instant on every device, as its push; switched on again later it rings at that time here', async () => {
  NOW = Date.UTC(2026, 11, 4, 20, 0);
  const W = 'PAW0061', at = Date.UTC(2026, 11, 5, 12, 0);
  /* an old EFB in Tokyo sent it: 21:00 there, 12:00 UTC */
  await server.call({ op: 'alarmSync', u: W, list: [{ id: 'o3', kind: 'alarm', at, hm: '21:00', label: 'old' }] });
  const D = mkDevice('UTC iPad', { u: W });
  await D.api.alPull(true); await D.settle();
  assert.equal(D.get('o3').at, at); assert.equal(D.get('o3').tz, undefined);
  NOW = Date.UTC(2026, 11, 4, 21, 0, 5); D.tick(); assert.equal(D.rang.length, 0, 'not at 21:00 here');
  NOW = Date.UTC(2026, 11, 5, 12, 0, 5); D.tick(); assert.equal(D.rang.at(-1).id, 'o3'); assert.equal(D.rang.at(-1).hm, '12:00', 'shown in this device\'s time');
  assert.equal(D.get('o3').on, false); D.sb.CK.ring = null; await sendDue(); await D.settle();
  /* switched on again: tomorrow at 12:00 here, in this device's zone */
  NOW += MIN; const L = D.api.alGet(); L[0].on = true; D.api.alSet(L);
  assert.equal(D.get('o3').hm, '12:00'); assert.equal(D.get('o3').tz, 'UTC'); assert.equal(D.get('o3').at, undefined);
  await D.settle(); assert.equal(jobAt('alarm:' + W + ':o3'), Date.UTC(2026, 11, 6, 12, 0));
});

await test('the EFB: a repeating alarm whose zone the server could not read rings at UTC\'s hh:mm on the device, as its push', async () => {
  NOW = Date.UTC(2026, 11, 4, 1, 0);
  const V = 'PAW0062';
  await server.call({ op: 'alarmSync', u: V, alarms: [al('v1', '07:00', NOW, { rep: every, tz: 'Not/AZone' })], dead: [], dev: 'dQ', eph: [] });
  const D = mkDevice('Tokyo phone', { u: V, tz: 'Asia/Tokyo' });
  await D.api.alPull(true); await D.settle();
  assert.equal(D.get('v1').tz, 'UTC'); assert.equal(jobAt('alarm:' + V + ':v1'), Date.UTC(2026, 11, 4, 7, 0));
  NOW = Date.UTC(2026, 11, 4, 7, 0, 5); D.tick(); assert.equal(D.rang.at(-1).id, 'v1');
  /* an answer naming no zone for a repeating alarm (this server always names one): read as UTC here too */
  D.api.alAdopt({ alarms: [{ id: 'v9', hm: '08:00', rep: [1], label: '', on: true, snooze: true, upd: NOW }], dead: [] });
  assert.equal(D.get('v9').tz, 'UTC');
});

Date.now = realNow;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

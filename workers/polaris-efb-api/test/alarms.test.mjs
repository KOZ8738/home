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
  /* a snooze that has rung is not kept */
  await sync(c, { alarms: [], dead: [], dev: 'dA', eph: [{ id: 'za1', kind: 'alarm', at: NOW + MIN, hm: '06:01' }] });
  NOW += 5 * MIN; await sync(c, { alarms: [], dead: [], dev: 'dB', eph: [] });
  assert.equal(c.rows('SELECT * FROM aleph').length, 0);
  NOW = Date.UTC(2026, 10, 30, 6, 0);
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
  if (/^(const|let) /.test(start)) return SRC.slice(i, SRC.indexOf('\n', i));
  const open = start.startsWith('setInterval') ? '(' : '{', close = open === '(' ? ')' : '}';
  let k = SRC.indexOf(open, start.startsWith('setInterval') ? i : SRC.indexOf(')', i)), d = 0, q = '';
  for (; k < SRC.length; k++) {
    const ch = SRC[k];
    if (q) { if (ch === '\\') k++; else if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if (ch === open) d++;
    else if (ch === close && --d === 0) break;
  }
  return SRC.slice(i, k + 1) + ';';
}
const PARTS = ['const AL_DEAD_MS=', 'const alGet=', 'const alDeadGet=', 'const alSame=', 'function alStamp(', 'const alSet=', 'function alMerge(', 'function alAdopt(',
  'const ckNowKey=', 'const alArm=', 'const alNextLocal=', 'const alOn=', 'const alUser=', 'const alDev=', 'let ckSyncT=0;', 'function ckSync(', 'let alPullAt=0', 'async function alPull(',
  'setInterval(()=>{if(document.hidden||CK.ring)return;const cm='];
const CODE = PARTS.map(grab).join('\n');
/* a device: its own storage, page state and clock, its fetch going to the route as the signed-in pilot */
function mkDevice(name) {
  const mem = new Map(), dev = { name, timers: [], pending: [], rang: [], renders: 0, push: false };
  const sb = {
    __now: () => NOW, console,
    store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => { mem.set(k, JSON.stringify(v)); } },
    CK: { edit: false, sheet: null, del: -1, ring: null, fired: {}, lastSync: '' },
    AUTH: { tok: { u: U, t: 'tok', exp: Infinity } }, LOCAL_TZ: 'UTC', cd: { end: null }, cur: 'timer', clockTab: 'alarm',
    synOn: () => true, pushOn: () => dev.push, authSrv: () => 'https://efb.example.test',
    render: () => { dev.renders++; }, ckRing: (r) => { sb.CK.ring = r; dev.rang.push(r); }, toast: () => {}, pad: (n) => String(n).padStart(2, '0'), document: { hidden: false },
    setTimeout: (f) => { dev.timers.push(f); return dev.timers.length; }, clearTimeout: () => {}, setInterval: (f) => { dev.tick = f; return 1; },
    fetch: (url, init) => { const p = route(url, init || {}, sb.AUTH.tok.u); dev.pending.push(p); return p; },
  };
  const ctx = vm.createContext(sb);
  vm.runInContext('{const D=Date;globalThis.Date=class extends D{constructor(...a){a.length?super(...a):super(__now())}static now(){return __now()}}}', ctx);
  dev.api = vm.runInContext(CODE + '\n;({alGet,alSet,alDeadGet,alAdopt,ckSync,alPull})', ctx);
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
  const A = mkDevice('iPad'), B = mkDevice('phone');
  A.api.alSet([{ id: 'a1', hm: '07:00', rep: every, label: 'Wake', snooze: true, on: true }]);
  assert.equal(A.get('a1').upd, NOW, 'a new alarm gets its time');
  await A.settle();
  /* B had an alarm from before this build (no time) */
  B.sb.store.set('alarms', [{ id: 'b1', hm: '08:00', rep: [], label: '', snooze: true, on: false }]);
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

Date.now = realNow;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

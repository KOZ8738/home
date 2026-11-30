/* GSX Pro's passenger count in the final weights (Dec 2026): plain Node 22, no npm packages (node:sqlite stands in for
   the Durable Object's SQLite):
     node workers/polaris-efb-api/test/gsx-weights.test.mjs
   1. The shared rule (loadsheet.js finalFigures with w.paxAct) on the contract's vectors A, B and C, and in the
      loadsheet message; without paxAct the figures are exactly as before (checked against a copy of the old code).
   2. The final loadsheet sent again as edition 2 when GSX's count comes after it went out: once per count, never
      after STD + 1 h or off blocks, and the count kept when another device posts the weights without it.
   3. The dispatch release on the final weights: vector C (over MZFW) withdraws it, vector A keeps it with no new
      number (and the weather is not read again for a count); without paxAct the key and the plan are as before. */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { finalFigures, cleanWeights, loadsheetMsg, lsRevision } from '../src/loadsheet.js';
import { AOC_KINDS } from '../src/aoctpl.js';
import { cleanPlan, planKey, dispPlan, dispKey, baseKey, checkPlan, DEF_POLICY } from '../src/dispatch.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', n, name); };

const H = 3600, T0 = Date.UTC(2026, 10, 29, 6, 0) / 1000;   // STD 0600Z
const ci = { bookingId: '901', flight: 'PAW102', callsign: 'PAW102', from: 'RCTP', to: 'RJAA', std: T0 * 1000, sta: (T0 + 2 * H) * 1000, registration: 'B-50001', type: 'A21N' };
/* the contract's vectors (the EFB side works out the same numbers) */
const A = { units: 'kgs', paxWt: 84, pax: 180, paxAct: 172, paxSrc: 'gsx', zfw: 62000, tow: 70000, ldw: 66000, trip: 4000, tof: 8000, mzfw: 64000, mtow: 79000, mlw: 69000, seats: 186, gen: String(T0 - 2 * H) };
const B = { units: 'lbs', paxWt: 230, pax: 150, paxAct: 155, paxSrc: 'gsx', zfw: 140000, tow: 160000, ldw: 151000, trip: 9000, tof: 20000, gen: String(T0 - 2 * H) };
const C = { ...A, paxAct: 200 };
const plain = (w) => { const o = { ...w }; delete o.paxAct; delete o.paxSrc; return o; };

/* ---- 1. the rule ---- */
await test('vectors A, B, C through finalFigures: GSX\'s count, nothing made up or trimmed, the underload may be below zero', () => {
  const a = finalFigures(ci, cleanWeights(A));
  assert.deepEqual([a.pax, a.dPax, a.dZfw, a.dCargo, a.zfw, a.tow, a.law, a.tof, a.trip, a.gsx], [172, -8, -832, 0, 61168, 69168, 65168, 8000, 4000, true]);
  assert.deepEqual([a.under, a.lim], [2832, 'ZFW']);
  const b = finalFigures(ci, cleanWeights(B));
  assert.deepEqual([b.pax, b.dPax, b.dZfw, b.dCargo, b.zfw, b.tow, b.law], [155, 5, 1150, 0, 141150, 161150, 152150]);
  assert.equal(b.under, null, 'no limits sent: no underload');
  const c = finalFigures(ci, cleanWeights(C));
  assert.deepEqual([c.pax, c.dZfw, c.zfw, c.tow, c.law, c.under, c.lim], [200, 2080, 64080, 72080, 68080, -80, 'ZFW']);
  /* passenger weights: SimBrief's when it includes the bags (90 kg / 200 lb or more), else plus a bag; 100 kg / 220 lb when not sent */
  for (const [w, per] of [[{ ...A, paxWt: 95 }, 95], [{ ...A, paxWt: null }, 100], [{ ...B, paxWt: 180 }, 225], [{ ...B, paxWt: null }, 220]])
    assert.equal(finalFigures(ci, cleanWeights(w)).dZfw, Math.round(w.paxAct - w.pax) * per, JSON.stringify(w.paxWt));
  /* tof and trip from the plan's weights when not sent (tow - zfw, tow - ldw) */
  const { tof, trip, ...noFuel } = A, d = finalFigures(ci, cleanWeights(noFuel)); assert.deepEqual([d.tof, d.trip, d.tow, d.law], [8000, 4000, 69168, 65168]);
});

await test('cleanWeights: paxAct 0..1000 with the plan\'s count, paxSrc only "gsx"; weights without them are as before', () => {
  assert.equal(cleanWeights(A).paxAct, 172); assert.equal(cleanWeights(A).paxSrc, 'gsx');
  assert.equal(cleanWeights({ ...A, paxAct: 0 }).paxAct, 0);
  assert.equal(cleanWeights({ ...A, paxAct: '172' }).paxAct, 172);
  for (const v of [1001, -1, 'x', null, undefined, '']) assert.equal('paxAct' in cleanWeights({ ...A, paxAct: v }), false, String(v));
  assert.equal(cleanWeights({ ...A, paxSrc: 'other' }).paxSrc, undefined);
  assert.equal('paxAct' in cleanWeights({ ...A, pax: null }), false, 'no planned count to set it against');
  assert.ok(!('paxAct' in cleanWeights(plain(A))) && !('paxSrc' in cleanWeights(plain(A))));
});

/* finalFigures as it was before GSX's count (loadsheet.js at 5aaad35), to show nothing changed without it */
function seeded0(text) {
  let h = 2166136261; for (const c of String(text)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function finalFigures0(ci, w) {
  const rnd = seeded0((ci.bookingId || '') + ':' + (ci.std || '') + ':' + (w.gen || ''));
  const lb = w.units === 'lbs', pw = w.paxWt || (lb ? 220 : 100), perPax = pw >= (lb ? 200 : 90) ? pw : pw + (lb ? 45 : 20), round = lb ? 20 : 10;
  const payload = w.payload != null ? w.payload : w.oew != null ? w.zfw - w.oew : null;
  const freight = w.freight != null ? w.freight : payload != null && w.pax != null ? Math.max(0, payload - w.pax * perPax) : 0;
  let dPax = 0;
  if (w.pax > 0) { dPax = -Math.floor(rnd() * 4) + (rnd() < 0.3 ? 1 : 0); if (w.seats && w.pax + dPax > w.seats) dPax = w.seats - w.pax; if (w.pax + dPax < 0) dPax = -w.pax; }
  let dCargo = freight > 0 ? Math.round(((rnd() * 4 - 2) / 100) * freight / round) * round : 0;
  const room = Math.min(w.mzfw != null ? w.mzfw - w.zfw : Infinity, w.mtow != null ? w.mtow - w.tow : Infinity, w.mlw != null && w.ldw != null ? w.mlw - w.ldw : Infinity);
  const dw = () => Math.round(dPax * perPax) + dCargo;
  if (dw() > room) dCargo = Math.max(-freight, dCargo - Math.ceil((dw() - Math.max(room, 0)) / round) * round);
  while (dw() > Math.max(room, 0) && dPax > -(w.pax || 0)) dPax--;
  const dW = dw(), zfw = w.zfw + dW, tof = w.tof != null ? w.tof : w.tow - w.zfw, tow = zfw + tof, trip = w.trip != null ? w.trip : w.ldw != null ? w.tow - w.ldw : 0, law = tow - trip;
  const lim = [['ZFW', w.mzfw != null ? w.mzfw - zfw : Infinity], ['TOW', w.mtow != null ? w.mtow - tow : Infinity], ['LAW', w.mlw != null ? w.mlw - law : Infinity]].sort((x, y) => x[1] - y[1])[0];
  return { pax: w.pax != null ? w.pax + dPax : null, dPax, load: payload != null ? payload + dW : null, dCargo, zfw, dZfw: dW, tow, law, tof, trip, under: isFinite(lim[1]) ? lim[1] : null, lim: isFinite(lim[1]) ? lim[0] : '' };
}

await test('without paxAct: the figures are exactly as before (no-shows, cargo, trimmed to the limits), over many weights and bookings', () => {
  let k = 0;
  for (const base of [plain(A), plain(B), { units: 'kgs', zfw: 68000, mzfw: 68100, tow: 78500, mtow: 78600, ldw: 74600, mlw: 79200, pax: 180, seats: 180, payload: 18000, tof: 10500, trip: 3900 }, { units: 'kgs', zfw: 60000, tow: 70000 }, { units: 'lbs', zfw: 1100000, tow: 1260000, pax: 3, oew: 900000, paxWt: 190 }])
    for (let i = 0; i < 40; i++) {
      const c = { ...ci, bookingId: String(900 + i), std: (T0 + i * 600) * 1000 }, w = cleanWeights({ ...base, gen: String(T0 - i) });
      const { gsx, ...now } = finalFigures(c, w); assert.equal(gsx, false); assert.deepEqual(now, finalFigures0(c, w)); k++;
    }
  assert.ok(k === 200);
});

await test('vectors A, B, C in the loadsheet message: GSX\'s count in CHANGES, the final weights, and C\'s underload below zero', () => {
  const at = (T0 - 15 * 60) * 1000;
  const a = loadsheetMsg(ci, cleanWeights(A), at).body;
  assert.match(a, /^LOADSHEET FINAL 0545Z  EDNO 1\n/);
  assert.match(a, /\nZFW +61,168 +MAX +64,000\n/); assert.match(a, /\nTOW +69,168 +MAX +79,000\n/); assert.match(a, /\nLAW +65,168 +MAX +69,000\n/);
  assert.match(a, /\nUNDLD +2,832 +\(ZFW LIMITING\)\n/); assert.match(a, /\nPAX +172 +OF 186 SEATS\n/);
  assert.match(a, /\nCHANGES FROM THE OFP: PAX -8 \(GSX BOARDED\), ZFW -832 KG\n/);
  const b = loadsheetMsg(ci, cleanWeights(B), at).body;
  assert.match(b, /\nCHANGES FROM THE OFP: PAX \+5 \(GSX BOARDED\), ZFW \+1,150 LB\n/); assert.match(b, /\nZFW +141,150\n/); assert.match(b, /\nLAW +152,150\n/);
  const c = loadsheetMsg(ci, cleanWeights(C), at);
  assert.match(c.body, /\nUNDLD +-80 +\(ZFW LIMITING\)\n/); assert.match(c.body, /\nZFW +64,080 +MAX +64,000\n/); assert.equal(c.figures.under, -80);
  /* the same count with no source given: BOARDED; the count the plan had: no change */
  assert.match(loadsheetMsg(ci, cleanWeights({ ...A, paxSrc: '' }), at).body, /PAX -8 \(BOARDED\)/);
  assert.match(loadsheetMsg(ci, cleanWeights({ ...A, paxAct: 180 }), at).body, /\nNO CHANGES FROM THE OFP\n/);
  /* without paxAct the message is the one the old figures give */
  const p = loadsheetMsg(ci, cleanWeights(plain(A)), at).body; assert.doesNotMatch(p, /GSX|BOARDED/);
});

await test('the edition: EDNO 1, then 2 for the loadsheet sent again; wording saved before {EDNO} reads as it did for 1 and says 2 for 2', () => {
  const at = (T0 - 15 * 60) * 1000, w = cleanWeights(A), K = AOC_KINDS.find((x) => x.k === 'ls');
  assert.match(K.def.body, /^LOADSHEET FINAL \{TIME\}  EDNO \{EDNO\}\n/); assert.equal(K.sample.EDNO, '1'); assert.ok(K.tokens.some((t) => t[0] === 'EDNO'));
  assert.match(loadsheetMsg(ci, w, at, null, 2).body, /^LOADSHEET FINAL 0545Z  EDNO 2\n/);
  /* saved wording with the edition written in: the old default in the old format, and the simple default saved
     before {EDNO} (aoctpl.test.mjs checks the first edition reads as it did) */
  const OLD = ['LOADSHEET FINAL {TIME}  EDNO 1', '{FLIGHT}/{DATE}  {FROM}-{TO}', 'ZFW   {ZFW:9}[[   MAX {MZFW:9}]]', '{CHANGES}'].join('\n');
  for (const T of [{ ls: { title: 'LOADSHEET FINAL', body: OLD, old: ['title', 'body'] } }, { ls: { title: 'LOADSHEET FINAL', body: K.def.body.replace('{EDNO}', '1') } }]) {
    const one = loadsheetMsg(ci, w, at, T, 1), two = loadsheetMsg(ci, w, at, T, 2);
    assert.deepEqual(one, loadsheetMsg(ci, w, at, T), 'edition 1 is the message as it was');
    assert.match(one.body, /^LOADSHEET FINAL 0545Z  EDNO 1\n/);
    assert.equal(two.body, one.body.replace('EDNO 1', 'EDNO 2')); assert.equal(two.title, one.title);
  }
  /* wording with no edition in it at all: left as it is */
  const T = { ls: { title: 'LOADSHEET', body: 'LOADSHEET {FLIGHT}  ZFW {ZFW}' } };
  assert.equal(loadsheetMsg(ci, w, at, T, 2).body, loadsheetMsg(ci, w, at, T, 1).body);
});

/* ---- the crew Durable Object ---- */
function mkSql() {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...b) { const st = db.prepare(q); if (/^\s*(SELECT|PRAGMA)/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows }; } st.run(...b); return { toArray: () => [] }; } };
}
function mkKv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); if (v == null) return null; return t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, typeof v === 'string' ? v : String(v)); }, async delete(k) { m.delete(k); } }; }
const taf = (id, base = {}) => ({ icaoId: id, issueTime: '2026-11-29T00:00:00.000Z', validTimeFrom: T0 - 6 * H, validTimeTo: T0 + 24 * H, rawTAF: 'TAF ' + id,
  fcsts: [{ timeFrom: T0 - 6 * H, timeTo: T0 + 24 * H, fcstChange: null, probability: null, visib: '6+', wxString: null, vertVis: null, clouds: [{ cover: 'FEW', base: 3000 }], ...base }] });
const wxGood = () => ({ RCTP: taf('RCTP'), RJAA: taf('RJAA'), RJTT: taf('RJTT') });
let WX = wxGood(), tafAsked = 0;
const realFetch = globalThis.fetch, realNow = Date.now; let NOW = (T0 - 2 * H) * 1000;
globalThis.fetch = async (u) => {
  if (/aviationweather\.gov\/api\/data\/taf/.test(String(u))) { tafAsked++; return new Response(JSON.stringify(Object.values(WX))); }
  throw new Error('no network in tests: ' + u);
};
Date.now = () => NOW;
const { Crew } = await import('../src/crew.js');
const booking = { id: 901, flight: 'PAW102', callsign: 'PAW102', from: 'RCTP', to: 'RJAA', departureTime: new Date(T0 * 1000).toISOString(), arrivalTime: new Date((T0 + 2 * H) * 1000).toISOString(), type: 'A21N', registration: 'B-50001' };
const world = () => {
  const env = { STORE: mkKv() }, C = new Crew({ storage: { sql: mkSql(), getAlarm: async () => null, setAlarm: async () => {} } }, env);
  return { env, C, aocs: () => JSON.parse(env.STORE.m.get('aoc:v1:index') || '[]'), outbox: () => C.rows('SELECT payload FROM outbox').map((r) => JSON.parse(r.payload)),
    job: (u) => C.one('SELECT * FROM jobs WHERE id = ?', 'ls:' + u), run: (u) => C.runJob({ kind: 'ls', u, id: 'ls:' + u }, { bid: '901' }), get: async (u) => (await C.call({ op: 'ciGet', u })).checkin };
};
const ls = (W) => W.aocs().filter((m) => m.auto === 'ls');
const sub = (W, u) => W.C.call({ op: 'sub', u, sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/dev-' + u, keys: { p256dh: 'k', auth: 'a' } }, cats: ['mail', 'brief'] });

await test('the final loadsheet sent, then GSX\'s count: edition 2 once, with the count; the same count again sends nothing', async () => {
  NOW = (T0 - 20 * 60) * 1000;
  const W = world(), u = 'PAW0101';
  await W.C.call({ op: 'checkin', u, booking });
  await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(plain(A)) });
  NOW = (T0 - 15 * 60) * 1000; await W.run(u);
  assert.equal(ls(W).length, 1); assert.match(ls(W)[0].body, /EDNO 1\n/); assert.doesNotMatch(ls(W)[0].body, /GSX/);
  let g = await W.get(u); assert.equal(g.lsEd, 1); assert.ok(g.lsFig && g.lsFig.zfw);
  /* boarding done: the count comes in */
  NOW += 5 * 60_000;
  const r = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A) });
  assert.equal(r.rev, 2); assert.ok(W.job(u), 'the revision booked'); assert.ok(W.job(u).at <= NOW + 60_000);
  await W.run(u);
  assert.equal(ls(W).length, 2); const m = ls(W)[0];
  assert.equal(m.title, 'LOADSHEET FINAL'); assert.match(m.body, /^LOADSHEET FINAL 0550Z  EDNO 2\n/); assert.match(m.body, /PAX -8 \(GSX BOARDED\), ZFW -832 KG/); assert.match(m.body, /\nZFW +61,168 /);
  assert.equal(m.to.cs, 'PAW102');
  g = await W.get(u); assert.equal(g.lsEd, 2); assert.deepEqual(g.lsFig, { pax: 172, zfw: 61168, tow: 69168, law: 65168 });
  /* the same count again (the EFB posts again), and the job running twice: nothing more */
  const r2 = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A) }); assert.equal(r2.rev, undefined);
  await W.run(u); await W.run(u); assert.equal(ls(W).length, 2);
  /* the pilot's iPad (no GSX) posts the same weights without the count: the count stays, nothing is sent */
  const r3 = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(plain(A)) }); assert.equal(r3.rev, undefined);
  g = await W.get(u); assert.equal(g.w.paxAct, 172); assert.equal(g.w.paxSrc, 'gsx');
  /* a new plan (another SimBrief generation) does not keep it */
  await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights({ ...plain(A), gen: String(T0 - H) }) });
  assert.equal((await W.get(u)).w.paxAct, undefined);
  await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A) });
  /* GSX counts again differently (two more boarded late): edition 3, once */
  const r4 = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights({ ...A, paxAct: 174 }) }); assert.equal(r4.rev, 3);
  await W.run(u); await W.run(u); assert.equal(ls(W).length, 3); assert.match(ls(W)[0].body, /EDNO 3\n/); assert.match(ls(W)[0].body, /PAX -6 \(GSX BOARDED\)/);
});

await test('no revision once the flight has gone: after STD + 1 h, off blocks by GSX, or a count that changes nothing; the loadsheet off on /admin sends none', async () => {
  const start = async (u, w1) => {
    NOW = (T0 - 20 * 60) * 1000; const W = world();
    await W.C.call({ op: 'checkin', u, booking }); await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(w1) });
    NOW = (T0 - 15 * 60) * 1000; await W.run(u); assert.equal(ls(W).length, 1); W.C.sql.exec("DELETE FROM jobs WHERE kind = 'ls'"); return W;
  };
  /* after STD + 1 h */
  let W = await start('PAW0102', plain(A)); NOW = (T0 + 61 * 60) * 1000;
  let r = await W.C.call({ op: 'ciOfp', u: 'PAW0102', bookingId: '901', w: cleanWeights(A), recheck: true }); assert.equal(r.rev, undefined);
  assert.equal(lsRevision((await W.get('PAW0102')), NOW), 0); await W.run('PAW0102'); assert.equal(ls(W).length, 1);
  /* pushback started (GSX, since the check-in): the count comes, the revision is not sent */
  W = await start('PAW0103', plain(A)); NOW += 60_000;
  await W.C.call({ op: 'gsxSet', u: 'PAW0103', v: { board: 6, dep: 5 }, fid: 'f1', log: [{ k: 'board', s: 6, t: NOW - 30_000 }, { k: 'dep', s: 5, t: NOW }] });
  r = await W.C.call({ op: 'ciOfp', u: 'PAW0103', bookingId: '901', w: cleanWeights(A) }); assert.equal(r.rev, 2, 'due by the count');
  await W.run('PAW0103'); assert.equal(ls(W).length, 1, 'but off blocks: not sent');
  /* the OUT time stamped by the simulator PC */
  W = await start('PAW0104', plain(A)); NOW += 60_000;
  await W.C.call({ op: 'gsxSet', u: 'PAW0104', v: { board: 6 }, fid: 'f1', oo: { OUT: '05:47' } });
  await W.C.call({ op: 'ciOfp', u: 'PAW0104', bookingId: '901', w: cleanWeights(A) }); await W.run('PAW0104'); assert.equal(ls(W).length, 1);
  /* the first edition already had GSX's count: the same count again sends nothing */
  W = await start('PAW0105', A); assert.match(ls(W)[0].body, /EDNO 1\n[\s\S]*PAX -8 \(GSX BOARDED\)/);
  r = await W.C.call({ op: 'ciOfp', u: 'PAW0105', bookingId: '901', w: cleanWeights(A) }); assert.equal(r.rev, undefined);
  /* the automatic loadsheet turned off: no revision either */
  W = await start('PAW0106', plain(A)); await W.env.STORE.put('stands:v1:plan', JSON.stringify({ ls: false }));
  await W.C.call({ op: 'ciOfp', u: 'PAW0106', bookingId: '901', w: cleanWeights(A) }); await W.run('PAW0106'); assert.equal(ls(W).length, 1);
  /* no paxAct at all: a post after the loadsheet went out books nothing */
  W = await start('PAW0107', plain(A));
  r = await W.C.call({ op: 'ciOfp', u: 'PAW0107', bookingId: '901', w: cleanWeights(plain(A)) }); assert.equal(r.rev, undefined); assert.equal(W.job('PAW0107'), null);
});

/* ---- 3. the dispatch release ---- */
const planA = (o = {}) => cleanPlan({ gen: T0 - 2 * H, flight: 'PAW102', reg: 'B-50001', type: 'A21N', units: 'kgs',
  taxi: 400, trip: 4000, cont: 200, altn: 1500, fin: 1200, extra: 0, block: 8400, tof: 8000, minTo: 7800,
  out: T0, ete: 1.5 * H, txo: 900, finT: 30 * 60, contT: 5 * 60,
  zfw: 62000, mzfw: 64000, tow: 70000, mtow: 79000, ldw: 66000, mlw: 69000, alts: ['RJTT'], toAlt: '', fl: 37000, ...o });
const P = { ...DEF_POLICY, on: true };

await test('dispPlan and dispKey: the final weights with GSX\'s count, the plan and its key as before without it', () => {
  const p = planA(), withA = { ...ci, w: cleanWeights(A) }, withC = { ...ci, w: cleanWeights(C) }, none = { ...ci, w: cleanWeights(plain(A)) };
  assert.equal(dispPlan(none, p), p); assert.equal(dispPlan(ci, p), p); assert.equal(dispKey(none, p), planKey(p)); assert.equal(baseKey(planKey(p)), planKey(p));
  const pa = dispPlan(withA, p); assert.deepEqual([pa.zfw, pa.tow, pa.ldw, pa.block, pa.mzfw], [61168, 69168, 65168, 8400, 64000]);
  const pc = dispPlan(withC, p); assert.deepEqual([pc.zfw, pc.tow, pc.ldw], [64080, 72080, 68080]);
  assert.equal(dispKey(withA, p), planKey(p) + '~g172'); assert.equal(baseKey(dispKey(withC, p)), planKey(p)); assert.notEqual(dispKey(withA, p), dispKey(withC, p));
  /* weights in other units than the plan's: not mixed */
  assert.equal(dispPlan({ ...ci, w: cleanWeights({ ...A, units: 'lbs' }) }, p), p);
  const now = (T0 - H) * 1000;
  assert.equal(checkPlan(ci, p, wxGood(), P, now).res, 'ok');
  assert.equal(checkPlan(withA, pa, wxGood(), P, now).res, 'ok');
  const c = checkPlan(withC, pc, wxGood(), P, now); assert.equal(c.res, 'fail'); assert.deepEqual(c.items.filter((x) => x.sev === 'hard').map((x) => x.k), ['zfw']);
  assert.equal(c.items[0].t, 'Zero fuel weight 64,080 kg is over the limit of 64,000 kg with the 200 passengers GSX boarded');
});

await test('released, then GSX\'s count: vector A keeps the release (no new number, the weather not read again); vector C withdraws it', async () => {
  NOW = (T0 - H) * 1000; WX = wxGood();
  const W = world(), u = 'PAW0201'; await W.env.STORE.put('disp:v1:policy', JSON.stringify(P)); await sub(W, u);
  await W.C.call({ op: 'checkin', u, booking });
  const r1 = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(plain(A)), p: planA() });
  assert.equal(r1.disp.res, 'ok'); assert.equal(r1.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(r1.disp.key, planKey(planA()));
  const rels = () => W.aocs().filter((m) => m.auto === 'rel').length; assert.equal(rels(), 1);
  /* vector A, the alternate's weather worse since: within the limits, the release stands as it was */
  NOW += 5 * 60_000; WX = { ...wxGood(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) }; const asked = tafAsked;
  const ra = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A), p: planA() });
  assert.equal(ra.disp.res, 'ok'); assert.equal(ra.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(ra.disp.key, planKey(planA()) + '~g172');
  assert.equal(rels(), 1, 'no new release'); assert.equal(tafAsked, asked, 'the weather not read for a count');
  assert.equal(W.outbox().filter((x) => /withdrawn|Not released/.test(x.title)).length, 0);
  assert.equal((await W.get(u)).disp.key, planKey(planA()) + '~g172');
  /* the same count again: nothing at all */
  const rb = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A), p: planA() }); assert.equal(rb.disp.rel.no, 'PAW102/29NOV/R1'); assert.equal(rels(), 1);
  /* vector C: over MZFW with the passengers GSX boarded, the release withdrawn (a push, in the log) */
  NOW += 5 * 60_000; WX = wxGood();
  const rc = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(C), p: planA() });
  assert.equal(rc.disp.res, 'fail'); assert.equal(rc.disp.rel, null); assert.deepEqual(rc.disp.items.filter((x) => x.sev === 'hard').map((x) => x.k), ['zfw']);
  const push = W.outbox().find((x) => /^Dispatch release withdrawn · PAW102/.test(x.title)); assert.ok(push, 'the withdrawn push');
  assert.match(push.body, /Zero fuel weight 64,080 kg is over the limit of 64,000 kg with the 200 passengers GSX boarded\. Offload to within the limit, or plan again in SimBrief\./);
  assert.equal(JSON.parse(W.env.STORE.m.get('disp:v1:log'))[0].res, 'fail');
  const g = await W.get(u); assert.equal(g.disp.res, 'fail'); assert.equal(g.disp.rel, null);
  const L = (await W.C.call({ op: 'ciList' })).list.find((x) => x.u === u); assert.equal(L.disp.rel, '');
  /* the captain cannot accept it, and Check again finds the same */
  await assert.rejects(W.C.call({ op: 'dispCapt', u, bookingId: '901', reason: 'it will be fine' }), /cannot be released as it is/);
  const rr = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(C), p: planA(), recheck: true }); assert.equal(rr.disp.res, 'fail');
  /* passengers offloaded (GSX counts 172 again): checked again and released again, the next number */
  const ro = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A), p: planA() });
  assert.equal(ro.disp.res, 'ok'); assert.equal(ro.disp.rel.no, 'PAW102/29NOV/R2'); assert.equal(rels(), 2);
});

await test('not released yet, then GSX\'s count: checked on the final weights; over a limit is "Not released" once; without paxAct nothing changes', async () => {
  NOW = (T0 - H) * 1000; WX = { ...wxGood(), RJTT: taf('RJTT', { visib: 1, clouds: [{ cover: 'BKN', base: 400 }] }) };
  const W = world(), u = 'PAW0202'; await W.env.STORE.put('disp:v1:policy', JSON.stringify(P)); await sub(W, u);
  await W.C.call({ op: 'checkin', u, booking });
  const h = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(plain(A)), p: planA() }); assert.equal(h.disp.res, 'hold');
  const pushes = () => W.outbox().filter((x) => /Not released|withdrawn/.test(x.title)).length; assert.equal(pushes(), 1);
  /* vector A: still on hold (the weather), no second push for the same result */
  const a = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(A), p: planA() }); assert.equal(a.disp.res, 'hold'); assert.equal(a.disp.key, planKey(planA()) + '~g172'); assert.equal(pushes(), 1);
  /* vector C: cannot go */
  const c = await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(C), p: planA() }); assert.equal(c.disp.res, 'fail'); assert.equal(pushes(), 2);
  /* the captain's acceptance is checked on the final weights too */
  await assert.rejects(W.C.call({ op: 'dispCapt', u, bookingId: '901', reason: 'RJTT improving' }), /cannot be released as it is/);
  /* the same flight without a count anywhere: the plan's own figures, as before */
  const W2 = world(); await W2.env.STORE.put('disp:v1:policy', JSON.stringify(P)); WX = wxGood();
  await W2.C.call({ op: 'checkin', u, booking });
  const z = await W2.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights({ ...plain(A), mzfw: 61000 }), p: planA() });
  assert.equal(z.disp.res, 'ok', 'the check reads the plan summary\'s limits, not the weights\'s'); assert.equal(z.disp.key, planKey(planA()));
});

/* ---- review of 272fc3c ---- */
await test('review 1: a count back to an earlier one (offloaded after an overweight count) or a new plan with the same count sends a new edition; the same count again does not; at most 5 editions', async () => {
  NOW = (T0 - 20 * 60) * 1000;
  const W = world(), u = 'PAW0301', post = (w) => W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(w) });
  await W.C.call({ op: 'checkin', u, booking }); await post(plain(A));
  NOW = (T0 - 15 * 60) * 1000; await W.run(u);
  const step = async (w, ed) => { NOW += 60_000; const r = await post(w); assert.equal(r.rev, ed, JSON.stringify([w.paxAct, w.zfw])); await W.run(u); assert.equal(ls(W).length, ed || ls(W).length); return ls(W)[0].body; };
  assert.match(await step(A, 2), /EDNO 2\n[\s\S]*\nZFW +61,168 /);
  assert.match(await step(C, 3), /EDNO 3\n[\s\S]*\nZFW +64,080 [\s\S]*UNDLD +-80/);
  /* 28 passengers offloaded: GSX counts 172 again, the crew's latest edition must not still say 200 */
  assert.match(await step(A, 4), /EDNO 4\n[\s\S]*\nZFW +61,168 [\s\S]*PAX -8 \(GSX BOARDED\)/);
  await step(A, undefined); assert.equal(ls(W).length, 4, 'the same count again: nothing');
  /* a new plan for the same booking (heavier), the same count: edition 5, the last there may be */
  assert.match(await step({ ...A, gen: String(T0 - H), zfw: 62500, tow: 70500, ldw: 66500 }, 5), /EDNO 5\n[\s\S]*\nZFW +61,668 /);
  await step({ ...A, gen: String(T0 - H), zfw: 62500, tow: 70500, ldw: 66500, paxAct: 170 }, undefined); assert.equal(ls(W).length, 5, 'at most 5 editions');
});

await test('review 2a: dispatch\'s final weights are the loadsheet\'s own (finalFigures), also when SimBrief\'s TOW is not ZFW + takeoff fuel, or there is no landing weight', () => {
  const now = (T0 - H) * 1000, at = (T0 - 15 * 60) * 1000;
  for (const o of [{}, { tow: 70003 }, { ldw: null }, { ldw: null, trip: null }, { tof: null }]) {
    const w = cleanWeights({ ...A, ...o }), p = planA({ tow: w.tow, ldw: w.ldw }), c = { ...ci, w }, F = finalFigures(c, w), dp = dispPlan(c, p);
    assert.equal(dp.zfw, F.zfw, JSON.stringify(o)); assert.equal(dp.tow, F.tow, JSON.stringify(o));
    assert.equal(dp.ldw, w.trip == null && w.ldw == null ? null : F.law, JSON.stringify(o));
    const m = loadsheetMsg(c, w, at).body; assert.ok(m.includes(F.tow.toLocaleString('en-US')), 'the loadsheet\'s TOW: ' + JSON.stringify(o));
  }
  /* SimBrief's TOW 3 kg over ZFW + takeoff fuel: both say 69,168 */
  const w = cleanWeights({ ...A, tow: 70003 }), dp = dispPlan({ ...ci, w }, planA({ tow: 70003 })); assert.equal(dp.tow, 69168);
  /* at a limit, the two agree: MTOW 69,168 is within, 69,167 over, for the loadsheet's underload and the check alike */
  for (const [mtow, res, under] of [[69168, 'ok', 0], [69167, 'fail', -1]]) {
    const w2 = cleanWeights({ ...A, tow: 70003, mtow }), c = { ...ci, w: w2 };
    assert.equal(checkPlan(c, dispPlan(c, planA({ tow: 70003, mtow })), wxGood(), P, now).res, res); assert.equal(finalFigures(c, w2).under, under);
  }
});

await test('review 2b: weights of another plan (an earlier one still on the check-in) are never applied to the plan posted', async () => {
  const p = planA(), w = cleanWeights(A);
  for (const o of [{ gen: T0 - H }, { zfw: 62500 }, { tow: 70500 }]) { const q = planA(o); assert.equal(dispPlan({ ...ci, w }, q), q, JSON.stringify(o)); assert.equal(dispKey({ ...ci, w }, q), planKey(q)); }
  assert.notEqual(dispPlan({ ...ci, w }, p), p);
  /* in the crew object: an overweight count for one plan, then a new plan posted without weights: checked on its own */
  NOW = (T0 - H) * 1000; WX = wxGood();
  const W = world(), u = 'PAW0302'; await W.env.STORE.put('disp:v1:policy', JSON.stringify(P)); await sub(W, u);
  await W.C.call({ op: 'checkin', u, booking });
  assert.equal((await W.C.call({ op: 'ciOfp', u, bookingId: '901', w: cleanWeights(C), p })).disp.res, 'fail');
  const p2 = planA({ gen: T0 - H / 2, zfw: 62100, tow: 70100, ldw: 66100 });
  const r = await W.C.call({ op: 'ciOfp', u, bookingId: '901', p: p2 });
  assert.equal(r.disp.res, 'ok'); assert.equal(r.disp.key, planKey(p2)); assert.equal(r.disp.rel.no, 'PAW102/29NOV/R1');
});

await test('review 3: cleanWeights takes takeoff fuel and trip sent as null (no such figure in the plan) as missing, not 0', () => {
  const w = cleanWeights({ ...plain(A), tof: null, trip: null });
  assert.equal(w.tof, 8000, 'TOW - ZFW'); assert.equal(w.trip, null);
  const F = finalFigures(ci, cleanWeights({ ...A, tof: null, trip: null })); assert.deepEqual([F.tow, F.trip, F.law], [69168, 4000, 65168]);
  assert.equal(cleanWeights({ ...A, tof: '', trip: '' }).tof, 8000);
  assert.equal(cleanWeights({ ...A, tof: 0, trip: 0 }).tof, 0, 'a 0 sent is 0');
  /* paxWt as the EFB rounds it: 30..400, else the default */
  assert.equal(cleanWeights({ ...A, paxWt: 84.4 }).paxWt, 84); assert.equal(cleanWeights({ ...A, paxWt: 29 }).paxWt, null); assert.equal(cleanWeights({ ...A, paxWt: null }).paxWt, null);
});

Date.now = realNow; globalThis.fetch = realFetch;
console.log(n + ' passed');

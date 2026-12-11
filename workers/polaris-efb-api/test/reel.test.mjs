/* Black Box Theater, phase 2 (Dec 2026): the FOQA rules (src/foqa.js), the reels (src/reel.js: the FlightReel Durable
   Object on node:sqlite, R2 stood in for), Navdata's uploads and the admin's routes through mail.js's roles, the
   broadcast desk's instant-replay badge (src/desk.js) and the Replays page (src/admin.js). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/reel.test.mjs
   A flight is made from keyframes (5 Hz between them): taxi, takeoff, climb, level, descent, a 3° approach onto a
   runway heading 090° true at 35°N 139°E, touchdown, rollout; each test bends it where its rule looks. */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.removeAllListeners('warning');   /* node:sqlite says it is experimental: not a test failure */
const realWarn = console.warn; console.warn = () => {};
let NOW = Date.UTC(2026, 11, 12, 6, 0, 0);
const realNow = Date.now; Date.now = () => NOW;

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- the runtime, stood in for (WebSockets for the desk, as cabin.test.mjs) ---- */
class MockWS {
  constructor() { this.readyState = 1; this.sent = []; this.closed = null; this.att = null; this.tags = []; this.peer = null; }
  accept() {}
  send(d) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(d); }
  close(code, reason) { if (this.readyState >= 2) return; this.readyState = 3; this.closed = { code, reason }; }
  serializeAttachment(a) { this.att = structuredClone(a); }
  deserializeAttachment() { return this.att; }
  texts() { return this.sent.filter((m) => typeof m === 'string' && m !== 'pong').map((m) => JSON.parse(m)); }
  clear() { this.sent = []; }
}
globalThis.WebSocketPair = class { constructor() { const c = new MockWS(), s = new MockWS(); c.peer = s; s.peer = c; this[0] = c; this[1] = s; } };
const RealResponse = globalThis.Response;
globalThis.Response = class extends RealResponse {
  constructor(body, init) { if (init && init.status === 101) { super(null, { status: 200 }); this._ws = init.webSocket; this._st = 101; } else super(body, init); }
  get status() { return this._st || super.status; }
  get webSocket() { return this._ws || null; }
};

const { DatabaseSync } = await import('node:sqlite');
function mkSql() {
  const db = new DatabaseSync(':memory:');
  return { db, exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
}
const FQ = await import('../src/foqa.js');
const { analyzeFoqa, cleanSamples, clipWindows, findTouchdown, findLiftoff, alongM, FOQA, CLIP_GAP, CLIP_MAX, CAM_BEFORE_MAX, CAM_AFTER_MAX, FIELDS } = FQ;
const RM = await import('../src/reel.js');
const { FlightReel, reelNav, reelsAdmin, byteRange, isMp4, telKey, clipKey, REEL_LIMITS } = RM;
const { LiveDesk, deskPublic, replayIn } = await import('../src/desk.js');
const { mailAdmin } = await import('../src/mail.js');
const { ADMIN_HTML } = await import('../src/admin.js');

/* ================= a flight, from keyframes ================= */
const LAT = 35, LON0 = 139, M_LON = 111320 * Math.cos(LAT * Math.PI / 180);
const lonAt = (along) => LON0 + along / M_LON;
const STEP = ['onG', 'gear', 'ap'];
/* base keyframes inherit what they leave out from the one before; extra ones take the flight as it is at their time and
   change only what they give */
function fly({ tdVs = -150, tdG = 1.22, tdPitch = 4.2, loPitch = 7.2, tdDist = 420, extra = [] } = {}) {
  const TD = 590800, base = [
    { t: 0, onG: 1, gs: 0, ias: 0, alt: 20, ra: 0, vs: 0, hdg: 90, pitch: 0, bank: 0, g: 1, flaps: 0.4, gear: 1, sp: 0, ap: 0, lat: 35.5, lon: 138.5 },
    { t: 40000, gs: 140, ias: 142, pitch: 0.5 },
    { t: 43000, gs: 150, ias: 152, pitch: loPitch - 0.4 },
    { t: 43200, onG: 0, ra: 3, alt: 23, vs: 600, pitch: loPitch },
    { t: 48000, ra: 300, alt: 320, vs: 2200, ias: 165, pitch: 12, gear: 0, lat: 35.5, lon: 138.52 },
    { t: 60000, ra: 1500, alt: 1520, vs: 2500, ias: 190, pitch: 11, flaps: 0, ap: 1 },
    { t: 200000, ra: 8000, alt: 8000, vs: 0, ias: 250, pitch: 2.5, lat: 35.2, lon: 138.7 },
    { t: 300000, ra: 8000, alt: 8000, lat: 35.05, lon: 138.8 },
    { t: 360000, ra: 3400, alt: 3420, vs: -1500, ias: 190, pitch: 0, gear: 1, flaps: 0.6, lat: LAT, lon: lonAt(tdDist - 72 * 230.8) },
    { t: 380000, ra: 2600, alt: 2620, vs: -740, ias: 140, pitch: 2.5, flaps: 1, ap: 0, lat: LAT, lon: lonAt(tdDist - 72 * 210.8) },
    { t: TD - 5000, ra: 62, alt: 82, vs: -740, lat: LAT, lon: lonAt(tdDist - 72 * 5) },
    { t: TD - 200, ra: 1, alt: 21, vs: tdVs, pitch: tdPitch, g: 1, lat: LAT, lon: lonAt(tdDist - 14) },
    { t: TD, onG: 1, ra: 0, alt: 20, vs: -40, g: tdG, pitch: tdPitch - 0.4, lat: LAT, lon: lonAt(tdDist) },
    { t: TD + 1000, vs: 0, g: 1, pitch: 0, sp: 1, lat: LAT, lon: lonAt(tdDist + 70) },
    { t: TD + 30000, gs: 22, ias: 22, sp: 0, lat: LAT, lon: lonAt(tdDist + 1300) },
    { t: TD + 60000, gs: 15, ias: 15, lat: LAT, lon: lonAt(tdDist + 1500) },
  ];
  const K = []; let prev = {};
  for (const k of base) { prev = { ...prev, ...k }; K.push(prev); }
  const at = (L, t) => { let i = 0; while (i + 1 < L.length && L[i + 1].t <= t) i++; const a = L[i], b = L[i + 1] || a, f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0, o = { t };
    for (const k of Object.keys(a)) { if (k === 't') continue; o[k] = STEP.includes(k) || a[k] == null || b[k] == null ? a[k] : a[k] + (b[k] - a[k]) * f; } return o; };
  const X = extra.map((x) => ({ ...at(K, x.t), ...x }));
  const L = [...K, ...X].sort((a, b) => a.t - b.t);
  const S = []; for (let t = 0; t <= TD + 60000; t += 200) S.push(at(L, t));
  /* about when the approach passes ra (on the 200 ms grid) */
  return { S: cleanSamples(S), TD, tAt: (ra) => Math.round((TD - 200 - (ra - 1) / 740 * 60000) / 200) * 200 };
}
const RWY = { rwyLat: LAT, rwyLon: LON0, rwyHdg: 90 };
const codes = (A) => A.events.map((e) => e.code);
const ev = (A, c) => A.events.find((e) => e.code === c);

/* ================= the FOQA rules ================= */
await test('FOQA: a clean landing: TOUCHDOWN ok only, score 100, the touchdown measured (rate, G, pitch, distance), one clip around it', () => {
  const { S, TD } = fly();
  assert.equal(findTouchdown(S), S.findIndex((s) => s.t === TD)); assert.equal(S[findLiftoff(S)].t, 43200);
  const A = analyzeFoqa(S, { vapp: 140, ...RWY });
  assert.deepEqual(codes(A), ['TOUCHDOWN']); assert.equal(A.worst, 'ok'); assert.equal(A.score, 100);
  const T = ev(A, 'TOUCHDOWN'); assert.equal(T.t, TD); assert.equal(T.sev, 'ok'); assert.equal(T.id, 'e1'); assert.equal(T.val, -150); assert.match(T.detail, /−?-?150 fpm · 1\.22 G · pitch 4\.2°/);
  assert.equal(A.summary.tdVs, -150); assert.equal(A.summary.tdG, 1.22); assert.equal(A.summary.tdPitch, 4.2); assert.equal(A.summary.tdT, TD);
  assert.ok(Math.abs(A.summary.tdDistM - 420) < 15, A.summary.tdDistM); assert.equal(A.summary.durationMs, TD + 60000); assert.ok(A.summary.maxBank < 1);
  assert.deepEqual(A.wantClips, [{ evId: 'e1', code: 'TOUCHDOWN', t: TD, beforeMs: 20000, afterMs: 8000, evs: ['e1'] }]);
  /* the same samples, the same answer */
  assert.deepEqual(analyzeFoqa(S, { vapp: 140, ...RWY }), A);
});

await test('FOQA: the touchdown: amber from -400 fpm or 1.55 G; red (with HARD_LANDING) from -500 fpm or 1.75 G; the simulator\'s own rate first', () => {
  const sev = (o, ctx) => { const A = analyzeFoqa(fly(o).S, ctx); return [ev(A, 'TOUCHDOWN').sev, !!ev(A, 'HARD_LANDING'), A.worst]; };
  assert.deepEqual(sev({ tdVs: -399 }), ['ok', false, 'ok']);
  assert.deepEqual(sev({ tdVs: -400 }), ['amber', false, 'amber']);
  assert.deepEqual(sev({ tdVs: -499 }), ['amber', false, 'amber']);
  assert.deepEqual(sev({ tdVs: -500 }), ['red', true, 'red']);
  assert.deepEqual(sev({ tdG: 1.55 }), ['amber', false, 'amber']);
  assert.deepEqual(sev({ tdG: 1.74 }), ['amber', false, 'amber']);
  assert.deepEqual(sev({ tdG: 1.75 }), ['red', true, 'red']);
  assert.deepEqual(sev({ tdVs: -120 }, { tdVs: -612 }), ['red', true, 'red'], 'ctx.tdVs (the simulator\'s measured rate) is taken');
  const A = analyzeFoqa(fly({ tdVs: -560, tdG: 1.81 }).S, RWY), H = ev(A, 'HARD_LANDING');
  assert.equal(H.sev, 'red'); assert.equal(H.t, ev(A, 'TOUCHDOWN').t); assert.equal(H.val, -560); assert.match(H.detail, /1\.81 G/);
  assert.deepEqual(codes(A), ['TOUCHDOWN', 'HARD_LANDING']); assert.equal(A.score, 75, 'a red touchdown counts once, as HARD_LANDING');
  assert.equal(A.wantClips.length, 1, 'one clip for the two (the same moment)'); assert.deepEqual(A.wantClips[0].evs, ['e1', 'e2']);
  assert.equal(analyzeFoqa(fly({ tdVs: -420 }).S).score, 92);
});

await test('FOQA: UNSTABLE_1000 (amber) and UNSTABLE_500 (red) at the last crossing down: IAS against Vapp, sink, bank, gear up', () => {
  const f0 = fly(), t1000 = f0.tAt(1000), t500 = f0.tAt(500);
  const bump = (t, o) => [{ t: t - 4000 }, { t: t - 1500, ...o }, { t: t + 1500, ...o }, { t: t + 4000 }];
  /* fast at 1000 ft, gear up at 500 ft */
  let F = fly({ extra: [...bump(t1000, { ias: 162 }), ...bump(t500, { gear: 0 }), { t: t500 + 4200, gear: 1 }] });
  let A = analyzeFoqa(F.S, { vapp: 140 });
  const u1 = ev(A, 'UNSTABLE_1000'), u5 = ev(A, 'UNSTABLE_500');
  assert.equal(u1.sev, 'amber'); assert.match(u1.detail, /IAS 162 kt \(Vapp\+22\)/); assert.equal(u1.val, 162); assert.ok(Math.abs(u1.t - t1000) <= 600, u1.t - t1000);
  assert.equal(u5.sev, 'red'); assert.equal(u5.detail, 'gear up'); assert.ok(Math.abs(u5.t - t500) <= 600, u5.t - t500);
  assert.equal(A.worst, 'red'); assert.deepEqual(codes(A), ['UNSTABLE_1000', 'UNSTABLE_500', 'TOUCHDOWN']);
  /* without Vapp the speed is not judged; slow (below Vapp-5) is */
  assert.equal(ev(analyzeFoqa(F.S, {}), 'UNSTABLE_1000'), undefined);
  F = fly({ extra: bump(t1000, { ias: 133 }) }); assert.match(ev(analyzeFoqa(F.S, { vapp: 140 }), 'UNSTABLE_1000').detail, /IAS 133 kt \(Vapp−7\)/);
  F = fly({ extra: bump(t1000, { ias: 154 }) }); assert.equal(ev(analyzeFoqa(F.S, { vapp: 140 }), 'UNSTABLE_1000'), undefined, '+14 kt is within the gate');
  /* sinking fast and banked at 500 ft: both said */
  F = fly({ extra: bump(t500, { vs: -1100, bank: -24 }) });
  assert.equal(ev(analyzeFoqa(F.S, { vapp: 140 }), 'UNSTABLE_500').detail, 'sink -1100 fpm · bank 24°');
  /* a go-around: unstable the first time down through 1000 ft, stable the last time: nothing */
  const ga = f0.tAt(1400);
  F = fly({ extra: [{ t: ga - 30000, ra: 1200, alt: 1220, ias: 175, vs: -1200 }, { t: ga - 22000, ra: 900, alt: 920, ias: 175, vs: -1200 }, { t: ga - 14000, ra: 1600, alt: 1620, ias: 150, vs: 1500 }, { t: ga - 2000 }] });
  assert.ok(F.S.some((s, i) => i && s.t < ga && F.S[i - 1].ra > 1000 && s.ra <= 1000 && s.t < ga - 15000), 'the first crossing is there');
  assert.equal(ev(analyzeFoqa(F.S, { vapp: 140 }), 'UNSTABLE_1000'), undefined, 'only the final approach counts');
});

await test('FOQA: LONG_LANDING by the distance along the runway past its threshold: amber over 750 m, red over 950 m; none without the runway', () => {
  assert.equal(ev(analyzeFoqa(fly({ tdDist: 740 }).S, RWY), 'LONG_LANDING'), undefined);
  const a = ev(analyzeFoqa(fly({ tdDist: 820 }).S, RWY), 'LONG_LANDING'); assert.equal(a.sev, 'amber'); assert.ok(Math.abs(a.val - 820) < 15, a.val);
  const r = ev(analyzeFoqa(fly({ tdDist: 1010 }).S, RWY), 'LONG_LANDING'); assert.equal(r.sev, 'red'); assert.match(r.detail, /m past the threshold/);
  assert.equal(ev(analyzeFoqa(fly({ tdDist: 1010 }).S, {}), 'LONG_LANDING'), undefined);
  assert.ok(Math.abs(alongM(LAT, LON0, 90, LAT, lonAt(500)) - 500) < 1); assert.ok(alongM(LAT, LON0, 90, LAT, lonAt(-300)) < -299);
  assert.ok(Math.abs(alongM(LAT, LON0, 270, LAT, lonAt(-300)) - 300) < 1, 'the other way along the same runway');
});

await test('FOQA: HIGH_BANK: over 35° in the air amber, over 15° below 200 ft RA red (the worse one kept), at its peak; on the ground nothing', () => {
  let A = analyzeFoqa(fly({ extra: [{ t: 250000 }, { t: 252000, bank: 38 }, { t: 253000, bank: 41.5 }, { t: 255000, bank: 30 }, { t: 257000, bank: 0 }] }).S);
  const h = ev(A, 'HIGH_BANK'); assert.equal(h.sev, 'amber'); assert.equal(h.val, 41.5); assert.equal(h.t, 253000); assert.equal(A.summary.maxBank, 41.5);
  const f0 = fly(), t150 = f0.tAt(150);
  A = analyzeFoqa(fly({ extra: [{ t: 250000 }, { t: 252000, bank: 38 }, { t: 254000, bank: 0 }, { t: t150 - 2000 }, { t: t150, bank: -17.5 }, { t: t150 + 1000 }] }).S);
  assert.equal(ev(A, 'HIGH_BANK').sev, 'red'); assert.equal(ev(A, 'HIGH_BANK').val, 17.5); assert.equal(A.events.filter((e) => e.code === 'HIGH_BANK').length, 1);
  assert.equal(ev(analyzeFoqa(fly({ extra: [{ t: 250000 }, { t: 252000, bank: 30 }, { t: 254000, bank: 0 }] }).S), 'HIGH_BANK'), undefined, '30° up high is fine');
  assert.equal(ev(analyzeFoqa(fly({ extra: [{ t: 20000, bank: 25 }, { t: 21000, bank: 0 }] }).S), 'HIGH_BANK'), undefined, 'on the ground: not counted');
});

await test('FOQA: TAILSTRIKE_PITCH: the nose at the touchdown or the lift-off, 8.5° amber, 9.5° red, the worse of the two', () => {
  assert.equal(ev(analyzeFoqa(fly().S), 'TAILSTRIKE_PITCH'), undefined);
  let e = ev(analyzeFoqa(fly({ tdPitch: 8.8 }).S), 'TAILSTRIKE_PITCH'); assert.equal(e.sev, 'amber'); assert.match(e.detail, /touchdown/); assert.equal(e.t, 590800);
  e = ev(analyzeFoqa(fly({ loPitch: 9.9 }).S), 'TAILSTRIKE_PITCH'); assert.equal(e.sev, 'red'); assert.match(e.detail, /lift-off/); assert.equal(e.t, 43200);
  e = ev(analyzeFoqa(fly({ loPitch: 8.7, tdPitch: 9.6 }).S), 'TAILSTRIKE_PITCH'); assert.equal(e.sev, 'red'); assert.match(e.detail, /touchdown/);
  assert.equal(analyzeFoqa(fly({ loPitch: 8.7, tdPitch: 9.6 }).S).events.filter((x) => x.code === 'TAILSTRIKE_PITCH').length, 1);
});

await test('FOQA: HIGH_SINK_LOW: faster than 1200 fpm below 1000 ft RA (red), its peak; high up, or an RA of 0 in the air, nothing', () => {
  const f0 = fly(), t700 = f0.tAt(700);
  const e = ev(analyzeFoqa(fly({ extra: [{ t: t700 - 3000 }, { t: t700, vs: -1450 }, { t: t700 + 3000 }] }).S), 'HIGH_SINK_LOW');
  assert.equal(e.sev, 'red'); assert.equal(e.val, -1450); assert.equal(e.t, t700); assert.match(e.detail, /-1450 fpm at 7\d\d ft/);
  assert.equal(ev(analyzeFoqa(fly({ extra: [{ t: 360000 }, { t: 365000, vs: -2500 }, { t: 370000 }] }).S), 'HIGH_SINK_LOW'), undefined, 'descending fast at 3000 ft is fine');
  assert.equal(ev(analyzeFoqa(fly({ extra: [{ t: 310000, ra: 0 }, { t: 312000, ra: 0, vs: -2400 }, { t: 314000, ra: 0 }, { t: 316000 }] }).S), 'HIGH_SINK_LOW'), undefined, 'RA 0 up high: no reading');
});

await test('FOQA clips: windows under 30 s apart are one clip around the most important moment, within 60 s before / 30 s after; never overlapping; 4 at most, the touchdown first', () => {
  const T = 600000, E = (id, code, sev, t) => ({ id, code, sev, t });
  /* 1000 ft (T-85 s) and 500 ft (T-43 s) are one; the touchdown too far back to join them: its own, after theirs */
  let W = clipWindows([E('e1', 'UNSTABLE_1000', 'amber', T - 85000), E('e2', 'UNSTABLE_500', 'red', T - 43000), E('e3', 'TOUCHDOWN', 'ok', T)]);
  assert.equal(W.length, 2, JSON.stringify(W));
  assert.deepEqual(W[0], { evId: 'e2', code: 'UNSTABLE_500', t: T - 43000, beforeMs: 52000, afterMs: 10000, evs: ['e1', 'e2'] });
  assert.deepEqual(W[1], { evId: 'e3', code: 'TOUCHDOWN', t: T, beforeMs: 20000, afterMs: 8000, evs: ['e3'] });
  /* the 500 ft gate 30 s before the touchdown: one clip around the touchdown, from 40 s before */
  W = clipWindows([E('e1', 'UNSTABLE_500', 'red', T - 30000), E('e2', 'TOUCHDOWN', 'amber', T), E('e3', 'HARD_LANDING', 'red', T)]);
  assert.deepEqual(W, [{ evId: 'e2', code: 'TOUCHDOWN', t: T, beforeMs: 40000, afterMs: 8000, evs: ['e1', 'e2', 'e3'] }]);
  /* ok events other than the touchdown want no video */
  assert.deepEqual(clipWindows([E('e1', 'HIGH_BANK', 'ok', 1000)]), []);
  /* many far apart: 4, the touchdown's and the reds first, in time order, none overlapping, each one Polaris Cam can cut */
  const many = [E('e1', 'TAILSTRIKE_PITCH', 'amber', 43000), E('e2', 'HIGH_BANK', 'amber', 200000), E('e3', 'HIGH_BANK', 'red', 300000), E('e4', 'HIGH_SINK_LOW', 'red', 400000), E('e5', 'UNSTABLE_1000', 'amber', 500000), E('e6', 'TOUCHDOWN', 'ok', T)];
  W = clipWindows(many);
  assert.equal(W.length, CLIP_MAX); assert.deepEqual(W.map((w) => w.evId), ['e1', 'e3', 'e4', 'e6'], 'the touchdown, the two reds, the earliest amber; in time order');
  for (let i = 0; i < W.length; i++) {
    assert.ok(W[i].beforeMs <= CAM_BEFORE_MAX && W[i].afterMs <= CAM_AFTER_MAX && W[i].beforeMs >= 0 && W[i].afterMs >= 0, JSON.stringify(W[i]));
    if (i) assert.ok(W[i].t - W[i].beforeMs >= W[i - 1].t + W[i - 1].afterMs, 'no overlap');
  }
  /* a chain of moments each under 30 s from the next never makes a clip longer than Polaris Cam keeps */
  const chain = []; for (let i = 0; i < 9; i++) chain.push(E('e' + (i + 1), 'HIGH_BANK', 'amber', 100000 + i * 25000));
  W = clipWindows(chain);
  for (let i = 0; i < W.length; i++) { assert.ok(W[i].beforeMs <= CAM_BEFORE_MAX && W[i].afterMs <= CAM_AFTER_MAX); if (i) assert.ok(W[i].t - W[i].beforeMs >= W[i - 1].t + W[i - 1].afterMs); }
  assert.ok(W.length <= CLIP_MAX);
  /* from a whole flight: unstable at 500 ft and a hard landing, as analyzeFoqa gives them */
  const f0 = fly(), t500 = f0.tAt(500);
  const A = analyzeFoqa(fly({ tdVs: -580, extra: [{ t: t500 - 3000 }, { t: t500 - 1000, gear: 0 }, { t: t500 + 1000, gear: 1 }] }).S, RWY);
  assert.deepEqual(codes(A), ['UNSTABLE_500', 'TOUCHDOWN', 'HARD_LANDING']);
  assert.equal(A.wantClips.length, 1); assert.equal(A.wantClips[0].code, 'TOUCHDOWN'); assert.ok(A.wantClips[0].t - A.wantClips[0].beforeMs <= ev(A, 'UNSTABLE_500').t - 10000);
  assert.equal(CLIP_GAP, 30000);
});

await test('FOQA samples: cleaned (objects or rows by cols), clamped, rounded, t rising, 60 000 at most; nothing to look at is no event', () => {
  const S = cleanSamples([{ t: 0, lat: 95, lon: -200, alt: 1e6, ra: -5, gs: 'x', ias: 140.55, vs: -812.4, hdg: 361.2, pitch: 2.345, bank: -190, g: 1.234, flaps: 2, gear: 'down', sp: -0.5, ap: true, onG: 1 }, { t: 0 }, { t: -5 }, null, { t: 200, onG: null }]);
  assert.equal(S.length, 2);
  assert.deepEqual(S[0], { t: 0, lat: 90, lon: -180, alt: 70000, ra: 0, gs: null, ias: 140.6, vs: -812, hdg: 1.2, pitch: 2.3, bank: -180, g: 1.23, flaps: 1, gear: null, sp: -0.5, ap: 1, onG: 1 });
  assert.equal(S[1].onG, 0);
  const R = cleanSamples([[0, 1000, 1], [200, 900, 0]], ['t', 'alt', 'onG']); assert.equal(R[1].alt, 900); assert.equal(R[1].onG, 0); assert.equal(R[1].ias, null);
  const big = []; for (let i = 0; i < 60005; i++) big.push([i * 200, 1000]);
  assert.equal(cleanSamples(big, ['t', 'alt']).length, FOQA.maxSamples);
  const A = analyzeFoqa([], {}); assert.deepEqual(A.events, []); assert.equal(A.worst, 'ok'); assert.deepEqual(A.wantClips, []);
  assert.deepEqual(FIELDS, ['t', 'lat', 'lon', 'alt', 'ra', 'gs', 'ias', 'vs', 'hdg', 'pitch', 'bank', 'g', 'flaps', 'gear', 'sp', 'ap', 'onG']);
});

/* ================= the reels: Durable Object, R2, Navdata's uploads ================= */
function mkEnv() {
  const reel = new FlightReel({ storage: { sql: mkSql() } }), r2 = new Map(); let n = 0;
  const bytes = (v) => (typeof v === 'string' ? new TextEncoder().encode(v) : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v));
  const obj = (x, b, range) => ({ body: b, size: x.v.length, httpEtag: x.etag, httpMetadata: { contentType: x.ct }, range, text: async () => new TextDecoder().decode(b), arrayBuffer: async () => b.slice().buffer });
  const R2 = {
    ops: [],
    put: async (k, v, o) => { R2.ops.push(['put', k]); r2.set(k, { v: bytes(v), ct: o && o.httpMetadata && o.httpMetadata.contentType, etag: '"e' + (++n) + '"' }); },
    head: async (k) => { const x = r2.get(k); return x ? { size: x.v.length, httpEtag: x.etag, httpMetadata: { contentType: x.ct } } : null; },
    get: async (k, o) => { R2.ops.push(['get', k, o && o.range]); const x = r2.get(k); if (!x) return null; if (o && o.range) { const { offset = 0, length } = o.range; return obj(x, x.v.subarray(offset, length != null ? offset + length : undefined), o.range); } return obj(x, x.v); },
    delete: async (ks) => { for (const k of [].concat(ks)) { R2.ops.push(['del', k]); r2.delete(k); } },
  };
  const env = { REEL: { idFromName: (x) => x, get: () => ({ fetch: (u, init) => reel.fetch(new Request(u, init)) }) }, CHARTS: R2 };
  return { env, reel, r2, R2 };
}
const ORIGIN = 'https://efb-api.test', H = { 'Access-Control-Allow-Origin': '*' };
const PAW6 = { u: 'PAW0006', kid: 'k6' }, PAW9 = { u: 'PAW0009', kid: 'k9' };
const navCall = (env, nav, path, { body, ctype = 'application/json', q = '', headers = {}, method = 'POST' } = {}) => {
  const u = new URL(ORIGIN + path + q);
  const req = new Request(u, { method, headers: { ...(ctype ? { 'Content-Type': ctype } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) });
  return reelNav(req, u, u.pathname, env, nav, H);
};
const toRows = (S) => S.map((s) => FIELDS.map((k) => s[k]));
const telBody = (S, extra = {}) => ({ k: 'rec-' + 'a'.repeat(12), fid: 'OFP-77', flight: 'paw123', from: 'rjtt', to: 'rjaa', ac: 'a321', oo: { OUT: '05:00', OFF: '05:10', ON: '06:40', bad: 'x' }, vapp: 140,
  rwy: { id: '09', lat: LAT, lon: LON0, hdg: 90 }, qpcBaseUs: 123456789000, t0: NOW - 700000, td: 590800, cols: FIELDS, samples: toRows(S), ...extra });
function mp4(n = 50000) { const b = new Uint8Array(n); b.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]); for (let i = 12; i < n; i++) b[i] = (i * 31 + 7) & 255; return b; }

let W1;
await test('Navdata POST /api/nav/reel/telemetry: looked over and kept (R2 telemetry, the index), answered with the events and the clips wanted', async () => {
  const W = W1 = mkEnv(), t500 = fly().tAt(500);
  const F = fly({ tdVs: -560, extra: [{ t: t500 - 3000 }, { t: t500 - 1000, gear: 0 }, { t: t500 + 1000, gear: 1 }] });
  const r = await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: telBody(F.S) });
  assert.equal(r.status, 200, await r.clone().text()); assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*');
  const j = await r.json();
  assert.equal(j.ok, true); assert.match(j.id, /^[A-Za-z0-9_-]{16}$/); assert.equal(j.worst, 'red');
  assert.deepEqual(j.events.map((e) => e.code), ['UNSTABLE_500', 'TOUCHDOWN', 'HARD_LANDING']);
  assert.equal(j.wantClips.length, 1); assert.equal(j.wantClips[0].evId, j.events[1].id);
  assert.ok(Math.abs(j.summary.tdDistM - 420) < 15);
  const doc = JSON.parse(new TextDecoder().decode(W.r2.get(telKey(j.id)).v));
  assert.equal(doc.rows.length, F.S.length); assert.deepEqual(doc.cols, FIELDS); assert.equal(doc.flight, 'PAW123'); assert.equal(doc.dep, 'RJTT'); assert.equal(doc.qpcBaseUs, 123456789000); assert.equal(doc.td, 590800);
  assert.equal(W.r2.get(telKey(j.id)).ct, 'application/json');
  const row = W.reel.call({ op: 'get', id: j.id }).reel; assert.equal(row.u, 'PAW0006'); assert.equal(row.worst, 'red'); assert.equal(row.tdvs, -560); assert.equal(row.ac, 'A321');
  assert.deepEqual(JSON.parse(row.meta).oo, { OUT: '05:00', OFF: '05:10', ON: '06:40' });
  /* sent again (a retry): the same reel, not a second one */
  const r2 = await (await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: telBody(F.S) })).json(); assert.equal(r2.id, j.id);
  assert.equal(W.reel.call({ op: 'list' }).reels.length, 1);
  /* another pilot's recording with the same key: its own reel */
  const r3 = await (await navCall(W.env, PAW9, '/api/nav/reel/telemetry', { body: telBody(F.S) })).json(); assert.notEqual(r3.id, j.id);
  W1.id = j.id; W1.want = j.wantClips; W1.ev = j.events;
});

await test('Navdata telemetry refused: not JSON (415), over 4 MB (413), no or too few samples (400), bad JSON (400); more than 60 000 samples kept to 60 000', async () => {
  const W = mkEnv();
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: '{}', ctype: 'text/plain' })).status, 415);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: 'x'.repeat(REEL_LIMITS.bytes + 1) })).status, 413);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: '{"samples":' })).status, 400);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: { samples: 'no' } })).status, 400);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: { samples: [{ t: 0 }, { t: 200 }] } })).status, 400);
  const big = []; for (let i = 0; i < 60010; i++) big.push([i * 200, 3000, 0]);
  const r = await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: { cols: ['t', 'alt', 'onG'], samples: big } });
  assert.equal(r.status, 200, await r.clone().text()); const j = await r.json();
  assert.equal(j.summary.n, 60000); assert.equal(JSON.parse(new TextDecoder().decode(W.r2.get(telKey(j.id)).v)).rows.length, 60000);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { method: 'GET' })).status, 405);
  assert.equal((await navCall({}, PAW6, '/api/nav/reel/telemetry', { body: telBody(fly().S) })).status, 503);
});

await test('Navdata POST /api/nav/reel/clip: an .mp4 (ftyp at byte 4) of the pilot\'s own reel, a moment of it, cam 0-3, 25 MB at most', async () => {
  const W = W1, id = W.id, ev = W.want[0].evId, q = (o) => '?' + new URLSearchParams({ id, ev, cam: '0', t0: '570000', dur: '28000', ...o }).toString();
  const r = await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: q() });
  assert.equal(r.status, 200, await r.clone().text()); assert.deepEqual(await r.json(), { ok: true, size: 50000 });
  const o = W.r2.get(clipKey(id, ev, 0)); assert.equal(o.v.length, 50000); assert.equal(o.ct, 'video/mp4'); assert.equal(clipKey(id, ev, 0), 'reels/' + id + '/' + ev + '-c0.mp4');
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(40000), ctype: 'application/octet-stream', q: q({ cam: '2' }) })).status, 200);
  let C = JSON.parse(W.reel.call({ op: 'get', id }).reel.clips); assert.equal(C.length, 2); assert.deepEqual([C[0].cam, C[0].t0, C[0].dur, C[0].size], [0, 570000, 28000, 50000]);
  /* not an mp4, not sent as one, too large, a moment or camera that is not there */
  const riff = mp4(); riff.set([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: riff, ctype: 'video/mp4', q: q() })).status, 415);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'image/png', q: q() })).status, 415);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(REEL_LIMITS.clip + 1), ctype: 'video/mp4', q: q() })).status, 413);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: q({ ev: 'e99' }) })).status, 400);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: q({ ev: 'x;y' }) })).status, 400);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: q({ cam: '4' }) })).status, 400);
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: q({ id: 'AAAAAAAAAAAAAAAA' }) })).status, 404);
  assert.equal(isMp4(mp4()), true); assert.equal(isMp4(riff), false); assert.equal(isMp4(new Uint8Array(4)), false);
  /* another pilot: refused before a byte is kept; the owner's clip is as it was */
  const before = W.r2.get(clipKey(id, ev, 0)).etag;
  const no = await navCall(W.env, PAW9, '/api/nav/reel/clip', { body: mp4(9999), ctype: 'video/mp4', q: q() });
  assert.equal(no.status, 403); assert.equal(W.r2.get(clipKey(id, ev, 0)).etag, before); assert.equal(W.r2.get(clipKey(id, ev, 0)).v.length, 50000);
  C = JSON.parse(W.reel.call({ op: 'get', id }).reel.clips); assert.equal(C.length, 2);
  /* sent again (a retry): replaced, not added */
  assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(51000), ctype: 'video/mp4', q: q() })).status, 200);
  C = JSON.parse(W.reel.call({ op: 'get', id }).reel.clips); assert.equal(C.length, 2); assert.equal(C.find((c) => c.cam === 0).size, 51000);
  /* the recording sent again keeps its clips (its moments are the same) */
  await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: telBody(fly({ tdVs: -560, extra: [{ t: fly().tAt(500) - 3000 }, { t: fly().tAt(500) - 1000, gear: 0 }, { t: fly().tAt(500) + 1000, gear: 1 }] }).S) });
  assert.equal(JSON.parse(W.reel.call({ op: 'get', id }).reel.clips).length, 2);
});

await test('Range: byteRange reads bytes=a-b, a-, -n; one it cannot satisfy is 416; several ranges or another unit: the whole file', () => {
  assert.deepEqual(byteRange('bytes=0-99', 1000), { s: 0, e: 99 });
  assert.deepEqual(byteRange('bytes=900-', 1000), { s: 900, e: 999 });
  assert.deepEqual(byteRange('bytes=950-5000', 1000), { s: 950, e: 999 });
  assert.deepEqual(byteRange('bytes=-100', 1000), { s: 900, e: 999 });
  assert.deepEqual(byteRange('bytes=-5000', 1000), { s: 0, e: 999 });
  for (const h of ['bytes=1000-', 'bytes=5-2', 'bytes=-', 'bytes=-0']) assert.equal(byteRange(h, 1000), 'bad', h);
  for (const h of ['', null, 'bytes=0-1,5-6', 'items=0-5']) assert.equal(byteRange(h, 1000), null, String(h));
});

/* ================= the admin's routes, through mail.js's roles ================= */
const TEAM = 'test.cloudflareaccess.com', AUD = 'test-aud';
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, init) => (String(u) === 'https://' + TEAM + '/cdn-cgi/access/certs' ? new RealResponse(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } }) : realFetch(u, init));
async function signIn(email) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })), p = b64u(JSON.stringify({ aud: [AUD], iss: 'https://' + TEAM, email, exp: Math.floor(NOW / 1000) + 3600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(new Uint8Array(sig));
}
const roles = {
  people: { 'fw@p.test': { role: 'fwr' }, 'rep@p.test': { role: 'rep' }, 'bc@p.test': { role: 'bco' }, 'adm@p.test': { role: 'admin' }, 'cal@p.test': { role: 'calr' } },
  roles: { fwr: { name: 'Flight Watch', pages: ['fw'], can: ['msg', 'live'] }, rep: { name: 'Reports', pages: ['reports'], can: ['delay'] }, bco: { name: 'Broadcast', pages: ['bc'], can: ['live'] }, calr: { name: 'Calendar', pages: ['cal'], can: ['cal'] } },
};
const kv = { m: new Map([['admin:v1:roles', JSON.stringify(roles)]]), async get(k, t) { const v = this.m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { this.m.set(k, v); } };
async function adminApi(W, email, path, { method = 'GET', headers = {} } = {}) {
  const req = new Request(ORIGIN + path, { method, headers: { 'Cf-Access-Jwt-Assertion': await signIn(email), ...headers } });
  return mailAdmin(req, new URL(req.url), { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, STORE: kv, ...W.env }, {});
}

await test('admin GET /admin/api/reels and /admin/api/reels/<id>: whoever sees Flight Watch or Reports (and administrators); others 403', async () => {
  const W = W1;
  for (const who of ['fw@p.test', 'rep@p.test', 'adm@p.test']) {
    const r = await adminApi(W, who, '/admin/api/reels'); assert.equal(r.status, 200, who); const j = await r.json();
    assert.equal(j.reels.length, 2); const mine = j.reels.find((x) => x.id === W.id);
    assert.equal(mine.u, 'PAW0006'); assert.equal(mine.flight, 'PAW123'); assert.equal(mine.dep, 'RJTT'); assert.equal(mine.arr, 'RJAA'); assert.equal(mine.worst, 'red'); assert.equal(mine.tdVs, -560); assert.equal(mine.clips, 2);
    assert.deepEqual(mine.codes, ['UNSTABLE_500', 'TOUCHDOWN', 'HARD_LANDING']); assert.equal(mine.events, undefined, 'the list is light');
  }
  for (const who of ['bc@p.test', 'cal@p.test', 'stranger@p.test']) assert.equal((await adminApi(W, who, '/admin/api/reels')).status, 403, who);
  for (const who of ['bc@p.test', 'cal@p.test']) assert.equal((await adminApi(W, who, '/admin/api/reels/' + W.id)).status, 403, who);
  const r = await adminApi(W, 'rep@p.test', '/admin/api/reels/' + W.id); assert.equal(r.status, 200); const j = await r.json();
  assert.equal(j.reel.id, W.id); assert.equal(j.reel.events.length, 3); assert.equal(j.reel.want.length, 1); assert.equal(j.reel.clips.length, 2); assert.equal(j.reel.clips[0].t0, 570000);
  assert.equal(j.reel.rwy.id, '09'); assert.equal(j.reel.vapp, 140); assert.equal(j.telemetry.rows.length, j.reel.n); assert.deepEqual(j.telemetry.cols, FIELDS);
  assert.equal((await adminApi(W, 'fw@p.test', '/admin/api/reels/AAAAAAAAAAAAAAAA')).status, 404);
  assert.equal((await adminApi(W, 'fw@p.test', '/admin/api/reels/bad')).status, 404);
});

await test('admin clip: streamed from R2 with Accept-Ranges and Range (206 Partial Content, Content-Range), 416 past the end; HEAD; not listed 404', async () => {
  const W = W1, ev = W.want[0].evId, p = '/admin/api/reels/' + W.id + '/clip/' + ev + '/0', full = W.r2.get(clipKey(W.id, ev, 0)).v, size = full.length;
  let r = await adminApi(W, 'fw@p.test', p);
  assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Type'), 'video/mp4'); assert.equal(r.headers.get('Accept-Ranges'), 'bytes'); assert.equal(r.headers.get('Content-Length'), String(size));
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), full);
  r = await adminApi(W, 'rep@p.test', p, { headers: { Range: 'bytes=0-99' } });
  assert.equal(r.status, 206); assert.equal(r.headers.get('Content-Range'), 'bytes 0-99/' + size); assert.equal(r.headers.get('Content-Length'), '100'); assert.equal(r.headers.get('Accept-Ranges'), 'bytes');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), full.subarray(0, 100));
  r = await adminApi(W, 'fw@p.test', p, { headers: { Range: 'bytes=40000-' } });
  assert.equal(r.status, 206); assert.equal(r.headers.get('Content-Range'), 'bytes 40000-' + (size - 1) + '/' + size); assert.deepEqual(new Uint8Array(await r.arrayBuffer()), full.subarray(40000));
  r = await adminApi(W, 'fw@p.test', p, { headers: { Range: 'bytes=-16' } }); assert.equal(r.status, 206); assert.deepEqual(new Uint8Array(await r.arrayBuffer()), full.subarray(size - 16));
  assert.ok(W.R2.ops.some((o) => o[0] === 'get' && o[2] && o[2].offset === size - 16 && o[2].length === 16), 'only the range is read from R2');
  r = await adminApi(W, 'fw@p.test', p, { headers: { Range: 'bytes=' + size + '-' } }); assert.equal(r.status, 416); assert.equal(r.headers.get('Content-Range'), 'bytes */' + size);
  r = await adminApi(W, 'fw@p.test', p, { method: 'HEAD' }); assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Length'), String(size));
  assert.equal((await adminApi(W, 'fw@p.test', '/admin/api/reels/' + W.id + '/clip/' + ev + '/3')).status, 404);
  assert.equal((await adminApi(W, 'bc@p.test', p)).status, 403);
});

await test('admin DELETE /admin/api/reels/<id>: administrators only (403 for Flight Watch and Reports); the reel and its files go', async () => {
  const W = W1, id = W.id, ev = W.want[0].evId, json = { 'Content-Type': 'application/json' };
  for (const who of ['fw@p.test', 'rep@p.test', 'bc@p.test']) assert.equal((await adminApi(W, who, '/admin/api/reels/' + id, { method: 'DELETE', headers: json })).status, 403, who);
  assert.ok(W.r2.has(telKey(id)) && W.r2.has(clipKey(id, ev, 0)) && W.r2.has(clipKey(id, ev, 2)));
  /* cross-site: turned away before anything (mail.js) */
  assert.equal((await adminApi(W, 'adm@p.test', '/admin/api/reels/' + id, { method: 'DELETE', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const r = await adminApi(W, 'adm@p.test', '/admin/api/reels/' + id, { method: 'DELETE', headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(r.status, 200, await r.clone().text()); assert.equal((await r.json()).id, id);
  assert.equal(W.r2.has(telKey(id)), false); assert.equal(W.r2.has(clipKey(id, ev, 0)), false); assert.equal(W.r2.has(clipKey(id, ev, 2)), false);
  assert.equal((await adminApi(W, 'fw@p.test', '/admin/api/reels/' + id)).status, 404);
  assert.equal((await adminApi(W, 'adm@p.test', '/admin/api/reels/' + id, { method: 'DELETE' })).status, 404);
  /* reel.js's own check too */
  const u = new URL(ORIGIN + '/admin/api/reels/' + 'B'.repeat(16)); assert.equal((await reelsAdmin(new Request(u, { method: 'DELETE' }), u, u.pathname, W.env, 'x', false)).status, 403);
  assert.equal((await reelsAdmin(new Request(u), u, u.pathname, {}, 'x', true)).status, 503);
});

await test('retention: the latest 100 reels are kept; an older one goes with its R2 files (telemetry and clips)', async () => {
  const W = mkEnv(), S = fly().S.filter((s, i) => i % 25 === 0), ids = [];
  for (let i = 0; i < 101; i++) {
    NOW += 60000;
    const j = await (await navCall(W.env, PAW6, '/api/nav/reel/telemetry', { body: { ...telBody(S), k: 'rec-' + String(i).padStart(10, '0') } })).json();
    ids.push(j.id);
    if (i === 0) { assert.equal((await navCall(W.env, PAW6, '/api/nav/reel/clip', { body: mp4(), ctype: 'video/mp4', q: '?id=' + j.id + '&ev=' + j.wantClips[0].evId + '&cam=1' })).status, 200); W.first = j.wantClips[0].evId; }
  }
  const L = W.reel.call({ op: 'list', n: 500 }).reels; assert.equal(L.length, REEL_LIMITS.keep); assert.equal(L[0].id, ids[100]); assert.ok(!L.some((r) => r.id === ids[0]));
  assert.equal(W.r2.has(telKey(ids[0])), false); assert.equal(W.r2.has(clipKey(ids[0], W.first, 1)), false); assert.equal(W.r2.has(telKey(ids[1])), true);
  const r = await (await adminApi(W, 'fw@p.test', '/admin/api/reels')).json(); assert.equal(r.reels.length, 100); assert.equal(r.reels[0].id, ids[100], 'newest first');
});

/* ================= the desk: Navdata's instant replay on the overlay ================= */
function mkCtx() {
  const socks = [], store = new Map();
  return { store, storage: { get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); }, delete: async (k) => store.delete(k) },
    acceptWebSocket(ws, tags) { ws.tags = tags; socks.push(ws); }, getWebSockets(tag) { return socks.filter((w) => !tag || w.tags.includes(tag)); }, getTags(ws) { return ws.tags; } };
}
const up = (url) => new Request(url, { headers: { Upgrade: 'websocket' } });
const TOK = 'T'.repeat(28);
await test('desk { t:"replay" } from Navdata: kept, relayed to the overlay and the admin (a log line too), given to an overlay that opens meanwhile, cleared by on:false or after dur + 5 s', async () => {
  const ctx = mkCtx(); ctx.store.set('cfg', { on: true, pilot: 'PAW0006', token: TOK, ov: { lt: true, data: true, map: true, live: true } });
  const D = new LiveDesk(ctx, {});
  const pc = (await D.fetch(up('https://desk/pc?u=PAW0006'))).webSocket.peer, ov = (await D.fetch(up('https://desk/ov?t=' + TOK))).webSocket.peer, dir = (await D.fetch(up('https://desk/ws?role=dir&who=d%40p.test'))).webSocket.peer;
  assert.equal(ov.texts()[0].replay, null); ov.clear(); dir.clear();
  await D.webSocketMessage(pc, JSON.stringify({ t: 'replay', on: true, vs: -182.4, g: 1.237, dur: 20000, cam: 1 }));
  const o = ov.texts().find((m) => m.t === 'replay'); assert.ok(o, 'the overlay is told');
  assert.deepEqual({ ...o.replay, at: 0 }, { vs: -182, g: 1.24, dur: 20000, cam: 1, at: 0, left: 25000 });
  assert.ok(dir.texts().some((m) => m.t === 'replay' && m.replay.vs === -182)); assert.ok(dir.texts().some((m) => m.t === 'log' && /Instant replay on air: -182 fpm, 1\.24 G \(camera 2\)/.test(m.e.what)));
  NOW += 3000;
  const ov2 = (await D.fetch(up('https://desk/ov?t=' + TOK))).webSocket.peer; assert.equal(ov2.texts()[0].replay.left, 22000, 'an overlay opened meanwhile shows it, for what is left');
  assert.equal((await (await D.fetch(new Request('https://desk/state?role=view'))).json()).replay.vs, -182);
  ov.clear(); await D.webSocketMessage(pc, JSON.stringify({ t: 'replay', on: false }));
  assert.deepEqual(ov.texts().filter((m) => m.t === 'replay').map((m) => m.replay), [null]);
  ov.clear(); await D.webSocketMessage(pc, JSON.stringify({ t: 'replay', on: false })); assert.equal(ov.texts().length, 0, 'nothing to clear: nothing sent');
  await D.webSocketMessage(pc, JSON.stringify({ t: 'replay', on: true, vs: -300, g: 1.4, dur: 10000, cam: 0 }));
  NOW += 15001; assert.equal(D.replayOut(), null, 'gone dur + 5 s on even without the end');
  const ov3 = (await D.fetch(up('https://desk/ov?t=' + TOK))).webSocket.peer; assert.equal(ov3.texts()[0].replay, null);
  clearTimeout(D.rpTimer);
  /* what is kept from Navdata's message */
  assert.equal(replayIn({ on: false }), null); assert.equal(replayIn(null), null);
  const R = replayIn({ on: true, vs: -99999, g: 50, dur: 1e9, cam: 9 }, 1000); assert.deepEqual([R.vs, R.g, R.dur, R.cam, R.until], [-6000, 9, 120000, 3, 1000 + 120000 + 5000]);
  assert.equal(replayIn({ on: true, dur: 'x' }, 0).dur, 20000);
});

/* the overlay's script, run on a stand-in page: the badge shows the touchdown's fpm and G, and goes */
function overlayRun(html, search = '') {
  const els = new Map(), timers = [];
  const el = (id) => { if (!els.has(id)) els.set(id, { id, hidden: false, textContent: '', innerHTML: '', style: {}, clientWidth: 0, clientHeight: 0, classList: { toggle() {}, add() {}, remove() {} }, appendChild() {}, getContext: () => new Proxy({}, { get: () => () => ({ addColorStop() {} }) }) }); return els.get(id); };
  for (const m of html.matchAll(/\bid="([\w-]+)"[^>]*?(\bhidden\b)?>/g)) el(m[1]).hidden = !!m[2];
  let ws = null;
  const g = { document: { querySelector: (s) => (s.startsWith('#') ? el(s.slice(1)) : null), createElement: () => el('x' + Math.random()), body: { appendChild() {} } },
    location: { pathname: '/live/o/' + TOK, search, protocol: 'https:', host: 'efb-api.test' }, devicePixelRatio: 1,
    WebSocket: class { constructor() { ws = this; this.readyState = 1; } send() {} close() {} },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {}, setInterval: () => 0, Path2D: class {}, console };
  vm.createContext(g);
  for (const s of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1])) vm.runInContext(s, g);
  return { el, msg: (j) => ws.onmessage({ data: JSON.stringify(j) }), timers };
}
await test('the overlay (OBS): INSTANT REPLAY with the touchdown\'s fpm and G while on air, gone at the end or when its time is up; its scripts parse', async () => {
  const u = new URL(ORIGIN + '/live/o/' + TOK), html = await (await deskPublic(new Request(u), u, {})).text();
  assert.match(html, /<div id="rp" class="glass" hidden>/); assert.match(html, /INSTANT REPLAY/); assert.equal(html.includes('${'), false);
  for (const s of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1])) assert.doesNotThrow(() => new vm.Script(s));
  const P = overlayRun(html), cfg = { on: true, ov: { lt: true, data: true, map: true, live: true }, title: 'First flight', sub: '' };
  P.msg({ t: 'ov', cfg, plan: null, trk: [], fl: null, ph: '', spot: null, replay: null });
  assert.equal(P.el('rp').hidden, true);
  P.msg({ t: 'replay', replay: { vs: -182, g: 1.24, cam: 1, dur: 20000, left: 25000 } });
  assert.equal(P.el('rp').hidden, false); assert.equal(P.el('rpV').textContent, '−182'); assert.equal(P.el('rpG').textContent, '1.24'); assert.equal(P.el('rpC').textContent, 'Cam 2');
  const T = P.timers.filter((x) => x.ms === 25000); assert.equal(T.length, 1, 'it takes itself away when its time is up'); T[0].f(); assert.equal(P.el('rp').hidden, true);
  P.msg({ t: 'replay', replay: { vs: -410, g: 1.6, cam: 0, left: 9000 } }); assert.equal(P.el('rp').hidden, false); assert.equal(P.el('rpV').textContent, '−410');
  P.msg({ t: 'replay', replay: null }); assert.equal(P.el('rp').hidden, true);
  /* not while the desk is off */
  P.msg({ t: 'ov', cfg: { ...cfg, on: false }, replay: { vs: -100, g: 1.1, cam: 0, left: 9000 } }); assert.equal(P.el('rp').hidden, true);
  /* ?demo=1&replay=1: placed in OBS before the flight */
  const Q = overlayRun(html, '?demo=1&replay=1'); assert.equal(Q.el('rp').hidden, false); assert.equal(Q.el('rpV').textContent, '−182');
});

/* ================= the Replays page and the wiring ================= */
await test('admin page: Replays in the sidebar (Flight Watch or Reports), its page and player; every inline <script> parses, <style> braces balance, node --check', () => {
  for (const f of ['foqa.js', 'reel.js', 'desk.js', 'admin.js', 'mail.js', 'nav.js', 'index.js']) execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../src/' + f, import.meta.url))], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', fileURLToPath(import.meta.url)], { stdio: 'pipe' });
  const S = [...ADMIN_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  assert.ok(S.some((s) => s.includes('function bxOpen(')));
  for (const s of S) assert.doesNotThrow(() => new vm.Script(s, { filename: 'admin-inline.js' }));
  const C = [...ADMIN_HTML.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((x) => x[1]); assert.ok(C.length >= 1);
  for (const c of C) { let d = 0; for (const ch of c.replace(/"[^"]*"|'[^']*'/g, '')) { if (ch === '{') d++; else if (ch === '}') { d--; assert.ok(d >= 0, 'a } with no {'); } } assert.equal(d, 0, 'every { closed'); }
  assert.match(ADMIN_HTML, /<a href="#replays" data-tab="replays">/); assert.match(ADMIN_HTML, /<main id="replays" hidden>/);
  assert.match(ADMIN_HTML, /html\.no-p-fw\.no-p-reports \.side a\[data-tab="replays"\]\{display:none!important\}/);
  assert.match(ADMIN_HTML, /p==="replays"\?PERM\.pages\.has\("fw"\)\|\|PERM\.pages\.has\("reports"\)/);
  assert.match(ADMIN_HTML, /replays:"replays"/); assert.match(ADMIN_HTML, /PG_LOAD\.replays=/);
  /* every element the player looks for is on the page */
  const js = S.join('\n'), ids = new Set([...ADMIN_HTML.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  const want = [...new Set([...js.matchAll(/\$\("#(bx[\w-]+)"\)/g)].map((m) => m[1]))]; assert.ok(want.length >= 15, want.length);
  for (const id of want) assert.ok(ids.has(id), '#' + id + ' is not on the page');
  for (const x of ['/admin/api/reels', '/clip/', 'playbackRate', 'currentTime', 'data-bxev', 'data-bxspd="0.5"', 'data-bxspd="1"', '3° glidepath', 'requestAnimationFrame', '"DELETE"'])
    assert.ok(ADMIN_HTML.includes(x), x);
  assert.match(ADMIN_HTML, /html\.no-a-roles \[data-bxdel\]\{display:none!important\}/, 'Delete shows to administrators only');
  /* the instant replay's chip on Broadcast */
  assert.match(ADMIN_HTML, /case "replay":BC\.replay=j\.replay\|\|null/); assert.match(ADMIN_HTML, /Instant replay on air/);
});

await test('wiring: index.js exports FlightReel and routes /api/nav/reel/*; nav.js hands them to reel.js; mail.js READS and roleNeeds; wrangler.toml binds REEL with reel-v1 after the others', () => {
  const idx = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(idx, /export \{ FlightReel \} from '\.\/reel\.js';/);
  const navRe = new RegExp(idx.match(/if \((\/\^\\\/api\\\/\(efb\\\/nav[^]*?\/)\.test\(new URL\(req\.url\)\.pathname\)\) \{ try \{ return await navRoute/)[1].slice(1, -1));
  for (const p of ['/api/nav/reel/telemetry', '/api/nav/reel/clip', '/api/nav/flight', '/api/nav/gsx']) assert.ok(navRe.test(p), p);
  assert.equal(navRe.test('/api/nav/reel/other'), false);
  const nav = readFileSync(new URL('../src/nav.js', import.meta.url), 'utf8');
  assert.match(nav, /if \(path === '\/api\/nav\/reel\/telemetry' \|\| path === '\/api\/nav\/reel\/clip'\) return reelNav\(req, url, path, env, nav, h\);/);
  assert.ok(nav.indexOf('reelNav(req') > nav.indexOf('const nav = await navUser(req, env);'), 'only after the key is checked');
  const mail = readFileSync(new URL('../src/mail.js', import.meta.url), 'utf8');
  assert.match(mail, /\[\/\^\\\/admin\\\/api\\\/reels\(\\\/\|\$\)\/, \['fw', 'reports'\]\]/);
  assert.match(mail, /if \(\/\^\\\/admin\\\/api\\\/reels\(\\\/\|\$\)\/\.test\(path\) && method !== 'GET' && method !== 'HEAD'\) return 'admin';/);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\nname = "REEL"\nclass_name = "FlightReel"/);
  assert.match(toml, /\[\[migrations\]\]\ntag = "reel-v1"\nnew_sqlite_classes = \["FlightReel"\]/);
  const tags = [...toml.matchAll(/^tag = "([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(tags, ['pm-v1', 'crew-v1', 'kb-v1', 'pfd-v1', 'tasks-v1', 'desk-v1', 'cam-v1', 'ledger-v1', 'photos-v1', 'cabin-v1', 'reel-v1']);
  assert.equal((toml.match(/binding = "CHARTS"/g) || []).length, 1, 'no new bucket: CHARTS, under reels/');
});

globalThis.fetch = realFetch; Date.now = realNow; console.warn = realWarn;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

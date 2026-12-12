/* Cabin Window Seats (src/cabin.js), the relay's 'guest' role (src/cam.js), the admin's route (src/mail.js), the
   overlay's seat in the spotlight (src/desk.js) and Broadcast's card (src/admin.js): plain Node 22, no npm packages.
     node workers/polaris-efb-api/test/cabin.test.mjs
   As in cam.test.mjs the Workers runtime is stood in for: WebSocketPair, a Response that takes status 101, each Durable
   Object's ctx (WebSockets with tags and attachments, storage, its alarm), Cloudflare Access's keys (a key made here
   signs the test sign-ins) and KV. A "world" is what wrangler.toml binds: one cabin (CABIN), the relay's channels (CAM:
   'cam' and each 'pilot:<ID>', an object each) and the desk (DESK). The clock is the test's own (NOW). */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* ---- the runtime, stood in for ---- */
class MockWS {
  constructor() { this.readyState = 1; this.sent = []; this.closed = null; this.att = null; this.tags = []; this.peer = null; }
  accept() {}
  send(d) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(d); }
  close(code, reason) { if (this.readyState >= 2) return; this.readyState = 3; this.closed = { code, reason }; }
  serializeAttachment(a) { this.att = structuredClone(a); }
  deserializeAttachment() { return this.att; }
  texts() { return this.sent.filter((m) => typeof m === 'string' && m !== 'pong').map((m) => JSON.parse(m)); }
  bins() { return this.sent.filter((m) => m instanceof ArrayBuffer); }
  clear() { this.sent = []; }
}
globalThis.WebSocketPair = class { constructor() { const c = new MockWS(), s = new MockWS(); c.peer = s; s.peer = c; this[0] = c; this[1] = s; } };
const RealResponse = globalThis.Response;
globalThis.Response = class extends RealResponse {
  constructor(body, init) {
    if (init && init.status === 101) { super(null, { status: 200 }); this._ws = init.webSocket; this._st = 101; }
    else super(body, init);
  }
  get status() { return this._st || super.status; }
  get webSocket() { return this._ws || null; }
};
let NOW = Date.now();
const realNow = Date.now; Date.now = () => NOW;

const { CamRelay, GUEST_MAX, CABIN_FULL, GUEST_GONE, GUEST_MOVED, GUEST_SWITCHED } = await import('../src/cam.js');
/* the relay's own limits (hellos a second apart, presence, pictures a second) are cam.test.mjs's to test: off here */
{
  const P = CamRelay.prototype, real = { hello: P.hello, presence: P.presence };
  P.admit = () => true;
  P.hello = function (ws, j, now) { const s = this.hel.get(ws); if (s) s.at = -Infinity; return real.hello.call(this, ws, j, now); };
  P.presence = function (on, ws, fix, conn) { this.pres.at = -Infinity; return real.presence.call(this, on, ws, fix, conn); };
  P.later = () => ({ done: true }); P.cancel = () => {};
}
const CB = await import('../src/cabin.js');
const { Cabin, cabinPublic, cabinAdmin, CABIN_HTML, CABIN_ROUTE, CABIN_PASS, CABIN_GONE, CABIN_BUSY, CABIN_SWITCHED, MAX_SEATS, IDLE_MS, IP_SEATS, PASS_S,
  seatsOf, seatInfo, seatView, zoneOf, nameIn, cfgIn, chanOf, newCode, codeOk, qrMatrix, qrSvg, CABINS, DEF_CABIN, cabinOf, cabinOut, classesOf, rowCount, winOf } = CB;
const { LiveDesk, deskPublic } = await import('../src/desk.js');
const { mailAdmin } = await import('../src/mail.js');
const { ADMIN_HTML } = await import('../src/admin.js');

function mkCtx() {
  const socks = [], store = new Map();
  return {
    store,
    storage: { get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined), put: async (k, v) => { store.set(k, structuredClone(v)); }, delete: async (k) => store.delete(k),
      alarm: null, setAlarm: async function (t) { this.alarm = t; }, getAlarm: async function () { return this.alarm; } },
    acceptWebSocket(ws, tags) { ws.tags = tags; socks.push(ws); },
    getWebSockets(tag) { return socks.filter((w) => !tag || w.tags.includes(tag)); },
    getTags(ws) { return ws.tags; },
    waitUntil() {},
  };
}
const up = (url, h = {}) => new Request(url, { headers: { Upgrade: 'websocket', ...h } });
/* a namespace: each name its own object, as env.X.get(env.X.idFromName(name)) gives it */
const ns = (objOf) => ({ idFromName: (n) => n, get: (id) => ({ fetch: (input, init) => objOf(id).fetch(input instanceof Request ? input : new Request(input, init)) }) });
function mkWorld({ desk = null, noDesk = false } = {}) {
  NOW += 300_000;   /* each world a little later: the isolate's own limits (kept by the module) start full */
  const env = { SESSION_KEY: 'cabin-test-session-key' }, relays = new Map();
  const W = { env, relays, code: '', cabinCtx: mkCtx(), deskCtx: mkCtx() };
  W.relayOf = (n) => { let o = relays.get(n); if (!o) { const ctx = mkCtx(); o = { ctx, relay: new CamRelay(ctx, env) }; relays.set(n, o); } return o; };
  W.relay = (n = 'cam') => W.relayOf(n).relay;
  env.CAM = ns((id) => W.relay(id));
  W.cabin = new Cabin(W.cabinCtx, env);
  env.CABIN = ns(() => W.cabin);
  if (!noDesk) { if (desk) W.deskCtx.store.set('cfg', desk); W.desk = new LiveDesk(W.deskCtx, {}); env.DESK = ns(() => W.desk); }
  /* the cabin leaves memory and is woken again: the same storage, nothing else */
  W.hibernate = () => { W.cabin = new Cabin(W.cabinCtx, env); };
  return W;
}

/* ---- the public: a viewer is a phone, its cabin cookie and its network ---- */
const ORIGIN = 'https://efb-api.example';
let VN = 0;
function viewer({ cookie = true, ip } = {}) { VN++; return { cid: cookie ? 'v' + String(VN).padStart(5, '0') + 'cabincookie' : '', ip: ip || '2001:db8::' + VN.toString(16), pass: '' }; }
async function call(W, v, what = '', { method = 'GET', body, headers = {}, code } = {}) {
  const h = { 'CF-Connecting-IP': v.ip };
  if (v.cid) h.Cookie = 'theme=dark; pcab=' + v.cid;
  if (body !== undefined) Object.assign(h, { 'Content-Type': 'application/json', Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' });
  for (const [k, x] of Object.entries(headers)) { if (x == null) delete h[k]; else h[k] = x; }
  const req = new Request(ORIGIN + '/live/cabin/' + (code || W.code) + (what ? '/' + what : ''), { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return cabinPublic(req, new URL(req.url), W.env);
}
async function claim(W, v, seat, name, opt = {}) {
  const r = await call(W, v, 'claim', { method: 'POST', body: { seat, name, pass: v.pass }, ...opt });
  const j = await r.json(); if (r.status === 200 && j.mine) v.pass = j.mine.pass;
  const ck = /pcab=([A-Za-z0-9_-]+)/.exec(r.headers.get('Set-Cookie') || ''); if (ck && !v.cid) v.cid = ck[1];
  return { status: r.status, j, r };
}
async function leaveSeat(W, v) { const r = await call(W, v, 'leave', { method: 'POST', body: { pass: v.pass } }); return { status: r.status, j: await r.json() }; }
async function stateOf(W, v, pass = v.pass) {
  const r = await call(W, v, 'state', { headers: pass ? { 'X-Cabin-Pass': pass } : {} });
  const j = await r.json(); if (r.status === 200 && j.mine) v.pass = j.mine.pass; return { status: r.status, j };
}
/* the window: what the page's socket reaches (the relay's guest, or a refusal), as the server side of it */
async function windowRaw(W, v, pass = v.pass, h = {}) {
  const req = new Request(ORIGIN + '/live/cabin/' + W.code + '/ws?pass=' + encodeURIComponent(pass || ''), { headers: { Upgrade: 'websocket', Origin: ORIGIN, 'CF-Connecting-IP': v.ip, ...h } });
  return cabinPublic(req, new URL(req.url), W.env);
}
async function windowOf(W, v, pass) { const r = await windowRaw(W, v, pass); assert.equal(r.status, 101); return r.webSocket.peer; }
/* the director (Broadcast, through mail.js: see the roles below) */
async function director(W, body, who = 'dir@p.test') {
  const u = new URL(ORIGIN + '/admin/api/cabin');
  const req = body === undefined ? new Request(u) : new Request(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const r = await cabinAdmin(req, u, W.env, who, true), j = await r.json();
  if (j && j.cfg) W.code = j.cfg.code;
  return { status: r.status, j };
}
async function open(W, cfg = {}) {
  const r = await director(W, { op: 'cfg', on: true, flight: 'PAW123', from: 'RCTP', to: 'RJAA', ac: 'A321', ...cfg });
  assert.equal(r.status, 200, JSON.stringify(r.j)); return r.j;
}
/* the relay: Polaris Cam on a channel (with its hello), a staff page, a guest straight on it */
async function pubOn(W, ch = 'cam', hello) {
  const pq = ch.startsWith('pilot:') ? '&pilot=' + ch.slice(6) : '', R = W.relay(ch);
  const tok = (await (await R.fetch(new Request('https://cam/state?role=dir' + pq))).json()).token;
  const r = await R.fetch(up('https://cam/pub?t=' + tok + pq)); assert.equal(r.status, 101);
  const p = r.webSocket.peer; assert.equal(p.closed, null);
  if (hello) await R.webSocketMessage(p, JSON.stringify({ t: 'hello', v: '1', ...hello }));
  return p;
}
async function staff(W, role = 'view', ch = 'cam') { const r = await W.relay(ch).fetch(up('https://cam/ws?role=' + role)); assert.equal(r.status, 101); return r.webSocket.peer; }
async function guest(W, cam, pid, ch = 'cam') { const r = await W.relay(ch).fetch(up('https://cam/guest?cam=' + cam + '&pid=' + pid + '&seat=1A')); assert.equal(r.status, 101); return r.webSocket.peer; }
const pidN = (n) => 'pid' + String(n).padStart(8, '0');
function frame({ cam = 0, codec = 1, flags = 1, w = 960, h = 540, seq = 1 } = {}) {
  const pl = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9), b = new Uint8Array(16 + pl.length), d = new DataView(b.buffer);
  b[0] = 0x50; b[1] = 1; b[2] = cam; b[3] = codec; b[4] = flags; d.setUint16(6, w, true); d.setUint16(8, h, true); d.setUint32(12, seq, true);
  b.set(pl, 16); return b.buffer;
}
const camOf = (buf) => new Uint8Array(buf)[2], seqOf = (buf) => new DataView(buf).getUint32(12, true);
const lastOf = (ws, t) => ws.texts().filter((m) => m.t === t).pop();
const pubKeys = (p) => p.texts().filter((m) => m.t === 'key').map((m) => m.cam);
async function overlay(W) { await W.desk.conf(); const r = await W.desk.fetch(up('https://desk/ov?t=' + W.desk.cfg.token)); assert.equal(r.status, 101); return r.webSocket.peer; }
const b64uJson = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const passBody = (p) => JSON.parse(Buffer.from(p.split('.')[1], 'base64url').toString());

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); process.exitCode = 1; }
}

/* ---- 1. the seats, the names, the settings ---- */
await test('seat maps: the aircraft\'s, with the seats the EFB\'s loadsheet counts (A320 180 in Economy; A321neo 20 in Business 2-2 and 174 in Economy; A350-900 32 in Business 1-2-1 and 261 in Economy 3-3-3); windows A and F, or A and K', () => {
  const seats = (k) => classesOf(k).map((c) => (c.to - c.from + 1) * c.groups.join('').length);
  assert.deepEqual(seats('A320'), [180]); assert.deepEqual(seats('A21N'), [20, 174]); assert.deepEqual(seats('A359'), [32, 261]);
  assert.deepEqual(classesOf('A320').map((c) => [c.c, c.name, c.from, c.to, c.groups.join(' ')]), [['Y', 'Economy', 1, 30, 'ABC DEF']]);
  assert.deepEqual(classesOf('A21N').map((c) => [c.c, c.name, c.from, c.to, c.groups.join(' ')]), [['J', 'Business', 1, 5, 'AC DF'], ['Y', 'Economy', 6, 34, 'ABC DEF']]);
  assert.deepEqual(classesOf('A359').map((c) => [c.c, c.name, c.from, c.to, c.groups.join(' ')]), [['J', 'Business', 1, 8, 'A DG K'], ['Y', 'Economy', 9, 37, 'ABC DEG HJK']]);
  assert.deepEqual(['A320', 'A21N', 'A359'].map(rowCount), [30, 34, 37]);
  assert.deepEqual(['A320', 'A21N', 'A359'].map(winOf), [{ L: 'A', R: 'F' }, { L: 'A', R: 'F' }, { L: 'A', R: 'K' }]);
  /* every class has the windows at its ends and no letter twice (no I or O); the wing and the exits are inside the cabin */
  for (const k of Object.keys(CABINS)) {
    const W = winOf(k), n = rowCount(k), C = CABINS[k];
    for (const c of classesOf(k)) { const s = c.groups.join(''); assert.equal(s[0], W.L, k); assert.equal(s.at(-1), W.R, k); assert.equal(new Set(s).size, s.length, k); assert.equal(/[IO]/.test(s), false, k); }
    assert.ok(C.wing[0] > 1 && C.wing[0] <= C.wing[1] && C.wing[1] < n, k); for (const e of C.exits) assert.ok(e > 1 && e <= n, k + ' exit ' + e);
    assert.equal(C.wide, classesOf(k).at(-1).groups.length === 3, k);
    const o = cabinOut(k); assert.deepEqual([o.id, o.name, o.wide, o.rows, o.win, o.cls, o.wing, o.exits], [k, C.name, C.wide, n, W, classesOf(k), C.wing, C.exits]);
  }
  assert.equal(cabinOut('nope').id, DEF_CABIN); assert.equal(DEF_CABIN, 'A21N');
  const nb = seatsOf('A320'), a21 = seatsOf('A21N'), wb = seatsOf('A359');
  assert.equal(nb.length, 60); assert.deepEqual(nb.slice(0, 4), ['1A', '1F', '2A', '2F']); assert.equal(nb.at(-1), '30F');
  assert.equal(a21.length, 68); assert.equal(a21.at(-1), '34F');
  assert.equal(wb.length, 74); assert.deepEqual(wb.slice(0, 2), ['1A', '1K']); assert.equal(wb.at(-1), '37K');
});

await test('seat maps: the aircraft named picks one (the A350\'s for any widebody, the A320\'s for the A320 and A319, the A321neo\'s for anything else); none named, the one kept', () => {
  const want = { A359: 'A359', A35K: 'A359', 'A350-900': 'A359', a21n: 'A21N', A321: 'A21N', A321NEO: 'A21N', ' a20n ': 'A320', A320: 'A320', A319: 'A320',
    B77W: 'A359', A339: 'A359', B789: 'A359', A388: 'A359', B744: 'A359', B738: 'A21N', C172: 'A21N', '': '', '  ': '' };
  for (const [ac, k] of Object.entries(want)) assert.equal(cabinOf(ac), k, ac);
  assert.equal(cabinOf(null), ''); assert.equal(cabinOf(undefined), '');
  assert.equal(cfgIn({ ac: 'A359' }).layout, 'A359'); assert.equal(cfgIn({ ac: 'A320', layout: 'A359' }).layout, 'A320');
  assert.equal(cfgIn({ ac: '', layout: 'A320' }).layout, 'A320'); assert.equal(cfgIn({ layout: 'wb' }).layout, 'A359'); assert.equal(cfgIn({ layout: 'nb' }).layout, 'A21N');
  assert.equal(cfgIn({}).layout, 'A21N'); assert.equal(cfgIn({ layout: 'B777' }).layout, 'A21N');
  /* admin.js says the same in the Seat map field */
  const src = readFileSync(new URL('../src/admin.js', import.meta.url), 'utf8'), fn = src.match(/function cbCabOf\(ac\)\{[\s\S]*?return"A21N"\}/);
  assert.ok(fn, 'admin.js has cbCabOf'); const cbCabOf = vm.runInNewContext('(' + fn[0] + ')');
  for (const ac of [...Object.keys(want), 'A310', 'A333', 'A346', 'B763', 'B772', 'B788', 'IL96', 'MD11', 'DC10', 'L101', 'A318', 'A19N', 'A18N', 'E190', 'AT76']) assert.equal(cbCabOf(ac), cabinOf(ac), ac);
});

await test('seats: a window seat of the aircraft\'s seat map, with its row, side, class, camera and part of the cabin', () => {
  const a21 = cfgIn({ ac: 'A21N' }), nb = cfgIn({ ac: 'A320' }), wb = cfgIn({ ac: 'A359' });
  const i = seatInfo(' 23a ', a21);
  assert.deepEqual({ seat: i.seat, row: i.row, side: i.side, cls: i.cls, cam: i.cam, zone: i.zone }, { seat: '23A', row: 23, side: 'L', cls: 'Y', cam: 2, zone: 'aft' });
  assert.deepEqual([seatInfo('23F', a21).side, seatInfo('23F', a21).cam], ['R', 3]);
  assert.deepEqual(['1A', '5F', '6A', '34F'].map((s) => seatInfo(s, a21).cls), ['J', 'J', 'Y', 'Y']);
  for (const bad of ['23C', '23K', '1C', '0A', '35A', '023A', 'A23', '', null, undefined, '1AA', '23 A', '-1A', '2.5A', '100A']) assert.equal(seatInfo(bad, a21), null, String(bad));
  assert.equal(seatInfo('31A', nb), null); assert.equal(seatInfo('30F', nb).cls, 'Y');
  assert.equal(seatInfo('37K', wb).side, 'R'); assert.equal(seatInfo('23F', wb), null); assert.equal(seatInfo('38A', wb), null); assert.equal(seatInfo('1D', wb), null);
  assert.deepEqual(['1A', '8K', '9A', '37A'].map((s) => seatInfo(s, wb).cls), ['J', 'J', 'Y', 'Y']);
  assert.equal(seatInfo('7F', cfgIn({ ac: 'A21N', cams: { L: 0, R: 1 } })).cam, 1);
  assert.deepEqual([1, 9, 10, 22, 23, 34].map((r) => zoneOf(r, 'A21N')), ['fwd', 'fwd', 'wing', 'wing', 'aft', 'aft']);
  assert.deepEqual([8, 9, 17, 18].map((r) => zoneOf(r, 'A320')), ['fwd', 'wing', 'wing', 'aft']);
  assert.deepEqual([10, 11, 20, 21].map((r) => zoneOf(r, 'A359')), ['fwd', 'wing', 'wing', 'aft']);
});

await test('seats: each row has its own window (pan, zoom, vignette), the same every time and within bounds, on every seat map', () => {
  for (const k of Object.keys(CABINS)) {
    const looks = new Set(), n = rowCount(k);
    for (let r = 1; r <= n; r++) for (const s of ['L', 'R']) {
      const v = seatView(r, s, k); assert.deepEqual(seatView(r, s, k), v); assert.equal(v.zone, zoneOf(r, k));
      assert.ok(v.panX >= -0.75 && v.panX <= 0.75 && Math.abs(v.panY) <= 0.2 && v.zoom >= 1 && v.zoom < 1.4 && v.vignette > 0.3 && v.vignette < 0.6, k + ' ' + JSON.stringify(v));
      looks.add(JSON.stringify(v));
    }
    assert.ok(looks.size >= n * 2 - 5, k + ': rows look alike: ' + looks.size);
    /* looking out of the left, the forward rows see further aft than the aft rows; on the right it is the other way */
    assert.ok(seatView(2, 'L', k).panX > seatView(n - 2, 'L', k).panX, k); assert.ok(seatView(2, 'R', k).panX < seatView(n - 2, 'R', k).panX, k);
  }
});

await test('names: 12 characters at most, no markup, control, invisible or direction-changing characters', () => {
  assert.equal(nameIn('  Mango  '), 'Mango'); assert.equal(nameIn(null), ''); assert.equal(nameIn(''), '');
  assert.equal(nameIn('<img src=x onerror=alert(1)>').includes('<'), false);
  assert.equal(nameIn('a"b\'c`d&e\\f'), 'abcdef');
  assert.equal(nameIn('ab\u202Ecd\u200Bef\u2066g\uFEFFh\u0007i\u0085j'), 'abcdefghij');
  assert.equal(nameIn('a \n\t b'), 'a b');
  assert.equal(nameIn('靠窗座的乘客一二三四五六七八'), '靠窗座的乘客一二三四五六');
  assert.equal([...nameIn('🛫'.repeat(20))].length, 12);
  assert.equal(nameIn('\u200B\u200B'), '');
});

await test('settings: anything missing or wrong takes its default (off, the A321neo\'s seat map, Cam 3 left and Cam 4 right, 50 seats)', () => {
  const d = cfgIn(undefined);
  assert.deepEqual({ on: d.on, layout: d.layout, cams: d.cams, maxSeats: d.maxSeats, code: d.code, spot: d.spot }, { on: false, layout: 'A21N', cams: { L: 2, R: 3 }, maxSeats: 50, code: '', spot: '' });
  const c = cfgIn({ on: 'yes', layout: 'wb', cams: { L: 9, R: '1' }, maxSeats: 999, flight: 'paw-123', from: 'rctp', to: 'XX', ac: 'a321neo<', spot: '99Z', code: 'bad code' });
  assert.deepEqual({ on: c.on, layout: c.layout, cams: c.cams, maxSeats: c.maxSeats, flight: c.flight, from: c.from, to: c.to, ac: c.ac, spot: c.spot, code: c.code },
    { on: false, layout: 'A21N', cams: { L: 2, R: 1 }, maxSeats: 50, flight: 'PAW123', from: 'RCTP', to: '', ac: 'A321NEO', spot: '', code: '' });
  assert.equal(cfgIn({ spot: '37K' }).spot, '37K'); assert.equal(cfgIn({ spot: '100A' }).spot, '');
  assert.equal(cfgIn({ maxSeats: 12.4 }).maxSeats, 12);
  assert.ok(MAX_SEATS <= GUEST_MAX, 'the cabin never seats more than the relay lets watch');
  assert.equal(chanOf(true, 'PAW0006'), 'cam'); assert.equal(chanOf(false, 'paw0006'), 'pilot:PAW0006'); assert.equal(chanOf(false, ''), 'cam'); assert.equal(chanOf(false, 'bad id'), 'cam');
  const codes = new Set(Array.from({ length: 200 }, newCode));
  assert.equal(codes.size, 200); for (const k of codes) assert.match(k, /^[a-km-np-z2-9]{10}$/);
  assert.equal(codeOk('abc12'), false); assert.equal(codeOk('abc-def'), false); assert.equal(codeOk('a'.repeat(33)), false); assert.equal(codeOk('abcdef'), true);
});

await test('routes: /live/cabin/<code> and its state, claim, leave, ws, qr.svg; nothing else', () => {
  for (const p of ['/live/cabin/abcdef', '/live/cabin/abcdef/', '/live/cabin/abcdef/state', '/live/cabin/abcdef/claim', '/live/cabin/abcdef/leave', '/live/cabin/abcdef/ws', '/live/cabin/abcdef/qr.svg'])
    assert.ok(CABIN_ROUTE.test(p), p);
  for (const p of ['/live/cabin/abc', '/live/cabin/abc-def', '/live/cabin/abcdef/admin', '/live/cabin/abcdef/state/x', '/live/cabin/', '/live/cabins/abcdef', '/live/cabin/abcdef/qrxsvg'])
    assert.equal(CABIN_ROUTE.test(p), false, p);
});

/* ---- 2. the QR code ---- */
/* golden: what segno 1.6.6 (with the spec's padding: segno adds 8 zero bits more when the bits end on a byte) makes of
   these, mask given: each row as hex */
const G_LINK = ['https://efb-api.koz8738.com/live/cabin/23456789ab', 2, 33, '1fc612e7f 104e25441 175373d5d 17580405d 175df1f5d 10510e941 1fd55557f 001353a00 17c3cf57c 120fda26d 0d42f88d6 0c9c9c8df 1b635323b 099f2c7e7 1edff58fa 0183e4cdc 08f3ad1b1 03390636d 0dcb34934 12b372f7e 1ccd0643a 141c393c5 17f88a58e 1337d78be 10d58b5f0 001a9f915 1fc3b9b56 105e1ff1d 175c925fa 175664097 17557c360 104f22e1c 1fdc285e2'];
const G_HELLO = ['hello world', 5, 21, '1fcd7f 105c41 175e5d 17515d 17455d 104a41 1fd57f 001c00 105ace 0ab78c 15edce 1683bc 0f4f1a 001d39 1fc246 104cde 174261 1741d8 174fff 1045bc 1fdb52'];
const rowsOf = (M) => M.map((r) => r.map((x) => (x ? 1 : 0)).join(''));
await test('QR: byte mode, error correction M: the same modules as a reference encoder (a link, version 4; a phrase, version 1)', () => {
  for (const [text, mask, n, hex] of [G_LINK, G_HELLO]) {
    const want = hex.split(' ').map((h) => BigInt('0x' + h).toString(2).padStart(n, '0'));
    assert.deepEqual(rowsOf(qrMatrix(text, mask)), want, text);
  }
});

await test('QR: the version grows with the text (1-10, up to 213 bytes, UTF-8), finders in three corners, any mask; too long is null', () => {
  const size = (t) => { const m = qrMatrix(t); return m ? m.length : 0; };
  assert.equal(size('x'.repeat(14)), 21); assert.equal(size('x'.repeat(15)), 25); assert.equal(size('x'.repeat(213)), 57); assert.equal(size('x'.repeat(214)), 0);
  assert.equal(size('靠'.repeat(5)), 25);   /* 15 bytes */
  const M = qrMatrix('https://efb-api.example/live/cabin/23456789ab'), N = M.length, fin = (r, c) => [0, 1, 2, 3, 4, 5, 6].every((i) => M[r][c + i] && M[r + 6][c + i] && M[r + i][c] && M[r + i][c + 6]) && M[r + 3][c + 3];
  assert.ok(fin(0, 0) && fin(0, N - 7) && fin(N - 7, 0)); assert.ok(M[N - 8][8]);   /* the dark module */
  for (let k = 0; k < 8; k++) assert.equal(qrMatrix('hello world', k).length, 21);
  const svg = qrSvg('https://efb-api.koz8738.com/live/cabin/23456789ab', 5);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 41 41" width="205" height="205" /); assert.match(svg, /<path d="M\d/); assert.ok(svg.endsWith('</svg>'));
  assert.equal(qrSvg('x'.repeat(300)), null);
});

/* ---- 3. the cabin: closed, opened, its link ---- */
await test('closed (the default): the page shows, the state says off, a claim is turned away (403); the link has its code from the start', async () => {
  const W = mkWorld(), a = (await director(W)).j, v = viewer();
  assert.match(a.cfg.code, /^[a-km-np-z2-9]{10}$/); assert.equal(a.cfg.on, false); assert.equal(a.path, '/live/cabin/' + a.cfg.code);
  assert.deepEqual({ count: a.count, maxSeats: a.maxSeats, limit: a.limit, seats: a.seats }, { count: 0, maxSeats: 50, limit: 50, seats: [] });
  assert.equal((await director(W)).j.cfg.code, a.cfg.code, 'kept');
  const pg = await call(W, v); assert.equal(pg.status, 200); assert.equal(await pg.text(), CABIN_HTML);
  const s = await stateOf(W, v); assert.equal(s.status, 200);
  assert.deepEqual({ on: s.j.on, active: s.j.active, mine: s.j.mine, count: s.j.count, seats: s.j.seats, fl: s.j.fl }, { on: false, active: false, mine: null, count: 0, seats: {}, fl: null });
  const c = await claim(W, v, '23A', 'Mango'); assert.equal(c.status, 403); assert.match(c.j.error, /closed/);
  assert.equal((await windowRaw(W, v, 'bp.x.y')).webSocket.peer.closed.code, 4001);
});

await test('a wrong code: the page is a 404 page of its own, state, claim, leave and qr.svg 404, the window closed 4004', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), bad = 'zzzzzz2345';
  const pg = await call(W, v, '', { code: bad }); assert.equal(pg.status, 404); assert.match(pg.headers.get('Content-Type'), /text\/html/);
  const body = await pg.text(); assert.match(body, /This boarding link is not valid/); assert.equal(body.includes('<script'), false);
  assert.match(body, /^<!doctype html><html lang="en">/); assert.equal(/[\u4e00-\u9fff]/.test(body), false, 'no Chinese on the 404 page');
  assert.match(body, /<path id="plr" d="M1833\.036 371\.165 /); assert.match(body, /<svg class="star" viewBox="0 0 3804 3906" role="img" aria-label="Polaris Airways"><use href="#plr"\/><\/svg>/);
  assert.equal((await call(W, v, 'state', { code: bad })).status, 404);
  assert.equal((await call(W, v, 'claim', { code: bad, method: 'POST', body: { seat: '1A' } })).status, 404);
  assert.equal((await call(W, v, 'leave', { code: bad, method: 'POST', body: {} })).status, 404);
  assert.equal((await call(W, v, 'qr.svg', { code: bad })).status, 404);
  const r = await cabinPublic(up(ORIGIN + '/live/cabin/' + bad + '/ws?pass=x', { Origin: ORIGIN }), new URL(ORIGIN + '/live/cabin/' + bad + '/ws?pass=x'), W.env);
  assert.equal(r.status, 101); assert.equal(r.webSocket.peer.closed.code, 4004);
  /* the route itself turns away what is not a code */
  const u = new URL(ORIGIN + '/live/cabin/x'); assert.equal((await cabinPublic(new Request(u), u, W.env)).status, 404);
  assert.equal(Object.keys((await director(W)).j.seats).length, 0);
});

await test('the director sets it up: flight, route, aircraft (and with it the seat map: a layout sent is not taken), window cameras, seats open; wrong ones are 400 and change nothing', async () => {
  const W = mkWorld(), a = await open(W, { ac: 'A359', layout: 'A320', cams: { L: 0, R: 1 }, maxSeats: 12 });
  assert.deepEqual({ ...a.cfg, code: 'x', at: 0 }, { on: true, code: 'x', flight: 'PAW123', from: 'RCTP', to: 'RJAA', ac: 'A359', layout: 'A359', cams: { L: 0, R: 1 }, maxSeats: 12, spotlight: '', spotlightName: '', by: 'dir@p.test', at: 0 });
  assert.deepEqual(a.cabin, cabinOut('A359')); assert.deepEqual(Object.keys(a.cabins), ['A320', 'A21N', 'A359']); assert.deepEqual(a.cabins.A21N, cabinOut('A21N'));
  assert.equal(a.cfg.at, NOW);
  for (const [body, re] of [[{ from: 'XX' }, /airport/], [{ to: 'TOOLONG' }, /airport/], [{ cams: { L: 7 } }, /Cam 1 to Cam 4/], [{ cams: { R: -1 } }, /Cam 1 to Cam 4/], [{ cams: { L: 'x' } }, /Cam 1 to Cam 4/], [{ maxSeats: 0 }, /1 to 50/], [{ maxSeats: 'many' }, /1 to 50/]]) {
    const r = await director(W, { op: 'cfg', ...body }); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.j.error, re);
  }
  assert.deepEqual((await director(W)).j.cfg.cams, { L: 0, R: 1 });
  assert.equal((await director(W, { op: 'cfg', maxSeats: 999 })).j.cfg.maxSeats, 50);
  assert.equal((await director(W, { op: 'nope' })).status, 400);
  /* kept: a new object over the same storage reads it back */
  W.hibernate(); const b = (await director(W)).j.cfg;
  assert.deepEqual([b.on, b.layout, b.cams.L, b.maxSeats, b.code], [true, 'A359', 0, 50, a.cfg.code]);
  const s = (await stateOf(W, viewer())).j;
  assert.deepEqual({ on: s.on, active: s.active, flight: s.flight, from: s.from, to: s.to, ac: s.ac, layout: s.layout, rows: s.rows, letters: s.letters, win: s.win, maxSeats: s.maxSeats },
    { on: true, active: true, flight: 'PAW123', from: 'RCTP', to: 'RJAA', ac: 'A359', layout: 'A359', rows: 37, letters: 'ABCDEGHJK', win: { L: 'A', R: 'K' }, maxSeats: 50 });
  assert.deepEqual(s.cabin, cabinOut('A359'));
  /* the aircraft left empty keeps the seat map; another type changes it */
  assert.equal((await director(W, { op: 'cfg', ac: '' })).j.cfg.layout, 'A359');
  assert.equal((await director(W, { op: 'cfg', ac: 'A20N' })).j.cfg.layout, 'A320');
});

/* ---- 4. taking a seat ---- */
await test('claim: a seat and a nickname; a boarding pass (bp.<payload>.<sig>) for it; everyone sees the seat taken (no ids), the network is never kept', async () => {
  const W = mkWorld(); await open(W); const v = viewer({ ip: '198.51.100.23' }), o = viewer();
  const c = await claim(W, v, '23a', ' Mango<3 ');
  assert.equal(c.status, 200); assert.equal(c.j.ok, true); assert.equal(c.j.seat, '23A'); assert.equal(c.j.moved, null);
  const m = c.j.mine;
  assert.deepEqual({ seat: m.seat, name: m.name, side: m.side, row: m.row, zone: m.zone, cls: m.cls }, { seat: '23A', name: 'Mango3', side: 'L', row: 23, zone: 'aft', cls: 'Y' });
  const sv = seatView(23, 'L', 'A21N'); assert.deepEqual([m.panX, m.panY, m.zoom, m.vignette], [sv.panX, sv.panY, sv.zoom, sv.vignette]);
  assert.match(m.pass, /^bp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  const pb = passBody(m.pass); assert.deepEqual(Object.keys(pb).sort(), ['c', 'e', 'p', 's', 'st']);
  assert.equal(pb.c, W.code); assert.equal(pb.st, '23A'); assert.equal(pb.e, Math.floor(NOW / 1000) + PASS_S);
  const s = (await stateOf(W, o)).j;
  assert.deepEqual(s.seats, { '23A': { name: 'Mango3', at: NOW } }); assert.equal(s.count, 1); assert.equal(s.mine, null);
  const st = JSON.stringify(W.cabinCtx.store.get('st'));
  assert.equal(st.includes('198.51.100.23'), false, 'the address itself is never kept'); assert.match(st, /"iph":"[A-Za-z0-9_-]{16}"/);
  /* the director sees who sits where */
  const a = (await director(W)).j; assert.equal(a.count, 1);
  assert.deepEqual(a.seats[0], { seat: '23A', name: 'Mango3', at: NOW, seen: NOW, side: 'L', row: 23, zone: 'aft', cls: 'Y' });
  /* the viewer's own phone: by its cookie, or by its pass */
  assert.equal((await stateOf(W, v, '')).j.mine.seat, '23A');
  assert.equal((await stateOf(W, { ...v, cid: '' }, m.pass)).j.mine.seat, '23A');
});

await test('two viewers, one seat: the second is 409 (also at the same instant); twenty at once on "random" get twenty seats', async () => {
  const W = mkWorld(); await open(W); const a = viewer(), b = viewer();
  assert.equal((await claim(W, a, '12F', 'A')).status, 200);
  const t = await claim(W, b, '12F', 'B'); assert.equal(t.status, 409); assert.equal(t.j.taken, true); assert.match(t.j.error, /12F/); assert.equal(t.j.seats['12F'].name, 'A');
  const [x, y] = [viewer(), viewer()], r = await Promise.all([claim(W, x, '5A', 'X'), claim(W, y, '5A', 'Y')]);
  assert.deepEqual(r.map((q) => q.status).sort(), [200, 409]);
  const many = Array.from({ length: 20 }, () => viewer()), rr = await Promise.all(many.map((v) => claim(W, v, 'random', 'R')));
  assert.ok(rr.every((q) => q.status === 200)); assert.equal(new Set(rr.map((q) => q.j.seat)).size, 20);
  const s = (await stateOf(W, viewer())).j; assert.equal(s.count, 22); assert.equal(Object.keys(s.seats).length, 22);
  assert.equal((await claim(W, viewer(), '23C')).status, 400); assert.equal((await claim(W, viewer(), '35A')).status, 400); assert.equal((await claim(W, viewer(), '1C')).status, 400);
});

await test('one seat a viewer: another moves them (the old seat frees, their old window closes 4004, the old pass stops); L, R and random', async () => {
  const W = mkWorld(); await open(W); const v = viewer();
  await claim(W, v, '23A', 'Mango'); const p1 = v.pass;
  const w1 = await windowOf(W, v);
  assert.equal(w1.closed, null); assert.deepEqual(w1.texts()[0], { t: 'hello', role: 'guest', cam: 2, live: false, codec: '', w: 0, h: 0 });
  const m = await claim(W, v, '5F');
  assert.equal(m.status, 200); assert.deepEqual([m.j.seat, m.j.moved, m.j.mine.name, m.j.count, m.j.seats['23A']], ['5F', '23A', 'Mango', 1, undefined]);
  assert.deepEqual(w1.closed, { code: 4004, reason: GUEST_GONE });
  assert.equal((await windowRaw(W, v, p1)).webSocket.peer.closed.code, 4004);
  const w2 = await windowOf(W, v); assert.equal(w2.closed, null); assert.equal(w2.texts()[0].cam, 3);
  const L = await claim(W, v, 'L'); assert.equal(L.j.mine.side, 'L'); assert.equal(L.j.moved, '5F');
  const R = await claim(W, v, 'r'); assert.equal(R.j.mine.side, 'R');
  const same = await claim(W, v, R.j.seat, 'Kiwi'); assert.equal(same.j.moved, null); assert.equal(same.j.mine.name, 'Kiwi');
  assert.equal((await stateOf(W, viewer())).j.count, 1);
  /* no cookie: the network is the viewer (and the page is given a cookie with its first claim) */
  const n = viewer({ cookie: false }), nc = await claim(W, n, '2A', 'NoCookie');
  assert.equal(nc.status, 200); assert.match(nc.r.headers.get('Set-Cookie'), /^pcab=[A-Za-z0-9_-]{24}; Path=\/live\/cabin\/; Max-Age=172800; HttpOnly; Secure; SameSite=Lax$/);
  assert.equal((await stateOf(W, n, '')).j.mine.seat, '2A');
});

await test('50 seats at most (409 "full", boarding no longer active); someone seated may still move; the director may open fewer', async () => {
  const W = mkWorld(); await open(W); const vs = Array.from({ length: 50 }, () => viewer());
  for (const v of vs) assert.equal((await claim(W, v, 'random', 'P')).status, 200);
  const s = (await stateOf(W, viewer())).j; assert.deepEqual([s.count, s.maxSeats, s.active], [50, 50, false]);
  for (const seat of ['random', 'L', seatsOf('nb').find((k) => !s.seats[k])]) {
    const f = await claim(W, viewer(), seat); assert.equal(f.status, 409, seat); assert.equal(f.j.full, true); assert.match(f.j.error, /50 \/ 50/);
  }
  const free = seatsOf('nb').find((k) => !s.seats[k]), mv = await claim(W, vs[0], free); assert.equal(mv.status, 200); assert.equal(mv.j.count, 50);
  await leaveSeat(W, vs[1]); assert.equal((await claim(W, viewer(), 'random')).status, 200);
  const W2 = mkWorld(); await open(W2, { maxSeats: 3 });
  for (let k = 0; k < 3; k++) assert.equal((await claim(W2, viewer(), 'random')).status, 200);
  const g = await claim(W2, viewer(), 'random'); assert.equal(g.status, 409); assert.match(g.j.error, /3 \/ 3/);
});

await test('one network holds 4 seats at most (429); claims are 8 at once, then one every 4 s, a network', async () => {
  const W = mkWorld(); await open(W); const ip = '203.0.113.9';
  for (let k = 0; k < IP_SEATS; k++) assert.equal((await claim(W, viewer({ ip }), 'random')).status, 200);
  const x = await claim(W, viewer({ ip }), 'random'); assert.equal(x.status, 429); assert.match(x.j.error, /4 window seats/);
  const v = viewer(); for (let k = 0; k < 8; k++) assert.equal((await claim(W, v, k % 2 ? 'L' : 'R')).status, 200);
  const r = await claim(W, v, 'L'); assert.equal(r.status, 429); assert.match(r.j.error, /Too many/); assert.equal(r.r.headers.get('Retry-After'), '10');
  NOW += 4000; assert.equal((await claim(W, v, 'L')).status, 200);
});

/* ---- 5. seats freed: not seen, left, reset, closed, the cameras or the layout changed, a new link ---- */
await test('a seat not seen for 10 minutes is freed (its window closed 4004); one the page keeps asking about stays', async () => {
  const W = mkWorld(); await open(W); const a = viewer(), b = viewer();
  await claim(W, a, '3A', 'Idle'); await claim(W, b, '4F', 'Here');
  const wa = await windowOf(W, a), wb = await windowOf(W, b);
  for (let k = 0; k < 3; k++) { NOW += 4 * 60_000; await stateOf(W, b); }   /* 12 minutes: b's page asked every 4 */
  assert.deepEqual(wa.closed, { code: 4004, reason: GUEST_GONE }); assert.equal(wb.closed, null);
  const s = (await stateOf(W, b)).j; assert.deepEqual(Object.keys(s.seats), ['4F']); assert.equal(s.mine.seat, '4F');
  assert.equal((await stateOf(W, a)).j.mine, null);
  assert.equal((await windowRaw(W, a)).webSocket.peer.closed.code, 4004);
  assert.ok(IDLE_MS === 600_000);
});

await test('the alarm (every minute while open): frees the seats not seen, closes any window without a seat, and comes again', async () => {
  const W = mkWorld(); await open(W); const a = viewer(), b = viewer();
  await claim(W, a, '3A'); await claim(W, b, '4F'); const wa = await windowOf(W, a), wb = await windowOf(W, b);
  assert.ok(W.cabinCtx.storage.alarm > NOW);
  const stray = await guest(W, 2, pidN(1));   /* a window whose seat went while it opened */
  NOW += 6 * 60_000; await stateOf(W, b); NOW += 5 * 60_000;
  await W.cabin.alarm();
  assert.equal(wa.closed.code, 4004); assert.equal(wb.closed, null); assert.equal(stray.closed.code, 4004);
  assert.deepEqual(Object.keys(W.cabinCtx.store.get('st').seats), ['4F']);
  assert.equal(W.cabinCtx.storage.alarm, NOW + 60_000);
  /* closed and empty: the alarm stops */
  await director(W, { op: 'cfg', on: false }); W.cabinCtx.storage.alarm = null; await W.cabin.alarm(); assert.equal(W.cabinCtx.storage.alarm, null);
});

await test('leave: the seat frees and its window closes (4004); leaving again is fine; a stranger cannot make anyone leave', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), o = viewer();
  await claim(W, v, '9A', 'Bye'); const w = await windowOf(W, v);
  const s = await leaveSeat(W, o); assert.deepEqual(s.j, { ok: true, seat: null });
  assert.equal(w.closed, null);
  const l = await leaveSeat(W, v); assert.deepEqual(l.j, { ok: true, seat: '9A' }); assert.deepEqual(w.closed, { code: 4004, reason: GUEST_GONE });
  assert.deepEqual((await leaveSeat(W, v)).j, { ok: true, seat: null });
  assert.equal((await stateOf(W, o)).j.count, 0);
});

await test('reset: every seat freed, every window closed (4004), every pass ended; staff pages on the relay untouched', async () => {
  const W = mkWorld(); await open(W); const vs = [viewer(), viewer(), viewer()], ws = [];
  for (const v of vs) { await claim(W, v, 'random'); ws.push(await windowOf(W, v)); }
  const dir = await staff(W, 'dir'), view = await staff(W, 'view'), old = vs[0].pass;
  const r = await director(W, { op: 'reset' }); assert.equal(r.status, 200); assert.equal(r.j.count, 0);
  for (const w of ws) assert.deepEqual(w.closed, { code: 4004, reason: GUEST_GONE });
  assert.equal(dir.closed, null); assert.equal(view.closed, null);
  assert.equal((await stateOf(W, vs[0], old)).j.mine, null);
  assert.equal((await windowRaw(W, vs[0], old)).webSocket.peer.closed.code, 4004);
  assert.equal((await claim(W, viewer(), '1A')).status, 200, 'open again at once');
});

await test('turned off: the seats go, the windows close (4004), claims are 403; turned on again: a new session (old passes stay dead)', async () => {
  const W = mkWorld(); await open(W); const v = viewer(); await claim(W, v, '7A'); const w = await windowOf(W, v), old = v.pass;
  const off = await director(W, { op: 'cfg', on: false }); assert.equal(off.j.cfg.on, false); assert.equal(off.j.count, 0);
  assert.equal(w.closed.code, 4004);
  assert.equal((await claim(W, viewer(), '1A')).status, 403);
  const g = await windowRaw(W, v, old); assert.equal(g.webSocket.peer.closed.code, 4004);
  await open(W); v.pass = old;
  assert.equal((await stateOf(W, v, old)).j.mine, null);
  assert.equal((await windowRaw(W, v, old)).webSocket.peer.closed.code, 4004);
});

await test('the window cameras changed: every window closes 4012 (and connects again to its new camera); the seat map changed: the seats it does not have go', async () => {
  const W = mkWorld(); await open(W); const a = viewer(), b = viewer();
  await claim(W, a, '10A'); await claim(W, b, '11F'); const wa = await windowOf(W, a), wb = await windowOf(W, b);
  await director(W, { op: 'cfg', cams: { L: 0 } });
  assert.deepEqual(wa.closed, { code: 4012, reason: GUEST_MOVED }); assert.deepEqual(wb.closed, { code: 4012, reason: GUEST_MOVED });
  assert.equal((await windowOf(W, a)).texts()[0].cam, 0); assert.equal((await windowOf(W, b)).texts()[0].cam, 3);
  /* the same cameras again: nothing closes */
  const wa2 = W.relay().guests().find((g) => g.att.pid === passBody(a.pass).p);
  await director(W, { op: 'cfg', cams: { L: 0, R: 3 }, flight: 'PAW124' }); assert.equal(wa2.closed, null);
  /* a layout sent alone changes nothing */
  assert.deepEqual((await director(W, { op: 'cfg', layout: 'wb' })).j.seats.map((s) => s.seat), ['10A', '11F']);
  /* to the A350: the F seats are not windows any more */
  const r = await director(W, { op: 'cfg', ac: 'A359' }); assert.deepEqual(r.j.seats.map((s) => s.seat), ['10A']);
  assert.equal(W.relay().guests().length, 1);
  assert.equal((await stateOf(W, b, '')).j.mine, null); assert.equal((await claim(W, b, '11K')).status, 200);
  /* to the A320 (30 rows): row 34 is not there; 10A stays, now in Economy over the wing */
  const c = viewer(); await claim(W, c, '34A'); assert.equal((await director(W, { op: 'cfg', ac: 'A320' })).j.seats.map((s) => s.seat).join(), '10A');
  const m = (await stateOf(W, a, '')).j.mine; assert.deepEqual([m.seat, m.cls, m.zone], ['10A', 'Y', 'wing']);
});

await test('a new link (op "code"): the old code is 404, its passes end and its windows close; the new one works', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), was = W.code;
  await claim(W, v, '1A'); const w = await windowOf(W, v), old = v.pass;
  const r = await director(W, { op: 'code' }); assert.notEqual(r.j.cfg.code, was); assert.equal(r.j.cfg.on, true); assert.equal(r.j.count, 0);
  assert.equal(w.closed.code, 4004);
  assert.equal((await call(W, v, 'state', { code: was })).status, 404);
  assert.equal((await windowRaw(W, v, old)).webSocket.peer.closed.code, 4004);
  assert.equal((await claim(W, viewer(), '1A')).status, 200);
});

/* ---- 6. the spotlight: one seat on the overlay in OBS ---- */
await test('spotlight: the director puts a seat on the overlay (WINDOW VIEW · SEAT 23A · name); it goes when the seat does; an empty seat is 404', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), ov = await overlay(W);
  assert.equal(ov.texts()[0].t, 'ov'); assert.equal(ov.texts()[0].spot, null);
  await claim(W, v, '23A', 'Mango');
  assert.equal((await director(W, { op: 'spotlight', seat: '24A' })).status, 404);
  const r = await director(W, { op: 'spotlight', seat: '23a' }); assert.equal(r.status, 200); assert.equal(r.j.cfg.spotlight, '23A');
  const sp = lastOf(ov, 'spot'); assert.deepEqual({ ...sp.spot, at: 0 }, { seat: '23A', name: 'Mango', side: 'L', at: 0 });
  assert.deepEqual({ ...W.deskCtx.store.get('spot'), at: 0 }, { seat: '23A', name: 'Mango', side: 'L', at: 0 });
  assert.deepEqual((await stateOf(W, viewer())).j.spotlight, { seat: '23A', name: 'Mango' });
  /* a new overlay (OBS restarted) shows it at once */
  const ov2 = await overlay(W); assert.equal(ov2.texts()[0].spot.seat, '23A');
  /* renamed: off the overlay (the director chose the old nickname); on again with the new one */
  ov.clear(); await claim(W, v, '23A', 'Kiwi'); assert.deepEqual(lastOf(ov, 'spot'), { t: 'spot', spot: null });
  await director(W, { op: 'spotlight', seat: '23A' }); assert.equal(lastOf(ov, 'spot').spot.name, 'Kiwi');
  /* moved away: off the overlay */
  ov.clear(); await claim(W, v, '2F'); assert.deepEqual(lastOf(ov, 'spot'), { t: 'spot', spot: null }); assert.equal(W.deskCtx.store.get('spot'), null);
  await director(W, { op: 'spotlight', seat: '2F' }); ov.clear(); await leaveSeat(W, v); assert.equal(lastOf(ov, 'spot').spot, null);
  /* '' takes it off; the cabin closed takes it off */
  const u = viewer(); await claim(W, u, '30F', 'Z'); await director(W, { op: 'spotlight', seat: '30F' }); ov.clear();
  await director(W, { op: 'spotlight', seat: '' }); assert.equal(lastOf(ov, 'spot').spot, null);
  await director(W, { op: 'spotlight', seat: '30F' }); ov.clear(); await director(W, { op: 'reset' }); assert.equal(lastOf(ov, 'spot').spot, null);
  /* the desk's own: a wrong seat is none */
  const d = await (await W.desk.fetch(new Request('https://desk/spot', { method: 'POST', body: JSON.stringify({ spot: { seat: '<b>', name: 'x' } }) }))).json(); assert.equal(d.spot, null);
});

/* ---- 7. the boarding pass and the window ---- */
await test('boarding pass: a forged, foreign or garbled pass is 4001 at the window and names no seat; an expired one 4001 (the page asks for a fresh one)', async () => {
  const W = mkWorld(); await open(W); const a = viewer(), b = viewer(), s = viewer();
  await claim(W, a, '23A', 'A'); await claim(W, b, '24F', 'B');
  const [, pl, sig] = a.pass.split('.'), forged = 'bp.' + b64uJson({ ...passBody(a.pass), st: '24F', p: passBody(b.pass).p }) + '.' + sig;
  for (const p of [forged, 'bp.' + pl + '.' + 'A'.repeat(43), 'bp.x.y', 'garbage', 'bp.' + pl, a.pass + 'x']) {
    const r = await windowRaw(W, s, p); assert.equal(r.webSocket.peer.closed.code, 4001, p); assert.equal(r.webSocket.peer.closed.reason, CABIN_PASS);
    assert.equal((await stateOf(W, s, p)).j.mine, null, 'state names no seat for ' + p);
  }
  /* signed by another cabin (another key) */
  const W2 = mkWorld(); await open(W2); const f = await W2.cabin.sign(passBody(a.pass));
  assert.equal((await windowRaw(W, s, f)).webSocket.peer.closed.code, 4001);
  /* expired: the seat kept (the page asks by its cookie), the old pass no good after 30 minutes */
  const old = a.pass; for (let k = 0; k < 7; k++) { NOW += 5 * 60_000; await stateOf(W, a, ''); }
  assert.equal((await windowRaw(W, a, old)).webSocket.peer.closed.code, 4001);
  assert.equal((await windowOf(W, a)).closed, null, 'its fresh pass opens the window');
  assert.equal(CABIN_GONE, GUEST_GONE);
});

await test('the window: WebSocket only (426), from the page\'s own origin only (403); Option A: the pilot\'s channel when Broadcast has no Polaris Cam of its own', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W); const v = viewer(); await claim(W, v, '23A');
  const u = ORIGIN + '/live/cabin/' + W.code + '/ws?pass=' + v.pass;
  assert.equal((await cabinPublic(new Request(u), new URL(u), W.env)).status, 426);
  assert.equal((await windowRaw(W, v, v.pass, { Origin: 'https://evil.example' })).status, 403);
  const w = await windowOf(W, v); assert.equal(w.closed, null);
  assert.ok(W.relay('pilot:PAW0006').guests().includes(w), 'on the pilot\'s channel');
  assert.deepEqual((await director(W)).j.chans, ['pilot:PAW0006']);
  /* Broadcast's own Polaris Cam on: windows opened now watch it */
  await pubOn(W, 'cam', { mode: 'jpeg', cams: [{ i: 2, w: 1280, h: 720 }] });
  const w2 = await windowOf(W, v); assert.ok(W.relay('cam').guests().includes(w2));
  assert.deepEqual(w2.texts()[0], { t: 'hello', role: 'guest', cam: 2, live: true, codec: 'jpeg', w: 1280, h: 720 });
  assert.deepEqual((await director(W)).j.chans.sort(), ['cam', 'pilot:PAW0006']);
  /* a reset closes the windows on every channel used */
  const v2 = viewer(); await claim(W, v2, '1F'); const old = W.relay('pilot:PAW0006').guests().length;
  await director(W, { op: 'reset' }); assert.equal(w2.closed.code, 4004); assert.equal(W.relay('cam').guests().length, 0); assert.equal(W.relay('pilot:PAW0006').guests().length, 0); assert.ok(old >= 0);
});

await test('claim and leave: JSON from the page\'s own origin only (cross-site 403, not JSON 415, too large 413, not POST 405)', async () => {
  const W = mkWorld(); await open(W); const v = viewer();
  const r1 = await call(W, v, 'claim', { method: 'POST', body: { seat: '1A' }, headers: { Origin: 'https://evil.example' } }); assert.equal(r1.status, 403);
  const r2 = await call(W, v, 'claim', { method: 'POST', body: { seat: '1A' }, headers: { Origin: null, 'Sec-Fetch-Site': 'cross-site' } }); assert.equal(r2.status, 403);
  const r3 = await call(W, v, 'claim', { method: 'POST', body: { seat: '1A' }, headers: { 'Content-Type': 'text/plain' } }); assert.equal(r3.status, 415);
  const r4 = await call(W, v, 'claim', { method: 'POST', body: { seat: '1A', name: 'x'.repeat(3000) } }); assert.equal(r4.status, 413);
  const r5 = await call(W, v, 'claim', { method: 'POST', body: '[1]' }); assert.equal(r5.status, 400);
  assert.equal((await call(W, v, 'claim')).status, 405);
  assert.equal((await call(W, v, 'leave', { method: 'POST', body: {}, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(W, v, 'state', { method: 'POST', body: {} })).status, 405);
  assert.equal((await stateOf(W, viewer())).j.count, 0, 'none of them took a seat');
});

await test('the page: no sign-in, a cabin cookie (HttpOnly, Secure, SameSite=Lax, /live/cabin/), locked down (CSP, noindex, no referrer); qr.svg of its link', async () => {
  const W = mkWorld(); await director(W); const n = viewer({ cookie: false }), v = viewer();
  const p = await call(W, n); assert.equal(p.status, 200);
  assert.match(p.headers.get('Set-Cookie'), /^pcab=[A-Za-z0-9_-]{24}; Path=\/live\/cabin\/; Max-Age=172800; HttpOnly; Secure; SameSite=Lax$/);
  const csp = p.headers.get('Content-Security-Policy');
  for (const d of ["default-src 'none'", "connect-src 'self' wss://efb-api.example", "base-uri 'none'", "form-action 'none'", 'frame-ancestors ']) assert.ok(csp.includes(d), d);
  assert.equal(p.headers.get('X-Robots-Tag'), 'noindex'); assert.equal(p.headers.get('Referrer-Policy'), 'no-referrer'); assert.equal(p.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal((await call(W, v)).headers.get('Set-Cookie'), null, 'a page with its cookie gets no new one');
  assert.equal((await call(W, v, '', { method: 'HEAD' })).status, 200);
  assert.equal((await call(W, v, '', { method: 'POST', body: {} })).status, 405);
  const q = await call(W, v, 'qr.svg'); assert.equal(q.status, 200); assert.equal(q.headers.get('Content-Type'), 'image/svg+xml');
  assert.equal(await q.text(), qrSvg(ORIGIN + '/live/cabin/' + W.code));
  /* not set up on the server: said so */
  const u = new URL(ORIGIN + '/live/cabin/' + W.code + '/state'); assert.equal((await cabinPublic(new Request(u), u, {})).status, 503);
});

await test('state: the flight\'s altitude and speed from the desk while open (a minute old at most); the seats and passes outlive the object leaving memory', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W); const v = viewer();
  W.desk.pc = { fl: { alt: 35012.4, gs: 451.6 }, ph: 'cruise', flAt: NOW };
  await claim(W, v, '15A', 'Wing');
  assert.deepEqual((await stateOf(W, v)).j.fl, { alt: 35012, gs: 452, ph: 'cruise' });
  NOW += 61_000; assert.equal((await stateOf(W, v)).j.fl, null, 'too old');
  W.hibernate();
  const s = (await stateOf(W, v)).j; assert.equal(s.mine.seat, '15A'); assert.equal(s.mine.zone, 'wing');
  assert.equal((await windowOf(W, v)).closed, null, 'the pass still opens the window');
  const W2 = mkWorld({ noDesk: true }); await open(W2); assert.equal((await stateOf(W2, viewer())).j.fl, null);
});

await test('requests are limited a network (state: 120 at once, then 5 a second); one network\'s limit is not another\'s', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), o = viewer();
  let n = 0; for (let k = 0; k < 130; k++) if ((await call(W, v, 'state')).status === 200) n++;
  assert.equal(n, 120);
  const r = await call(W, v, 'state'); assert.equal(r.status, 429); assert.equal(r.headers.get('Retry-After'), '10');
  assert.equal((await call(W, o, 'state')).status, 200);
  NOW += 1000; assert.equal((await call(W, v, 'state')).status, 200);
});

/* ---- 7b. the review's fixes: the spotlight's nickname, a pilot's channel while the desk is off, the windows following
   Broadcast's source (4002), the page itself, rate limits (4028), seats kept across the object leaving memory ---- */

/* the window page itself, run as a phone runs it: its script in a context of its own, the DOM stood in for (what it
   reads and writes, by selector), fetch and WebSocket to this world (the page's socket is the relay's guest, or the
   refusal), its timers on the test's clock (P.run(ms)), and WebCodecs stood in for when asked */
const PAGE_JS = [...CABIN_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
const ownerOf = (W, srv) => { for (const [ch, o] of W.relays) if (o.ctx.getWebSockets().includes(srv)) return { ch, relay: o.relay }; return null; };
async function page(W, v, { webcodecs = false, ext = null, audio = false } = {}) {
  const P = { sockets: [], drawn: 0, decoders: [], errors: [], reloads: 0, timers: [], tid: 0, pending: new Set(), drawCalls: [], ctxs: [], audios: [], ext: [], paths: [] };
  const els = new Map(), HIDDEN = new Set(['#drawer', '#live', '#closed', '#board', '#seated', '#pMap', '#pAud', '#pDin', '#pGame', '#audOn', '#plC', '#g2K', '#tvW', '#tvX', '#tvGo']), on = {};
  /* a canvas's 2D context: drawImage counted (the window), every other call kept by name (the Flight Map) */
  const ctx2d = () => new Proxy({ drawImage: () => { P.drawn++; } }, {
    get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? (...a) => { P.drawCalls.push([k, ...a]); } : t[k]),
    set: (t, k, x) => { t[k] = x; P.drawCalls.push(['=' + String(k), x]); return true; } });
  const el = (sel) => {
    let e = els.get(sel); if (e) return e;
    const attrs = {}, cls = new Set();
    e = { sel, textContent: '', innerHTML: '', hidden: HIDDEN.has(sel), value: '', disabled: false, className: '', width: 0, height: 0, cls,
      style: { setProperty() {} }, setAttribute: (k, x) => { attrs[k] = String(x); }, getAttribute: (k) => (k in attrs ? attrs[k] : null),
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) }, addEventListener() {}, setPointerCapture() {},
      getBoundingClientRect: () => ({ width: 300, height: 420, top: 0, left: 0 }), getContext: () => ctx2d() };
    els.set(sel, e); return e;
  };
  const track = (p) => { P.pending.add(p); p.then(() => P.pending.delete(p), () => P.pending.delete(p)); return p; };
  const later = (fn, ms, every) => { const t = { id: ++P.tid, at: NOW + Math.max(0, +ms || 0), fn, every }; P.timers.push(t); return t.id; };
  const clear = (id) => { P.timers = P.timers.filter((t) => t.id !== id); };
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, x) => { m.set(k, String(x)); }, removeItem: (k) => { m.delete(k); } }; };
  const fetch = (path, o = {}) => track((async () => {
    /* another site (the Polaris Sound playlist): ext answers, or the network is down */
    if (/^https?:/.test(path)) { P.ext.push({ url: path, o }); if (!ext) throw new TypeError('Failed to fetch'); return ext(path, o); }
    P.paths.push((o.method || 'GET') + ' ' + path);
    const h ={ 'CF-Connecting-IP': v.ip, ...(o.headers || {}) }; if (v.cid) h.Cookie = 'pcab=' + v.cid;
    if (o.method === 'POST') Object.assign(h, { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' });
    const req = new Request(ORIGIN + path, { method: o.method || 'GET', headers: h, body: o.body });
    const r = await cabinPublic(req, new URL(req.url), W.env);
    const ck = /pcab=([A-Za-z0-9_-]+)/.exec(r.headers.get('Set-Cookie') || ''); if (ck) v.cid = ck[1];
    return r;
  })());
  class WebSocket {
    constructor(url) {
      this.readyState = 0; this.url = url; this.closeCode = 0; this.chan = ''; P.sockets.push(this);
      const u = new URL(url), req = new Request(ORIGIN + u.pathname + u.search, { headers: { Upgrade: 'websocket', Origin: ORIGIN, 'CF-Connecting-IP': v.ip } });
      assert.equal(u.protocol, 'wss:');
      track(cabinPublic(req, new URL(req.url), W.env).then(async (r) => {
        const srv = r.webSocket.peer; this.srv = srv;
        if (srv.closed) return this.fire(srv.closed.code);
        const o = ownerOf(W, srv); this.chan = o ? o.ch : '';
        if (this.readyState === 3) { srv.readyState = 3; if (o) await o.relay.webSocketClose(srv, 1000); return; }
        this.readyState = 1;
        const deliver = (d) => { if (this.readyState === 1 && this.onmessage) try { this.onmessage({ data: d }); } catch (e) { P.errors.push(e); } };
        const queued = srv.sent.slice();
        srv.send = (d) => { MockWS.prototype.send.call(srv, d); deliver(d); };
        srv.close = (code, reason) => { MockWS.prototype.close.call(srv, code, reason); this.fire(code); };
        for (const d of queued) deliver(d);
      }));
    }
    fire(code) { if (this.readyState === 3) return; this.readyState = 3; this.closeCode = code; if (this.onclose) try { this.onclose({ code }); } catch (e) { P.errors.push(e); } }
    send(m) { if (this.readyState !== 1) throw new Error('not open'); const o = ownerOf(W, this.srv); if (o) track(o.relay.webSocketMessage(this.srv, m)); }
    close() {
      if (this.readyState === 3) return; this.readyState = 3; this.closeCode = 1000;
      const s = this.srv; if (s && s.readyState === 1) { const o = ownerOf(W, s); s.readyState = 3; if (o) track(o.relay.webSocketClose(s, 1000)); }
    }
  }
  const sb = { document: { hidden: false, querySelector: el, addEventListener: (t, f) => { on[t] = f; } },
    location: { pathname: '/live/cabin/' + W.code, protocol: 'https:', host: 'efb-api.example', reload: () => { P.reloads++; } },
    sessionStorage: store(), localStorage: store(), fetch, WebSocket, Date, ArrayBuffer, Uint8Array, DataView, Blob, URL, console,
    setTimeout: (f, ms) => later(f, ms, 0), setInterval: (f, ms) => later(f, ms, ms), clearTimeout: clear, clearInterval: clear,
    requestAnimationFrame: (f) => later(f, 16, 0), performance: { now: () => NOW }, devicePixelRatio: 1,
    createImageBitmap: async () => ({ width: 960, height: 540, close() {} }) };
  if (audio) {
    /* Web Audio and <audio>, stood in for: the nodes made and joined, the master gain's level, the context's state */
    const param = () => ({ value: 0, cancelScheduledValues() {}, setValueAtTime(x) { this.value = x; }, setTargetAtTime(x) { this.value = x; } });
    const node = (kind, x) => ({ kind, to: [], started: false, connect(n) { this.to.push(n); }, start() { this.started = true; }, ...x });
    sb.AudioContext = class {
      constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 8000; this.destination = { kind: 'out' }; this.nodes = []; P.ctxs.push(this); }
      add(n) { this.nodes.push(n); return n; }
      createBuffer(ch, n) { const d = Array.from({ length: ch }, () => new Float32Array(n)); return { length: n, getChannelData: (i) => d[i] }; }
      createBufferSource() { return this.add(node('src', { buffer: null, loop: false })); }
      createBiquadFilter() { return this.add(node('biquad', { type: '', frequency: param(), Q: param(), gain: param() })); }
      createGain() { return this.add(node('gain', { gain: param() })); }
      createOscillator() { return this.add(node('osc', { type: 'sine', frequency: param() })); }
      resume() { this.state = 'running'; return Promise.resolve(); }
      suspend() { this.state = 'suspended'; return Promise.resolve(); }
      close() { this.state = 'closed'; return Promise.resolve(); }
    };
    sb.Audio = class {
      constructor() { this.l = {}; this.paused = true; this.src = ''; this.volume = 1; P.audios.push(this); }
      addEventListener(t, f) { this.l[t] = f; } getAttribute(k) { return k === 'src' && this.src ? this.src : null; }
      play() { this.paused = false; if (this.l.play) this.l.play(); return Promise.resolve(); }
      pause() { if (this.paused) return; this.paused = true; if (this.l.pause) this.l.pause(); }
    };
  }
  if (webcodecs) {
    sb.VideoDecoder = class { constructor(o) { this.o = o; this.state = 'unconfigured'; this.decodeQueueSize = 0; this.chunks = []; P.decoders.push(this); } configure(c) { this.codec = c.codec; this.state = 'configured'; } decode(ch) { if (this.state !== 'configured') throw new Error('closed'); this.chunks.push(ch); } close() { this.state = 'closed'; } };
    sb.EncodedVideoChunk = class { constructor(o) { Object.assign(this, o); } };
  }
  sb.window = sb;
  vm.createContext(sb); new vm.Script(PAGE_JS, { filename: 'cabin-page.js' }).runInContext(sb);
  const settle = async () => {
    for (let k = 0; k < 500; k++) {
      if (P.pending.size) { await Promise.allSettled([...P.pending]); continue; }
      await new Promise((r) => setImmediate(r)); if (P.pending.size) continue;
      await new Promise((r) => setImmediate(r)); if (!P.pending.size) return;
    }
  };
  /* the page's clock on by ms: each timer due runs in turn, and what it set off settles before the next */
  P.run = async (ms = 0) => {
    const end = NOW + ms;
    for (;;) {
      await settle();
      const t = P.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0]; if (!t) break;
      NOW = Math.max(NOW, t.at); if (t.every) t.at += t.every; else P.timers.splice(P.timers.indexOf(t), 1);
      try { t.fn(); } catch (e) { P.errors.push(e); }
    }
    NOW = Math.max(NOW, end); await settle();
  };
  const button = (id, seat, inMap, data = {}) => ({ id, disabled: false, getAttribute: (k) => (k === 'data-seat' ? seat || null : k in data ? String(data[k]) : null), closest: (s) => (s === '#map' && inMap ? {} : null) });
  P.click = (id) => on.click({ target: { closest: (s) => (s === 'button' ? button(id) : null) } });
  P.seat = (seat) => on.click({ target: { closest: (s) => (s === 'button' ? button('', seat, true) : null) } });
  /* a button known by its data- (the seatback's): P.tap({ 'data-tab': 'map' }) */
  P.tap = (data, id = '') => on.click({ target: { closest: (s) => (s === 'button' ? button(id, '', false, data) : null) } });
  P.tab = (t) => P.tap({ 'data-tab': t });
  /* a key pressed, on the page or in a field (tagName) */
  P.key = (key, tagName = 'BODY') => { const e = { key, target: { tagName }, prevented: false, preventDefault() { this.prevented = true; } }; on.keydown(e); return e; };
  P.on = on; P.sb = sb; P.el = el; P.ws = () => P.sockets.at(-1);
  return P;
}
function h264({ cam = 2, seq, key = false }) {
  const pl = key ? Uint8Array.of(0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0xac, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0, 0, 0, 1, 0x65, 0x88, 0x84) : Uint8Array.of(0, 0, 0, 1, 0x41, 0x9a, 0x01, 0x02);
  const b = new Uint8Array(16 + pl.length), d = new DataView(b.buffer);
  b[0] = 0x50; b[1] = 1; b[2] = cam; b[3] = 2; b[4] = key ? 1 : 0; d.setUint16(6, 1280, true); d.setUint16(8, 720, true); d.setUint16(10, 33, true); d.setUint32(12, seq, true);
  b.set(pl, 16); return b.buffer;
}

await test('spotlight: the overlay shows the nickname the director chose; the viewer renaming themselves takes the seat off it (no new words on air)', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), ov = await overlay(W);
  await claim(W, v, '23A', 'Mango');
  const a = (await director(W, { op: 'spotlight', seat: '23A' })).j; assert.deepEqual([a.cfg.spotlight, a.cfg.spotlightName], ['23A', 'Mango']);
  assert.equal(lastOf(ov, 'spot').spot.name, 'Mango');
  /* the same nickname again, or none: nothing changes */
  ov.clear(); await claim(W, v, '23A', 'Mango'); await claim(W, v, '23A', ''); assert.equal(lastOf(ov, 'spot'), undefined);
  assert.deepEqual((await stateOf(W, viewer())).j.spotlight, { seat: '23A', name: 'Mango' });
  /* renamed: off the overlay at once (the seat keeps its new nickname, which never reaches OBS) */
  const r = await claim(W, v, '23A', 'Buy my stuff'); assert.equal(r.status, 200); assert.equal(r.j.mine.name, 'Buy my stuff'); assert.equal(r.j.spotlight, null);
  assert.deepEqual(lastOf(ov, 'spot'), { t: 'spot', spot: null }); assert.equal(W.deskCtx.store.get('spot'), null);
  assert.equal(JSON.stringify(ov.texts()).includes('Buy my stuff'), false);
  const d = (await director(W)).j; assert.deepEqual([d.cfg.spotlight, d.cfg.spotlightName, d.seats[0].name], ['', '', 'Buy my stuff']);
  /* the director may put it back, with the nickname they now see */
  await director(W, { op: 'spotlight', seat: '23A' }); assert.equal(lastOf(ov, 'spot').spot.name, 'Buy my stuff');
  /* whatever the seat's nickname becomes, the overlay and the page show the one chosen (kept across memory) */
  W.cabin.seats['23A'].name = 'Sneaky'; await W.cabin.pushSpot();
  assert.equal(lastOf(ov, 'spot').spot.name, 'Buy my stuff'); assert.equal((await stateOf(W, viewer())).j.spotlight.name, 'Buy my stuff');
  W.hibernate(); assert.equal((await director(W)).j.cfg.spotlightName, 'Buy my stuff');
  /* a new overlay (OBS restarted) gets the chosen one too */
  assert.equal((await overlay(W)).texts()[0].spot.name, 'Buy my stuff');
});

await test('desk off: a pilot\'s channel is never opened to the public (the desk keeps its last pilot); on, the windows move there (4002); off again, they leave it', async () => {
  const W = mkWorld({ desk: { on: false, pilot: 'PAW0006' } }); await open(W); const v = viewer();
  const pp = await pubOn(W, 'pilot:PAW0006', { mode: 'jpeg', cams: [{ i: 2, w: 960, h: 540 }] });   /* streaming to Flight Watch only */
  await claim(W, v, '23A');
  const w = await windowOf(W, v);
  assert.equal(w.closed, null); assert.ok(W.relay('cam').guests().includes(w)); assert.equal(W.relay('pilot:PAW0006').guests().length, 0);
  assert.equal(lastOf(pp, 'watch').n, 0, 'the pilot\'s PC is not made to send for the public');
  assert.deepEqual((await director(W)).j.chans, ['cam']);
  for (let k = 0; k < 3; k++) { NOW += 6000; await stateOf(W, v); await W.cabin.alarm(); assert.ok((await windowOf(W, v)).closed === null); }
  assert.equal(W.relay('pilot:PAW0006').guests().length, 0); assert.deepEqual((await director(W)).j.chans, ['cam']);
  assert.deepEqual(await (await W.desk.fetch(new Request('https://desk/cabin'))).json().then((j) => [j.on, j.pilot]), [false, 'PAW0006']);
  /* the desk on: the windows move to the pilot's channel */
  const w1 = W.relay('cam').guests()[0];
  W.desk.cfg.on = true; NOW += 6000; const s1 = (await stateOf(W, v)).j;
  assert.deepEqual(w1.closed, { code: 4002, reason: GUEST_SWITCHED });
  const w2 = await windowOf(W, v); assert.ok(W.relay('pilot:PAW0006').guests().includes(w2)); assert.equal(lastOf(pp, 'watch').n, 1);
  /* the desk off again (its pilot kept): the windows leave the pilot's channel, which no longer counts them */
  W.desk.cfg.on = false; NOW += 6000; const s2 = (await stateOf(W, v)).j;
  assert.deepEqual(w2.closed, { code: 4002, reason: GUEST_SWITCHED }); assert.equal(lastOf(pp, 'watch').n, 0);
  assert.equal(s2.src, s1.src + 1);
  const w3 = await windowOf(W, v); assert.ok(W.relay('cam').guests().includes(w3)); assert.equal(W.relay('pilot:PAW0006').guests().length, 0);
  assert.equal(CABIN_SWITCHED, GUEST_SWITCHED);
});

await test('the windows follow Broadcast\'s source: its own PC on ("cam"), off (the pilot\'s), another streaming pilot; the old channel\'s windows closed 4002, also by the alarm', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W); const a = viewer(), b = viewer();
  await claim(W, a, '3A'); await claim(W, b, '4F');
  const wa = await windowOf(W, a), wb = await windowOf(W, b);
  assert.equal(W.relay('pilot:PAW0006').guests().length, 2);
  const g0 = (await stateOf(W, a)).j.src;
  /* Broadcast's own Polaris Cam on: the next window to open moves everyone (its gate asks at once) */
  const master = await pubOn(W, 'cam', { mode: 'jpeg', cams: [] });
  const wa2 = await windowOf(W, a);
  assert.ok(W.relay('cam').guests().includes(wa2)); assert.deepEqual(wb.closed, { code: 4002, reason: GUEST_SWITCHED }); assert.equal(wa.closed.code, 4002);
  assert.equal(W.relay('pilot:PAW0006').guests().length, 0); assert.equal((await stateOf(W, b)).j.src, g0 + 1);
  /* off again: back to the pilot's, found by the alarm with nobody asking */
  master.readyState = 3; await W.relay('cam').webSocketClose(master, 1000);
  await W.cabin.alarm(); assert.equal(wa2.closed.code, 4002);
  const wa3 = await windowOf(W, a); assert.ok(W.relay('pilot:PAW0006').guests().includes(wa3));
  /* another streaming pilot: PAW0006's windows close, the next opens on PAW0007's */
  W.desk.cfg.pilot = 'PAW0007'; NOW += 6000; await stateOf(W, b);
  assert.equal(W.relay('pilot:PAW0006').guests().length, 0);
  const wb3 = await windowOf(W, b); assert.ok(W.relay('pilot:PAW0007').guests().includes(wb3));
  /* a window that opened on an old channel as the source moved: the alarm closes it (4002), not the current one's */
  const stray = await guest(W, 2, passBody(a.pass).p, 'pilot:PAW0006');
  await W.cabin.alarm(); assert.deepEqual(stray.closed, { code: 4002, reason: GUEST_SWITCHED }); assert.equal(wb3.closed, null);
  /* kept across memory; a reset still reaches every channel used */
  W.hibernate(); const s = (await stateOf(W, b)).j; assert.equal(s.src, g0 + 3);
  assert.deepEqual((await director(W)).j.chans.sort(), ['cam', 'pilot:PAW0006', 'pilot:PAW0007']);
  await director(W, { op: 'reset' }); assert.equal(wb3.closed.code, 4004);
});

await test('the page itself: seated, its window plays the pilot\'s camera; Broadcast\'s own PC on: closed 4002, the page connects to "cam" on its own; a close lost on the way: the state\'s src moves it', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W);
  const pp = await pubOn(W, 'pilot:PAW0006', { mode: 'jpeg', cams: [{ i: 2, w: 960, h: 540 }] });
  const v = viewer(), P = await page(W, v);
  await P.run(0); assert.equal(P.el('#board').hidden, false); assert.equal(P.el('#seated').hidden, true);
  P.el('#nick').value = 'Mango'; P.seat('23A'); P.click('claim'); await P.run(0);
  assert.equal(P.el('#seated').hidden, false); assert.match(P.el('#msg').textContent, /Seated in 23A\. Welcome aboard\./);
  const s1 = P.ws(); assert.equal(s1.readyState, 1); assert.equal(s1.chan, 'pilot:PAW0006'); assert.equal(P.sockets.length, 1);
  await W.relay('pilot:PAW0006').webSocketMessage(pp, frame({ cam: 2, seq: 1 })); await P.run(50);
  assert.ok(P.drawn >= 1, 'the picture is painted'); assert.equal(P.el('#live').hidden, false);
  /* Broadcast's own PC on: within a poll the page is on "cam", by itself */
  const master = await pubOn(W, 'cam', { mode: 'jpeg', cams: [{ i: 2, w: 1280, h: 720 }] });
  await P.run(5000); assert.equal(s1.closeCode, 4002);
  await P.run(400); const s2 = P.ws();   /* at once (300 ms), not after the usual backoff */ assert.notEqual(s2, s1); assert.equal(s2.readyState, 1); assert.equal(s2.chan, 'cam');
  assert.equal(W.relay('pilot:PAW0006').guests().length, 0); assert.equal(W.relay('cam').guests().length, 1); assert.equal(lastOf(pp, 'watch').n, 0);
  const d0 = P.drawn; await W.relay('cam').webSocketMessage(master, frame({ cam: 2, seq: 7 })); await P.run(50); assert.ok(P.drawn > d0);
  /* the close lost on the way (the kick never arrives): the state's src moves the page all the same */
  const kick = W.cabin.kick; W.cabin.kick = async () => 0;
  master.readyState = 3; await W.relay('cam').webSocketClose(master, 1000);
  await P.run(11_000); W.cabin.kick = kick;   /* within two polls (the source is asked at most every 5 s) */
  const s3 = P.ws(); assert.notEqual(s3, s2); assert.equal(s2.readyState, 3); assert.equal(s3.chan, 'pilot:PAW0006'); assert.equal(s3.readyState, 1);
  assert.equal(W.relay('cam').guests().length, 0, 'the page closed its old socket itself');
  assert.equal(P.sockets.filter((s) => s.readyState === 1).length, 1, 'one window, one socket');
  /* steady: no more sockets while nothing moves */
  const n = P.sockets.length; await P.run(20_000); assert.equal(P.sockets.length, n);
  assert.deepEqual(P.errors, []); assert.equal(P.reloads, 0);
});

await test('the page itself: its camera off for 30 s, the window asks again where to look; a 4028 (too many requests) waits 10 s', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), P = await page(W, v);
  await P.run(0); P.click('rand'); await P.run(0);
  const s1 = P.ws(); assert.equal(s1.readyState, 1); assert.equal(s1.chan, 'cam');
  await P.run(25_000); assert.equal(P.ws(), s1, 'not yet');
  await P.run(6000); const s2 = P.ws(); assert.notEqual(s2, s1); assert.equal(s1.readyState, 3); assert.equal(s2.readyState, 1);
  assert.match(P.el('#ph').textContent, /^Waiting for live cabin camera…$/);
  /* a refusal for too many requests: the page waits, then connects */
  const take = W.cabin.take; W.cabin.take = (kind, iph, now) => (kind === 'gate' ? false : take.call(W.cabin, kind, iph, now));
  s2.srv.close(4012, GUEST_MOVED); await P.run(400);
  const s3 = P.ws(); assert.equal(s3.closeCode, 4028); W.cabin.take = take;
  await P.run(9000); assert.equal(P.ws(), s3); await P.run(1500);
  assert.equal(P.ws().readyState, 1); assert.deepEqual(P.errors, []);
});

await test('the page itself: its H.264 decoder is let go when the camera goes off; reset (and a key frame asked for) only past 90 frames queued', async () => {
  const W = mkWorld(); await open(W);
  const pub = await pubOn(W, 'cam', { mode: 'h264', cams: [{ i: 2, w: 1280, h: 720, codec: 'h264' }] });
  const v = viewer(), P = await page(W, v, { webcodecs: true }), R = W.relay('cam'); let seq = 0;
  await P.run(0); P.seat('23A'); P.click('claim'); await P.run(0); assert.equal(P.ws().readyState, 1);
  await R.webSocketMessage(pub, h264({ seq: ++seq, key: true })); await P.run(0);
  const d = P.decoders[0]; assert.equal(d.state, 'configured'); assert.equal(d.codec, 'avc1.64001f'); assert.equal(d.chunks.length, 1);
  d.decodeQueueSize = 90; await R.webSocketMessage(pub, h264({ seq: ++seq })); await P.run(0);
  assert.equal(d.chunks.length, 2); assert.equal(d.state, 'configured', '90 queued is not behind');
  await P.run(2500); pub.clear();
  d.decodeQueueSize = 91; await R.webSocketMessage(pub, h264({ seq: ++seq })); await P.run(0);
  assert.equal(d.state, 'closed'); assert.deepEqual(pubKeys(pub), [2], 'a key frame asked for');
  await R.webSocketMessage(pub, h264({ seq: ++seq, key: true })); await P.run(0);
  const d2 = P.decoders.at(-1); assert.notEqual(d2, d); assert.equal(d2.state, 'configured');
  /* Polaris Cam gone: the decoder is let go at once */
  pub.readyState = 3; await R.webSocketClose(pub, 1000); await P.run(0);
  assert.equal(d2.state, 'closed'); assert.deepEqual(P.errors, []);
});

await test('the window asked for too often by one network: closed 4028 "Too many requests", never 4029 "Cabin is full"', async () => {
  const W = mkWorld(); await open(W); const v = viewer(); await claim(W, v, '1A');
  const refused = []; for (let k = 0; k < 32; k++) { const r = await windowRaw(W, v), c = r.webSocket.peer.closed; if (c && c.code !== 4000) refused.push(c); }
  assert.deepEqual(refused, [{ code: 4028, reason: CABIN_BUSY }, { code: 4028, reason: CABIN_BUSY }]);
  NOW += 1000; assert.equal((await windowRaw(W, v)).webSocket.peer.closed, null);
  /* the isolate's own limit: the same code */
  const o = viewer(); let last = null; for (let k = 0; k < 260; k++) last = (await windowRaw(W, o, 'bp.x.y')).webSocket.peer.closed;
  assert.deepEqual(last, { code: 4028, reason: CABIN_BUSY });
});

await test('a seat whose page keeps asking outlives the object leaving memory between alarms (its seen kept at least every 30 s)', async () => {
  const W = mkWorld(); await open(W); const v = viewer(), o = viewer(); await claim(W, v, '9A');
  for (let k = 0; k < 4; k++) { NOW += 2 * 60_000; await stateOf(W, v); }   /* 8 minutes, the page asking every 2 */
  W.hibernate(); NOW += 4 * 60_000;                                          /* 12 since the claim, 4 since it last asked */
  assert.deepEqual(Object.keys((await stateOf(W, o)).j.seats), ['9A']); assert.equal((await stateOf(W, v)).j.mine.seat, '9A');
  /* asks within 30 s of a write are not each written */
  const puts = [], put = W.cabinCtx.storage.put; W.cabinCtx.storage.put = async (k, x) => { puts.push(k); return put(k, x); };
  for (let k = 0; k < 7; k++) { NOW += 5000; await stateOf(W, v); }   /* 35 s: one write, at 30 */
  W.cabinCtx.storage.put = put; assert.equal(puts.filter((k) => k === 'st').length, 1);
});

/* ---- 7c. the seatback screen (Dec 2026): Window View, Flight Map, Audio, Dining, Games ---- */
const PLAN = () => ({ key: 'plan-1', dep: { icao: 'RCTP', name: 'Taoyuan', la: 25.0777, lo: 121.2328 }, arr: { icao: 'RJAA', name: 'Narita', la: 35.7647, lo: 140.3864 }, inn: NOW + 3 * 3600_000 });
const FL = (x = {}) => ({ fl: { alt: 35012.4, gs: 451.6, la: 30.1234, lo: 128.5432, h: 40, k: 47.5, mv: -4.5, ...x }, ph: 'cruise', flAt: NOW });
/* the seatback's own page: seated in a seat, its tab open */
async function seatback(W, v, seat, opt) { const P = await page(W, v, opt); await P.run(0); P.seat(seat); P.click('claim'); await P.run(0); assert.equal(P.el('#seated').hidden, false); return P; }
const CJK = /[\u2e80-\u2fdf\u3000-\u303f\u3040-\u30ff\u3100-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;

await test('the seatback screen: five tabs right over the window, its panels on the stage; English only, flat (no gradients, blurs, shadows or keyframes), the CSS balanced and the script parsing; the page\'s lock lets in the Polaris website for the playlist only', async () => {
  const css = CABIN_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];
  const tabs = [...CABIN_HTML.matchAll(/<button type="button" role="tab" id="(t\w+)" data-tab="(\w+)" aria-controls="(\w+)" aria-selected="(true|false)">([^<]+)/g)].map((m) => [m[2], m[5], m[4], m[3]]);
  assert.deepEqual(tabs, [['win', 'Window View', 'true', 'cab'], ['map', 'Flight Map', 'false', 'pMap'], ['aud', 'Audio', 'false', 'pAud'], ['din', 'Dining', 'false', 'pDin'], ['game', 'Games', 'false', 'pGame']]);
  assert.ok(CABIN_HTML.includes('<span class="aon" id="audOn" hidden> · ON</span>'), 'the Audio tab says · ON while something plays');
  const at = (s) => CABIN_HTML.indexOf(s);
  assert.ok(at('<section id="seated"') < at('id="ifT"') && at('id="ifT"') < at('id="cab"'), 'the bar right over the stage, once seated');
  for (const p of ['pMap', 'pAud', 'pDin', 'pGame']) assert.ok(at('id="cab"') < at('id="' + p + '"') && at('id="' + p + '"') < at('id="bp"'), p + ' on the stage, the pass after it');
  /* the bar: IBM Plex Sans 13 px, the label colour, the ink and a 2 px teal line for the tab shown; it scrolls sideways, no scrollbar */
  assert.match(css, /\.ift\{display:flex;margin:0 -16px;[^}]*overflow-x:auto;[^}]*scrollbar-width:none;/); assert.match(css, /\.ift::-webkit-scrollbar\{display:none\}/);
  assert.match(css, /\.ift button\{[^}]*border-bottom:2px solid transparent;[^}]*color:var\(--label\);font:500 13px\/1 var\(--f\);/);
  assert.match(css, /\.ift button\[aria-selected="true"\]\{color:var\(--ink\);border-bottom-color:var\(--link\)\}/);
  assert.match(css, /@media\(prefers-color-scheme:dark\)\{\.ift button\[aria-selected="true"\]\{border-bottom-color:var\(--ink\)\}\}/, 'neutral in dark mode, no teal');
  assert.match(css, /:root\{[^}]*--ink:#0F2A2E;--label:#51696C;--teal:#1A6772;[^}]*--link:#1A6772;/);
  assert.match(css, /\.aon\{[^}]*color:var\(--bronze\)\}/);
  /* the stage: obsidian for every tab but the window (pure black, as before); a phone lets a tab grow, a computer keeps 16:9 */
  assert.match(css, /\.stage\.alt\{background:#0E1113\}/); assert.match(css, /\.ifp\{position:absolute;inset:0;[^}]*overflow:auto;background:#0E1113;/);
  assert.match(css, /@media\(max-width:639px\)\{\.stage\.alt\{aspect-ratio:auto;min-height:56\.25vw\}\.stage\.alt \.ifp\{position:relative;inset:auto;overflow:visible\}/);
  assert.match(css, /\.stage\{[^}]*aspect-ratio:16\/9;margin:0 -16px 16px;[^}]*background:#000;/);
  /* flat, English, well formed: the window page and its 404 page alike */
  const W = mkWorld(); await open(W); const gone = await (await call(W, viewer(), '', { code: 'nosuchcode1' })).text();
  for (const [n, h] of [['page', CABIN_HTML], ['404', gone]]) {
    assert.equal(CJK.test(h), false, n + ': no Chinese, Japanese or Korean anywhere');
    for (const x of ['linear-gradient', 'radial-gradient', 'conic-gradient', 'gradient', 'backdrop-filter', 'box-shadow', '@keyframes']) assert.equal(h.includes(x), false, n + ': ' + x);
    let depth = 0; for (const c of h.match(/<style>([\s\S]*?)<\/style>/)[1]) { if (c === '{') depth++; if (c === '}') { depth--; assert.ok(depth >= 0); } } assert.equal(depth, 0, n + ': the CSS braces balance');
  }
  assert.match(gone, /^<!doctype html><html lang="en">/);
  assert.doesNotThrow(() => new vm.Script(PAGE_JS, { filename: 'cabin-seatback.js' }));
  /* each tab's own words and colours */
  for (const x of ['>ALTITUDE<', '>GROUND SPEED<', '>HEADING<', '>PHASE<', 'WAITING FOR LIVE TELEMETRY', 'No boarding tracks published yet. Cabin Ambience is ready above.', '>Mains</button>', '>Beverages</button>', '>Light Bites</button>', '>2048</button>', '>Aviation Trivia</button>', '>New game</button>'])
    assert.ok(CABIN_HTML.includes(x), x);
  for (const x of ['"#0C1012"', '"#182024"', '"#141A1D"', '"#1A6772"', '"#3D464B"', '"#C3A487"', "'IBM Plex Mono'", 'frequency.value=62', 'frequency.value=124', 'createBiquadFilter', 'createGain', '"Preparing for "', '"Served to "', '3500'])
    assert.ok(PAGE_JS.includes(x), x);
  for (const d of ['Seared Hokkaido Scallop', 'Braised Wagyu Short Rib', 'Pan-Roasted Black Cod', 'Champagne Brut Reserve', 'Formosa Oolong Cold Brew', 'Single-Origin Espresso', 'Polaris Signature Beef Noodle', 'Artisanal Cheese & Fig Plate'])
    assert.ok(PAGE_JS.includes('n:"' + d + '"'), d);
  const QS = vm.runInNewContext('(' + PAGE_JS.match(/var QS=(\[[\s\S]*?\]);/)[1] + ')');
  assert.equal(QS.length, 15); assert.equal(new Set(QS.map((q) => q.q)).size, 15);
  for (const q of QS) { assert.equal(q.a.length, 4); assert.ok(Number.isInteger(q.c) && q.c >= 0 && q.c < 4); assert.ok(q.x.length > 30); }
  /* the lock: the Polaris website only for its playlist (connect-src) and its tracks (media-src); scripts as tight as before */
  const csp = (await call(W, viewer())).headers.get('Content-Security-Policy');
  for (const d of ["default-src 'none';", "script-src 'unsafe-inline';", "connect-src 'self' wss://efb-api.example https://koz8738.com;", 'media-src https://koz8738.com;', "img-src 'self' data: blob:;"]) assert.ok(csp.includes(d), d);
  assert.equal(CB.MUSIC_ORIGIN, 'https://koz8738.com');
  assert.deepEqual([...new Set([...PAGE_JS.matchAll(/https?:\/\/[^/"'\s]+/g)].map((m) => m[0]))], ['https://koz8738.com'], 'besides its own origin, the script reaches only the Polaris website');
  /* the map's world: every land a closed ring of points on the globe; Taoyuan and Narita on land, the mid-Pacific not */
  const rings = (s) => s.split('|').map((p) => p.split(' ').map((q) => q.split(',').map(Number)));
  const L = rings(CB.MAP_LAND); assert.ok(L.length >= 40);
  for (const r of [...L, ...rings(CB.MAP_WATER)]) { assert.ok(r.length >= 4); for (const [x, y] of r) assert.ok(x >= -180 && x <= 191 && y >= -90 && y <= 90, x + ',' + y); assert.deepEqual(r[0], r.at(-1)); }
  const inside = (lon, lat) => L.some((r) => { let n = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) n = !n; } return n; });
  assert.ok(inside(121.2328, 25.0777), 'RCTP'); assert.ok(inside(140.3864, 35.7647), 'RJAA'); assert.ok(inside(-122.375, 37.619), 'KSFO'); assert.ok(inside(2.55, 49.01), 'LFPG');
  assert.equal(inside(-150, 30), false, 'the Pacific'); assert.equal(inside(125, 25), false, 'the sea east of Taiwan');
});

await test('state: the Flight Map\'s flight (fl): where the aircraft is and where it points, the plan\'s airports and arrival, each only when known; { alt, gs, ph } as before', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W); const v = viewer();
  W.desk.plan = PLAN(); W.desk.pc = FL();
  /* the desk's answer: the aircraft's true track once moving (its magnetic track plus the variation), the plan's two airports */
  const d = await (await W.desk.fetch(new Request('https://desk/cabin'))).json();
  assert.deepEqual(d.fl, { alt: 35012.4, gs: 451.6, ph: 'cruise', lat: 30.1234, lon: 128.5432, hdg: 43 });
  assert.deepEqual(d.rt, { dep: { icao: 'RCTP', lat: 25.0777, lon: 121.2328 }, arr: { icao: 'RJAA', lat: 35.7647, lon: 140.3864 }, eta: W.desk.plan.inn });
  await claim(W, v, '15A', 'Map');
  const route = { depLat: 25.0777, depLon: 121.2328, arrLat: 35.7647, arrLon: 140.3864, eta: W.desk.plan.inn };
  assert.deepEqual((await stateOf(W, v)).j.fl, { alt: 35012, gs: 452, ph: 'cruise', lat: 30.1234, lon: 128.5432, hdg: 43, ...route });
  /* slow on the ground: the heading, not the track */
  NOW += 5001; W.desk.pc = FL({ gs: 12, h: 358.6, k: 200, mv: 2 });
  assert.equal((await stateOf(W, v)).j.fl.hdg, 1);
  /* no position from the simulator: no lat, lon or hdg (never 0, 0) */
  NOW += 5001; W.desk.pc = FL({ la: null, lo: null });
  assert.deepEqual((await stateOf(W, v)).j.fl, { alt: 35012, gs: 452, ph: 'cruise', ...route });
  /* the numbers a minute old: the route alone, to draw the route overview */
  NOW += 5001; W.desk.pc = FL(); W.desk.pc.flAt = NOW - 61_000;
  assert.deepEqual((await stateOf(W, v)).j.fl, { alt: null, gs: null, ph: '', ...route });
  /* the plan is another flight's (its airports not the cabin's): no route; neither: null */
  NOW += 5001; W.desk.plan = { ...PLAN(), dep: { icao: 'KSFO', la: 37.619, lo: -122.375 } };
  assert.equal((await stateOf(W, v)).j.fl, null);
  NOW += 5001; W.desk.pc = FL();
  assert.deepEqual((await stateOf(W, v)).j.fl, { alt: 35012, gs: 452, ph: 'cruise', lat: 30.1234, lon: 128.5432, hdg: 43 });
  /* the cabin closed: nothing, whatever the desk has */
  await director(W, { op: 'cfg', on: false });
  assert.equal((await stateOf(W, v)).j.fl, null);
  /* flOut on its own: nonsense dropped, the arrival only when near now, an airport named in IATA letters taken as it is */
  const { flOut } = CB, c = { from: 'RCTP', to: 'RJAA' }, rt = { dep: { icao: 'RCTP', lat: 25, lon: 121 }, arr: { icao: 'RJAA', lat: 35, lon: 140 }, eta: NOW + 3600_000 };
  assert.equal(flOut(null, null, c, NOW), null);
  assert.deepEqual(flOut({ alt: 1000, gs: 140, ph: 'climb', lat: 95, lon: 10, hdg: 90 }, null, c, NOW), { alt: 1000, gs: 140, ph: 'climb' });
  assert.deepEqual(flOut({ alt: 1000, gs: 140, ph: '<b>x', lat: '25.1', lon: '121.2', hdg: -90 }, null, c, NOW), { alt: 1000, gs: 140, ph: 'b x', lat: 25.1, lon: 121.2, hdg: 270 });
  assert.equal('eta' in flOut(null, { ...rt, eta: 0 }, c, NOW), false); assert.equal('eta' in flOut(null, { ...rt, eta: NOW + 3 * 86400_000 }, c, NOW), false);
  assert.deepEqual(flOut(null, rt, { from: 'TPE', to: 'NRT' }, NOW), { alt: null, gs: null, ph: '', depLat: 25, depLon: 121, arrLat: 35, arrLon: 140, eta: rt.eta });
  assert.equal(flOut(null, { ...rt, arr: { icao: 'RJAA', lat: 'x', lon: 140 } }, c, NOW), null);
});

await test('the seatback screen on the page: the tabs switch the stage; Flight Map draws the land, the route (flown teal, to go dashed), the airports and the aircraft, and fills its strip; the window keeps its socket meanwhile', async () => {
  const W = mkWorld({ desk: { on: true, pilot: 'PAW0006' } }); await open(W); W.desk.plan = PLAN(); W.desk.pc = FL();
  const P = await seatback(W, viewer(), '15A');
  const sock = P.ws(); assert.ok(sock && sock.readyState === 1, 'the window is open');
  P.tab('map'); await P.run(0);
  assert.equal(P.el('#pMap').hidden, false); assert.ok(P.el('#cab').cls.has('alt'));
  assert.deepEqual(['#tWin', '#tMap', '#tAud', '#tDin', '#tGame'].map((t) => P.el(t).getAttribute('aria-selected')), ['false', 'true', 'false', 'false', 'false']);
  for (const p of ['#pAud', '#pDin', '#pGame']) assert.equal(P.el(p).hidden, true, p);
  assert.deepEqual(['#mAlt', '#mGs', '#mHdg', '#mPh'].map((s) => P.el(s).textContent), ['35,012 FT', '452 KT', '043°', 'CRUISE']);
  assert.equal(P.el('#mWait').hidden, true);
  const tag = P.el('#mTag').innerHTML, m = tag.match(/^<span>RCTP → RJAA<\/span><span>([\d,]+) NM TO GO<\/span><span>ETA (\d\d):(\d\d)Z<\/span>$/);
  const r = Math.PI / 180, s1 = Math.sin((35.7647 - 30.1234) * r / 2), s2 = Math.sin((140.3864 - 128.5432) * r / 2), nm = 2 * Math.asin(Math.sqrt(s1 * s1 + Math.cos(30.1234 * r) * Math.cos(35.7647 * r) * s2 * s2)) * 3440.065;
  assert.ok(m, tag); assert.equal(+m[1].replace(/,/g, ''), Math.round(nm)); assert.ok(nm > 680 && nm < 690, 'about 685 NM from 30.12N 128.54E to Narita');
  const eta = new Date(NOW + (nm / 452) * 3600_000); assert.equal(m[2] + ':' + m[3], String(eta.getUTCHours()).padStart(2, '0') + ':' + String(eta.getUTCMinutes()).padStart(2, '0'));
  const calls = P.drawCalls, sets = (k) => calls.filter((c) => c[0] === '=' + k).map((c) => c[1]);
  for (const x of ['#0C1012', '#182024', '#C3A487']) assert.ok(sets('fillStyle').includes(x), 'fill ' + x);
  for (const x of ['#141A1D', '#1A6772', '#3D464B']) assert.ok(sets('strokeStyle').includes(x), 'stroke ' + x);
  assert.deepEqual(calls.filter((c) => c[0] === 'setLineDash').map((c) => [...c[1]]), [[6, 6], []], 'the way to go dashed, then solid again');
  assert.deepEqual(calls.filter((c) => c[0] === 'fillText').map((c) => c[1]), ['RCTP', 'RJAA']); assert.ok(sets('font').every((f) => f.includes("'IBM Plex Mono'")));
  const rot = calls.filter((c) => c[0] === 'rotate'); assert.equal(rot.length, 1); assert.ok(Math.abs(rot[0][1] - 43 * Math.PI / 180) < 1e-9, 'the aircraft points along its track');
  /* the window still has its socket (and draws nothing while hidden); back on it, as it was */
  assert.equal(P.ws(), sock); assert.equal(sock.readyState, 1);
  /* the numbers follow the state while the map shows */
  W.desk.pc = FL({ alt: 36000, gs: 470, k: 60, mv: 0 }); await P.run(6000);
  assert.deepEqual(['#mAlt', '#mGs', '#mHdg'].map((s) => P.el(s).textContent), ['36,000 FT', '470 KT', '060°']);
  /* no live numbers for a minute: the route overview, WAITING FOR LIVE TELEMETRY under it */
  W.desk.pc.flAt = NOW - 61_000; P.drawCalls.length = 0; await P.run(6000);
  assert.equal(P.el('#mWait').hidden, false); assert.equal(P.el('#mWait').className, 'mwait lo');
  assert.deepEqual(['#mAlt', '#mGs', '#mHdg', '#mPh'].map((s) => P.el(s).textContent), ['—', '—', '—', '—']);
  assert.match(P.el('#mTag').innerHTML, /^<span>RCTP → RJAA<\/span><span>ETA \d\d:\d\dZ<\/span>$/, 'the plan\'s arrival');
  assert.deepEqual(P.drawCalls.filter((c) => c[0] === 'fillText').map((c) => c[1]), ['RCTP', 'RJAA']); assert.equal(P.drawCalls.filter((c) => c[0] === 'rotate').length, 0, 'no aircraft');
  P.tab('win'); await P.run(0);
  assert.equal(P.el('#cab').cls.has('alt'), false); assert.equal(P.el('#pMap').hidden, true); assert.equal(P.el('#tWin').getAttribute('aria-selected'), 'true');
  /* neither the plan nor the numbers: the strip says so, the waiting line in the middle */
  const W2 = mkWorld(); await open(W2); const P2 = await seatback(W2, viewer(), '12A'); P2.tab('map'); await P2.run(0);
  assert.equal(P2.el('#mWait').hidden, false); assert.equal(P2.el('#mWait').className, 'mwait'); assert.equal(P2.el('#mAlt').textContent, '—');
  assert.equal(P2.drawCalls.filter((c) => c[0] === 'fillText').length, 0);
  /* leaving the seat: back to the window */
  P2.click('leave'); await P2.run(0);
  assert.equal(P2.el('#cab').cls.has('alt'), false); assert.equal(P2.el('#pMap').hidden, true);
  assert.deepEqual(P.errors, []); assert.deepEqual(P2.errors, []);
});

await test('the seatback Audio: Cabin Ambience made here (brown noise, low-pass, a 62 and 124 Hz hum) plays on any tab (· ON); the Polaris Sound playlist from the website, its tracks from there only, as text; leaving the seat stops both', async () => {
  const tracks = { tracks: [{ title: 'Departure', artist: 'Polaris Airways', src: 'music/departure.mp3' }, { title: '<img src=x onerror=alert(1)>', artist: 'A&B', src: 'https://koz8738.com/efb/music/b.mp3' },
    { title: 'Elsewhere', src: 'https://evil.example/x.mp3' }, { title: 'Sneaky', src: '//evil.example/y.mp3' }, { src: 'music/Cruise_Night.m4a' }, { title: 'Script', src: 'javascript:alert(1)' }, null, { title: 'No source' }] };
  const W = mkWorld(); await open(W);
  const P = await seatback(W, viewer(), '12A', { audio: true, ext: async () => new Response(JSON.stringify(tracks), { headers: { 'Content-Type': 'application/json' } }) });
  P.tab('aud'); await P.run(0);
  assert.equal(P.el('#pAud').hidden, false);
  assert.deepEqual(P.ext.map((x) => [x.url, x.o.credentials]), [['https://koz8738.com/efb/music/tracks.json', 'omit']]);
  const L = P.el('#plL').innerHTML;
  assert.deepEqual([...L.matchAll(/<button type="button" data-trk="(\d)"[^>]*><i>(\d\d)<\/i><span>([^<]*)<\/span><em>([^<]*)<\/em><\/button>/g)].map((m) => m.slice(1)),
    [['0', '01', 'Departure', 'Polaris Airways'], ['1', '02', '&lt;img src=x onerror=alert(1)&gt;', 'A&amp;B'], ['2', '03', 'Cruise Night', 'Polaris Airways']]);
  assert.equal(P.el('#plC').hidden, false); assert.equal(P.el('#audOn').hidden, true);
  /* Cabin Ambience: one context, a looped brown noise through a 420 Hz low-pass, two hums, a master gain at the volume */
  P.click('ambB'); await P.run(0);
  assert.equal(P.ctxs.length, 1); const C = P.ctxs[0], N = (k) => C.nodes.filter((n) => n.kind === k);
  const src = N('src')[0], d = src.buffer.getChannelData(0); assert.ok(src.loop && src.started); assert.ok(Math.abs(d[0] - d[d.length - 1]) < 1e-6, 'the loop has no click');
  assert.ok(d.some((x) => x !== 0), 'noise, not silence');
  assert.ok(N('biquad').some((b) => b.type === 'lowpass' && b.frequency.value === 420));
  assert.deepEqual(N('osc').filter((o) => o.frequency.value >= 50).map((o) => o.frequency.value).sort((a, b) => a - b), [62, 124]);
  const master = N('gain').find((g) => g.to.includes(C.destination)); assert.ok(Math.abs(master.gain.value - 0.6 * 0.6 * 0.9) < 1e-9);
  assert.deepEqual([P.el('#ambB').textContent, P.el('#ambB').getAttribute('aria-pressed'), P.el('#ambS').textContent, P.el('#audOn').hidden], ['Pause', 'true', 'PLAYING', false]);
  /* it keeps playing on the other tabs */
  for (const t of ['win', 'map', 'din', 'game']) { P.tab(t); await P.run(1000); assert.equal(C.state, 'running', t); assert.ok(master.gain.value > 0, t); assert.equal(P.el('#audOn').hidden, false, t); }
  /* paused: silent, then the context suspended */
  P.tab('aud'); P.click('ambB'); await P.run(1000);
  assert.deepEqual([master.gain.value, C.state, P.el('#ambB').textContent, P.el('#audOn').hidden], [0, 'suspended', 'Play', true]);
  /* the playlist: a track, the next one, and on to the first after the last */
  P.tap({ 'data-trk': 1 }); await P.run(0);
  const A = P.audios[0]; assert.equal(P.audios.length, 1);
  assert.deepEqual([A.src, A.paused, A.volume, P.el('#plP').textContent, P.el('#audOn').hidden], ['https://koz8738.com/efb/music/b.mp3', false, 0.8, 'Pause', false]);
  assert.equal(P.el('#plNow').textContent, 'Now playing: <img src=x onerror=alert(1)> · A&B');
  P.click('plNx'); await P.run(0); assert.equal(A.src, 'https://koz8738.com/efb/music/Cruise_Night.m4a');
  A.l.ended(); await P.run(0); assert.equal(A.src, 'https://koz8738.com/efb/music/departure.mp3'); assert.equal(A.paused, false);
  P.click('plP'); await P.run(0); assert.deepEqual([A.paused, P.el('#plP').textContent, P.el('#audOn').hidden], [true, 'Play', true]);
  /* both on, then the seat left: both stop, the context closed, back to the window */
  P.click('plP'); P.click('ambB'); await P.run(0); assert.equal(C.state, 'running'); assert.equal(A.paused, false);
  P.tab('game'); await P.run(0); P.click('leave'); await P.run(0);
  assert.deepEqual([C.state, A.paused, P.el('#audOn').hidden, P.el('#cab').cls.has('alt'), P.el('#pGame').hidden], ['closed', true, true, false, true]);
  assert.deepEqual(P.errors, []);
  /* no playlist (none published, the site down, not JSON, a 404): a calm word, and the ambience still there */
  for (const ext of [null, async () => new Response('{"tracks":[]}'), async () => new Response('[]'), async () => new Response('{not json'), async () => new Response('Not found', { status: 404 })]) {
    const W2 = mkWorld(); await open(W2); const P2 = await seatback(W2, viewer(), '12A', { audio: true, ext });
    P2.tab('aud'); await P2.run(0);
    assert.equal(P2.el('#plL').innerHTML, '<p class="ifs">No boarding tracks published yet. Cabin Ambience is ready above.</p>'); assert.equal(P2.el('#plC').hidden, true);
    P2.click('ambB'); await P2.run(0); assert.equal(P2.el('#ambS').textContent, 'PLAYING'); assert.deepEqual(P2.errors, []);
  }
  /* no Web Audio in this browser: said so */
  const W3 = mkWorld(); await open(W3); const P3 = await seatback(W3, viewer(), '12A'); P3.tab('aud'); P3.click('ambB'); await P3.run(0);
  assert.deepEqual([P3.el('#ambS').textContent, P3.el('#audOn').hidden], ['NOT IN THIS BROWSER', true]); assert.deepEqual(P3.errors, []);
});

await test('the seatback Dining: the menu by course (Mains, Beverages, Light Bites), as text; Order: "Preparing for <seat>…", 3.5 s later "Served to <seat>", on this page only', async () => {
  const W = mkWorld(); await open(W); const P = await seatback(W, viewer(), '4F'); const sent = P.paths.length;
  const dishes = () => [...P.el('#dinG').innerHTML.matchAll(/<article class="dish"><span class="dmeta">([^<]*)<\/span><h4>([^<]*)<\/h4><p>[^<]*<\/p><button type="button" class="ifb (\w+)" data-dish="(\d+)"( disabled)?>([^<]*)<\/button><\/article>/g)].map((m) => [m[2], m[6], m[3], !!m[5]]);
  P.tab('din'); await P.run(0);
  assert.equal(P.el('#pDin').hidden, false); assert.equal(P.el('#dinS').textContent, 'Served to seat 4F, with the compliments of the crew.');
  assert.deepEqual(['#dpM', '#dpB', '#dpL'].map((s) => P.el(s).getAttribute('aria-pressed')), ['true', 'false', 'false']);
  assert.deepEqual(dishes().map((x) => x[0]), ['Seared Hokkaido Scallop', 'Braised Wagyu Short Rib', 'Pan-Roasted Black Cod', 'Polaris Signature Beef Noodle']);
  assert.ok(dishes().every((x) => x[1] === 'Order' && x[2] === 'pr' && !x[3]));
  P.tap({ 'data-dish': 0 }); await P.run(0);
  assert.deepEqual(dishes()[0].slice(1), ['Preparing for 4F…', 'prep', true]); assert.deepEqual(dishes()[1].slice(1), ['Order', 'pr', false]);
  P.tap({ 'data-dish': 0 }); await P.run(3400); assert.equal(dishes()[0][1], 'Preparing for 4F…', 'ordered once');
  await P.run(100); assert.deepEqual(dishes()[0].slice(1), ['Served to 4F', 'done', true]);
  P.tap({ 'data-pill': 'b' }); await P.run(0);
  assert.deepEqual(['#dpM', '#dpB', '#dpL'].map((s) => P.el(s).getAttribute('aria-pressed')), ['false', 'true', 'false']);
  assert.deepEqual(dishes().map((x) => x[0]), ['Champagne Brut Reserve', 'Formosa Oolong Cold Brew', 'Single-Origin Espresso', 'Yuzu &amp; Elderflower Spritz']);
  /* ordered, then another tab: served all the same */
  P.tap({ 'data-dish': 4 }); P.tab('win'); await P.run(3500); P.tab('din'); await P.run(0);
  assert.deepEqual(dishes()[0].slice(1), ['Served to 4F', 'done', true]);
  P.tap({ 'data-pill': 'l' }); await P.run(0);
  assert.deepEqual(dishes().map((x) => x[0]), ['Artisanal Cheese &amp; Fig Plate', 'Pineapple Cake &amp; Jasmine Tea', 'Warm Mixed Nuts']);
  P.tap({ 'data-pill': 'constructor' }); P.tap({ 'data-dish': 99 }); P.tap({ 'data-tab': 'toString' }); await P.run(0);
  assert.equal(P.el('#dpL').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(P.paths.slice(sent).filter((p) => !/^GET \/live\/cabin\/\w+\/state$/.test(p)), [], 'nothing sent but the usual state');
  assert.deepEqual(P.ext, []); assert.deepEqual(P.errors, []);
});

await test('the seatback Games: 2048 (arrow keys only on its tab and never while typing, the board\'s arrows, joins counted, the best kept on the device) and Aviation Trivia (15 questions, right or wrong said and explained, the score, play again)', async () => {
  const W = mkWorld(); await open(W); const P = await seatback(W, viewer(), '12A');
  vm.runInContext('Math.random=function(){return 0}', P.sb);   /* each new tile: a 2, in the first free cell */
  const board = () => [...P.el('#g2b').innerHTML.matchAll(/<i(?: class="([^"]*)")?>(\d*)<\/i>/g)].map((m) => +m[2] || 0);
  /* not on the Games tab: the arrows are the page's */
  assert.equal(P.key('ArrowLeft').prevented, false);
  P.tab('game'); await P.run(0);
  assert.equal(P.el('#pGame').hidden, false); assert.equal(P.el('#g2W').hidden, false); assert.equal(P.el('#tvW').hidden, true);
  assert.deepEqual(board(), [2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); assert.equal(P.el('#g2S').textContent, '0');
  assert.match(P.el('#g2b').innerHTML, /^<i class="v2">2<\/i><i class="v2">2<\/i><i><\/i>/);
  /* typing in a field: nothing moves */
  const t = P.key('ArrowLeft', 'INPUT'); assert.equal(t.prevented, false); assert.deepEqual(board().slice(0, 4), [2, 2, 0, 0]);
  assert.equal(P.key('ArrowLeft', 'TEXTAREA').prevented, false);
  /* left: the two 2s join (4 points), a new 2 in the first free cell */
  const e = P.key('ArrowLeft'); assert.equal(e.prevented, true);
  assert.deepEqual(board().slice(0, 4), [4, 2, 0, 0]); assert.deepEqual([P.el('#g2S').textContent, P.el('#g2B').textContent], ['4', '4']);
  assert.equal(P.sb.localStorage.getItem('pcab:2048'), '4');
  /* right (a board arrow): slid, nothing joined */
  P.tap({ 'data-g2': 1 }); await P.run(0); assert.deepEqual(board().slice(0, 4), [2, 0, 4, 2]); assert.equal(P.el('#g2S').textContent, '4');
  /* down then up */
  P.key('ArrowDown'); assert.deepEqual([board()[0], board()[12], board()[14], board()[15]], [2, 2, 4, 2]);
  P.key('ArrowUp'); assert.deepEqual(board().slice(0, 4), [4, 2, 4, 2]); assert.equal(P.el('#g2S').textContent, '8');
  /* a move that moves nothing adds no tile */
  const before = board().join(); P.key('ArrowUp'); assert.equal(board().join(), before);
  /* a new game: the score back to 0, the best kept */
  P.click('g2N'); await P.run(0); assert.deepEqual([P.el('#g2S').textContent, P.el('#g2B').textContent], ['0', '8']); assert.deepEqual(board().slice(0, 3), [2, 2, 0]);
  /* another tab: the arrows are the page's again */
  P.tab('win'); const b2 = board().join(); assert.equal(P.key('ArrowLeft').prevented, false); assert.equal(board().join(), b2); P.tab('game');
  /* Aviation Trivia: every question answered, the first one wrongly */
  const QS = vm.runInNewContext('(' + PAGE_JS.match(/var QS=(\[[\s\S]*?\]);/)[1] + ')');
  P.tap({ 'data-game': 'tv' }); await P.run(0);
  assert.deepEqual([P.el('#g2W').hidden, P.el('#tvW').hidden, P.el('#gtB').getAttribute('aria-pressed'), P.el('#gmN').textContent], [true, false, 'true', 'Aviation Trivia']);
  const seen = new Set();
  for (let k = 0; k < 15; k++) {
    assert.equal(P.el('#tvN').textContent, 'Question ' + (k + 1) + ' of 15');
    const Q = QS.find((q) => q.q === P.el('#tvQ').textContent); assert.ok(Q, P.el('#tvQ').textContent); seen.add(Q.q);
    assert.equal((P.el('#tvA').innerHTML.match(/data-ans="\d"/g) || []).length, 4); assert.equal(P.el('#tvX').hidden, true); assert.equal(P.el('#tvGo').hidden, true);
    P.click('tvGo'); await P.run(0); assert.equal(P.el('#tvN').textContent, 'Question ' + (k + 1) + ' of 15', 'no skipping a question unanswered');
    const pick = k === 0 ? (Q.c + 1) % 4 : Q.c;
    P.tap({ 'data-ans': pick }); P.tap({ 'data-ans': Q.c }); await P.run(0);
    const h = P.el('#tvA').innerHTML;
    assert.ok(h.includes('data-ans="' + Q.c + '" class="ok" disabled>'), 'the right answer shown');
    if (k === 0) assert.ok(h.includes('data-ans="' + pick + '" class="no" disabled>'), 'the wrong pick shown');
    assert.deepEqual([P.el('#tvX').hidden, P.el('#tvR').textContent, P.el('#tvXt').textContent], [false, k === 0 ? 'NOT QUITE' : 'CORRECT', Q.x]);
    assert.equal(P.el('#tvS').textContent, 'Score ' + k + ' / 15', 'a second answer does not count');
    assert.equal(P.el('#tvGo').textContent, k < 14 ? 'Next question' : 'See your score');
    P.click('tvGo'); await P.run(0);
  }
  assert.equal(seen.size, 15);
  assert.deepEqual([P.el('#tvN').textContent, P.el('#tvQ').textContent, P.el('#tvGo').textContent], ['Finished', 'You scored 14 out of 15. Captain material.', 'Play again']);
  P.click('tvGo'); await P.run(0); assert.deepEqual([P.el('#tvN').textContent, P.el('#tvS').textContent], ['Question 1 of 15', 'Score 0 / 15']);
  /* back to 2048: the game as it was */
  P.tap({ 'data-game': 'g2' }); await P.run(0); assert.equal(P.el('#g2W').hidden, false); assert.equal(P.el('#g2S').textContent, '0');
  assert.deepEqual(P.errors, []);
});

await test('the window page on small phones: a widebody\'s middle seats and aisles narrower, Business\'s seats in Economy\'s groups, the wings only on a computer, nothing wider than the screen', () => {
  assert.match(CABIN_HTML, /\.fus\.wb\{--md:16px;--ai:16px;--g:2px;--fp:8px;--jw:34px\}/);
  assert.match(CABIN_HTML, /\.gp\.gw\{width:calc\(var\(--st\) \+ 2 \* var\(--md\) \+ 2 \* var\(--g\)\)\}\.gp\.gm\{width:calc\(3 \* var\(--md\) \+ 2 \* var\(--g\)\);/);
  assert.match(CABIN_HTML, /\.row\.j \.c,\.row\.j \.mid,\.row\.j \.st\{flex:1 1 0;width:auto;max-width:var\(--jw\)\}/);
  const wide = CABIN_HTML.indexOf('@media(min-width:860px)'), wing = CABIN_HTML.indexOf('.row.wg::before,.row.wg::after{');
  assert.ok(wide > 0 && wing > wide, 'the wings are drawn only on a computer');
  assert.match(CABIN_HTML, /main\{[^}]*overflow-x:clip\}/);
  /* (measured in a browser at 390, 360 and 320 px, every seat map: the page's scrollWidth is the screen's) */
});

await test('the window page draws the aircraft\'s seat map: each class with its letters, Business\'s rows taller, every window a button in row order, EXIT where the doors are, the wing\'s rows', async () => {
  const want = {
    A320: { lines: ['EXIT|Economy|EXIT|', 'Over wing|', 'EXIT|EXIT|', 'EXIT|EXIT|', 'Aft|', 'EXIT|EXIT|'], cols: ['ABC DEF'], wide: false },
    A21N: { lines: ['EXIT|Business|EXIT|', 'Economy|', 'EXIT|EXIT|', 'Over wing|', 'EXIT|Aft|EXIT|', 'EXIT|EXIT|'], cols: ['AC DF', 'ABC DEF'], wide: false },
    A359: { lines: ['EXIT|Business|EXIT|', 'EXIT|Economy|EXIT|', 'Over wing|', 'EXIT|Aft|EXIT|', 'EXIT|EXIT|'], cols: ['A DG K', 'ABC DEG HJK'], wide: true },
  };
  for (const [ac, w] of Object.entries(want)) {
    const W = mkWorld(); await open(W, { ac }); const v = viewer(); await claim(W, viewer(), '2A', 'X'); const P = await page(W, v); await P.run(0);
    const h = P.el('#map').innerHTML, C = cabinOut(ac), J = C.cls.find((c) => c.c === 'J');
    assert.ok(h.startsWith(w.wide ? '<div class="fus wb">' : '<div class="fus">'), ac);
    assert.deepEqual([...h.matchAll(/<div class="zl">(.*?)<\/div>/g)].map((m) => m[1].replace(/<i><\/i>/g, '').replace(/<span class="ex">EXIT<\/span>/g, 'EXIT|').replace(/<b>([^<]*)<\/b>/, '$1|')), w.lines, ac);
    assert.deepEqual([...h.matchAll(/<div class="row cols[^"]*">(.*?)<\/div>/g)].map((m) => m[1].replace(/<span class="ai"><\/span>/g, ' ').replace(/<[^>]+>/g, '')), w.cols, ac);
    assert.equal((h.match(/<div class="row[ "](?!cols)/g) || []).length, C.rows, ac + ' rows');
    assert.equal((h.match(/<div class="row j[ "]/g) || []).length, J ? J.to - J.from + 1 : 0, ac + ' Business rows');
    assert.equal((h.match(/<div class="row[^"]* wg[ "]/g) || []).length, C.wing[1] - C.wing[0] + 1, ac + ' wing rows');
    assert.deepEqual([...h.matchAll(/data-seat="([^"]+)"/g)].map((m) => m[1]), seatsOf(ac), ac + ' the windows in row order');
    assert.equal((h.match(/class="gp gm"/g) || []).length > 0, w.wide, ac + ' a middle group');
    assert.match(h, /<button type="button" class="st wl tk" data-seat="2A" title="2A · X is seated"/);
    assert.deepEqual(P.errors, []);
  }
});

await test('the window page\'s look: English only, flat (no gradients, blurs, shadows or keyframes), its three typefaces, the Polaris star in the header and the Asset-31 mark once on the pass', () => {
  const css = CABIN_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(CABIN_HTML, /^<!doctype html><html lang="en">/);
  assert.equal(/[\u4e00-\u9fff]/.test(CABIN_HTML), false, 'no Chinese anywhere on the page');
  for (const x of ['linear-gradient', 'radial-gradient', 'conic-gradient', 'gradient', 'backdrop-filter', 'box-shadow', '@keyframes', 'body::before', 'body::after', 'Jost', 'Marcellus']) assert.equal(CABIN_HTML.includes(x), false, x);
  assert.equal(/shadow/.test(css), false, 'no shadows of any kind');
  let depth = 0; for (const c of css) { if (c === '{') depth++; if (c === '}') { depth--; assert.ok(depth >= 0, 'a } without its {'); } } assert.equal(depth, 0, 'the CSS braces balance');
  assert.ok(CABIN_HTML.includes('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap'));
  assert.match(css, /--f:"IBM Plex Sans",/); assert.match(css, /--fm:"IBM Plex Mono",/); assert.match(css, /--fb:"Barlow Condensed",/);
  /* the Polaris Airways mark (Asset-31: one path): defined once, the star alone in the header, the whole mark once on the pass */
  const d = CABIN_HTML.match(/<path id="plr" d="([^"]+)"\/>/);
  assert.ok(d, 'the mark is defined'); assert.equal(CABIN_HTML.match(/<path id="plr" /g).length, 1);
  assert.equal(d[1].length, 14670); assert.ok(d[1].startsWith('M1833.036 371.165 L1904.48 0 L1978.611 371.075 ')); assert.ok(d[1].endsWith('C1596.898 3343.162 1407.888 3286.146 1239.198 3196.064 Z'));
  assert.equal(CABIN_HTML.match(/viewBox="0 0 15092\.484 3905\.46"/g).length, 1, 'the whole mark once (on the pass)');
  assert.ok(CABIN_HTML.includes('<svg class="ab-logo" viewBox="0 0 15092.484 3905.46" role="img" aria-label="Polaris Airways"><use href="#plr"/></svg>'));
  assert.equal(CABIN_HTML.match(/<use href="#plr"\/>/g).length, 2, 'the header star and the pass, nothing else (no watermark)');
  assert.match(css, /\.ab-logo\{[^}]*fill:#F0F2F2\}/);
  /* the copy */
  for (const x of ['<title>Window Seats · Polaris Airways</title>', '<span class="pt">WINDOW SEATS</span>', '<i></i>LIVE</span>', 'SELECT A WINDOW SEAT', '<i class="sw"></i>Available', '<i class="sw tk"></i>Taken', '<i class="sw sel"></i>Selected', '<i class="sw sp"></i>On air',
    '<label for="nick">Nickname</label>', 'placeholder="Optional, max 12 chars"', '>Claim seat</button>', '>Pick random window</button>', '>Copy link</button>', '>Change seat</button>', '>Leave seat</button>',
    '<h2>Boarding is closed</h2>', 'aria-label="Full screen"', '"Waiting for live cabin camera…"', 'ZW={fwd:"forward",wing:"over wing",aft:"aft"}', '"Over wing"', '"Aft"', '<span class="ex">EXIT</span>', '" SEATED"', '"BOARDING CLOSED"'])
    assert.ok(CABIN_HTML.includes(x), x);
});

await test('the boarding pass: obsidian ATB colours (bronze only for the cabin tag and ON AIR), Barlow Condensed for the airports and the seat, IBM Plex Mono for the fields; horizontal 2.5:1 from 760 px, vertical below; the real QR code', () => {
  const css = CABIN_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css, /\.atb\{[^}]*border:1px solid #2B2F31;[^}]*background:#161819;[^}]*font:500 13\.5px\/1\.25 var\(--fm\)/);
  assert.match(css, /\.ab-bar\{height:3px;background:#1A6772\}/);
  assert.match(css, /\.ab-stub\{[^}]*border-top:1px dashed #2E3336;background:#121415\}/);
  assert.match(css, /\.iata\{display:block;font:600 40px\/1 var\(--fb\)/); assert.match(css, /\.seat\{display:block;font:600 42px\/1 var\(--fb\)/);
  assert.match(css, /\.lbl\{[^}]*var\(--fm\)/);
  assert.deepEqual(css.match(/[^{}]*\{[^}]*#C3A487[^}]*\}/g).map((r) => r.trim().split('{')[0]), ['.ab-cls b', '.fd.on'], 'bronze: the cabin tag and ON AIR, nothing else');
  const wide = css.indexOf('@media(min-width:760px)'); assert.ok(wide > 0);
  const dk = css.slice(wide);
  assert.match(dk, /\.atb\{display:grid;grid-template-columns:minmax\(0,1fr\) 236px;[^}]*aspect-ratio:5\/2;/);
  assert.match(dk, /\.ab-stub\{[^}]*border-top:0;border-left:1px dashed #2E3336\}/);
  assert.match(dk, /\.view\{max-width:980px;margin:0 auto\}/);
  assert.match(css, /@media\(max-width:759px\)\{\.fl\.sm\{display:none\}\.dk\{display:none!important\}\n \.ab-foot\{display:grid;/); assert.match(dk, /\.mb\{display:none!important\}/);
  assert.match(css, /\.stage\{[^}]*aspect-ratio:16\/9;margin:0 -16px 16px;[^}]*background:#000;/);
  /* the pass's fields: its own ids, set as text; the QR code is the page's own, its code escaped */
  assert.ok(PAGE_JS.includes('$("#bpQr").innerHTML=\'<img src="/live/cabin/\'+esc(encodeURIComponent(CODE))+\'/qr.svg" alt="QR code to share this window seat" width="84" height="84">\''));
  for (const id of ['bpDep', 'bpArr', 'bpFl', 'bpFlM', 'bpDt', 'bpDtM', 'bpNm', 'bpNmM', 'bpWin', 'bpWinM', 'bpCab', 'bpCabM', 'bpSt', 'bpAc', 'bpSeat', 'bpSeatM', 'bpSeq', 'bpSeqF', 'bpRt', 'bpFl2', 'bpFt']) {
    assert.match(CABIN_HTML, new RegExp('<b class="[^"]*" id="' + id + '">|<b id="' + id + '">|<span (?:class="[^"]*" )?id="' + id + '">'), id);
    assert.ok(PAGE_JS.includes('T("#' + id + '",'), id + ' is set as text');
  }
  assert.equal(/innerHTML=[^;]*\b(m|ME)\.name/.test(PAGE_JS), false, 'the nickname never as markup');
});

await test('the boarding pass on the page: every field from the state, the date in UTC, "—" for what the cabin does not name, ON AIR with the spotlight, the QR code put in once', async () => {
  const M = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' '), x = new Date(), dd = String(x.getUTCDate()).padStart(2, '0'), date = dd + ' ' + M[x.getUTCMonth()] + ' ' + x.getUTCFullYear();
  /* closed: the page says so */
  const W0 = mkWorld(); await director(W0); const P0 = await page(W0, viewer()); await P0.run(0);
  assert.equal(P0.el('#closed').hidden, false); assert.equal(P0.el('#cnt').textContent, 'BOARDING CLOSED'); assert.equal(P0.el('#board').hidden, true);
  const W = mkWorld(); await open(W); const a = viewer(), v = viewer();
  await claim(W, a, '2A', 'First'); NOW += 1000; const P = await page(W, v);
  await P.run(0); assert.equal(P.el('#cnt').textContent, '1/50 SEATED');
  P.el('#nick').value = 'Mango'; P.seat('4F'); assert.match(P.el('#selT').innerHTML, /^<b>4F<\/b><span>Right forward · Business<\/span>$/);
  P.click('claim'); await P.run(0);
  assert.equal(P.el('#seated').hidden, false); assert.equal(P.el('#cnt').textContent, '2/50 SEATED');
  const t = (id) => P.el('#' + id).textContent;
  assert.deepEqual([t('bpDep'), t('bpArr'), t('bpFl'), t('bpFlM'), t('bpRt'), t('bpFl2')], ['RCTP', 'RJAA', 'PAW123', 'PAW123', 'RCTP → RJAA', 'PAW123']);
  assert.deepEqual([t('bpNm'), t('bpNmM'), t('bpWin'), t('bpWinM'), t('bpSeat'), t('bpSeatM')], ['Mango', 'Mango', 'Right forward', 'Right forward', '4F', '4F']);
  assert.deepEqual([t('bpSeq'), t('bpSeqF'), t('bpCab'), t('bpCabM'), t('bpSt'), P.el('#bpSt').className, t('bpAc')], ['002', '002', '2/50', '2/50', 'SEATED', 'fd', 'A321 · BUSINESS']);
  assert.deepEqual([t('bpDt'), t('bpDtM'), t('bpFt')], [date, date, 'PAW123 · ' + dd + M[x.getUTCMonth()] + ' · 4F']);
  assert.equal(t('hudS'), 'RIGHT FORWARD · 4F');
  assert.equal(P.el('#bpQr').innerHTML, '<img src="/live/cabin/' + W.code + '/qr.svg" alt="QR code to share this window seat" width="84" height="84">');
  /* the director puts the seat on air: within a poll the pass says so (in bronze); the QR code is not put in again */
  P.el('#bpQr').innerHTML = 'kept';
  await director(W, { op: 'spotlight', seat: '4F' }); await P.run(5000);
  assert.deepEqual([t('bpSt'), P.el('#bpSt').className], ['ON AIR', 'fd on']); assert.equal(P.el('#bpQr').innerHTML, 'kept');
  /* the first passenger leaves: one seated, this one now first */
  await leaveSeat(W, a); await P.run(5000);
  assert.deepEqual([t('bpSeq'), t('bpCab'), P.el('#cnt').textContent], ['001', '1/50', '1/50 SEATED']);
  assert.deepEqual(P.errors, []);
  /* no flight, airports or aircraft named: "—", never "undefined" or a made-up number (the seat map: the A321neo's) */
  const W2 = mkWorld(); await open(W2, { flight: '', from: '', to: '', ac: '' }); const P2 = await page(W2, viewer());
  await P2.run(0); P2.seat('12F'); P2.click('claim'); await P2.run(0);
  const t2 = (id) => P2.el('#' + id).textContent;
  assert.deepEqual([t2('bpDep'), t2('bpArr'), t2('bpFl'), t2('bpRt'), t2('bpAc'), t2('bpNm'), t2('bpWin'), t2('bpSeat'), t2('bpSeq')], ['—', '—', '—', '— → —', '— · ECONOMY', 'Guest', 'Right over wing', '12F', '001']);
  assert.equal(t2('bpFt'), '— · ' + dd + M[x.getUTCMonth()] + ' · 12F'); assert.equal(P2.el('#fno').textContent, 'POLARIS'); assert.equal(t2('hudS'), 'RIGHT OVER WING · 12F');
  assert.deepEqual(P2.errors, []);
  /* the A350: a window in Business, its class on the pass */
  const W3 = mkWorld(); await open(W3, { ac: 'A359' }); const P3 = await page(W3, viewer());
  await P3.run(0); P3.seat('3K'); assert.match(P3.el('#selT').innerHTML, /^<b>3K<\/b><span>Right forward · Business<\/span>$/); P3.click('claim'); await P3.run(0);
  assert.deepEqual([P3.el('#bpAc').textContent, P3.el('#bpSeat').textContent, P3.el('#bpWin').textContent], ['A359 · BUSINESS', '3K', 'Right forward']);
  assert.deepEqual(P3.errors, []);
});

/* ---- 8. the relay's guest: one camera, nothing else ---- */
const HELLO = { mode: 'jpeg', cams: [{ i: 0, name: 'Cockpit', w: 1280, h: 720 }, { i: 1, name: 'Outside', w: 1280, h: 720 }, { i: 2, name: 'Left wing', w: 960, h: 540 }, { i: 3, name: 'Right wing', on: false }] };
await test('guest: told only of its own camera (live, codec, size: never the link, names or anything else); only its own camera\'s pictures', async () => {
  const W = mkWorld(), R = W.relay(), pub = await pubOn(W, 'cam', HELLO);
  const g2 = await guest(W, 2, pidN(2)), g3 = await guest(W, 3, pidN(3)), view = await staff(W, 'view'), dir = await staff(W, 'dir');
  assert.deepEqual(g2.texts(), [{ t: 'hello', role: 'guest', cam: 2, live: true, codec: 'jpeg', w: 960, h: 540 }]);
  assert.deepEqual(g3.texts()[0], { t: 'hello', role: 'guest', cam: 3, live: false, codec: 'jpeg', w: 0, h: 0 });
  assert.deepEqual((await guest(W, 1, pidN(1))).texts()[0].live, true);
  let seq = 0;
  for (let k = 0; k < 3; k++) for (const cam of [0, 1, 2, 3]) await R.webSocketMessage(pub, frame({ cam, seq: ++seq }));
  assert.deepEqual(g2.bins().map(camOf), [2, 2, 2]); assert.deepEqual(g3.bins().map(camOf), [3, 3, 3]);
  assert.deepEqual(new Set(view.bins().map(camOf)), new Set([0, 1, 2, 3]));
  /* a new link for Polaris Cam: the director hears of it, a guest never */
  const tok = (await (await R.fetch(new Request('https://cam/token', { method: 'POST', body: JSON.stringify({ who: 'd@p.test' }) }))).json()).token;
  assert.equal(lastOf(dir, 'token').token, tok);
  /* Polaris Cam gone and back: a guest is told its camera's state, nothing more */
  await R.webSocketClose(pub, 1000); pub.readyState = 3;
  assert.deepEqual(lastOf(g2, 'cam'), { t: 'cam', live: false, codec: '', w: 0, h: 0 });
  const pub2 = await pubOn(W, 'cam', HELLO); assert.equal(lastOf(g2, 'cam').live, true);
  for (const g of [g2, g3]) {
    for (const m of g.texts()) { assert.ok(['hello', 'cam'].includes(m.t), JSON.stringify(m)); assert.deepEqual(Object.keys(m).sort(), (m.t === 'hello' ? ['cam', 'codec', 'h', 'live', 'role', 't', 'w'] : ['codec', 'h', 'live', 't', 'w'])); }
    const all = JSON.stringify(g.texts()); for (const x of [tok, 'Cockpit', 'Left wing', 'token', 'watchers', 'pub']) assert.equal(all.includes(x), false, x);
  }
  /* a late guest gets its own camera's latest picture at once, no other */
  for (const cam of [1, 0]) await R.webSocketMessage(pub2, frame({ cam, seq: ++seq }));
  const g0 = await guest(W, 0, pidN(9)); assert.deepEqual(g0.bins().map(camOf), [0]);
});

await test('guest: no privileges: pictures, hellos and staff messages from it are dropped; acks and key frames for its own camera only, a key at most every 2 s', async () => {
  const W = mkWorld(), R = W.relay(), pub = await pubOn(W, 'cam', HELLO), g = await guest(W, 2, pidN(4)), view = await staff(W, 'view');
  pub.clear(); view.clear();
  await R.webSocketMessage(g, frame({ cam: 2, seq: 99 }));
  await R.webSocketMessage(g, JSON.stringify({ t: 'hello', v: 'x', mode: 'h264', cams: [] }));
  assert.equal(view.bins().length, 0); assert.equal((await (await R.fetch(new Request('https://cam/state?role=view'))).json()).pub.mode, 'jpeg');
  await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 0 })); await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: '1' }));
  assert.deepEqual(pubKeys(pub), [], 'no key frame of another camera');
  await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2 })); await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2 }));
  NOW += 1500; await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2 }));
  assert.deepEqual(pubKeys(pub), [2]);
  NOW += 600; await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2 })); assert.deepEqual(pubKeys(pub), [2, 2]);
  await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2, pad: 'x'.repeat(300) })); NOW += 3000; await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 2, pad: 'x'.repeat(300) }));
  assert.deepEqual(pubKeys(pub), [2, 2], 'a long message is dropped');
  /* flow control: 8 pictures unacked, then paused; its ack (own camera) lets them through, another camera's does not */
  for (let s = 1; s <= 10; s++) await R.webSocketMessage(pub, frame({ cam: 2, seq: 100 + s }));
  assert.deepEqual(g.bins().map(seqOf), [101, 102, 103, 104, 105, 106, 107, 108]);
  await R.webSocketMessage(g, JSON.stringify({ t: 'ack', cam: 0, seq: 108 })); await R.webSocketMessage(pub, frame({ cam: 2, seq: 111 }));
  assert.equal(g.bins().length, 8);
  await R.webSocketMessage(g, JSON.stringify({ t: 'ack', cam: 2, seq: 108 })); await R.webSocketMessage(pub, frame({ cam: 2, seq: 112 }));
  assert.equal(seqOf(g.bins().at(-1)), 112);
  await R.webSocketMessage(g, 'ping'); assert.equal(g.sent.at(-1), 'pong');
});

await test('guest: 50 a channel (4029 "Cabin is full"), which never keeps a staff page out; guests count as watching; one leaving makes room', async () => {
  const W = mkWorld(), R = W.relay(), pub = await pubOn(W, 'cam', HELLO), gs = [];
  for (let k = 0; k < GUEST_MAX; k++) gs.push(await guest(W, k % 4, pidN(100 + k)));
  assert.ok(gs.every((g) => g.closed === null));
  assert.equal(lastOf(pub, 'watch').n, 50, 'Polaris Cam sends while only guests watch');
  const full = await guest(W, 2, pidN(999)); assert.deepEqual(full.closed, { code: 4029, reason: CABIN_FULL });
  const dir = await staff(W, 'dir'), view = await staff(W, 'view');
  assert.equal(dir.closed, null); assert.equal(view.closed, null);
  assert.equal(dir.texts()[0].t, 'hello'); assert.equal(dir.texts()[0].watchers, 51); assert.equal(lastOf(pub, 'watch').n, 52);
  assert.equal(lastOf(dir, 'pub').watchers, 52);
  /* a guest's own pass again (the page reloaded): the new socket takes over, it is not one more */
  const again = await guest(W, 1, pidN(101)); assert.equal(again.closed, null); assert.deepEqual(gs[1].closed, { code: 4000, reason: 'Opened again elsewhere' });
  assert.equal(R.guests().length, 50);
  gs[5].readyState = 3; await R.webSocketClose(gs[5], 1001);
  assert.equal(lastOf(pub, 'watch').n, 51);
  assert.equal((await guest(W, 3, pidN(1000))).closed, null); assert.equal((await guest(W, 3, pidN(1001))).closed.code, 4029);
  assert.equal((await (await R.fetch(new Request('https://cam/state?role=view'))).json()).watchers, 52);
});

await test('guest: a wrong camera or pass id is closed 4004; kick-guests closes by pass ids, all but those kept, or all (4012 when asked); staff stay', async () => {
  const W = mkWorld(), R = W.relay();
  for (const q of ['cam=4&pid=' + pidN(1), 'cam=-1&pid=' + pidN(1), 'cam=x&pid=' + pidN(1), 'cam=1&pid=short', 'cam=1&pid=' + 'x'.repeat(41), 'cam=1&pid=bad%20id', 'cam=1']) {
    const r = await R.fetch(up('https://cam/guest?' + q)); assert.deepEqual(r.webSocket.peer.closed, { code: 4004, reason: GUEST_GONE }, q);
  }
  const gs = []; for (let k = 0; k < 5; k++) gs.push(await guest(W, 2, pidN(k)));
  const dir = await staff(W, 'dir'), view = await staff(W, 'view');
  const kick = async (b) => (await (await R.fetch(new Request('https://cam/kick-guests', { method: 'POST', body: JSON.stringify(b) }))).json());
  assert.deepEqual(await kick({ ids: [pidN(0), 'nobody'] }), { ok: true, closed: 1 }); assert.equal(gs[0].closed.code, 4004);
  assert.deepEqual(await kick({ keep: [pidN(1), pidN(2)] }), { ok: true, closed: 2 }); assert.deepEqual([gs[3].closed.code, gs[4].closed.code, gs[1].closed], [4004, 4004, null]);
  assert.deepEqual(await kick({ code: 4012 }), { ok: true, closed: 2 }); assert.deepEqual(gs[1].closed, { code: 4012, reason: GUEST_MOVED });
  assert.deepEqual(await kick({}), { ok: true, closed: 0 });
  assert.equal(dir.closed, null); assert.equal(view.closed, null);
  assert.equal(lastOf(dir, 'pub').watchers, 2);
  /* the relay's own staff route is not for guests: a GET of kick-guests is nothing */
  assert.equal((await R.fetch(new Request('https://cam/kick-guests'))).status, 404);
});

await test('guest: after the relay leaves memory, its guests are still known by their attachment: their own camera only, their own acks', async () => {
  const W = mkWorld(), pub = await pubOn(W, 'cam', HELLO), g = await guest(W, 1, pidN(7)), o = W.relayOf('cam');
  o.relay = new CamRelay(o.ctx, W.env); const R = o.relay;
  for (const cam of [0, 1, 2, 3]) await R.webSocketMessage(pub, frame({ cam, seq: 10 + cam }));
  assert.deepEqual(g.bins().map(camOf), [1]);
  pub.clear(); await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 0 })); await R.webSocketMessage(g, JSON.stringify({ t: 'key', cam: 1 }));
  assert.deepEqual(pubKeys(pub), [1]);
  const k = await (await R.fetch(new Request('https://cam/kick-guests', { method: 'POST', body: JSON.stringify({ ids: [pidN(7)] }) }))).json(); assert.equal(k.closed, 1);
});

/* ---- 9. the admin's route (mail.js): Broadcast sees it, "direct the live broadcast" changes it; JSON from its own page ---- */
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
  people: { 'dir@p.test': { role: 'director' }, 'watch@p.test': { role: 'watcher' }, 'ops@p.test': { role: 'nobc' }, 'fwdir@p.test': { role: 'fwdir' }, 'adm@p.test': { role: 'admin' } },
  roles: { director: { name: 'Director', pages: ['bc'], can: ['live'] }, watcher: { name: 'Watcher', pages: ['bc'], can: [] }, nobc: { name: 'Ops', pages: ['fw'], can: ['msg'] }, fwdir: { name: 'Flight Watch lead', pages: ['fw'], can: ['live'] } },
};
const kv = { m: new Map([['admin:v1:roles', JSON.stringify(roles)]]), async get(k, t) { const v = this.m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { this.m.set(k, v); } };
async function adminApi(W, email, { method = 'GET', body, ctype = 'application/json', headers = {} } = {}) {
  const h = { 'Cf-Access-Jwt-Assertion': await signIn(email), ...headers };
  if (body !== undefined && ctype) h['Content-Type'] = ctype;
  const req = new Request(ORIGIN + '/admin/api/cabin', { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return mailAdmin(req, new URL(req.url), { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, STORE: kv, CABIN: W.env.CABIN, CAM: W.env.CAM, DESK: W.env.DESK }, {});
}

await test('admin GET /admin/api/cabin: whoever sees Broadcast (a director, a watcher, an administrator); no one else', async () => {
  const W = mkWorld(); await open(W);
  for (const who of ['dir@p.test', 'watch@p.test', 'adm@p.test']) {
    const r = await adminApi(W, who); assert.equal(r.status, 200, who); const j = await r.json(); assert.equal(j.cfg.code, W.code); assert.equal(j.cfg.on, true);
  }
  for (const who of ['ops@p.test', 'fwdir@p.test', 'stranger@p.test']) assert.equal((await adminApi(W, who)).status, 403, who);
});

await test('admin POST /admin/api/cabin: "direct the live broadcast" and Broadcast; JSON only (415); cross-site (Origin or Sec-Fetch-Site) 403 before anything', async () => {
  const W = mkWorld(); await director(W); const before = W.code;
  for (const who of ['watch@p.test', 'fwdir@p.test', 'ops@p.test', 'stranger@p.test']) assert.equal((await adminApi(W, who, { method: 'POST', body: { op: 'code' } })).status, 403, who);
  assert.equal((await director(W)).j.cfg.code, before, 'nothing changed');
  assert.equal((await adminApi(W, 'dir@p.test', { method: 'POST', body: { op: 'reset' }, ctype: 'text/plain' })).status, 415);
  assert.equal((await adminApi(W, 'dir@p.test', { method: 'POST', body: { op: 'reset' }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await adminApi(W, 'dir@p.test', { method: 'POST', body: { op: 'reset' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await adminApi(W, 'dir@p.test', { method: 'POST', body: { op: 'drop tables' } })).status, 400);
  const ok = await adminApi(W, 'dir@p.test', { method: 'POST', body: { op: 'cfg', on: true, flight: 'paw9' }, headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(ok.status, 200); const j = await ok.json(); assert.equal(j.cfg.on, true); assert.equal(j.cfg.flight, 'PAW9'); assert.equal(j.cfg.by, 'dir@p.test');
  assert.equal((await adminApi(W, 'adm@p.test', { method: 'POST', body: { op: 'cfg', on: false } })).status, 200);
  /* the cabin's own check too (the route is reached only through mail.js, but says no by itself) */
  const u = new URL(ORIGIN + '/admin/api/cabin');
  const r = await cabinAdmin(new Request(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"op":"reset"}' }), u, W.env, 'x@p.test', false); assert.equal(r.status, 403);
  assert.equal((await cabinAdmin(new Request(u, { method: 'PUT', body: '{}' }), u, W.env, 'x', true)).status, 405);
  assert.equal((await cabinAdmin(new Request(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"op":"cfg","flight":"' + 'x'.repeat(4000) + '"}' }), u, W.env, 'x', true)).status, 413);
  assert.equal((await cabinAdmin(new Request(u), u, {}, 'x', true)).status, 503);
});

/* ---- 10. the pages and the wiring ---- */
const scriptsOf = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
const idsOf = (html) => new Set([...html.matchAll(/\bid=(?:"|\\")([A-Za-z][\w-]*)/g)].map((x) => x[1]).concat([...html.matchAll(/\bid=\\?'?([A-Za-z][\w-]*)/g)].map((x) => x[1])));
await test('the window page: well formed, its one script parses, every element it looks for is there, nothing the template string would change', () => {
  assert.match(CABIN_HTML, /^<!doctype html><html lang="en">/); assert.ok(CABIN_HTML.trimEnd().endsWith('</html>'));
  assert.match(CABIN_HTML, /<svg class="star" viewBox="0 0 3804 3906" role="img" aria-label="Polaris Airways"><use href="#plr"\/><\/svg>/);
  assert.equal(CABIN_HTML.includes('${'), false); assert.equal(CABIN_HTML.includes('undefined'), false);
  const L = scriptsOf(CABIN_HTML); assert.equal(L.length, 1);
  assert.doesNotThrow(() => new vm.Script(L[0], { filename: 'cabin-inline.js' }));
  const ids = idsOf(CABIN_HTML), want = [...L[0].matchAll(/(?:\$|\bT)\("#([\w-]+)/g)].map((x) => x[1]);
  assert.ok(want.length >= 20);
  for (const id of new Set(want)) assert.ok(ids.has(id), '#' + id + ' is not on the page');
  for (const x of ['/state', '/claim', '/leave', '/ws?pass=', '"ack"', '"key"', '4001', '4004', '4012', '4029', 'VideoDecoder', 'createImageBitmap', 'visibilitychange'])
    assert.ok(L[0].includes(x), x);
  assert.equal(/\bfetch\("https?:/.test(L[0]), false, 'only its own origin');
});

await test('the overlay (OBS): the window seat\'s badge, and its script parses; the Broadcast card on the admin page: its fields, and every script parses', async () => {
  const u = new URL(ORIGIN + '/live/o/' + 'a'.repeat(24)), ov = await (await deskPublic(new Request(u), u, {})).text();
  assert.match(ov, /<div id="spot" class="glass" hidden>/); assert.match(ov, /id="spotS"/); assert.match(ov, /id="spotN"/); assert.match(ov, /<small>WINDOW SEAT<\/small>/);
  const OL = scriptsOf(ov); assert.ok(OL.length >= 1 && OL.some((s) => s.includes('SPOT')));
  for (const s of OL) assert.doesNotThrow(() => new vm.Script(s, { filename: 'overlay-inline.js' }));
  for (const id of ['bcCab', 'cbOn', 'cbFlight', 'cbFrom', 'cbTo', 'cbAc', 'cbLay', 'cbL', 'cbR', 'cbMax', 'cbSave', 'cbReset', 'cbUrl', 'cbCopy', 'cbQrB', 'cbNew', 'cbQr', 'cbSpot', 'cbPax'])
    assert.match(ADMIN_HTML, new RegExp('id="' + id + '"'), id);
  assert.match(ADMIN_HTML, /Cabin Window Seats/); assert.match(ADMIN_HTML, /\/admin\/api\/cabin/); assert.match(ADMIN_HTML, /qr\.svg/);
  /* the cards' scripts are where cam.test.mjs and admin-p*.test.mjs cut the page: its own after Broadcast's players */
  assert.ok(ADMIN_HTML.includes('PG_LOAD.bc=()=>{BC.want=true;bcOpen();bcAll();bcCamOn()};'));
  assert.ok(ADMIN_HTML.indexOf('/admin/api/cabin') > ADMIN_HTML.indexOf('PG_LOAD.bc=()=>{BC.want=true;bcOpen();bcAll();bcCamOn()};'));
  const L = scriptsOf(ADMIN_HTML); for (const s of L) assert.doesNotThrow(() => new vm.Script(s, { filename: 'admin-inline.js' }));
});

await test('wiring: index.js exports Cabin and routes /live/cabin/; wrangler.toml binds CABIN with its own migration (the others as they were)', () => {
  const idx = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(idx, /export \{ Cabin \} from '\.\/cabin\.js';/); assert.match(idx, /if \(CABIN_ROUTE\.test\(new URL\(req\.url\)\.pathname\)\)/);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(toml, /name = "CABIN"\nclass_name = "Cabin"/); assert.match(toml, /\[\[migrations\]\]\ntag = "cabin-v1"\nnew_sqlite_classes = \["Cabin"\]/);
  const tags = [...toml.matchAll(/^tag = "([^"]+)"/gm)].map((m) => m[1]);
  /* cabin-v1 right after photos-v1, the ones after it newer (Black Box Theater's reel-v1, Dec 2026) */
  assert.equal(new Set(tags).size, tags.length); assert.ok(tags.includes('cabin-v1')); assert.equal(tags.indexOf('cabin-v1'), tags.indexOf('photos-v1') + 1);
  assert.equal(toml.match(/class_name = "Cabin"/g).length, 1);
  const mail = readFileSync(new URL('../src/mail.js', import.meta.url), 'utf8');
  assert.match(mail, /\[\/\^\\\/admin\\\/api\\\/cabin\$\/, \['bc'\]\]/); assert.match(mail, /if \(path === '\/admin\/api\/cabin'\) return 'live';/);
});

await test('syntax: cabin.js, cam.js, desk.js, admin.js, mail.js, index.js and this test pass node --check', () => {
  for (const f of ['cabin.js', 'cam.js', 'desk.js', 'admin.js', 'mail.js', 'index.js']) execFileSync(process.execPath, ['--check', fileURLToPath(new URL('../src/' + f, import.meta.url))], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', fileURLToPath(import.meta.url)], { stdio: 'pipe' });
});

globalThis.fetch = realFetch; Date.now = realNow;
console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ', all passed'));

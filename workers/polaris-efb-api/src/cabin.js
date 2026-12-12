/* ---------- Cabin Window Seats (Operations admin › Broadcast, Dec 2026) ----------
   The viewers of a Polaris live broadcast take a window seat on the flight, on their phone, with no sign-in, and look
   out of it: the left windows show one of Polaris Cam's cameras, the right windows another (the director picks which,
   so the pilot keeps Cam 1 and Cam 2 for the cockpit and the outside). Each row looks a little different (where the
   window is cropped and how far it is zoomed: forward, over the wing, aft). The director turns the cabin on, sees who
   sits where, and can put one seat on the overlay in OBS ("WINDOW SEAT" over "23A · <nickname>").
   One Durable Object ('cabin', this class) keeps the cabin; the pictures come from Polaris Cam's relay (cam.js), on the
   channel Broadcast shows (its own 'cam' when a PC is on it with Broadcast's link, else the streaming pilot's
   'pilot:<ID>' while the desk is on: Option A), to a read-only 'guest' socket that gets one camera. A pilot's channel
   is never opened to the public while the desk is off (the desk keeps its last pilot), and the windows follow the
   source as it moves (Broadcast's own PC on or off, another streaming pilot, the desk off): those on the old channel
   are closed (4002) and connect again to the new one.
     GET  /live/cabin/<code>              the boarding pass and window page (mobile first; no sign-in: the code)
     GET  /live/cabin/<code>/state        -> { on, flight, from, to, ac, layout, rows, letters, win, cabin, seats: { "23A":
                                             { name, at } }, count, maxSeats, spotlight: { seat, name } | null, active
                                             (boarding open: on, and a seat left), fl: { alt, gs, ph } | null, mine }
                                             mine: the viewer's own seat (by the boarding pass in X-Cabin-Pass, or the
                                             cabin cookie) { seat, name, side, row, zone, cls, panX, panY, zoom, vignette,
                                             pass (a fresh one) }, or null. Seen: keeps the seat
     POST /live/cabin/<code>/claim        { seat: '23A' | 'random' | 'L' | 'R', name, pass? } -> { ok, seat, moved, ...state }
                                             one seat a viewer: taking another moves them (their old window closes)
     POST /live/cabin/<code>/leave        { pass? } -> { ok, seat }
     GET  /live/cabin/<code>/ws?pass=     (WebSocket) the window: on to the relay's 'guest' role (cam.js), one camera
     GET  /live/cabin/<code>/qr.svg       the page's link as a QR code (for the admin, or an Image source in OBS)
     GET  /admin/api/cabin                -> { cfg, seats: [{ seat, name, at, seen, side, row, zone, cls }], count,
                                             cabin, cabins, ... }
                                             (staff who see Broadcast, via mail.js)
     POST /admin/api/cabin                { op: 'cfg', on, flight, from, to, ac, cams: { L, R },
                                             maxSeats } | { op: 'reset' } | { op: 'spotlight', seat } (seat '' for none)
                                             | { op: 'kick', seat } | { op: 'code' } (a new link: the old one stops)
                                             (staff who may direct the live broadcast and see Broadcast; JSON only)
   Seats: the windows only, on the seat map of the aircraft the director names (CABINS: the A320, the A321neo or the
   A350-900, as the EFB's loadsheet has them; Dec 2026, before that one 30-row map for every type): A (left) and F
   (right) on the A320 and the A321neo, A and K on the A350, in Business and Economy alike; each row forward of the
   wing, over it or aft. At most maxSeats (1-50, 50 by default: the relay takes
   50 guests a channel). A viewer is their cabin cookie (pcab), or without one their network; one network (IP) may
   hold IP_SEATS seats at most, so nobody can take the whole cabin. A seat nobody has looked at for 10 minutes (the
   page asks for the state every few seconds while it shows) is freed, and its window closed.
   The boarding pass (bp.<payload>.<sig>, HMAC-SHA256 with this object's own key) names the seat, its pass id, the
   cabin's code and session; it is good for 30 minutes (the page gets a fresh one with each state) and only while that
   seat is still its own: a reset, the cabin turned off or a new link (a new session) ends every pass at once, and
   their windows are closed (4004).
   The window's socket is closed: 4001 for a pass that is not one or has run out (the page asks for a fresh one), 4004
   when the seat is no longer theirs or the cabin closed, 4012 when the director changed the window cameras and 4002
   when Broadcast's source moved to another channel (both connect again at once), 4028 when its network asked too
   often (it tries again a little later), 4029 when the channel has its 50 guests (CABIN_FULL, cam.js).
   The spotlight (the overlay in OBS) shows the nickname the director saw when they chose the seat: the seat's
   viewer renaming themselves, moving or leaving takes it off the overlay.
   Each network's requests are limited here (this one object sees them all) and, more loosely, in each isolate.
   Kept in storage: key (the pass key, made once), st { cfg { on, code, sess, flight, from, to, ac, layout, cams,
   maxSeats, spot, spotName, by, at }, seats { "23A": { name, id (cookie or network), iph (the network, hashed with
   the key: never the address itself), pid, at, seen (kept at least every 30 s while the page asks) } }, chans { 'cam'
   | 'pilot:<ID>': when last used }, src { chan (the channel the windows watch now), gen (one more each move: the page
   reconnects when it changes) } }. Every minute while the cabin is on (the alarm), seats not seen for 10 minutes are
   freed, the source is checked, every window socket whose seat is gone is closed, and any still on a channel the
   source left (4002). */
import { normPilot, GUEST_MAX, GUEST_SWITCHED } from './cam.js';

export const MAX_SEATS = Math.min(50, GUEST_MAX), IDLE_MS = 10 * 60_000, PASS_S = 30 * 60, IP_SEATS = 4, NAME_MAX = 12;
const SWEEP_MS = 60_000, DESK_MS = 5_000, SRC_MS = 5_000, SAVE_MS = 30_000, FL_OLD = 60_000, CHAN_MS = 86400_000, OLD_CHAN_MS = 3600_000;
export const CABIN_PASS = 'Boarding pass expired or invalid', CABIN_GONE = 'This window seat is no longer yours', CABIN_BUSY = 'Too many requests', CABIN_SWITCHED = GUEST_SWITCHED;
/* the seat maps, one for each of Polaris's types (the layout, kept in the settings, is its key): the classes, rows and
   seats abreast the EFB's loadsheet counts (efb/app-*.js, ACDB: the A320 all Economy, 180 seats; the A321neo 20 in
   Business and 174 in Economy; the A350-900 32 and 261), its rows numbered from the front, one after another. A class:
   its letter, its rows, and its seats between the aisles ('AC DF': A and C, the aisle, D and F); the window seats are
   the first and the last letter, the same in both classes. wing: the first and the last row that look out over the
   wing; exits: the rows with a door or an overwing exit just ahead of them (besides the door ahead of row 1 and the
   one behind the last row). The wing and the doors are where the type's usual seat maps have them, near enough for a
   picture of the cabin: no one airline's */
export const CABINS = {
  A320: { name: 'A320', wide: false, cls: [['Y', 30, 'ABC DEF']], wing: [9, 17], exits: [12, 13] },
  A21N: { name: 'A321neo', wide: false, cls: [['J', 5, 'AC DF'], ['Y', 29, 'ABC DEF']], wing: [10, 22], exits: [8, 23] },
  A359: { name: 'A350-900', wide: true, cls: [['J', 8, 'A DG K'], ['Y', 29, 'ABC DEG HJK']], wing: [11, 20], exits: [9, 21] },
};
export const CLASSES = { J: 'Business', Y: 'Economy' };
export const DEF_CABIN = 'A21N';
/* the seat map of an aircraft type as a plan or the director writes it (ICAO, or near it: A21N, A321, A20N, A359,
   A350-900): the A350's for any widebody, the A320's for the A320, A319 and A318, the A321neo's for anything else;
   '' for none. admin.js's cbCabOf is the same */
export function cabinOf(ac) {
  const t = String(ac == null ? '' : ac).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!t) return '';
  if (/^A35/.test(t)) return 'A359';
  if (/^(A21N|A321)/.test(t)) return 'A21N';
  if (/^(A20N|A320|A319|A318|A19N|A18N)/.test(t)) return 'A320';
  if (/^(A30|A310|A33|A34|A38|B74|B76|B77|B78|IL9|MD11|DC10|L101)/.test(t)) return 'A359';
  return DEF_CABIN;
}
export const ZONES = { fwd: 'Forward cabin', wing: 'Over the wing', aft: 'Aft cabin' };
/* the cameras the windows show by default: Cam 3 on the left, Cam 4 on the right (0-based slots 2 and 3) */
export const DEF_CAMS = { L: 2, R: 3 };
/* each kind of request, a network: [at once, then one every ms] */
const LIMITS = { page: [60, 500], state: [120, 200], claim: [8, 4000], gate: [30, 1000] };
const ISO = [240, 100];   /* in each isolate, a network, any request */

const line = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const enc = (s) => new TextEncoder().encode(s);
const b64u = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const randInt = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const CODE_ABC = 'abcdefghijkmnpqrstuvwxyz23456789';
export const newCode = () => Array.from(rand(10), (b) => CODE_ABC[b & 31]).join('');
const newId = (n = 12) => b64u(rand(n));
export const codeOk = (c) => typeof c === 'string' && /^[A-Za-z0-9]{6,32}$/.test(c);
const cidOk = (c) => (typeof c === 'string' && /^[A-Za-z0-9_-]{16,40}$/.test(c) ? c : '');
const json = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h } });
const upgrade = (req) => (req.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
const cabinStub = (env) => env.CABIN.get(env.CABIN.idFromName('cabin'));
const relayStub = (env, ch) => env.CAM.get(env.CAM.idFromName(ch));
function refuse(code, why) { const [client, server] = Object.values(new WebSocketPair()); server.accept(); server.close(code, why); return new Response(null, { status: 101, webSocket: client }); }

/* ---- the seats ---- */
const cabOf = (layout) => CABINS[layout] || CABINS[DEF_CABIN];
/* a seat map's classes, with the rows each has: [{ c: 'J', name: 'Business', from: 1, to: 5, groups: ['AC', 'DF'] }, …] */
export function classesOf(layout) { let r = 1; return cabOf(layout).cls.map(([c, n, s]) => { const o = { c, name: CLASSES[c], from: r, to: r + n - 1, groups: s.split(' ') }; r += n; return o; }); }
export const rowCount = (layout) => cabOf(layout).cls.reduce((a, k) => a + k[1], 0);
export const winOf = (layout) => { const s = cabOf(layout).cls[0][2]; return { L: s[0], R: s[s.length - 1] }; };
/* the part of the cabin a row is in: forward of the wing, over it, aft */
export const zoneOf = (row, layout) => { const w = cabOf(layout).wing; return row < w[0] ? 'fwd' : row <= w[1] ? 'wing' : 'aft'; };
export const classOf = (row, layout) => { const k = classesOf(layout).find((x) => row >= x.from && row <= x.to); return k ? k.c : ''; };
/* the seat map as the page draws it (the state's cabin) */
export function cabinOut(layout) {
  const C = cabOf(layout);
  return { id: CABINS[layout] ? layout : DEF_CABIN, name: C.name, wide: C.wide, rows: rowCount(layout), win: winOf(layout), cls: classesOf(layout), wing: [...C.wing], exits: [...C.exits] };
}
/* how a row looks out of its window, the same every time: panX and panY (-1..1, where the window sits in the part of
   the picture that does not fit it), zoom, and how dark the window's edge is. Looking out on the left the nose is to
   the right of the picture (on the right, to the left): the forward rows see the wing further back, the aft rows ahead */
export function seatView(row, side, layout) {
  const n = rowCount(layout), z = zoneOf(row, layout), t = n > 1 ? (row - (n + 1) / 2) / ((n - 1) / 2) : 0, dir = side === 'R' ? -1 : 1, r2 = (v) => Math.round(v * 100) / 100;
  const wob = ((row * 37) % 11) / 10 - 0.5;   /* a little of each row's own */
  return { zone: z, panX: r2(Math.max(-0.75, Math.min(0.75, -t * 0.6 * dir + wob * 0.12))), panY: r2(z === 'wing' ? 0.12 : z === 'aft' ? 0.05 : -0.04),
    zoom: r2({ fwd: 1.06, wing: 1.12, aft: 1.2 }[z] + (row % 3) * 0.02), vignette: r2({ fwd: 0.38, wing: 0.44, aft: 0.5 }[z] + (row % 2) * 0.04) };
}
/* every window seat of a seat map, row by row: 1A, 1F, 2A, 2F … */
export function seatsOf(layout) { const W = winOf(layout), n = rowCount(layout), out = []; for (let r = 1; r <= n; r++) out.push(r + W.L, r + W.R); return out; }
/* a window seat of this cabin: its row, side, class, the camera its window shows and how its window looks; null when it
   is not one */
export function seatInfo(seat, cfg) {
  const c = cfg || cfgIn({}), W = winOf(c.layout), m = /^([1-9][0-9]?)([A-K])$/.exec(String(seat == null ? '' : seat).trim().toUpperCase());
  if (!m || +m[1] > rowCount(c.layout) || (m[2] !== W.L && m[2] !== W.R)) return null;
  const row = +m[1], side = m[2] === W.L ? 'L' : 'R';
  return { seat: row + m[2], row, letter: m[2], side, cls: classOf(row, c.layout), cam: c.cams[side], ...seatView(row, side, c.layout) };
}
/* a nickname: 12 characters at most, no markup, control, invisible or direction-changing characters */
export function nameIn(v) {
  const s = String(v == null ? '' : v).normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f<>&"'`\\]/g, '').replace(/[\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  return [...s].slice(0, NAME_MAX).join('').trim();
}
const camIn = (v, d) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 3 ? n : d; };
const icao = (v) => { const s = String(v == null ? '' : v).trim().toUpperCase(); return /^[A-Z0-9]{3,4}$/.test(s) ? s : ''; };
/* the cabin's settings, as kept: anything missing or wrong takes its default */
export function cfgIn(c) {
  c = c && typeof c === 'object' ? c : {};
  const cams = c.cams && typeof c.cams === 'object' ? c.cams : {}, mx = Math.round(Number(c.maxSeats));
  const spot = typeof c.spot === 'string' && /^[1-9][0-9]?[A-K]$/.test(c.spot) ? c.spot : '';
  /* the seat map: the aircraft's; with none named, the one kept (a 'wb' kept before Dec 2026: the A350's) */
  const ac = String(c.ac == null ? '' : c.ac).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8);
  const layout = cabinOf(ac) || (CABINS[c.layout] ? c.layout : c.layout === 'wb' ? 'A359' : DEF_CABIN);
  return { on: c.on === true, code: codeOk(c.code) ? c.code : '', sess: typeof c.sess === 'string' && /^[A-Za-z0-9_-]{6,24}$/.test(c.sess) ? c.sess : '',
    flight: String(c.flight == null ? '' : c.flight).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8), from: icao(c.from), to: icao(c.to),
    ac, layout,
    cams: { L: camIn(cams.L, DEF_CAMS.L), R: camIn(cams.R, DEF_CAMS.R) }, maxSeats: Number.isFinite(mx) && mx >= 1 ? Math.min(MAX_SEATS, mx) : MAX_SEATS,
    spot, spotName: spot ? nameIn(c.spotName) : '', by: line(c.by, 120), at: +c.at || 0 };
}
function seatsIn(o, cfg) {
  const out = {};
  if (o && typeof o === 'object') for (const [k, s] of Object.entries(o)) {
    if (!s || typeof s !== 'object' || !seatInfo(k, cfg) || seatInfo(k, cfg).seat !== k || typeof s.pid !== 'string') continue;
    out[k] = { name: nameIn(s.name), id: String(s.id || ''), iph: String(s.iph || ''), pid: s.pid, at: +s.at || 0, seen: +s.seen || 0 };
  }
  return out;
}
const chanOk = (k) => k === 'cam' || /^pilot:[A-Z0-9]{2,16}$/.test(k);
const srcIn = (o) => ({ chan: o && chanOk(o.chan) ? o.chan : '', gen: o && Number.isInteger(o.gen) && o.gen >= 0 ? o.gen % 1e6 : 0 });
const chansIn = (o) => { const out = {}; if (o && typeof o === 'object') for (const [k, t] of Object.entries(o)) if (chanOk(k) && +t > 0) out[k] = +t; return out; };
/* where the window seats' pictures come from, as Broadcast shows them (Option A): Broadcast's own channel while a PC is
   on it (its link), else the streaming pilot's own; with neither, Broadcast's own (the windows wait for a PC) */
export function chanOf(masterOn, pilot) { const p = normPilot(pilot); return masterOn || !p ? 'cam' : 'pilot:' + p; }

/* ---- a QR code of the page's link: byte mode, error correction M, versions 1-10 (up to 213 bytes). Each version:
   [error correction codewords a block, blocks, data codewords each, blocks, data codewords each] ---- */
const QR_EC = [null, [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44]];
const QR_AL = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const GF = (() => { const exp = new Uint8Array(512), log = new Uint8Array(256); let x = 1; for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i++) exp[i] = exp[i - 255]; return { exp, log }; })();
const gmul = (a, b) => (a && b ? GF.exp[GF.log[a] + GF.log[b]] : 0);
function rsRem(data, n) {
  let g = [1];
  for (let i = 0; i < n; i++) { const ng = new Array(g.length + 1).fill(0); for (let j = 0; j < g.length; j++) { ng[j] ^= g[j]; ng[j + 1] ^= gmul(g[j], GF.exp[i]); } g = ng; }
  const r = new Array(n).fill(0);
  for (const d of data) { const f = d ^ r.shift(); r.push(0); if (f) for (let j = 0; j < n; j++) r[j] ^= gmul(g[j + 1], f); }
  return r;
}
const QR_MASK = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0, (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];
/* how hard a symbol is to read (ISO 18004's four rules): the mask with the least is used */
function qrPenalty(M) {
  const N = M.length; let p = 0, dark = 0;
  const lines = []; for (let i = 0; i < N; i++) { lines.push(M[i]); lines.push(M.map((row) => row[i])); }
  const F1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], F2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (const L of lines) {
    let run = 1;
    for (let i = 1; i <= N; i++) { if (i < N && L[i] === L[i - 1]) run++; else { if (run >= 5) p += 3 + run - 5; run = 1; } }
    for (let i = 0; i + 11 <= N; i++) { let a = true, b = true; for (let k = 0; k < 11; k++) { if (L[i + k] !== F1[k]) a = false; if (L[i + k] !== F2[k]) b = false; } if (a) p += 40; if (b) p += 40; }
  }
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) { dark += M[r][c]; if (r + 1 < N && c + 1 < N) { const v = M[r][c]; if (M[r][c + 1] === v && M[r + 1][c] === v && M[r + 1][c + 1] === v) p += 3; } }
  return p + Math.max(0, Math.ceil(Math.abs(dark * 20 - N * N * 10) / (N * N)) - 1) * 10;
}
/* the modules, rows of 0 and 1 (no quiet zone), or null when the text is too long; mask: one of 0-7, for the tests */
export function qrMatrix(text, mask) {
  const bytes = [...enc(String(text == null ? '' : text))];
  let ver = 1; for (; ver <= 10; ver++) { const [, b1, d1, b2, d2] = QR_EC[ver]; if (4 + (ver < 10 ? 8 : 16) + 8 * bytes.length <= (b1 * d1 + b2 * d2) * 8) break; }
  if (ver > 10) return null;
  const [ecn, b1, d1, b2, d2] = QR_EC[ver], cap = b1 * d1 + b2 * d2, bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(4, 4); put(bytes.length, ver < 10 ? 8 : 16); for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  const data = []; for (let i = 0; i < bits.length; i += 8) { let v = 0; for (let k = 0; k < 8; k++) v = (v << 1) | bits[i + k]; data.push(v); }
  for (let i = 0; data.length < cap; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = [], ecs = []; let o = 0;
  for (let i = 0; i < b1 + b2; i++) { const n = i < b1 ? d1 : d2, bl = data.slice(o, o + n); o += n; blocks.push(bl); ecs.push(rsRem(bl, ecn)); }
  const cw = []; for (let i = 0; i < Math.max(d1, d2); i++) for (const bl of blocks) if (i < bl.length) cw.push(bl[i]);
  for (let i = 0; i < ecn; i++) for (const e of ecs) cw.push(e[i]);
  const N = 17 + 4 * ver, M = Array.from({ length: N }, () => new Array(N).fill(0)), F = Array.from({ length: N }, () => new Array(N).fill(false));
  const set = (r, c, v) => { M[r][c] = v ? 1 : 0; F[r][c] = true; };
  for (const [r0, c0] of [[0, 0], [0, N - 7], [N - 7, 0]]) for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
    const rr = r0 + r, cc = c0 + c; if (rr < 0 || cc < 0 || rr >= N || cc >= N) continue;
    set(rr, cc, r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
  }
  for (let i = 8; i < N - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const A = QR_AL[ver], last = A.length - 1;
  for (let i = 0; i <= last; i++) for (let j = 0; j <= last; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(A[i] + dr, A[j] + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  const fmt = (mk) => {
    let rem = mk; for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);   /* M is 00: the data is the mask */
    const v = ((mk << 10) | rem) ^ 0x5412, bit = (i) => (v >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6)); set(8, 8, bit(7)); set(8, 7, bit(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) set(8, N - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) set(N - 15 + i, 8, bit(i));
    set(N - 8, 8, 1);
  };
  fmt(0);
  if (ver >= 7) {
    let rem = ver; for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) { const bit = (v >>> i) & 1, a = N - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, bit); set(b, a, bit); }
  }
  let k = 0;
  for (let right = N - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < N; vert++) for (let j = 0; j < 2; j++) {
      const c = right - j, r = ((right + 1) & 2) === 0 ? N - 1 - vert : vert;
      if (!F[r][c] && k < cw.length * 8) { M[r][c] = (cw[k >>> 3] >>> (7 - (k & 7))) & 1; k++; }
    }
  }
  const masked = (mk) => { const X = M.map((row) => row.slice()); for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!F[r][c] && QR_MASK[mk](r, c)) X[r][c] ^= 1; return X; };
  let best = null, bestP = Infinity, bestK = 0;
  for (let mk = 0; mk < 8; mk++) {
    if (mask != null && mk !== mask) continue;
    fmt(mk); const X = masked(mk), pen = mask != null ? 0 : qrPenalty(X);
    if (pen < bestP) { bestP = pen; best = X; bestK = mk; }
  }
  fmt(bestK);
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (F[r][c]) best[r][c] = M[r][c];
  return best;
}
/* the code as an SVG (dark on white, a 4-module quiet zone) */
export function qrSvg(text, px = 6) {
  const m = qrMatrix(text); if (!m) return null;
  const N = m.length, Q = 4, S = N + 2 * Q; let d = '';
  for (let r = 0; r < N; r++) for (let c = 0; c < N;) { if (!m[r][c]) { c++; continue; } let e = c; while (e < N && m[r][e]) e++; d += 'M' + (c + Q) + ' ' + (r + Q) + 'h' + (e - c) + 'v1h-' + (e - c) + 'z'; c = e; }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + S + ' ' + S + '" width="' + S * px + '" height="' + S * px + '" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="' + S + '" height="' + S + '" fill="#fff"/><path d="' + d + '" fill="#0B1426"/></svg>';
}

/* ---- the routes ---- */
/* the public's: /live/cabin/<code>[/state|/claim|/leave|/ws|/qr.svg] */
export const CABIN_ROUTE = /^\/live\/cabin\/([A-Za-z0-9]{6,32})(?:\/(state|claim|leave|ws|qr\.svg))?\/?$/;
const isoMap = new Map();
/* each isolate's own limit for a network (the object's are the ones that count: this only keeps floods off it) */
function isoTake(ip, now = Date.now()) {
  let b = isoMap.get(ip); if (!b) { if (isoMap.size > 5000) isoMap.clear(); b = { t: ISO[0], at: now }; isoMap.set(ip, b); }
  b.t = Math.min(ISO[0], b.t + (now - b.at) / ISO[1]); b.at = now; if (b.t < 1) return false; b.t -= 1; return true;
}
const cookieOf = (req) => { const m = /(?:^|;\s*)pcab=([A-Za-z0-9_-]{16,40})(?:;|$)/.exec(req.headers.get('Cookie') || ''); return m ? m[1] : ''; };
const setCookie = (cid) => 'pcab=' + cid + '; Path=/live/cabin/; Max-Age=172800; HttpOnly; Secure; SameSite=Lax';
const PAGE_HEAD = (host, http) => ({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' " + (http ? 'ws://' : 'wss://') + host + "; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://koz8738.com https://www.koz8738.com" });
const notFound = (url) => new Response(GONE_HTML, { status: 404, headers: PAGE_HEAD(url.host, url.protocol === 'http:') });
export async function cabinPublic(req, url, env) {
  const m = url.pathname.match(CABIN_ROUTE); if (!m) return notFound(url);
  const code = m[1], what = m[2] || 'page', ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!env.CABIN) return what === 'ws' ? refuse(4004, 'Not set up on the server') : json({ error: 'Cabin Window Seats are not set up on the server yet' }, 503);
  if (!isoTake(ip)) return what === 'ws' && upgrade(req) ? refuse(4028, CABIN_BUSY) : json({ error: 'Too many requests: try again in a moment' }, 429, { 'Retry-After': '10' });
  const S = cabinStub(env), q = '?code=' + code, cid = cookieOf(req), H = { 'X-Cabin-IP': ip };
  if (what === 'page' || what === 'qr.svg') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
    const r = await S.fetch('https://cabin/page' + q, { headers: H });
    if (r.status === 404) return what === 'page' ? notFound(url) : json({ error: 'Not found' }, 404);
    if (!r.ok) return r;
    if (what === 'qr.svg') return new Response(qrSvg(url.origin + '/live/cabin/' + code), { status: 200, headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });
    const h = PAGE_HEAD(url.host, url.protocol === 'http:'); if (!cid) h['Set-Cookie'] = setCookie(newId(18));
    return new Response(req.method === 'HEAD' ? null : CABIN_HTML, { status: 200, headers: h });
  }
  if (what === 'state') {
    if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    return S.fetch('https://cabin/state' + q, { headers: { ...H, 'X-Cabin-Pass': (req.headers.get('X-Cabin-Pass') || '').slice(0, 600), 'X-Cabin-Cid': cid } });
  }
  if (what === 'ws') {
    if (!upgrade(req)) return new Response('WebSocket only', { status: 426 });
    const o = req.headers.get('Origin'); if (o && o !== url.origin) return new Response('Not allowed', { status: 403 });
    if (!env.CAM) return refuse(4004, 'Polaris Cam is not set up on the server');
    const r = await S.fetch('https://cabin/gate' + q, { method: 'POST', headers: H, body: JSON.stringify({ pass: (url.searchParams.get('pass') || '').slice(0, 600) }) });
    const j = await r.json().catch(() => null);
    if (!j || !j.ok) return refuse(j && (j.close === 4001 || j.close === 4028) ? j.close : 4004, j && j.close === 4028 ? CABIN_BUSY : (j && j.error) || CABIN_GONE);
    const pilot = j.chan.startsWith('pilot:') ? j.chan.slice(6) : '';
    return relayStub(env, j.chan).fetch(new Request('https://cam/guest?cam=' + j.cam + '&pid=' + encodeURIComponent(j.pid) + '&seat=' + j.seat + (pilot ? '&pilot=' + pilot : ''), req));
  }
  /* claim and leave: JSON from the page itself (a form on another site can send neither) */
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const o = req.headers.get('Origin'), site = req.headers.get('Sec-Fetch-Site');
  if ((o && o !== url.origin) || (site && site !== 'same-origin')) return json({ error: 'Cross-site request blocked' }, 403);
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return json({ error: 'Send JSON' }, 415);
  const t = await req.text(); if (t.length > 2000) return json({ error: 'Too large' }, 413);
  let b; try { b = JSON.parse(t || '{}'); } catch (e) { return json({ error: 'Bad body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Bad body' }, 400);
  const me = cid || newId(18);
  const r = await S.fetch('https://cabin/' + what + q, { method: 'POST', headers: H, body: JSON.stringify({ seat: b.seat, name: b.name, pass: typeof b.pass === 'string' ? b.pass.slice(0, 600) : '', cid: me }) });
  if (cid) return r;
  const out = new Response(r.body, r); out.headers.set('Set-Cookie', setCookie(me)); return out;
}
/* the admin's (from mail.js, after Cloudflare Access and the role: direct = may direct the live broadcast and sees
   Broadcast; mail.js lets in only those who see Broadcast) */
export async function cabinAdmin(req, url, env, who, direct) {
  if (!env.CABIN) return json({ error: 'Cabin Window Seats are not set up on the server yet' }, 503);
  const S = cabinStub(env);
  if (req.method === 'GET' || req.method === 'HEAD') return S.fetch('https://cabin/admin');
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  /* the admin page posts JSON, which a form on another site cannot send (mail.js also turns cross-site requests away) */
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return json({ error: 'Send JSON' }, 415);
  if (!direct) return json({ error: 'Your role cannot direct the live broadcast' }, 403);
  const t = await req.text(); if (t.length > 4000) return json({ error: 'Too large' }, 413);
  let b; try { b = JSON.parse(t); } catch (e) { return json({ error: 'Bad body' }, 400); }
  if (!b || typeof b !== 'object' || !['cfg', 'reset', 'spotlight', 'kick', 'code'].includes(b.op)) return json({ error: 'Not something the cabin can do' }, 400);
  return S.fetch('https://cabin/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...b, who: who || '' }) });
}

/* ---- the cabin: one Durable Object ---- */
export class Cabin {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env || {};
    this.ready = null; this.cfg = null; this.seats = null; this.chans = null; this.key = null;
    this.rl = new Map();                       /* each network's requests: kind:iph -> { t, at } */
    this.dk = { at: 0, v: null };              /* the desk's answer (whose cameras, the numbers), a few seconds old at most */
    this.dirty = false; this.armAt = 0; this.spotDirty = false; this.savedAt = 0;
    this.src = { chan: '', gen: 0 };           /* the channel the windows watch now (kept), and how often it moved */
    this.sv = { at: 0, v: '' };                /* the source as last asked, a few seconds old at most */
    this.fq = null;                            /* the source checks, one at a time */
  }
  load() { return this.ready || (this.ready = this.loadNow().catch((e) => { this.ready = null; throw e; })); }
  async loadNow() {
    const S = this.ctx.storage, st = (await S.get('st')) || {};
    let k = await S.get('key'); if (typeof k !== 'string' || k.length < 40) { k = b64u(rand(32)); await S.put('key', k); }
    const cfg = cfgIn(st.cfg), fresh = !cfg.code; if (fresh) cfg.code = newCode();
    this.key = await crypto.subtle.importKey('raw', unb64u(k), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    this.cfg = cfg; this.seats = seatsIn(st.seats, cfg); this.chans = chansIn(st.chans); this.src = srcIn(st.src);
    if (fresh) await this.save();
  }
  async save() { this.dirty = false; this.savedAt = Date.now(); await this.ctx.storage.put('st', { cfg: this.cfg, seats: this.seats, chans: this.chans, src: this.src }); }
  /* a seat seen now: kept at least every SAVE_MS, so the object leaving memory between alarms cannot free a seat whose
     page is still asking */
  async touch(seat, now) { this.seats[seat].seen = now; this.dirty = true; if (now - this.savedAt >= SAVE_MS) await this.save(); }
  /* the spotlight off (the overlay is told at the end of the request) */
  unspot() { if (this.cfg.spot) { this.cfg.spot = ''; this.cfg.spotName = ''; this.spotDirty = true; } }
  take(kind, iph, now) {
    const [n, every] = LIMITS[kind], k = kind + ':' + iph;
    let b = this.rl.get(k); if (!b) { if (this.rl.size > 20000) this.rl.clear(); b = { t: n, at: now }; this.rl.set(k, b); }
    b.t = Math.min(n, b.t + (now - b.at) / every); b.at = now; if (b.t < 1) return false; b.t -= 1; return true;
  }
  async ipHash(ip) { return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', this.key, enc('ip|' + ip)))).slice(0, 16); }
  async sign(o) { const p = b64u(enc(JSON.stringify(o))); return 'bp.' + p + '.' + b64u(new Uint8Array(await crypto.subtle.sign('HMAC', this.key, enc('bp.' + p)))); }
  /* a boarding pass's payload when its signature is ours (whether it still holds is passLive), else null */
  async verify(t) {
    const m = /^bp\.([A-Za-z0-9_-]{10,500})\.([A-Za-z0-9_-]{43})$/.exec(String(t || '')); if (!m) return null;
    let ok = false; try { ok = await crypto.subtle.verify('HMAC', this.key, unb64u(m[2]), enc('bp.' + m[1])); } catch (e) { ok = false; }
    if (!ok) return null;
    try { const o = JSON.parse(new TextDecoder().decode(unb64u(m[1]))); return o && typeof o === 'object' ? o : null; } catch (e) { return null; }
  }
  passLive(v, now = Date.now()) {
    const c = this.cfg, s = v && this.seats[v.st];
    return !!(v && c.on && v.c === c.code && v.s === c.sess && s && s.pid === v.p && +v.e * 1000 > now);
  }
  passFor(seat, now) { const s = this.seats[seat]; return this.sign({ c: this.cfg.code, s: this.cfg.sess, st: seat, p: s.pid, e: Math.floor(now / 1000) + PASS_S }); }
  seatOfId(id) { if (!id) return ''; for (const [k, s] of Object.entries(this.seats)) if (s.id === id) return k; return ''; }
  /* seats not seen for IDLE_MS: freed (the spotlight with them). -> the pass ids freed */
  sweep(now) {
    const gone = [];
    for (const [k, s] of Object.entries(this.seats)) if (now - (+s.seen || 0) > IDLE_MS) { gone.push(s.pid); delete this.seats[k]; if (this.cfg.spot === k) this.unspot(); }
    return gone;
  }
  /* the seats freed: kept, their windows closed, the overlay told when its seat went */
  async freed(pids) { await this.save(); if (pids.length) await this.kick({ ids: pids }); if (this.spotDirty) await this.pushSpot(); }
  /* close window sockets on the channels given, by default every channel the cabin used ({ ids } | { keep } | {} for
     all; code 4004, 4012 or 4002) */
  async kick(body, list = Object.keys(this.chans)) {
    const C = this.env.CAM; if (!C || typeof C.idFromName !== 'function' || !list.length) return 0;
    let n = 0;
    const r = await Promise.allSettled(list.map((ch) => relayStub(this.env, ch).fetch('https://cam/kick-guests' + (ch.startsWith('pilot:') ? '?pilot=' + ch.slice(6) : ''), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json())));
    for (const x of r) if (x.status === 'fulfilled' && x.value) n += +x.value.closed || 0;
    return n;
  }
  /* the overlay in OBS (desk.js): the seat in the spotlight, with the nickname the director saw when they chose it (a
     viewer cannot put new words on the broadcast), or none */
  async pushSpot() {
    this.spotDirty = false;
    const D = this.env.DESK; if (!D || typeof D.idFromName !== 'function') return;
    const k = this.cfg.spot, s = k && this.seats[k], i = s && seatInfo(k, this.cfg);
    try { await D.get(D.idFromName('desk')).fetch('https://desk/spot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spot: s ? { seat: k, name: this.cfg.spotName, side: i.side } : null }) }); } catch (e) { /* the overlay keeps what it had */ }
  }
  /* the desk: the streaming pilot and their numbers, asked at most every DESK_MS */
  async deskInfo(now) {
    const D = this.env.DESK; if (!D || typeof D.idFromName !== 'function') return null;
    if (now - this.dk.at < DESK_MS) return this.dk.v;
    this.dk.at = now;
    try { const r = await D.get(D.idFromName('desk')).fetch('https://desk/cabin'); if (r.ok) this.dk.v = await r.json(); } catch (e) { /* the last answer stays */ }
    return this.dk.v;
  }
  /* the channel the windows should watch now (chanOf): Broadcast's own while its Polaris Cam is on, else the streaming
     pilot's, but only while the desk is on (it keeps its last pilot when it is off, and a pilot's channel is never
     opened to the public then: the windows wait on Broadcast's own). A few seconds old at most, or asked now (fresh) */
  async source(now, fresh) {
    if (!fresh && this.sv.v && now - this.sv.at < SRC_MS) return this.sv.v;
    let master = false;
    try { const r = await relayStub(this.env, 'cam').fetch('https://cam/state?role=view'); const j = await r.json(); master = !!(j && j.pub && j.pub.on); } catch (e) { master = false; }
    let v = 'cam';
    if (!master) { const d = await this.deskInfo(now); v = chanOf(false, d && d.on === true ? d.pilot : ''); }
    this.sv = { at: now, v };
    return v;
  }
  /* the windows follow the source: when it moved to another channel, those still on the old ones are closed (4002)
     and connect again (to the new one), and the page sees src.gen change. One check at a time, so two requests never
     undo each other. -> the channel now */
  follow(now, fresh) { const p = (this.fq || Promise.resolve()).then(() => this.followNow(now, fresh)); this.fq = p.catch(() => {}); return p; }
  async followNow(now, fresh) {
    const next = await this.source(now, fresh);
    if (next === this.src.chan) return next;
    const was = this.src.chan; this.src = { chan: next, gen: was ? (this.src.gen + 1) % 1e6 : this.src.gen }; await this.save();
    if (was) await this.kick({ code: 4002 }, Object.keys(this.chans).filter((ch) => ch !== next));
    return next;
  }
  async arm(now = Date.now()) { if (this.armAt > now) return; this.armAt = now + SWEEP_MS; try { await this.ctx.storage.setAlarm(this.armAt); } catch (e) { this.armAt = 0; } }
  async alarm() {
    await this.load(); const now = Date.now(); this.armAt = 0;
    const gone = this.sweep(now);
    if (this.cfg.on && Object.keys(this.seats).length) await this.follow(now, true);
    const cur = this.cfg.on ? this.src.chan : '';
    for (const [ch, t] of Object.entries(this.chans)) if ((now - t > CHAN_MS && !this.cfg.on) || (cur && ch !== cur && now - t > OLD_CHAN_MS)) { delete this.chans[ch]; this.dirty = true; }
    if (gone.length || this.dirty || this.spotDirty) await this.save();
    /* every window whose seat is gone (freed, taken away, or one that slipped in as its seat went), and every window
       still on a channel the source left (one that opened as it moved) */
    const chans = Object.keys(this.chans), old = chans.filter((ch) => cur && ch !== cur);
    if (chans.length) await this.kick({ keep: Object.values(this.seats).map((s) => s.pid) }, chans.filter((ch) => !old.includes(ch)));
    if (old.length) await this.kick({ code: 4002 }, old);
    if (this.spotDirty) await this.pushSpot();
    if (this.cfg.on || Object.keys(this.seats).length) await this.arm(now);
  }
  stateBase(now) {
    const c = this.cfg, W = winOf(c.layout), seats = {};
    for (const k of seatsOf(c.layout)) { const s = this.seats[k]; if (s) seats[k] = { name: s.name, at: s.at }; }
    const n = Object.keys(seats).length, d = this.dk.v, f = c.on && d && d.fl && now - (+d.flAt || 0) < FL_OLD ? d.fl : null;
    /* letters: the Economy seats', for a page loaded before the seat maps (Dec 2026) until it is loaded again */
    return { on: c.on, flight: c.flight, from: c.from, to: c.to, ac: c.ac, layout: c.layout, rows: rowCount(c.layout), letters: classesOf(c.layout).at(-1).groups.join(''), win: W,
      cabin: cabinOut(c.layout), seats, count: n, maxSeats: c.maxSeats,
      spotlight: c.spot && this.seats[c.spot] ? { seat: c.spot, name: c.spotName } : null, active: c.on && n < c.maxSeats, src: this.src.gen,
      fl: f ? { alt: Number.isFinite(+f.alt) ? Math.round(+f.alt) : null, gs: Number.isFinite(+f.gs) ? Math.round(+f.gs) : null, ph: line(f.ph, 12) } : null };
  }
  async stateOut(mine, now) {
    if (this.cfg.on) await this.deskInfo(now);
    const out = this.stateBase(now), s = mine && this.seats[mine];
    if (s) { const i = seatInfo(mine, this.cfg); out.mine = { seat: mine, name: s.name, at: s.at, side: i.side, row: i.row, zone: i.zone, cls: i.cls, panX: i.panX, panY: i.panY, zoom: i.zoom, vignette: i.vignette, pass: await this.passFor(mine, now) }; }
    else out.mine = null;
    return out;
  }
  adminOut() {
    const c = this.cfg, list = seatsOf(c.layout).filter((k) => this.seats[k]).map((k) => { const s = this.seats[k], i = seatInfo(k, c); return { seat: k, name: s.name, at: s.at, seen: s.seen, side: i.side, row: i.row, zone: i.zone, cls: i.cls }; });
    return { ok: true, cfg: { on: c.on, code: c.code, flight: c.flight, from: c.from, to: c.to, ac: c.ac, layout: c.layout, cams: { ...c.cams }, maxSeats: c.maxSeats, spotlight: c.spot, spotlightName: c.spot ? c.spotName : '', by: c.by, at: c.at },
      seats: list, count: list.length, maxSeats: c.maxSeats, limit: MAX_SEATS, path: '/live/cabin/' + c.code, chans: Object.keys(this.chans),
      cabin: cabinOut(c.layout), cabins: Object.fromEntries(Object.keys(CABINS).map((k) => [k, cabinOut(k)])) };
  }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    await this.load();
    const now = Date.now();
    if (p === '/admin') return req.method === 'POST' ? this.admin(await req.json().catch(() => ({})), now) : json(this.adminOut());
    const kind = { '/page': 'page', '/state': 'state', '/claim': 'claim', '/leave': 'claim', '/gate': 'gate' }[p];
    if (!kind) return json({ error: 'Not found' }, 404);
    const iph = await this.ipHash(req.headers.get('X-Cabin-IP') || 'unknown');
    if (!this.take(kind, iph, now)) return json({ error: 'Too many requests: try again in a moment', close: 4028 }, 429, { 'Retry-After': '10' });
    if (url.searchParams.get('code') !== this.cfg.code) return json({ error: 'This boarding link is not valid' }, 404);
    const gone = this.sweep(now); if (gone.length || this.spotDirty) await this.freed(gone);
    if (p === '/page') return json({ ok: true, on: this.cfg.on });
    const b = req.method === 'POST' ? (await req.json().catch(() => null)) || {} : {};
    if (p === '/state') {
      const v = await this.verify(req.headers.get('X-Cabin-Pass')), id = cidOk(req.headers.get('X-Cabin-Cid')) || 'ip:' + iph;
      const mine = this.cfg.on ? (v && this.passLive(v, now) ? v.st : this.seatOfId(id)) : '';
      if (mine) { await this.touch(mine, now); await this.arm(now); await this.follow(now); }
      return json(await this.stateOut(mine, now));
    }
    if (p === '/gate') return this.gate(b, now);
    if (p === '/claim') return this.claim(b, iph, now);
    return this.leave(b, iph, now);
  }
  /* a window opening: its pass checked, and which channel and camera */
  async gate(b, now) {
    const v = await this.verify(b.pass);
    if (!v) return json({ ok: false, close: 4001, error: CABIN_PASS });
    if (!this.passLive(v, now)) return json({ ok: false, close: +v.e * 1000 > now || !this.cfg.on ? 4004 : 4001, error: this.cfg.on ? CABIN_GONE : 'The cabin is closed' });
    const chan = await this.follow(now, true);
    /* the seat may have gone while the channel was asked for */
    if (!this.passLive(v, now)) return json({ ok: false, close: 4004, error: CABIN_GONE });
    const s = this.seats[v.st], i = seatInfo(v.st, this.cfg);
    if (!this.chans[chan] || now - this.chans[chan] > 600_000) { this.chans[chan] = now; s.seen = now; await this.save(); } else await this.touch(v.st, now);
    await this.arm(now);
    return json({ ok: true, chan, cam: i.cam, pid: s.pid, seat: v.st });
  }
  async claim(b, iph, now) {
    const c = this.cfg; if (!c.on) return json({ error: 'Boarding has closed: the cabin is open only during Polaris live broadcasts' }, 403);
    const v = await this.verify(b.pass), id = cidOk(b.cid) || 'ip:' + iph, name = nameIn(b.name);
    /* from here to the seat taken nothing waits, so two viewers never get one seat */
    const mine = v && this.passLive(v, now) ? v.st : this.seatOfId(id);
    let want = String(b.seat == null ? '' : b.seat).trim().toUpperCase();
    if (!want || want === 'RANDOM' || want === 'L' || want === 'R') {
      const side = want === 'L' || want === 'R' ? want : '', free = seatsOf(c.layout).filter((k) => !this.seats[k] && (!side || seatInfo(k, c).side === side));
      if (!free.length) return json({ error: side ? 'No window seat on that side is free. Try the other side.' : 'Every window seat is taken right now.', full: true, ...this.stateBase(now) }, 409);
      want = free[randInt(free.length)];
    }
    const i = seatInfo(want, c); if (!i) return json({ error: 'Pick a window seat, like 23A or 23' + winOf(c.layout).R }, 400);
    want = i.seat;
    let moved = '', old = null;
    /* the same seat: seen, and renamed (which takes it off the overlay: the director approved the old nickname) */
    if (mine === want) { const s = this.seats[want]; s.seen = now; if (name && name !== s.name) { s.name = name; if (c.spot === want) this.unspot(); } }
    else {
      if (this.seats[want]) return json({ error: 'Seat ' + want + ' was just taken. Pick another window.', taken: true, ...this.stateBase(now) }, 409);
      const n = Object.keys(this.seats).length - (mine ? 1 : 0);
      if (n >= c.maxSeats) return json({ error: 'The cabin is full (' + c.maxSeats + ' / ' + c.maxSeats + ' seated). A seat frees up when someone leaves.', full: true, ...this.stateBase(now) }, 409);
      if (!mine && Object.values(this.seats).filter((s) => s.iph === iph).length >= IP_SEATS) return json({ error: 'Your network already has ' + IP_SEATS + ' window seats. Leave one to take another.' }, 429);
      if (mine) { old = this.seats[mine]; moved = mine; delete this.seats[mine]; if (c.spot === mine) this.unspot(); }
      this.seats[want] = { name: name || (old && old.name) || '', id, iph, pid: newId(12), at: now, seen: now };
    }
    await this.save();
    if (old) await this.kick({ ids: [old.pid] });
    if (this.spotDirty) await this.pushSpot();
    await this.arm(now);
    return json({ ok: true, seat: want, moved: moved || null, ...(await this.stateOut(want, now)) });
  }
  async leave(b, iph, now) {
    const v = await this.verify(b.pass), id = cidOk(b.cid) || 'ip:' + iph;
    const seat = v && this.passLive(v, now) ? v.st : this.seatOfId(id);
    if (!seat || !this.seats[seat]) return json({ ok: true, seat: null });
    const s = this.seats[seat]; delete this.seats[seat];
    if (this.cfg.spot === seat) this.unspot();
    await this.save(); await this.kick({ ids: [s.pid] });
    if (this.spotDirty) await this.pushSpot();
    return json({ ok: true, seat });
  }
  /* the director's */
  async admin(b, now) {
    const c = this.cfg, who = line(b && b.who, 120), op = b && b.op;
    const kicks = []; let spot = false;
    const clear = () => { this.seats = {}; if (c.spot) { c.spot = ''; c.spotName = ''; spot = true; } };
    if (op === 'cfg') {
      const x = { ...c, cams: { ...c.cams } };
      /* the seat map is the aircraft's (cfgIn): a layout sent is not taken */
      for (const k of ['flight', 'from', 'to', 'ac', 'maxSeats']) if (b[k] !== undefined) x[k] = b[k];
      if (b.cams && typeof b.cams === 'object') { if (b.cams.L !== undefined) x.cams.L = b.cams.L; if (b.cams.R !== undefined) x.cams.R = b.cams.R; }
      if (typeof b.on === 'boolean') x.on = b.on;
      for (const k of ['from', 'to']) if (b[k] != null && String(b[k]).trim() !== '' && !icao(b[k])) return json({ error: 'An airport is 3 or 4 letters, like RCTP' }, 400);
      if (b.maxSeats != null && !(Number(b.maxSeats) >= 1)) return json({ error: 'Seats open is 1 to ' + MAX_SEATS }, 400);
      for (const s of ['L', 'R']) if (b.cams && b.cams[s] !== undefined && camIn(b.cams[s], -1) < 0) return json({ error: 'A window camera is Cam 1 to Cam 4' }, 400);
      const n = cfgIn({ ...x, code: c.code, sess: c.sess, spot: c.spot, spotName: c.spotName });
      if (n.on && !c.on) { n.sess = newId(9); this.seats = {}; n.spot = ''; n.spotName = ''; spot = !!c.spot; kicks.push({ code: 4004 }); }
      else if (!n.on && c.on) { this.seats = {}; n.spot = ''; n.spotName = ''; spot = !!c.spot; kicks.push({ code: 4004 }); }
      else if (n.on) {
        /* seats the new seat map does not have go; the windows connect again to their new cameras */
        if (n.layout !== c.layout) { const gone = []; for (const [k, s] of Object.entries(this.seats)) if (!seatInfo(k, n) || seatInfo(k, n).seat !== k) { gone.push(s.pid); delete this.seats[k]; if (n.spot === k) { n.spot = ''; n.spotName = ''; spot = true; } } if (gone.length) kicks.push({ ids: gone, code: 4004 }); }
        if (n.cams.L !== c.cams.L || n.cams.R !== c.cams.R) kicks.push({ code: 4012 });
      }
      n.by = who; n.at = now; this.cfg = n;
    } else if (op === 'reset') {
      clear(); if (c.on) c.sess = newId(9); c.by = who; c.at = now; kicks.push({ code: 4004 });
    } else if (op === 'code') {
      clear(); c.code = newCode(); c.sess = c.on ? newId(9) : ''; c.by = who; c.at = now; kicks.push({ code: 4004 });
    } else if (op === 'spotlight') {
      const k = b.seat == null || b.seat === '' ? '' : String(b.seat).trim().toUpperCase();
      if (k && !this.seats[k]) return json({ error: 'Nobody is in seat ' + line(k, 4) + ' now' }, 404);
      if (k && !c.on) return json({ error: 'The cabin is closed' }, 409);
      /* the nickname as the director sees it now is the one the overlay shows */
      spot = c.spot !== k || !!k; c.spot = k; c.spotName = k ? this.seats[k].name : '';
    } else if (op === 'kick') {
      const k = String(b.seat || '').trim().toUpperCase(), s = this.seats[k];
      if (!s) return json({ error: 'Nobody is in seat ' + line(k, 4) + ' now' }, 404);
      delete this.seats[k]; if (c.spot === k) { c.spot = ''; c.spotName = ''; spot = true; } kicks.push({ ids: [s.pid], code: 4004 });
    } else return json({ error: 'Not something the cabin can do' }, 400);
    await this.save();
    for (const k of kicks) await this.kick(k);
    if (spot || this.spotDirty) await this.pushSpot();
    if (this.cfg.on) await this.arm(now);
    return json(this.adminOut());
  }
}

/* ---- the page: the window and the boarding pass (mobile first, no frameworks), in English only (lang="en"). The
   shell is the Polaris website's light architectural look: admin.js's tokens (a #F3F7F7 ground, white panels, #CCD7D7
   hairlines, ink #0F2A2E, label #51696C, teal #1A6772, bronze #A78970), neutral charcoal on a dark device, IBM Plex
   Sans. Flat fills and 1px lines: no gradients, glows, blurs or keyframes. Seated, the camera's 16:9 picture on black
   leads, and right under it the boarding pass: an ATB thermal-print ticket on obsidian (#161819, its stub #121415, a
   #2B2F31 hairline, a 3px teal bar on top, bronze #C3A487 only for the cabin's tag and ON AIR), Barlow Condensed for
   the airports and the seat, IBM Plex Mono for every field, the Polaris Airways mark once. A computer has it
   horizontal (2.5:1: the coupon, a dashed tear line, the stub with the seat, the sequence and the real QR code), a
   phone vertical, like a wallet pass. Its script has no backslash, no ` and no template strings: it is inside this one ---- */
/* the Polaris Airways mark (the website's Asset-31: one path, the star and the wordmark), defined once on each page and
   drawn with <use>: whole on the boarding pass, its star alone (the same path, a viewBox around the star) in the header */
const PLR_D = 'M1833.036 371.165 L1904.48 0 L1978.611 371.075 L1978.611 371.075 C2290.231 385.035 2578.32 489.409 2817.277 658.595 L2897.526 595.883 L2965.268 544.96 C2965.833 544.535 2966.516 544.293 2967.223 544.269 L2972.062 544.099 C2974.421 544.026 2976.159 546.288 2975.477 548.55 L2974.083 553.173 C2973.879 553.85 2973.472 554.448 2972.916 554.887 L2906.505 607.325 L2831.401 668.712 C3210.137 943.157 3462.108 1381.815 3482.83 1880.202 L3802.989 1946.656 L3482.935 2010.958 C3450.276 2828.268 2795.744 3485.567 1979.572 3522.621 L1979.572 3522.621 L1905.469 3905.46 L1905.469 3905.284 L1905.437 3905.46 L1829.907 3522.427 C1533.482 3508.197 1258.51 3412.145 1027.084 3256.364 L1023.69 3257.226 L965.367 3270.134 L911.981 3279.994 L865.091 3286.778 L823.499 3290.861 L786.009 3292.624 C785.942 3292.627 785.874 3292.628 785.807 3292.627 L753.713 3292.254 C753.635 3292.253 753.556 3292.25 753.478 3292.243 L724.855 3289.953 C724.768 3289.946 724.68 3289.936 724.593 3289.922 L699.049 3285.896 C698.949 3285.881 698.85 3285.86 698.752 3285.836 L676.479 3280.292 C676.363 3280.263 676.248 3280.228 676.136 3280.187 L656.548 3273.086 C656.423 3273.041 656.301 3272.989 656.183 3272.93 L638.933 3264.322 C638.804 3264.258 638.679 3264.185 638.559 3264.105 L623.442 3254.022 C623.307 3253.932 623.179 3253.833 623.059 3253.725 L610.32 3242.359 C610.191 3242.243 610.07 3242.118 609.96 3241.985 L599.246 3229.05 C599.135 3228.915 599.033 3228.772 598.943 3228.622 L590.266 3214.137 C590.178 3213.991 590.101 3213.838 590.036 3213.68 L583.442 3197.702 C583.385 3197.565 583.337 3197.423 583.299 3197.28 L577.254 3174.766 C577.225 3174.658 577.201 3174.548 577.183 3174.438 L573.26 3150.891 C573.242 3150.786 573.229 3150.679 573.222 3150.573 L571.415 3125.638 C571.408 3125.538 571.405 3125.437 571.406 3125.336 L571.806 3098.899 C571.808 3098.808 571.813 3098.716 571.821 3098.625 L574.542 3070.008 C574.55 3069.927 574.56 3069.846 574.574 3069.766 L579.654 3039.367 C579.666 3039.292 579.681 3039.218 579.698 3039.144 L587.304 3006.856 C587.32 3006.787 587.339 3006.72 587.359 3006.653 L597.752 2972.1 C597.769 2972.041 597.789 2971.982 597.81 2971.924 L611.395 2934.195 L628.056 2894.137 L634.771 2879.838 C453.887 2633.63 342.765 2332.984 330.541 2007.039 L0 1939.512 L331.032 1874.785 C367.611 1061.528 1020.002 408.598 1833.036 371.165 Z M1904.528 119.039 L1904.622 369.472 L1904.641 419.122 L1904.68 523.226 L1904.692 554.257 L1905.026 1436.619 L1905.041 1476.749 L1905.109 1656.963 L1905.216 1941.439 L1905.217 1943.342 L1903.792 1944.748 L1902.87 1945.656 L1902.869 1945.657 L1902.339 1945.129 L1902.867 1945.659 L1901.925 1946.588 L1881.665 1966.568 L1773.428 2073.309 L1773.427 2073.31 L1738.029 2108.715 L1727.244 2119.501 L1601.742 2245.028 L1606.24 2267.839 L1635.127 2414.335 L1745.219 2972.644 L1751.325 3003.61 L1815.411 3328.609 L1821.618 3360.087 L1843.952 3473.349 L1853.82 3523.396 L1905.457 3785.26 L1905.457 3777.46 L1905.432 3524.269 L1905.427 3474.618 L1905.416 3362.611 L1905.412 3331.58 L1905.374 2938.032 L1905.37 2905.996 L1905.313 2327.917 L1905.311 2304.179 L1905.304 2237.983 L1905.303 2220.019 L1905.279 1976.469 L1905.276 1948.076 L1905.276 1948.058 L2078.169 2120.51 L1905.276 1948.056 L1905.275 1944.746 L1905.275 1943.4 L1906.607 1944.744 L2203.422 2244.285 L2203.558 2244.258 L2370.425 2210.733 L3293.253 2025.328 L3324.685 2019.013 L3433.753 1997.1 L3483.711 1987.063 L3684.587 1946.705 L3683.295 1946.447 L3484.213 1946.099 L3434.563 1946.012 L3326.686 1945.823 L3295.655 1945.769 L2196.003 1943.847 L2178.048 1943.816 L1906.108 1943.341 L2178.597 1942.993 L2196.588 1942.97 L2292.604 1942.847 L2196.588 1942.969 L2178.597 1942.992 L1905.275 1943.339 L1928.519 1920.038 L2198.471 1649.418 L2208.289 1639.577 L2208.049 1638.378 L2205.806 1627.151 L2175.221 1474.052 L2133.942 1267.418 L2127.906 1237.207 L1991.983 556.813 L1985.701 525.369 L1964.691 420.197 L1954.699 370.183 Z M1905.217 1943.342 L1904.267 1942.389 L1901.939 1940.056 L1666.349 1703.91 L1642.951 1680.457 L1610.829 1648.259 L1607.337 1648.942 L1437.628 1682.125 L520.684 1861.416 L489.267 1867.559 L380.144 1888.896 L330.136 1898.674 L120.047 1939.753 L329.428 1940.174 L329.428 1940.174 L379.079 1940.274 L379.079 1940.274 L487.303 1940.491 L487.303 1940.491 L518.334 1940.554 L518.334 1940.554 L1376.003 1942.278 L1427.355 1942.381 L1518.378 1942.564 L1609.751 1942.748 L1900.547 1943.332 L1901.935 1943.335 L1903.319 1943.338 Z M1988.639 421.274 L2009.737 526.884 C2260.688 544.831 2493.592 628.004 2691.588 759.541 C2697.075 763.186 2702.536 766.869 2707.969 770.588 C3056.86 1009.421 3293.717 1399.946 3323.509 1847.132 L3432.652 1869.786 C3408.69 1387.589 3161.164 964.24 2791.589 701.253 C2786.565 697.677 2781.518 694.132 2776.449 690.616 C2550.597 533.976 2280.474 436.676 1988.639 421.274 Z M1823.374 421.361 C1045.536 463.227 422.32 1086.929 381.222 1864.971 L490.724 1843.56 C539.349 1140.198 1100.299 577.826 1803.045 526.971 Z M2016.048 558.474 L2148.072 1219.346 L2158.689 1209.942 L2315.919 1073.585 L2477.149 936.684 L2635.42 805.161 L2666.326 780.058 C2476.684 655.972 2254.838 577.024 2016.048 558.474 Z M1796.967 558.55 C1116.268 611.907 573.475 1156.085 522.282 1837.389 L1423.751 1661.124 L1038.032 1077.342 L1621.529 1469.976 Z M2683.101 791.209 L2647.999 820.315 L2491.244 953.292 L2331.594 1091.666 L2175.953 1229.439 L2154.045 1249.244 L2196.127 1459.896 L2784.563 1061.426 L2389.779 1653.321 L3291.944 1840.58 C3260.118 1403.651 3026.132 1022.822 2683.101 791.209 Z M6162.687 1937.947 C6162.687 1472.577 6440.852 925.218 7110.863 925.218 C7767.08 925.218 8027.952 1535.288 8027.952 1937.947 C8027.952 2489.072 7679.777 2961.465 7110.863 2961.465 C6467.077 2961.465 6162.687 2476.506 6162.687 1937.947 Z M13840.417 1418.954 C13840.417 1135.072 14089.52 925.591 14457.733 925.591 C14825.947 925.591 14989.739 1097.506 14989.739 1097.506 L14989.739 1340.928 L14956.795 1340.928 C14878.94 1171.657 14681.248 1029.725 14457.733 1029.725 C14234.219 1029.725 14073.702 1158.446 14073.702 1367.836 C14073.702 1577.227 14209.392 1657.01 14551.951 1797.148 C14894.511 1937.286 15092.484 2060.531 15092.484 2422.209 C15092.484 2783.886 14761.279 2958.293 14413.551 2958.293 C14065.824 2958.293 13819.109 2764.668 13819.109 2764.668 L13819.109 2522.269 L13840.417 2522.269 C13941.053 2674.451 14107.873 2848.723 14413.551 2848.723 C14719.23 2848.723 14846.778 2672.097 14846.778 2485.451 C14846.778 2298.805 14783.952 2184.929 14355.87 2016.634 C13944.686 1854.983 13840.417 1702.835 13840.417 1418.954 Z M10311.469 1128.699 L10382.399 940.01 L10503.527 940.01 L11104.222 2576.823 L11104.224 2576.829 C11205.069 2850.79 11330.058 2914.192 11330.058 2914.192 L11228.033 2914.192 L11159.889 2914.192 L10966.728 2914.192 L10734.92 2282.546 L9998.851 2282.546 L9828.336 2736.152 C9828.238 2736.414 9828.14 2736.676 9828.04 2736.937 L9828.04 2736.939 L9826.776 2740.301 C9795.609 2824.172 9788.896 2914.192 9788.896 2914.192 L9761.408 2914.192 L9640.28 2914.192 L9620.591 2914.192 C9635.399 2907.37 9687.309 2783.168 9729.607 2676.566 Z M4555.784 993.393 L4555.784 961.588 L4683.02 961.588 L4934.027 961.588 L5346.408 961.588 C5582.591 961.588 5995.111 1060.39 5995.111 1525.597 C5995.111 1990.805 5541.722 2084.342 5376.301 2084.342 L4934.027 2084.342 L4934.027 2914.192 L4683.02 2914.192 L4683.02 1232.257 L4683.02 1210.038 C4681.351 1154.448 4666.195 1012.43 4555.784 993.393 Z M8170.885 992.217 L8170.885 961.645 L8297.651 961.645 L8543.494 961.645 L8548.659 961.645 L8548.659 2802.004 L9055.431 2802.004 L9148.53 2802.004 C9180.429 2801.205 9214.392 2799.364 9239.576 2795.465 C9303.429 2785.578 9410.95 2757.976 9449.262 2720.488 L9468.624 2720.488 L9423.065 2914.249 L8548.659 2914.249 L8297.651 2914.249 L8297.651 2802.004 L8297.651 1239.526 C8297.651 1239.517 8297.651 1239.508 8297.651 1239.498 C8297.651 1103.733 8279.43 1068.948 8248.945 1035.58 C8218.46 1002.211 8170.885 992.217 8170.885 992.217 Z M11465.356 992.724 L11465.356 963.48 L11595.087 963.48 L11602.195 963.48 L11692.209 963.48 L11733.248 963.48 L11846.094 963.48 L11934.079 963.48 L12247.917 963.48 C12354.113 963.48 12853.407 982.242 12853.407 1491.098 C12853.407 1771.903 12630.249 1965.376 12378.93 1991.644 C12425.995 2015.323 12509.405 2049.548 12625.834 2302.109 C12742.264 2554.669 12763.081 2595.34 12763.081 2595.34 L12763.081 2595.342 C12885.416 2854.193 13026.525 2915.969 13026.525 2915.969 L12816.062 2915.969 L12757.942 2916.006 C12684.954 2916.054 12631.449 2897.849 12556.363 2741 C12481.278 2584.152 12329.616 2256.546 12329.616 2256.546 C12257.186 2102.253 12194.352 2019.939 12097.754 2019.939 L11846.094 2019.939 L11846.094 2916.084 L11595.087 2916.084 L11595.087 1234.203 C11595.087 1027.499 11506.003 1004.289 11465.356 992.724 Z M13120.586 992.724 L13120.586 963.48 L13243.325 963.48 L13257.425 963.48 L13388.479 963.48 L13494.332 963.48 L13494.332 2916.084 L13243.325 2916.084 L13243.325 1220.19 C13243.325 1007.768 13152.875 1002.979 13120.586 992.724 Z M6448.694 1933.731 C6448.694 2320.285 6594.807 2853.968 7110.863 2853.968 C7610.46 2853.968 7738.836 2281.413 7738.836 1939.183 C7738.836 1651.955 7626.485 1038.732 7095.319 1032.975 C6569.967 1027.281 6448.694 1618.896 6448.694 1933.731 Z M4934.027 1073.435 L4934.027 1975.808 L5314.902 1975.808 C5534.427 1975.808 5726.976 1825.867 5726.976 1525.597 C5726.976 1225.328 5537.677 1073.435 5328.873 1073.435 Z M11846.094 1076.686 L11846.094 1906.732 L12180.947 1906.732 C12286.772 1906.732 12592.858 1842.627 12592.858 1498.398 C12592.858 1257.665 12467.615 1076.686 12204.967 1076.686 L12025.468 1076.686 L12020.709 1076.686 Z M2730.499 1115.533 L2227.828 1618.584 L2228.062 1619.754 L2373.989 1650.044 Z M1092.466 1131.996 L1587.568 1629.093 L1591.032 1628.415 L1618.458 1485.934 Z M10371.305 1291.746 L10041.619 2168.775 L10693.167 2168.775 Z M380.658 2017.277 C394.348 2319.061 495.591 2598.028 659.588 2829.379 C669.202 2842.942 679.032 2856.342 689.073 2869.573 C789.851 3002.369 911.854 3118.175 1050.027 3211.938 L1081.646 3204.199 L1153.505 3184.492 L1195.643 3171.81 C1019.016 3069.348 866.512 2929.899 748.731 2764.063 C739.054 2750.437 729.611 2736.634 720.409 2722.659 C589.699 2524.15 507.463 2290.891 490.55 2039.728 Z M3432.795 2021.031 L3323.213 2043.047 C3274.238 2745.94 2713.609 3307.853 2011.273 3358.841 L1989.286 3472.431 C2770.153 3430.893 3395.419 2802.995 3432.795 2021.031 Z M522.113 2046.176 C539.564 2283.58 616.699 2504.397 738.574 2693.681 L770.783 2644.84 L813.528 2584.563 L862.425 2519.265 L916.992 2449.788 L977.581 2376.026 L1045.333 2296.753 L1119.286 2213.414 L1154.249 2175.316 Z M3291.637 2049.391 L2384.188 2231.706 L2614.597 2582.82 L2781.659 2504.037 L2912.337 2440.633 C2912.905 2440.358 2913.537 2440.243 2914.166 2440.302 L2915.652 2440.44 C2918.178 2440.676 2919.597 2443.462 2918.302 2445.644 L2917.54 2446.927 C2917.218 2447.47 2916.753 2447.914 2916.197 2448.211 L2787.999 2516.657 L2626.324 2600.689 L2762.687 2808.49 L2525.629 2650.75 L2428.721 2697.991 L2252.742 2781.377 L2110.373 2846.858 L2017.386 3327.257 C2697.6 3273.76 3240.022 2730.133 3291.637 2049.391 Z M1199.892 2184.641 L1149.639 2240.528 L1077.015 2324.064 L1010.589 2403.401 L951.316 2477.074 L898.063 2546.314 L850.485 2611.214 L809.057 2670.908 L771.581 2727.474 L766.575 2735.488 C888.346 2910.375 1049.316 3055.928 1236.755 3159.419 L1325.097 3130.673 L1424.384 3096.195 L1532.938 3056.272 L1650.097 3011.021 L1723.245 2981.509 L1614.195 2428.479 L1010.553 2836.334 L1010.633 2836.254 L1010.538 2836.319 L1417.703 2229.138 Z M1433.539 2232.373 L1065.16 2781.715 L1068.705 2778.171 L1581.928 2264.846 L1581.522 2262.786 L1581.485 2262.597 Z M2222.688 2266.599 L2194.461 2412.427 L2518.502 2628.045 L2541.209 2643.154 L2708.869 2754.716 L2708.399 2754.011 L2579.384 2624.545 L2562.141 2607.241 Z M3000.794 2368.893 C3019.684 2356.512 3036.552 2302.346 3043.794 2304.444 C3051.037 2306.543 3036.336 2361.337 3045.682 2381.898 C3046.452 2383.592 3046.743 2384.634 3047.449 2385.915 C3048.154 2387.197 3048.879 2388 3049.899 2389.556 C3062.28 2408.446 3116.446 2425.314 3114.348 2432.556 C3112.25 2439.799 3057.455 2425.098 3036.894 2434.444 C3035.2 2435.214 3034.158 2435.505 3032.877 2436.21 C3031.595 2436.916 3030.792 2437.641 3029.236 2438.661 C3010.346 2451.042 2993.478 2505.208 2986.236 2503.11 C2978.994 2501.011 2993.694 2446.217 2984.348 2425.656 C2983.579 2423.962 2983.287 2422.92 2982.582 2421.639 C2981.876 2420.357 2981.151 2419.554 2980.131 2417.998 C2967.75 2399.108 2913.584 2382.24 2915.682 2374.998 C2917.781 2367.755 2972.575 2382.456 2993.136 2373.11 C2994.83 2372.34 2995.872 2372.049 2997.153 2371.343 C2998.435 2370.638 2999.238 2369.913 3000.794 2368.893 Z M2191.381 2428.34 L2116.783 2813.742 L2241.758 2757.581 L2418.202 2675.858 L2502.774 2635.542 Z M665.204 2919.911 L652.274 2950.246 L639.133 2985.762 C639.112 2985.82 639.092 2985.878 639.073 2985.937 L629.114 3018.028 C629.093 3018.095 629.074 3018.162 629.058 3018.23 L621.818 3047.798 C621.8 3047.872 621.785 3047.946 621.772 3048.021 L616.933 3075.491 C616.919 3075.571 616.908 3075.652 616.899 3075.733 L614.259 3101.134 C614.25 3101.225 614.244 3101.317 614.242 3101.409 L613.694 3124.299 C613.692 3124.399 613.694 3124.5 613.7 3124.601 L615.046 3145.755 C615.052 3145.862 615.064 3145.968 615.081 3146.074 L618.175 3165.713 C618.193 3165.823 618.215 3165.933 618.243 3166.041 L622.9 3184.022 C622.938 3184.166 622.984 3184.307 623.04 3184.445 L627.329 3195.113 C627.393 3195.271 627.468 3195.424 627.555 3195.572 L632.94 3204.752 C633.029 3204.903 633.129 3205.047 633.239 3205.183 L639.88 3213.353 C639.99 3213.487 640.109 3213.613 640.237 3213.73 L648.429 3221.175 C648.549 3221.284 648.676 3221.384 648.81 3221.475 L659.317 3228.621 C659.437 3228.703 659.561 3228.776 659.69 3228.842 L672.474 3235.364 C672.592 3235.425 672.713 3235.478 672.837 3235.524 L688.177 3241.24 C688.289 3241.281 688.403 3241.317 688.519 3241.347 L706.977 3246.115 C707.075 3246.141 707.174 3246.161 707.273 3246.178 L729.511 3249.883 C729.597 3249.898 729.685 3249.909 729.773 3249.917 L755.478 3252.201 C755.556 3252.208 755.635 3252.212 755.714 3252.214 L785.271 3252.816 C785.339 3252.818 785.406 3252.817 785.474 3252.814 L820.81 3251.463 L860.543 3247.913 L905.856 3241.762 L957.921 3232.617 L984.827 3226.908 C864.424 3140.032 756.769 3036.586 665.204 2919.911 Z M1729.392 3012.683 L1661.923 3040.593 L1544.696 3087.052 L1435.958 3128.126 L1336.362 3163.691 L1280.32 3182.471 C1436.068 3261.368 1608.692 3311.773 1791.339 3326.833 Z M1239.198 3196.064 L1163.738 3219.496 L1092.459 3239.716 C1305.247 3374.032 1553.503 3457.265 1820.002 3472.194 L1797.575 3358.458 C1596.898 3343.162 1407.888 3286.146 1239.198 3196.064 Z';
const PLR_DEFS = '<svg class="defs" aria-hidden="true" focusable="false"><defs><path id="plr" d="' + PLR_D + '"/></defs></svg>';
const STAR = '<svg class="star" viewBox="0 0 3804 3906" role="img" aria-label="Polaris Airways"><use href="#plr"/></svg>';
/* the typefaces (the page's CSP lets in these two hosts, and nothing else): IBM Plex Sans for the page, Barlow Condensed
   and IBM Plex Mono for the boarding pass */
const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap">';
const META = '<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#1A1A1C" media="(prefers-color-scheme: dark)">';
/* the colours: light, and charcoal when the device is dark (both pages); nicknames in another script fall back to the
   device's own fonts */
const TOKENS = ':root{color-scheme:light;--bg:#F3F7F7;--panel:#FFFFFF;--line:#CCD7D7;--hair:#E3E9E9;--ink:#0F2A2E;--label:#51696C;--teal:#1A6772;--teal-h:#124C55;--link:#1A6772;--bronze:#A78970;--red:#B42828;' +
  '--seat:#FFFFFF;--mid:#E3E9E9;--tk:#CCD7D7;--ok:#2C7A4B;--ok-bg:#E6F0E9;--ok-l:#CFE3D6;--err:#B42828;--err-bg:#F6E5E5;--err-l:#E6C4C4;--star:#1A6770;' +
  '--f:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI","PingFang TC","Microsoft JhengHei",sans-serif;--fm:"IBM Plex Mono",ui-monospace,Menlo,Consolas,"PingFang TC","Microsoft JhengHei",monospace;--fb:"Barlow Condensed","Arial Narrow",sans-serif}\n' +
  '@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#121213;--panel:#1A1A1C;--line:#2E2E32;--hair:#242427;--ink:#E8E8E9;--label:#9C9CA1;--teal-h:#22808D;--link:#7CC2C9;' +
  '--seat:#1A1A1C;--mid:#26262A;--tk:#3A3A3F;--ok:#8FCFA6;--ok-bg:#1D2A23;--ok-l:#2B4434;--err:#F2A3A3;--err-bg:#3A1C1E;--err-l:#4A2427;--star:#8FCBD0}}';
/* the header both pages share: the Polaris star, the product */
const HEAD_CSS = '.defs{position:absolute;width:0;height:0;overflow:hidden}\n' +
  '.top{background:var(--panel);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}\n' +
  '.top .in{display:flex;align-items:center;gap:12px;max-width:1120px;height:56px;margin:0 auto;padding:0 16px}\n' +
  '.top .star{display:block;flex:none;width:26px;height:26px;fill:var(--star)}\n' +
  '.pt{padding-left:12px;border-left:1px solid var(--line);font:600 13px/22px var(--f);letter-spacing:.16em;color:var(--ink);white-space:nowrap}';
const GONE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${META}<title>Window Seats · Polaris Airways</title>${FONTS}
<style>${TOKENS}
*{box-sizing:border-box}html{background:var(--bg)}body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:400 15px/1.6 var(--f);-webkit-font-smoothing:antialiased}
${HEAD_CSS}
main{max-width:480px;margin:0 auto;padding:18vh 16px 40px;text-align:center}h1{margin:0 0 8px;font:500 20px/1.4 var(--f)}p{margin:0;font-size:14px;color:var(--label)}</style></head>
<body>${PLR_DEFS}<header class="top"><div class="in">${STAR}<span class="pt">WINDOW SEATS</span></div></header><main><h1>This boarding link is not valid</h1><p>The link may have changed. Open the cabin again from the link or QR code on the live broadcast.</p></main></body></html>`;
export const CABIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex">${META}
<title>Window Seats · Polaris Airways</title>${FONTS}
<style>${TOKENS}
:root{--st:28px;--md:28px;--ai:26px;--g:4px;--rp:34px;--fp:12px;--nose:44px;--jw:44px;--jh:34px;--rpj:44px}
*{box-sizing:border-box}[hidden]{display:none!important}
html{background:var(--bg)}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:400 15px/1.5 var(--f);-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
button,input{font:inherit;color:inherit}button{cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button:focus-visible,input:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.ol,.pri{min-height:44px;padding:0 16px;border-radius:4px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:500 14px/1.2 var(--f);white-space:nowrap;transition:border-color .15s,background-color .15s}
.ol:not(:disabled):hover{border-color:var(--label)}
.pri{border-color:var(--teal);background:var(--teal);color:#fff}.pri:not(:disabled):hover{border-color:var(--teal-h);background:var(--teal-h)}
.lnk{min-height:36px;padding:0 2px;border:0;background:none;color:var(--link);font:500 14px/1.2 var(--f)}
.lnk:not(:disabled):hover{text-decoration:underline;text-underline-offset:3px}
.eb{margin:0;font:600 12px/1.2 var(--f);letter-spacing:.14em;color:var(--bronze)}
/* the header: the Polaris star, the product, and LIVE while boarding is open */
${HEAD_CSS}
.air{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto;height:26px;padding:0 10px;border:1px solid var(--line);border-radius:999px;font:600 11.5px/1 var(--f);letter-spacing:.1em;white-space:nowrap}
.air i{width:6px;height:6px;border-radius:50%;background:var(--red)}
main{max-width:1120px;margin:0 auto;padding:0 16px calc(24px + env(safe-area-inset-bottom));overflow-x:clip}
/* the flight, on one line */
.fl{display:flex;flex-wrap:wrap;align-items:baseline;margin:16px 0;font-size:14px;line-height:1.6;letter-spacing:.02em;color:var(--label);font-variant-numeric:tabular-nums}
.fl>*{white-space:nowrap}.fl b,#frt,#fac{font-weight:500;color:var(--ink)}.fl b{font-weight:600}
.fl>span:empty{display:none}.fl>span::before{content:"·";margin:0 8px;color:var(--label)}
#msg{margin:0 0 16px;padding:10px 14px;border:1px solid var(--err-l);border-radius:4px;background:var(--err-bg);color:var(--err);font-size:14px}
#msg:empty{display:none}#msg.ok{border-color:var(--ok-l);background:var(--ok-bg);color:var(--ok)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:6px}
.closed{padding:40px 24px;text-align:center}.closed h2{margin:0;font:500 18px/1.4 var(--f)}.closed p{max-width:420px;margin:8px auto 0;font-size:14px;color:var(--label)}
/* choosing a window: the cabin, and the selection (beside it on a computer, held at the bottom of a phone) */
.mapc{padding:16px 12px 20px}
.mh{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;padding:0 4px 16px}
.lg{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12.5px;color:var(--label)}.lg span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.sw{position:relative;display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid var(--label);background:var(--seat)}
.sw.tk,.sw.sp{border-color:var(--tk);background:var(--tk)}.sw.sel{border-color:var(--teal);background:var(--teal)}
.sw.sp::after{content:"";position:absolute;left:2px;right:2px;bottom:1px;height:2px;background:var(--bronze)}
/* the cabin from above, nose up: its outline, each class's letters, a hairline and a name where a class or a part of
   the cabin starts (an EXIT at each end where a door is), the row numbers in the aisles; the window seats are buttons,
   the others drawn. The seats between two aisles are a group as wide as Economy's three: Business's fewer, bigger
   seats (--jw, a taller row) sit in it at the window, or in the middle */
.mapw{display:flex;justify-content:center}
.fus{position:relative;width:max-content;max-width:100%;padding:var(--nose) var(--fp) 16px;border:1px solid var(--line);border-radius:50% 50% 14px 14px/var(--nose) var(--nose) 14px 14px;background:var(--panel)}
.fus.wb{--md:16px;--ai:16px;--g:2px;--fp:8px;--jw:34px}
.row{position:relative;display:flex;align-items:center;justify-content:center;gap:var(--g);height:var(--rp)}.row.cols{height:22px}
.c,.mid{flex:none;width:var(--md)}.c.cw{width:var(--st)}
.gp{display:flex;align-items:center;gap:var(--g)}.gp.gw{width:calc(var(--st) + 2 * var(--md) + 2 * var(--g))}.gp.gm{width:calc(3 * var(--md) + 2 * var(--g));justify-content:center}.gp.gr{justify-content:flex-end}
.row.j:not(.cols){height:var(--rpj)}.row.j .c,.row.j .mid,.row.j .st{flex:1 1 0;width:auto;max-width:var(--jw)}.row.j .mid,.row.j .st{height:var(--jh)}
.c,.ai{font:500 11px/1 var(--f);color:var(--label);text-align:center;font-variant-numeric:tabular-nums}
.ai{flex:none;width:var(--ai)}
.mid{height:var(--st);border-radius:4px;background:var(--mid)}
.zl{display:flex;align-items:center;gap:8px;height:30px}.zl i{flex:1;height:1px;background:var(--hair)}.zl b{font:500 11px/1 var(--f);letter-spacing:.04em;color:var(--label);white-space:nowrap}
.ex{font:600 9px/1 var(--f);letter-spacing:.06em;color:var(--label);padding:2px 3px;border:1px solid var(--line);border-radius:2px}
/* a window seat: free (white, a teal tick for its window), taken (grey, someone in it), chosen or yours (teal), on air
   (a bronze bar) */
.st{position:relative;flex:none;width:var(--st);height:var(--st);padding:0;border:1px solid var(--label);border-radius:4px;background:var(--seat);color:#fff;font:600 11px/1 var(--f);font-variant-numeric:tabular-nums;transition:border-color .15s}
.st::before{content:"";position:absolute;top:25%;bottom:25%;width:2px;border-radius:1px;background:var(--teal)}
.st.wl::before{left:calc(var(--fp) / -2 - 2px)}.st.wr::before{right:calc(var(--fp) / -2 - 2px)}
.st:not(.tk):not(.sel):not(.me):hover{border-color:var(--link)}
.st.tk{cursor:default;border-color:var(--tk);background:var(--tk)}.st.tk::before{background:var(--line)}
.st i{position:absolute;left:50%;top:calc(50% - 8px);width:8px;height:8px;margin-left:-4px;border-radius:50%;background:var(--label)}
.st i::after{content:"";position:absolute;left:50%;top:10px;width:14px;height:6px;margin-left:-7px;border-radius:7px 7px 2px 2px;background:var(--label)}
.st.sel,.st.me{border-color:var(--teal);background:var(--teal)}
.st.sp::after{content:"";position:absolute;left:3px;right:3px;bottom:2px;height:2px;border-radius:1px;background:var(--bronze)}
.pick{position:sticky;bottom:0;z-index:5;display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"sl rd" "nk go";align-items:center;gap:8px 10px;margin:16px -16px 0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:var(--panel)}
.sl{grid-area:sl;display:flex;align-items:baseline;gap:8px;min-width:0}
.sl b{flex:none;font:600 18px/1.2 var(--f);font-variant-numeric:tabular-nums}.sl b.no,.sl b.tk{color:var(--label)}
.sl span{min-width:0;font-size:13px;color:var(--label);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sl b:not(.no):not(.tk)+span::before{content:"·";margin-right:8px}
#rand{grid-area:rd;justify-self:end}
.nk{grid-area:nk;min-width:0}
.nk label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.nk input{width:100%;height:44px;padding:0 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);font-size:16px;transition:border-color .15s}
.nk input::placeholder{color:var(--label)}.nk input:focus{border-color:var(--link);outline:1px solid var(--link);outline-offset:0}
#claim{grid-area:go;min-width:104px}
/* seated: the window (the camera's 16:9 picture on pure black, edge to edge on a phone), right under it the pass */
.stage{position:relative;aspect-ratio:16/9;margin:0 -16px 16px;overflow:hidden;background:#000;color:#fff}
.stage canvas{position:absolute;inset:0;display:block;width:100%;height:100%;opacity:0;transition:opacity .4s}.stage canvas.on{opacity:1}
.ph{position:absolute;left:50%;top:50%;z-index:2;width:max-content;max-width:84%;margin:0;transform:translate(-50%,-50%);text-align:center;font:400 13px/1.5 var(--f);color:#9C9CA1;pointer-events:none}
.vid .ph{padding:6px 12px;border-radius:4px;background:rgba(0,0,0,.55);color:#fff}
.hud{position:absolute;left:12px;bottom:12px;z-index:3;display:flex;align-items:center;max-width:calc(100% - 68px);height:28px;padding:0 10px;border-radius:4px;background:rgba(0,0,0,.55);font:600 11px/1 var(--f);letter-spacing:.08em;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}
.hud .lv{display:inline-flex;align-items:center;gap:6px}.hud .lv i{width:6px;height:6px;border-radius:50%;background:#E5484D}.hud .lv::after{content:"·";margin-right:6px}
#hudS{min-width:0;overflow:hidden;text-overflow:ellipsis}
.fs{position:absolute;right:12px;bottom:12px;z-index:3;display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:4px;background:rgba(0,0,0,.55);color:#fff;transition:background-color .15s}
.fs:hover{background:rgba(0,0,0,.75)}
.fs svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.fs .x2,.full .fs .x1{display:none}.full .fs .x2{display:block}
/* the full view: the whole picture, uncropped, edge to edge (the browser's full screen where it has one) */
.stage.full{position:fixed;inset:0;z-index:60;margin:0;border-radius:0;aspect-ratio:auto}
.full .hud,.full .fs{bottom:calc(12px + env(safe-area-inset-bottom))}
/* the boarding pass: an ATB thermal-print ticket, obsidian on a light or a dark device alike. A phone: vertical, like a
   wallet pass (the coupon, a dashed tear line, the stub with the QR code); .dk parts only on a computer, .mb on a phone */
.atb{max-width:440px;margin:0 auto;overflow:hidden;border:1px solid #2B2F31;border-radius:10px;background:#161819;color:#ECEFEF;font:500 13.5px/1.25 var(--fm);font-variant-numeric:tabular-nums}
.ab-bar{height:3px;background:#1A6772}
.ab-main{padding:16px 20px}
.ab-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;border-bottom:1px solid #25292B}
.ab-logo{display:block;flex:none;width:74px;height:19px;fill:#F0F2F2}
.ab-cls{min-width:0;text-align:right}
.ab-cls b{display:block;font:500 11px/1.2 var(--fm);letter-spacing:.14em;color:#C3A487;white-space:nowrap}
.ab-cls span{display:block;margin-top:3px;font:400 10px/1.2 var(--fm);letter-spacing:.08em;color:#7C8387;white-space:nowrap}
.lbl{display:block;margin-bottom:5px;font:500 10px/1.2 var(--fm);letter-spacing:.1em;text-transform:uppercase;color:#7C8387;white-space:nowrap}
.fd{display:block;min-width:0;color:#ECEFEF;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fd.on{color:#C3A487}
.sub{display:block;margin-top:4px;font:400 11px/1.3 var(--fm);letter-spacing:.04em;text-transform:uppercase;color:#82898D;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tr{text-align:right}
.ab-route{display:grid;grid-template-columns:auto minmax(16px,1fr) auto;align-items:end;gap:14px;padding:16px 0}
.iata{display:block;font:600 40px/1 var(--fb);letter-spacing:.03em;color:#FFFFFF}
.ab-ln{height:1px;margin-bottom:12px;background:#32373A}
.ab-pax{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:12px;padding:14px 0;border-top:1px solid #25292B}
.vlg{font-size:17px;color:#FFFFFF}
.seat{display:block;font:600 42px/1 var(--fb);letter-spacing:.01em;color:#FFFFFF;white-space:nowrap}
.ab-grid{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.3fr) minmax(0,.9fr);gap:12px;padding:14px 0;border-top:1px solid #25292B}
.ab-foot{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px 14px;padding-top:12px;border-top:1px solid #222628;font:400 10.5px/1.3 var(--fm);letter-spacing:.06em;color:#767D81}
.ab-foot>span{white-space:nowrap}.ab-foot b{font-weight:500;color:#B7BEC2;text-transform:uppercase}
.ab-stub{padding:16px 20px 18px;border-top:1px dashed #2E3336;background:#121415}
.ab-qr{display:flex;align-items:center;gap:14px;min-width:0}
.qb{flex:none;display:block;width:84px;height:84px;border-radius:3px;background:#FFFFFF;overflow:hidden}.qb img{display:block;width:84px;height:84px}
.ab-qt{min-width:0}
.ab-qt b{display:block;font:500 12.5px/1.3 var(--fm);letter-spacing:.02em;color:#E8ECEC;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ab-qt span{display:block;margin-top:4px;font:400 11px/1.45 var(--fm);color:#8A9195}
.acts{display:flex;flex-wrap:wrap;gap:8px;max-width:440px;margin:12px auto 0}.acts .ol{flex:1 1 auto;padding:0 12px}
/* changing seats: the seat map over the window */
.drawer{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;background:rgba(15,42,46,.45)}
.sheet{width:100%;max-width:600px;max-height:88vh;overflow:auto;padding:0 16px calc(16px + env(safe-area-inset-bottom));border:1px solid var(--line);border-bottom:0;border-radius:8px 8px 0 0;background:var(--panel)}
.sheet .hd{position:sticky;top:0;z-index:7;padding:16px 0 8px;background:var(--panel)}
.hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}.hdr h2{margin:0;font:500 17px/1.3 var(--f)}.hdr small{display:block;margin-top:2px;font-size:12.5px;color:var(--label)}
.hint{margin:0 0 8px;font-size:13px;color:var(--label)}.hint b{font-weight:600;color:var(--ink)}#mvGo{width:100%;margin-bottom:8px}
.foot{margin:32px 0 0;padding-top:16px;border-top:1px solid var(--line);text-align:center;font-size:12px;color:var(--label)}
/* a phone: seated, the window right under the header (the boarding pass names the flight); the pass vertical */
@media(max-width:759px){.fl.sm{display:none}.dk{display:none!important}
 .ab-foot{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(0,.8fr) minmax(0,.6fr);gap:10px}.ab-foot>span{min-width:0}.ab-foot b{display:block;margin-top:5px;font-size:12px;letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis}.ab-qt b{white-space:normal}}
@media(max-width:359px){.acts .ol{padding:0 8px;font-size:13px}.ab-main{padding:16px}.ab-stub{padding:14px 16px 16px}.ab-qr{gap:12px}.qb,.qb img{width:72px;height:72px}}
/* a computer: the window and, right under it, the pass horizontal (2.5:1), the actions beside its stub */
@media(min-width:760px){.drawer{align-items:center}.sheet{max-height:90vh;border-bottom:1px solid var(--line);border-radius:8px}
 .mb{display:none!important}
 .view{max-width:980px;margin:0 auto}.stage{margin:0 0 16px;border-radius:6px}
 .atb{display:grid;grid-template-columns:minmax(0,1fr) 236px;grid-template-rows:3px minmax(0,1fr);max-width:none;aspect-ratio:5/2;border-radius:8px}
 .ab-bar{grid-column:1/-1}
 .ab-main{display:flex;flex-direction:column;justify-content:space-between;gap:16px;min-width:0;padding:20px 26px 18px}
 .ab-logo{width:89px;height:23px}.ab-cls b{font-size:12px}.ab-cls span{font-size:10.5px}
 .ab-route{grid-template-columns:auto minmax(24px,1fr) auto auto;gap:18px;padding:0}
 .iata{font-size:54px}.ab-ln{margin-bottom:16px}
 .ab-fl{padding-left:18px;border-left:1px solid #25292B;text-align:right}.ab-fl .fd{font-size:18px;color:#FFFFFF}
 .ab-grid{grid-template-columns:minmax(0,1.6fr) minmax(0,1.4fr) minmax(0,.8fr) minmax(0,.8fr);gap:14px;padding:14px 0 0}
 .fd{font-size:14.5px}
 .ab-stub{display:flex;flex-direction:column;justify-content:space-between;gap:12px;min-width:0;padding:20px 18px 18px;border-top:0;border-left:1px dashed #2E3336}
 .ab-st{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding-bottom:10px;border-bottom:1px solid #24282A}
 .ab-st b{min-width:0;font:500 14px/1.2 var(--fm);letter-spacing:.04em;color:#E8ECEC;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ab-st span{flex:none;font:400 12px/1.2 var(--fm);color:#8A9195}
 .ab-sm{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:end;gap:10px}
 .seat{font-size:52px}
 .ab-qr{flex-direction:column;gap:8px;text-align:center}.ab-qt b{font-size:11px;letter-spacing:.04em;color:#B7BEC2}.ab-qt span{margin-top:2px;font-size:10px}
 .acts{justify-content:flex-end;max-width:none}.acts .ol{flex:0 0 auto;min-width:132px;padding:0 16px}}
/* a computer: bigger seats, the wings beside the rows over the wing, the selection beside the cabin */
@media(min-width:860px){:root{--st:34px;--md:34px;--ai:36px;--g:6px;--rp:40px;--fp:16px;--nose:56px;--jw:54px;--jh:42px;--rpj:52px}.fus.wb{--md:28px;--ai:30px;--g:4px;--fp:14px;--jw:44px}
 main{padding-left:24px;padding-right:24px}.top .in{height:60px;padding:0 24px}.top .star{width:28px;height:28px}.fl{margin:20px 0}
 .row.wg::before,.row.wg::after{content:"";position:absolute;top:0;bottom:0;width:36px;background:var(--hair)}
 .row.wg::before{right:calc(100% + var(--fp) + 1px)}.row.wg::after{left:calc(100% + var(--fp) + 1px)}
 .row.w0::before{border-top-left-radius:6px}.row.w0::after{border-top-right-radius:6px}.row.w9::before{border-bottom-left-radius:6px}.row.w9::after{border-bottom-right-radius:6px}
 .mapc{padding:20px 24px 28px}
 .brd{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:24px;align-items:start}
 .pick{top:16px;bottom:auto;grid-template-columns:minmax(0,1fr);grid-template-areas:"sl" "nk" "go" "rd";gap:16px;margin:0;padding:20px;border:1px solid var(--line);border-radius:6px}
 .sl{display:block}.sl b{display:block;font-size:32px;line-height:1.1}.sl span{display:block;margin-top:4px}.sl b:not(.no):not(.tk)+span::before{content:none}
 .nk label{position:static;display:block;width:auto;height:auto;margin:0 0 6px;overflow:visible;clip:auto;font-size:13px;color:var(--label)}
 #claim{width:100%}#rand{justify-self:center}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body>${PLR_DEFS}
<header class="top"><div class="in">${STAR}<span class="pt">WINDOW SEATS</span><span class="air" id="air" hidden><i></i>LIVE</span></div></header>
<main>
<p class="fl" id="fl"><b id="fno"></b><span id="frt"></span><span id="fac"></span><span id="cnt"></span></p>
<div id="msg" role="status" aria-live="polite"></div>
<section id="closed" class="card closed" hidden><h2>Boarding is closed</h2><p>Window seats open only during Polaris live broadcasts. Come back to this page when the next one starts.</p></section>
<section id="board" class="brd" hidden>
 <div class="card mapc"><div class="mh"><h2 class="eb">SELECT A WINDOW SEAT</h2><div class="lg"><span><i class="sw"></i>Available</span><span><i class="sw tk"></i>Taken</span><span><i class="sw sel"></i>Selected</span><span><i class="sw sp"></i>On air</span></div></div><div class="mapw" id="map"></div></div>
 <div class="pick"><div class="sl" id="selT"><b class="no">—</b><span>No seat selected</span></div>
  <div class="nk"><label for="nick">Nickname</label><input id="nick" maxlength="12" autocomplete="nickname" placeholder="Optional, max 12 chars" enterkeyhint="done"></div>
  <button type="button" class="pri" id="claim" disabled>Claim seat</button><button type="button" class="lnk" id="rand">Pick random window</button></div>
</section>
<section id="seated" hidden><div class="view">
 <div class="stage" id="cab"><canvas id="cv"></canvas><p class="ph" id="ph">Connecting…</p><div class="hud"><span class="lv" id="live" hidden><i></i>LIVE</span><span id="hudS"></span></div><button type="button" class="fs" id="fsB" aria-pressed="false" aria-label="Full screen" title="Full screen"><svg class="x1" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg><svg class="x2" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg></button></div>
 <article class="atb" id="bp" aria-label="Boarding pass"><div class="ab-bar"></div>
  <div class="ab-main">
   <div class="ab-head"><svg class="ab-logo" viewBox="0 0 15092.484 3905.46" role="img" aria-label="Polaris Airways"><use href="#plr"/></svg><div class="ab-cls"><b>CABIN WINDOW</b><span>WINDOW VIEW SEAT</span></div></div>
   <div class="ab-route"><div><span class="lbl">From</span><b class="iata" id="bpDep">—</b></div><i class="ab-ln" aria-hidden="true"></i><div class="tr"><span class="lbl">To</span><b class="iata" id="bpArr">—</b></div>
    <div class="ab-fl dk"><span class="lbl">Flight</span><b class="fd" id="bpFl">—</b><span class="sub" id="bpDt"></span></div></div>
   <div class="ab-pax mb"><div><span class="lbl">Passenger</span><b class="fd vlg" id="bpNmM"></b><span class="sub" id="bpWinM"></span></div><div class="tr"><span class="lbl">Seat</span><b class="seat" id="bpSeatM"></b></div></div>
   <div class="ab-grid"><div class="dk"><span class="lbl">Passenger</span><b class="fd" id="bpNm"></b></div><div class="mb"><span class="lbl">Flight</span><b class="fd" id="bpFlM"></b></div><div class="mb"><span class="lbl">Date</span><b class="fd" id="bpDtM"></b></div>
    <div class="dk"><span class="lbl">Window</span><b class="fd" id="bpWin"></b></div><div class="dk"><span class="lbl">Cabin</span><b class="fd" id="bpCab"></b></div><div><span class="lbl">Status</span><b class="fd" id="bpSt"></b></div></div>
   <div class="ab-foot"><span>AIRCRAFT <b id="bpAc"></b></span><span class="mb">CABIN <b id="bpCabM"></b></span><span>SEQ <b id="bpSeqF"></b></span></div>
  </div>
  <div class="ab-stub">
   <div class="ab-st dk"><b id="bpRt"></b><span id="bpFl2"></span></div>
   <div class="ab-sm dk"><div><span class="lbl">Seat</span><b class="seat" id="bpSeat"></b></div><div class="tr"><span class="lbl">Seq</span><b class="fd vlg" id="bpSeq"></b></div></div>
   <div class="ab-qr"><span class="qb" id="bpQr"></span><div class="ab-qt"><b id="bpFt"></b><span>Scan to share this window seat</span></div></div>
  </div>
 </article>
 <div class="acts"><button type="button" class="ol" id="copy">Copy link</button><button type="button" class="ol" id="mapB">Change seat</button><button type="button" class="ol" id="leave">Leave seat</button></div>
</div></section>
<footer class="foot">A live broadcast of Polaris Airways, a flight simulation virtual airline</footer>
</main>
<div class="drawer" id="drawer" hidden><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="dwT"><div class="hd"><div class="hdr"><div><h2 id="dwT">Change seat</h2><small id="dwN"></small></div><button type="button" class="ol" id="dwX">Close</button></div><div id="dwMsg"></div></div><div class="mapw" id="map2"></div></div></div>
<script>
(function(){"use strict";
var CODE=location.pathname.split("/")[3]||"",KEY="pcab:"+CODE;
var $=function(s){return document.querySelector(s)};
var esc=function(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})};
var S=null,ME=null,PASS="",SEL="",MV="",QR=false,busy=false,pollT=0,lost=false,hidT=0,pkT=0,msgT=0,cpT=0,FULL=false;
try{PASS=sessionStorage.getItem(KEY)||""}catch(e){}
try{$("#nick").value=localStorage.getItem("pcab:nick")||""}catch(e){}
function keep(p){PASS=p||"";try{if(PASS)sessionStorage.setItem(KEY,PASS);else sessionStorage.removeItem(KEY)}catch(e){}}
/* the line at the top: a problem stays, good news goes after a few seconds */
function say(t,ok){var m=$("#msg");clearTimeout(msgT);msgT=0;m.textContent=t||"";m.className=ok?"ok":"";if(t&&ok)msgT=setTimeout(function(){msgT=0;m.textContent="";m.className=""},6000)}
/* each part of the cabin, and a window as words: its side and the part of the cabin */
var ZW={fwd:"forward",wing:"over wing",aft:"aft"},SD={L:"Left",R:"Right"};
/* the server's refusals, said for a viewer */
function why(e){var d=(e&&e.data)||{},s=e&&e.status,t=(e&&e.message)||"",n;
 if(d.taken)return "That seat was just taken. Pick another window.";
 if(d.full)return d.count>=d.maxSeats?"The cabin is full ("+d.count+"/"+d.maxSeats+"). A seat frees up when someone leaves.":"No window seat is free right now.";
 if(s===429){n=/([0-9]+) window seats/.exec(t);return n?"One network can hold at most "+n[1]+" seats. Leave one first.":"Too many requests. Try again in a moment."}
 if(s===403)return "Boarding is closed: window seats open only during live broadcasts.";
 if(s===400)return "Pick a window seat.";
 if(s===503)return "Window seats are not available right now. Try again later.";
 return "Connection problem. Try again in a moment."}
function call(path,opt){opt=opt||{};var o={credentials:"same-origin",cache:"no-store",method:opt.method||"GET",headers:opt.headers||{}};if(opt.body)o.body=opt.body;
 return fetch("/live/cabin/"+CODE+path,o).then(function(r){return r.json().catch(function(){return null}).then(function(j){if(!r.ok){var e=new Error((j&&j.error)||("HTTP "+r.status));e.status=r.status;e.data=j;throw e}return j})})}
function post(path,b){return call(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)})}
/* the state: every 5 s while seated (it keeps the seat), every 10 s while choosing; not while the page is hidden */
function poll(){clearTimeout(pollT);pollT=0;if(document.hidden)return Promise.resolve();
 return call("/state",{headers:PASS?{"X-Cabin-Pass":PASS}:{}}).then(apply,function(e){if(e.status===404){location.reload();return}if(e.status!==429)say(why(e))}).then(function(){if(!document.hidden){clearTimeout(pollT);pollT=setTimeout(poll,ME?5000:10000)}})}
function apply(j){if(!j)return;
 /* Broadcast's source moved to another channel (src): the window connects again at once, to the new one */
 if(S&&j.src!==S.src&&V.ws){var w=V.ws;V.ws=null;try{w.close()}catch(e){}vReset()}
 S=j;var m=j.mine;
 if(m){ME=m;keep(m.pass);lost=false}else{if(ME&&!lost){lost=true;say("Your seat was released (away for over 10 minutes, or the cabin was reset). Pick a seat again.")}ME=null;keep("");vClose()}
 render()}
function render(){if(!S)return;var on=!!S.on;
 $("#fl").className=on&&ME?"fl sm":"fl";$("#fno").textContent=S.flight||"POLARIS";
 $("#frt").textContent=S.from&&S.to?S.from+" → "+S.to:"";$("#fac").textContent=S.ac||"";
 $("#cnt").textContent=on?(S.active?S.count+"/"+S.maxSeats+" SEATED":"FULL "+S.count+"/"+S.maxSeats):"BOARDING CLOSED";
 $("#air").hidden=!on;$("#closed").hidden=on;$("#board").hidden=!on||!!ME;$("#seated").hidden=!on||!ME;
 if(!on){vClose();dwClose();return}
 if(ME){seated();if(!V.retry)vOpen()}else{if(SEL&&S.seats[SEL])SEL="";$("#map").innerHTML=mapHtml(SEL,"");selUi()}
 if(!$("#drawer").hidden)dwUi()}
/* the seat map, the aircraft's (the state's cabin): nose up, each class with its letters, the window seats are buttons,
   the seats between only drawn, the row numbers in the aisles */
function mapHtml(sel,mine){var C=S.cabin,W=C.win,h='<div class="fus'+(C.wide?" wb":"")+'">',k,cl,r,j,i,l,g,n,j1;
 for(k=0;k<C.cls.length;k++){cl=C.cls[k];n=cl.groups.length;j1=cl.c==="J"?" j":"";
  for(r=cl.from;r<=cl.to;r++){h+=zl(r,r===cl.from?cl.name:"");
   if(r===cl.from){h+='<div class="row cols'+j1+'">';
    for(j=0;j<n;j++){g=cl.groups[j];if(j)h+='<span class="ai"></span>';h+='<span class="gp '+gp(j,n)+'">';for(i=0;i<g.length;i++)h+='<span class="c'+(g[i]===W.L||g[i]===W.R?" cw":"")+'">'+esc(g[i])+"</span>";h+="</span>"}
    h+="</div>"}
   h+='<div class="row'+j1+(r>=C.wing[0]&&r<=C.wing[1]?" wg"+(r===C.wing[0]?" w0":"")+(r===C.wing[1]?" w9":""):"")+'">';
   for(j=0;j<n;j++){g=cl.groups[j];if(j)h+='<span class="ai">'+r+"</span>";h+='<span class="gp '+gp(j,n)+'">';
    for(i=0;i<g.length;i++){l=g[i];if(l!==W.L&&l!==W.R){h+='<span class="mid"></span>';continue}
     var id=r+l,o=S.seats[id],on=!!(S.spotlight&&S.spotlight.seat===id),c="st "+(l===W.L?"wl":"wr"),lab="";
     if(o&&id!==mine)c+=" tk";if(id===mine){c+=" me";lab=id}if(id===sel){c+=" sel";lab=id}if(on)c+=" sp";
     h+='<button type="button" class="'+c+'" data-seat="'+esc(id)+'" title="'+esc(id+" · "+(id===mine?"Your seat":o?(o.name||"Guest")+" is seated":"Available"))+'" aria-label="'+esc(id+(id===mine?", your seat":o?", taken by "+(o.name||"a guest"):", available")+(on?", on air":""))+'"'+(o&&id!==mine?' aria-disabled="true"':"")+">"+(lab?esc(lab):o?"<i></i>":"")+"</button>"}
    h+="</span>"}
   h+="</div>"}}
 return h+zl(0,"")+"</div>"}
/* the seats between two aisles: by the left window, in the middle, by the right window */
function gp(j,n){return j===0?"gw":j===n-1?"gw gr":"gm"}
/* a hairline ahead of row r (0: behind the last row): the name of the class or the part of the cabin that starts there,
   an EXIT at each end where a door is (ahead of row 1, behind the last, and the cabin's exits) */
function zl(r,name){var C=S.cabin,ex=r<=1||C.exits.indexOf(r)>=0,t=[],x;
 if(name)t.push(name);if(r===C.wing[0])t.push("Over wing");if(r>1&&r===C.wing[1]+1)t.push("Aft");
 if(!ex&&!t.length)return "";x=ex?'<span class="ex">EXIT</span>':"";
 return '<div class="zl">'+x+"<i></i>"+(t.length?"<b>"+esc(t.join(" · "))+"</b><i></i>":"")+x+"</div>"}
function sideOf(id){return id.slice(-1)===S.cabin.win.L?"L":"R"}
function zoneOf(id){var r=parseInt(id,10),w=S.cabin.wing;return r<w[0]?"fwd":r<=w[1]?"wing":"aft"}
/* the class of a row, by its letter (J, Y), and its name */
function clsOf(id){var r=parseInt(id,10),k,cl=S.cabin.cls;for(k=0;k<cl.length;k++)if(r>=cl[k].from&&r<=cl[k].to)return cl[k];return null}
/* a window as words: its side, the part of the cabin, and the class where the cabin has two */
function winOf(id){var k=clsOf(id);return SD[sideOf(id)]+" "+ZW[zoneOf(id)]+(k&&S.cabin.cls.length>1?" · "+k.name:"")}
function selUi(){clearTimeout(pkT);pkT=0;var t=$("#selT"),c=$("#claim");
 t.innerHTML=SEL?"<b>"+esc(SEL)+"</b><span>"+esc(winOf(SEL))+"</span>":'<b class="no">—</b><span>No seat selected</span>';
 c.textContent=S&&S.on&&!S.active?"Cabin full":"Claim seat";c.disabled=busy||!S||!S.active||!SEL;$("#rand").disabled=busy||!S||!S.active}
/* a taken seat tapped: who sits there, for a moment (the selection stays) */
function peek(id,dw){var o=S&&S.seats[id];if(!o)return;var n=esc(o.name||"A guest");
 if(dw){$("#dwMsg").innerHTML='<p class="hint"><b>'+esc(id)+"</b> "+n+" is seated here</p>";return}
 clearTimeout(pkT);$("#selT").innerHTML='<b class="tk">'+esc(id)+"</b><span>"+n+" is seated here</span>";pkT=setTimeout(selUi,2600)}
/* the boarding pass, from the state: its fields set as text (never markup), only those that changed; the QR code of the
   page's link put in once */
function T(s,v){var e=$(s);v=String(v);if(e.textContent!==v)e.textContent=v}
function today(){var x=new Date();return [("0"+x.getUTCDate()).slice(-2),"JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ")[x.getUTCMonth()],String(x.getUTCFullYear())]}
/* the viewer's place in the boarding order of those seated now: 001 the first */
function seqOf(m){var n=1,k=Object.keys(S.seats),i,o;for(i=0;i<k.length;i++){o=S.seats[k[i]];if(k[i]!==m.seat&&o&&(o.at<m.at||(o.at===m.at&&k[i]<m.seat)))n++}return ("00"+n).slice(-3)}
function seated(){var m=ME,on=!!(S.spotlight&&S.spotlight.seat===m.seat),w=SD[m.side]+" "+ZW[m.zone],d=today(),dt=d.join(" "),fl=S.flight||"—",dep=S.from||"—",arr=S.to||"—",nm=m.name||"Guest",n=seqOf(m),cab=S.count+"/"+S.maxSeats;
 if(!QR){QR=true;$("#bpQr").innerHTML='<img src="/live/cabin/'+esc(encodeURIComponent(CODE))+'/qr.svg" alt="QR code to share this window seat" width="84" height="84">'}
 T("#bpDep",dep);T("#bpArr",arr);T("#bpFl",fl);T("#bpFlM",fl);T("#bpDt",dt);T("#bpDtM",dt);T("#bpNm",nm);T("#bpNmM",nm);T("#bpWin",w);T("#bpWinM",w);
 T("#bpCab",cab);T("#bpCabM",cab);T("#bpSt",on?"ON AIR":"SEATED");$("#bpSt").className=on?"fd on":"fd";T("#bpAc",(S.ac||"—")+" · "+((clsOf(m.seat)||{name:"Economy"}).name.toUpperCase()));
 T("#bpSeat",m.seat);T("#bpSeatM",m.seat);T("#bpSeq",n);T("#bpSeqF",n);T("#bpRt",dep+" → "+arr);T("#bpFl2",fl);T("#bpFt",fl+" · "+d[0]+d[1]+" · "+m.seat);
 $("#hudS").textContent=w.toUpperCase()+" · "+m.seat}
/* the page's own link, for a friend */
function copy(b){var u=location.protocol+"//"+location.host+"/live/cabin/"+CODE,done=function(ok){b.textContent=ok?"Copied":"Copy failed";clearTimeout(cpT);cpT=setTimeout(function(){b.textContent="Copy link"},2400)};
 try{navigator.clipboard.writeText(u).then(function(){done(true)},function(){done(false)})}catch(e){done(false)}}
/* ---- claiming, moving, leaving ---- */
function claim(seat){if(busy)return;busy=true;selUi();var name=$("#nick").value;try{localStorage.setItem("pcab:nick",name)}catch(e){}
 var was=ME&&ME.seat;vClose();
 return post("/claim",{seat:seat,name:name,pass:PASS}).then(function(j){SEL="";MV="";lost=false;apply(j);say(j.moved?"Moved to "+j.seat+".":"Seated in "+j.seat+". Welcome aboard.",true);dwClose()},
  function(e){if(e.data&&e.data.seats){S.seats=e.data.seats;S.count=e.data.count;S.active=e.data.active}say(why(e));if(was)vOpen();render()}).then(function(){busy=false;selUi();poll()})}
function leave(){if(busy)return;busy=true;vClose();post("/leave",{pass:PASS}).catch(function(){}).then(function(){busy=false;ME=null;keep("");lost=false;say("You left your seat.",true);poll()})}
document.addEventListener("click",function(e){var t=e.target.closest&&e.target.closest("button");if(!t||t.disabled)return;
 var id=t.getAttribute("data-seat");
 if(id){if(t.getAttribute("aria-disabled")==="true"){peek(id,!!t.closest("#map2"));return}if(t.closest("#map")){SEL=SEL===id?"":id;$("#map").innerHTML=mapHtml(SEL,"");selUi();return}
  if(t.closest("#map2")&&ME&&id!==ME.seat){MV=MV===id?"":id;dwUi()}return}
 if(t.id==="claim"){claim(SEL||"random");return}if(t.id==="rand"){claim("random");return}if(t.id==="fsB"){full(!FULL);return}if(t.id==="copy"){copy(t);return}
 if(t.id==="leave"){leave();return}if(t.id==="mapB"){$("#drawer").hidden=false;dwUi();var me=$("#map2 .me");if(me&&me.scrollIntoView)me.scrollIntoView({block:"center"});return}if(t.id==="dwX"){dwClose();return}if(t.id==="mvGo"){claim(MV);return}});
$("#drawer").addEventListener("click",function(e){if(e.target===$("#drawer"))dwClose()});
document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;if(FULL){full(false);return}if(!$("#drawer").hidden)dwClose()});
function dwClose(){$("#drawer").hidden=true;MV=""}
function dwUi(){if(!S)return;$("#dwN").textContent=S.count+"/"+S.maxSeats+" seated";if(MV&&S.seats[MV])MV="";$("#map2").innerHTML=mapHtml(MV,ME?ME.seat:"");
 $("#dwMsg").innerHTML=MV?'<button type="button" class="pri" id="mvGo">Move to '+esc(MV)+"</button>":'<p class="hint">Tap a free window seat to move there.</p>'}
/* the full view: the camera's whole picture (not the row's crop), edge to edge, in the browser's full screen where it has one */
function full(on){FULL=!!on;var c=$("#cab"),fe=document.fullscreenElement||document.webkitFullscreenElement||null,f;
 if(FULL)c.classList.add("full");else c.classList.remove("full");$("#fsB").setAttribute("aria-pressed",FULL?"true":"false");$("#fsB").setAttribute("aria-label",FULL?"Exit full screen":"Full screen");$("#fsB").setAttribute("title",FULL?"Exit full screen":"Full screen");
 try{document.documentElement.style.overflow=FULL?"hidden":""}catch(e){}
 try{if(FULL&&!fe){f=c.requestFullscreen||c.webkitRequestFullscreen;if(f){f=f.call(c);if(f&&f.catch)f.catch(function(){})}}
  else if(!FULL&&fe){f=document.exitFullscreen||document.webkitExitFullscreen;if(f){f=f.call(document);if(f&&f.catch)f.catch(function(){})}}}catch(e){}}
function fsOff(){if(FULL&&!(document.fullscreenElement||document.webkitFullscreenElement))full(false)}
document.addEventListener("fullscreenchange",fsOff);document.addEventListener("webkitfullscreenchange",fsOff);
/* ---- the window: one camera, live (cam.js 'guest': a 16-byte header, then a JPEG or H.264 Annex-B) ---- */
var V={ws:null,want:false,retry:0,fails:0,live:false,cam:-1,w:0,h:0,dur:33,seq:0,acked:0,un:0,codec:0,dec:null,cfg:"",cw:0,ch:0,needKey:true,tsUs:0,keyAt:0,errN:0,retryAt:0,busy:false,next:null,frame:null,raf:0,shown:false,lastAt:0,nowc:false,offAt:0};
var cv=$("#cv"),g2=cv.getContext("2d");
function ph(t){var p=$("#ph");p.textContent=t||"";p.hidden=!t}
function vOpen(){if(V.ws||!ME||!PASS||document.hidden||!S||!S.on)return;V.want=true;clearTimeout(V.retry);V.retry=0;var w;
 try{w=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/live/cabin/"+CODE+"/ws?pass="+encodeURIComponent(PASS))}catch(e){vLater();return}
 w.binaryType="arraybuffer";V.ws=w;if(!V.shown)ph("Connecting…");
 w.onmessage=function(e){if(V.ws!==w)return;if(typeof e.data==="string"){var j;try{j=JSON.parse(e.data)}catch(x){return}vMsg(j)}else if(e.data instanceof ArrayBuffer)vFrame(e.data)};
 w.onclose=function(e){if(V.ws!==w)return;V.ws=null;vReset();
  if(e.code===4004){ph("This seat is no longer yours.");poll();return}
  if(e.code===4001){poll().then(function(){vLater(400)});return}
  if(e.code===4029){ph("The window feed is full. Retrying shortly.");vLater(30000);return}
  if(e.code===4028){ph("Too many connections. Retrying shortly.");vLater(10000);return}
  if(e.code===4012||e.code===4002){vLater(300);return}
  ph("Reconnecting…");vLater()};
 w.onerror=function(){}}
/* the window again in ms (or after a growing wait); the state's polls do not open it sooner (a 4028 or 4029 waits) */
function vLater(ms){clearTimeout(V.retry);V.retry=0;if(!V.want||!ME)return;var n=V.fails=V.fails+1;V.retry=setTimeout(function(){V.retry=0;vOpen()},ms!=null?ms:Math.min(30000,2000*Math.pow(2,Math.min(4,n-1))))}
function vClose(){if(FULL)full(false);V.want=false;clearTimeout(V.retry);V.retry=0;var w=V.ws;V.ws=null;if(w)try{w.close()}catch(e){}vReset();V.shown=false;cv.className="";$("#cab").classList.remove("vid");$("#live").hidden=true}
function vDecStop(){var d=V.dec;V.dec=null;V.cfg="";V.cw=0;V.ch=0;if(d)try{if(d.state!=="closed")d.close()}catch(e){}if(V.frame){try{V.frame.close()}catch(e){}V.frame=null}}
function vReset(){vDecStop();V.seq=0;V.acked=0;V.un=0;V.codec=0;V.needKey=true;V.tsUs=0;V.next=null;V.busy=false;V.live=false;V.offAt=0}
/* the window's own socket closed here and opened again (ms later): the picture stays until the new one comes */
function vRe(ms){var w=V.ws;V.ws=null;if(w)try{w.close()}catch(e){}vReset();vLater(ms)}
/* its camera off: the decoder let go (a key frame starts a new one); off for 30 s, the window asks again where to look */
function vMsg(j){if(j.t==="hello"){V.fails=0;V.cam=j.cam;V.live=!!j.live}else if(j.t==="cam"){V.live=!!j.live}else return;
 if(V.live){V.offAt=0;return}
 if(!V.offAt)V.offAt=Date.now();vDecStop();V.needKey=true;
 ph(V.shown?"":"Waiting for live cabin camera…")}
function vAck(){var w=V.ws;if(!V.seq||V.seq===V.acked||!w||w.readyState!==1)return;try{w.send(JSON.stringify({t:"ack",cam:V.cam,seq:V.seq}));V.acked=V.seq;V.un=0}catch(e){}}
function vKey(){var w=V.ws,now=Date.now();if(now-V.keyAt<1000||!w||w.readyState!==1)return;try{w.send(JSON.stringify({t:"key",cam:V.cam}));V.keyAt=now}catch(e){}}
setInterval(vAck,400);setInterval(function(){if(V.ws&&V.ws.readyState===1)try{V.ws.send("ping")}catch(e){}},30000);
function vFrame(buf){if(buf.byteLength<18)return;var b=new Uint8Array(buf,0,16),d=new DataView(buf);if(b[0]!==80||b[1]!==1)return;
 var cam=b[2],codec=b[3],key=(b[4]&1)===1;if(V.cam>=0&&cam!==V.cam)return;
 V.seq=d.getUint32(12,true);V.w=d.getUint16(6,true);V.h=d.getUint16(8,true);V.dur=d.getUint16(10,true)||33;V.lastAt=Date.now();
 if(++V.un>=(codec===2?8:4))vAck();
 if(codec===2){if(V.codec!==2){V.codec=2;V.next=null;V.needKey=true}vH264(buf,key);return}
 if(codec!==1)return;if(V.codec!==1){vDecStop();V.codec=1}
 if(V.busy){V.next=buf;return}vJpeg(buf)}
function vJpeg(buf){V.busy=true;var done=function(){V.busy=false;if(V.next&&V.codec===1){var n=V.next;V.next=null;vJpeg(n)}};
 var blob=new Blob([new Uint8Array(buf,16)],{type:"image/jpeg"});
 if(typeof createImageBitmap==="function"){createImageBitmap(blob).then(function(bm){try{if(V.codec===1)paint(bm,bm.width,bm.height)}catch(e){}if(bm.close)bm.close();done()},done);return}
 var u=URL.createObjectURL(blob),im=new Image();im.onload=function(){URL.revokeObjectURL(u);try{if(V.codec===1)paint(im,im.naturalWidth,im.naturalHeight)}catch(e){}done()};im.onerror=function(){URL.revokeObjectURL(u);done()};im.src=u}
/* the codec string from the key frame's SPS (NAL type 7) */
function avc(b,w){var hx=function(x){return (x|256).toString(16).slice(1)};for(var i=0;i+6<b.length;i++){if(b[i]===0&&b[i+1]===0&&b[i+2]===1){if((b[i+3]&31)===7)return "avc1."+hx(b[i+4])+hx(b[i+5])+hx(b[i+6]);i+=2}}return w>1280?"avc1.640028":"avc1.64001f"}
function vH264(buf,key){if(typeof VideoDecoder!=="function"||typeof EncodedVideoChunk!=="function"){if(!V.nowc){V.nowc=true;ph("This browser cannot play the window feed (H.264). Use Chrome, Edge or Safari 16.4 or later.")}return}
 var data=new Uint8Array(buf,16);
 if(!V.dec||V.needKey||V.cw!==V.w||V.ch!==V.h){if(!key){vKey();return}if(V.retryAt&&Date.now()<V.retryAt)return;
  var codec=avc(data,V.w);
  if(!V.dec||V.dec.state!=="configured"||V.cfg!==codec||V.cw!==V.w||V.ch!==V.h){vDecStop();var dec;
   try{dec=new VideoDecoder({output:function(f){vOut(dec,f)},error:function(){if(V.dec===dec)vErr()}});dec.configure({codec:codec,optimizeForLatency:true})}catch(e){if(dec)try{dec.close()}catch(x){}vErr();return}
   V.dec=dec;V.cfg=codec;V.cw=V.w;V.ch=V.h}
  V.needKey=false}
 V.tsUs+=V.dur*1000;
 try{if(!key&&V.dec.decodeQueueSize>90)throw new Error("behind");V.dec.decode(new EncodedVideoChunk({type:key?"key":"delta",timestamp:V.tsUs,data:data}))}catch(e){vErr()}}
function vErr(){vDecStop();V.needKey=true;V.keyAt=0;V.errN++;if(V.errN>1)V.retryAt=Date.now()+Math.min(30000,1000*Math.pow(2,V.errN-1));vKey()}
/* only the newest decoded picture is drawn, at the next screen refresh */
function vOut(dec,f){if(V.dec!==dec){f.close();return}V.errN=0;V.retryAt=0;if(V.frame)try{V.frame.close()}catch(e){}V.frame=f;if(!V.raf)V.raf=requestAnimationFrame(function(){V.raf=0;var x=V.frame;V.frame=null;if(!x)return;try{paint(x,x.displayWidth||V.w,x.displayHeight||V.h)}catch(e){}x.close()})}
/* the window: the picture cropped to it ("cover"), zoomed and moved as this row's window has it, and drifting a little;
   in the full view, the whole picture ("contain") */
function paint(src,w,h){if(!ME||!w||!h)return;var r=cv.getBoundingClientRect(),dp=Math.min(2,window.devicePixelRatio||1),W=Math.max(1,Math.round(r.width*dp)),H=Math.max(1,Math.round(r.height*dp));
 if(cv.width!==W||cv.height!==H){cv.width=W;cv.height=H}
 if(FULL){var q=Math.min(W/w,H/h),dw=Math.round(w*q),dh=Math.round(h*q);g2.clearRect(0,0,W,H);g2.drawImage(src,0,0,w,h,Math.round((W-dw)/2),Math.round((H-dh)/2),dw,dh)}
 else{var k=Math.max(W/w,H/h)*(ME.zoom||1),vw=W/k,vh=H/k,t=performance.now()/1000,px=Math.max(-1,Math.min(1,(ME.panX||0)+Math.sin(t/4.3)*0.03)),py=Math.max(-1,Math.min(1,(ME.panY||0)+Math.sin(t/3.1)*0.03));
  g2.drawImage(src,(w-vw)/2*(1+px),(h-vh)/2*(1+py),vw,vh,0,0,W,H)}
 if(!V.shown){V.shown=true;cv.className="on";$("#cab").classList.add("vid");ph("")}
 $("#live").hidden=false}
setInterval(function(){if(V.ws&&V.ws.readyState===1&&!V.live&&V.offAt&&Date.now()-V.offAt>30000){vRe(0);return}
 if(V.shown&&Date.now()-V.lastAt>6000){ph("Feed paused…");$("#live").hidden=true}else if(V.shown&&$("#ph").textContent&&Date.now()-V.lastAt<2000){ph("");$("#live").hidden=false}},1000);
/* hidden for a minute: the window closes (Polaris Cam sends nothing for it) and the seat is no longer kept; back: at once */
document.addEventListener("visibilitychange",function(){clearTimeout(hidT);if(document.hidden){hidT=setTimeout(function(){if(document.hidden)vClose()},60000);clearTimeout(pollT);pollT=0}else{poll().then(function(){if(ME)vOpen()})}});
poll()})();
</script></body></html>`;

/* ---------- Cabin Window Seats 全民靠窗座 (Operations admin › Broadcast, Dec 2026) ----------
   The viewers of a Polaris live broadcast take a window seat on the flight, on their phone, with no sign-in, and look
   out of it: the left windows show one of Polaris Cam's cameras, the right windows another (the director picks which,
   so the pilot keeps Cam 1 and Cam 2 for the cockpit and the outside). Each row looks a little different (where the
   window is cropped and how far it is zoomed: forward, over the wing, aft). The director turns the cabin on, sees who
   sits where, and can put one seat on the overlay in OBS ("全民靠窗座" over "23A · <nickname>").
   One Durable Object ('cabin', this class) keeps the cabin; the pictures come from Polaris Cam's relay (cam.js), on the
   channel Broadcast shows (its own 'cam' when a PC is on it with Broadcast's link, else the streaming pilot's
   'pilot:<ID>' while the desk is on: Option A), to a read-only 'guest' socket that gets one camera. A pilot's channel
   is never opened to the public while the desk is off (the desk keeps its last pilot), and the windows follow the
   source as it moves (Broadcast's own PC on or off, another streaming pilot, the desk off): those on the old channel
   are closed (4002) and connect again to the new one.
     GET  /live/cabin/<code>              the boarding pass and window page (mobile first; no sign-in: the code)
     GET  /live/cabin/<code>/state        -> { on, flight, from, to, ac, layout, rows, letters, win, seats: { "23A":
                                             { name, at } }, count, maxSeats, spotlight: { seat, name } | null, active
                                             (boarding open: on, and a seat left), fl: { alt, gs, ph } | null, mine }
                                             mine: the viewer's own seat (by the boarding pass in X-Cabin-Pass, or the
                                             cabin cookie) { seat, name, side, row, zone, panX, panY, zoom, vignette,
                                             pass (a fresh one) }, or null. Seen: keeps the seat
     POST /live/cabin/<code>/claim        { seat: '23A' | 'random' | 'L' | 'R', name, pass? } -> { ok, seat, moved, ...state }
                                             one seat a viewer: taking another moves them (their old window closes)
     POST /live/cabin/<code>/leave        { pass? } -> { ok, seat }
     GET  /live/cabin/<code>/ws?pass=     (WebSocket) the window: on to the relay's 'guest' role (cam.js), one camera
     GET  /live/cabin/<code>/qr.svg       the page's link as a QR code (for the admin, or an Image source in OBS)
     GET  /admin/api/cabin                -> { cfg, seats: [{ seat, name, at, seen, side, row, zone }], count, ... }
                                             (staff who see Broadcast, via mail.js)
     POST /admin/api/cabin                { op: 'cfg', on, flight, from, to, ac, layout: 'nb'|'wb', cams: { L, R },
                                             maxSeats } | { op: 'reset' } | { op: 'spotlight', seat } (seat '' for none)
                                             | { op: 'kick', seat } | { op: 'code' } (a new link: the old one stops)
                                             (staff who may direct the live broadcast and see Broadcast; JSON only)
   Seats: rows 1-30, the windows only: A (left) and F (right) on a narrowbody, A and K on a widebody (the director's
   choice). Rows 1-9 forward, 10-19 over the wing, 20-30 aft. At most maxSeats (1-50, 50 by default: the relay takes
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
import { ADMIN_HTML } from './admin.js';
import { normPilot, GUEST_MAX, GUEST_SWITCHED } from './cam.js';

export const ROWS = 30, MAX_SEATS = Math.min(50, GUEST_MAX), IDLE_MS = 10 * 60_000, PASS_S = 30 * 60, IP_SEATS = 4, NAME_MAX = 12;
const SWEEP_MS = 60_000, DESK_MS = 5_000, SRC_MS = 5_000, SAVE_MS = 30_000, FL_OLD = 60_000, CHAN_MS = 86400_000, OLD_CHAN_MS = 3600_000;
export const CABIN_PASS = 'Boarding pass expired or invalid', CABIN_GONE = 'This window seat is no longer yours', CABIN_BUSY = 'Too many requests', CABIN_SWITCHED = GUEST_SWITCHED;
/* the layouts: each row's seats, and its window seats on the left and the right */
export const LAYOUTS = { nb: { name: 'Narrowbody', letters: 'ABCDEF', L: 'A', R: 'F' }, wb: { name: 'Widebody', letters: 'ABCDEFGHJK', L: 'A', R: 'K' } };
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
export const zoneOf = (row) => (row <= 9 ? 'fwd' : row <= 19 ? 'wing' : 'aft');
/* how a row looks out of its window, the same every time: panX and panY (-1..1, where the window sits in the part of
   the picture that does not fit it), zoom, and how dark the window's edge is. Looking out on the left the nose is to
   the right of the picture (on the right, to the left): the forward rows see the wing further back, the aft rows ahead */
export function seatView(row, side) {
  const z = zoneOf(row), t = (row - 15.5) / 14.5, dir = side === 'R' ? -1 : 1, r2 = (v) => Math.round(v * 100) / 100;
  const wob = ((row * 37) % 11) / 10 - 0.5;   /* a little of each row's own */
  return { zone: z, panX: r2(Math.max(-0.75, Math.min(0.75, -t * 0.6 * dir + wob * 0.12))), panY: r2(z === 'wing' ? 0.12 : z === 'aft' ? 0.05 : -0.04),
    zoom: r2({ fwd: 1.06, wing: 1.12, aft: 1.2 }[z] + (row % 3) * 0.02), vignette: r2({ fwd: 0.38, wing: 0.44, aft: 0.5 }[z] + (row % 2) * 0.04) };
}
/* every window seat of a layout, row by row: 1A, 1F, 2A, 2F … */
export function seatsOf(layout) { const L = LAYOUTS[layout] || LAYOUTS.nb, out = []; for (let r = 1; r <= ROWS; r++) out.push(r + L.L, r + L.R); return out; }
/* a window seat of this cabin: its row, side, the camera its window shows and how its window looks; null when it is not one */
export function seatInfo(seat, cfg) {
  const c = cfg || cfgIn({}), L = LAYOUTS[c.layout] || LAYOUTS.nb, m = /^([1-9]|[12][0-9]|30)([A-K])$/.exec(String(seat == null ? '' : seat).trim().toUpperCase());
  if (!m || (m[2] !== L.L && m[2] !== L.R)) return null;
  const row = +m[1], side = m[2] === L.L ? 'L' : 'R';
  return { seat: row + m[2], row, letter: m[2], side, cam: c.cams[side], ...seatView(row, side) };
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
  const spot = typeof c.spot === 'string' && /^([1-9]|[12][0-9]|30)[A-K]$/.test(c.spot) ? c.spot : '';
  return { on: c.on === true, code: codeOk(c.code) ? c.code : '', sess: typeof c.sess === 'string' && /^[A-Za-z0-9_-]{6,24}$/.test(c.sess) ? c.sess : '',
    flight: String(c.flight == null ? '' : c.flight).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8), from: icao(c.from), to: icao(c.to),
    ac: String(c.ac == null ? '' : c.ac).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8), layout: c.layout === 'wb' ? 'wb' : 'nb',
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
    const c = this.cfg, L = LAYOUTS[c.layout], seats = {};
    for (const k of seatsOf(c.layout)) { const s = this.seats[k]; if (s) seats[k] = { name: s.name, at: s.at }; }
    const n = Object.keys(seats).length, d = this.dk.v, f = c.on && d && d.fl && now - (+d.flAt || 0) < FL_OLD ? d.fl : null;
    return { on: c.on, flight: c.flight, from: c.from, to: c.to, ac: c.ac, layout: c.layout, rows: ROWS, letters: L.letters, win: { L: L.L, R: L.R }, seats, count: n, maxSeats: c.maxSeats,
      spotlight: c.spot && this.seats[c.spot] ? { seat: c.spot, name: c.spotName } : null, active: c.on && n < c.maxSeats, src: this.src.gen,
      fl: f ? { alt: Number.isFinite(+f.alt) ? Math.round(+f.alt) : null, gs: Number.isFinite(+f.gs) ? Math.round(+f.gs) : null, ph: line(f.ph, 12) } : null };
  }
  async stateOut(mine, now) {
    if (this.cfg.on) await this.deskInfo(now);
    const out = this.stateBase(now), s = mine && this.seats[mine];
    if (s) { const i = seatInfo(mine, this.cfg); out.mine = { seat: mine, name: s.name, at: s.at, side: i.side, row: i.row, zone: i.zone, panX: i.panX, panY: i.panY, zoom: i.zoom, vignette: i.vignette, pass: await this.passFor(mine, now) }; }
    else out.mine = null;
    return out;
  }
  adminOut() {
    const c = this.cfg, list = seatsOf(c.layout).filter((k) => this.seats[k]).map((k) => { const s = this.seats[k], i = seatInfo(k, c); return { seat: k, name: s.name, at: s.at, seen: s.seen, side: i.side, row: i.row, zone: i.zone }; });
    return { ok: true, cfg: { on: c.on, code: c.code, flight: c.flight, from: c.from, to: c.to, ac: c.ac, layout: c.layout, cams: { ...c.cams }, maxSeats: c.maxSeats, spotlight: c.spot, spotlightName: c.spot ? c.spotName : '', by: c.by, at: c.at },
      seats: list, count: list.length, maxSeats: c.maxSeats, limit: MAX_SEATS, path: '/live/cabin/' + c.code, chans: Object.keys(this.chans) };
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
    const i = seatInfo(want, c); if (!i) return json({ error: 'Pick a window seat, like 23A or 23' + LAYOUTS[c.layout].R }, 400);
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
      for (const k of ['flight', 'from', 'to', 'ac', 'layout', 'maxSeats']) if (b[k] !== undefined) x[k] = b[k];
      if (b.cams && typeof b.cams === 'object') { if (b.cams.L !== undefined) x.cams.L = b.cams.L; if (b.cams.R !== undefined) x.cams.R = b.cams.R; }
      if (typeof b.on === 'boolean') x.on = b.on;
      for (const k of ['from', 'to']) if (b[k] != null && String(b[k]).trim() !== '' && !icao(b[k])) return json({ error: 'An airport is 3 or 4 letters, like RCTP' }, 400);
      if (b.maxSeats != null && !(Number(b.maxSeats) >= 1)) return json({ error: 'Seats open is 1 to ' + MAX_SEATS }, 400);
      for (const s of ['L', 'R']) if (b.cams && b.cams[s] !== undefined && camIn(b.cams[s], -1) < 0) return json({ error: 'A window camera is Cam 1 to Cam 4' }, 400);
      const n = cfgIn({ ...x, code: c.code, sess: c.sess, spot: c.spot, spotName: c.spotName });
      if (n.on && !c.on) { n.sess = newId(9); this.seats = {}; n.spot = ''; n.spotName = ''; spot = !!c.spot; kicks.push({ code: 4004 }); }
      else if (!n.on && c.on) { this.seats = {}; n.spot = ''; n.spotName = ''; spot = !!c.spot; kicks.push({ code: 4004 }); }
      else if (n.on) {
        /* seats of the old layout go; the windows connect again to their new cameras */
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

/* ---- the page: the boarding pass and the window (mobile first, no frameworks), in the Polaris website's light
   architectural look: admin.js's tokens (a #F3F7F7 ground, white panels, #CCD7D7 hairlines, ink #0F2A2E, label
   #51696C, teal #1A6772, bronze #A78970), neutral charcoal on a dark device, Jost alone. Flat fills and 1px lines: no
   gradients, glows or blurs, and the Polaris logo once, in the header. Seated, the camera's 16:9 picture on black
   leads. Chinese only (zh-Hant); English only for codes (flight, airports, aircraft, seats, EXIT, LIVE). Its script
   has no backslash, no ` and no template strings: it is inside this one ---- */
const LOGO = ((ADMIN_HTML.match(/<svg class="logo"[\s\S]*?<\/svg>/) || [''])[0]).replace('class="logo"', 'class="logo" aria-label="Polaris Airways"');
/* the website's typeface (the page's CSP lets in these two hosts, and nothing else); Chinese in the device's own */
const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap">';
const META = '<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#1A1A1C" media="(prefers-color-scheme: dark)">';
/* the colours: light, and charcoal when the device is dark (both pages) */
const TOKENS = ':root{color-scheme:light;--bg:#F3F7F7;--panel:#FFFFFF;--line:#CCD7D7;--hair:#E3E9E9;--ink:#0F2A2E;--label:#51696C;--teal:#1A6772;--teal-h:#124C55;--link:#1A6772;--bronze:#A78970;--red:#B42828;' +
  '--seat:#FFFFFF;--mid:#E3E9E9;--tk:#CCD7D7;--ok:#2C7A4B;--ok-bg:#E6F0E9;--ok-l:#CFE3D6;--err:#B42828;--err-bg:#F6E5E5;--err-l:#E6C4C4;--lg1:#1A6770;--lg2:#A78970;' +
  '--f:Jost,"PingFang TC","Microsoft JhengHei",system-ui,-apple-system,"Segoe UI",sans-serif}\n' +
  '@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#121213;--panel:#1A1A1C;--line:#2E2E32;--hair:#242427;--ink:#E8E8E9;--label:#9C9CA1;--teal-h:#22808D;--link:#7CC2C9;' +
  '--seat:#1A1A1C;--mid:#26262A;--tk:#3A3A3F;--ok:#8FCFA6;--ok-bg:#1D2A23;--ok-l:#2B4434;--err:#F2A3A3;--err-bg:#3A1C1E;--err-l:#4A2427;--lg1:#8FCBD0;--lg2:#C2A88F}}';
/* the header both pages share: the logo, the product */
const HEAD_CSS = '.top{background:var(--panel);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}\n' +
  '.top .in{display:flex;align-items:center;gap:12px;max-width:1120px;height:56px;margin:0 auto;padding:0 16px}\n' +
  '.top .logo{display:block;flex:none;height:22px;width:auto;aspect-ratio:15092/3905}.lg1{fill:var(--lg1)}.lg2{fill:var(--lg2)}\n' +
  '.pt{padding-left:12px;border-left:1px solid var(--line);font:500 16px/22px var(--f);color:var(--ink);white-space:nowrap}';
const GONE_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${META}<title>全民靠窗座 · Polaris Airways</title>${FONTS}
<style>${TOKENS}
*{box-sizing:border-box}html{background:var(--bg)}body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:400 15px/1.6 var(--f);-webkit-font-smoothing:antialiased}
${HEAD_CSS}
main{max-width:480px;margin:0 auto;padding:18vh 16px 40px;text-align:center}h1{margin:0 0 8px;font:500 20px/1.4 var(--f)}p{margin:0;font-size:14px;color:var(--label)}</style></head>
<body><header class="top"><div class="in">${LOGO}<span class="pt">全民靠窗座</span></div></header><main><h1>這個登機連結無效</h1><p>連結可能已更新。請從直播畫面上的連結或 QR Code 重新進入。</p></main></body></html>`;
export const CABIN_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex">${META}
<title>全民靠窗座 · Polaris Airways</title>${FONTS}
<style>${TOKENS}
:root{--st:28px;--md:28px;--ai:26px;--g:4px;--rp:34px;--fp:12px;--nose:44px}
*{box-sizing:border-box}[hidden]{display:none!important}
html{background:var(--bg)}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:400 15px/1.5 var(--f);-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
button,input{font:inherit;color:inherit}button{cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button:focus-visible,input:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.ol,.pri{min-height:44px;padding:0 16px;border-radius:4px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:500 14px/1.2 var(--f);transition:border-color .15s,background-color .15s}
.ol:not(:disabled):hover{border-color:var(--label)}
.pri{border-color:var(--teal);background:var(--teal);color:#fff}.pri:not(:disabled):hover{border-color:var(--teal-h);background:var(--teal-h)}
.lnk{min-height:36px;padding:0 2px;border:0;background:none;color:var(--link);font:500 14px/1.2 var(--f)}
.lnk:not(:disabled):hover{text-decoration:underline;text-underline-offset:3px}
.eb{margin:0;font:500 13px/1.2 var(--f);letter-spacing:.08em;color:var(--bronze)}
/* the header: the logo (the one Polaris mark on the page), the product, and LIVE while boarding is open */
${HEAD_CSS}
.air{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto;height:26px;padding:0 10px;border:1px solid var(--line);border-radius:999px;font:500 12px/1 var(--f);letter-spacing:.06em;white-space:nowrap}
.air i{width:6px;height:6px;border-radius:50%;background:var(--red)}
main{max-width:1120px;margin:0 auto;padding:0 16px calc(24px + env(safe-area-inset-bottom));overflow-x:clip}
/* the flight, on one line */
.fl{display:flex;flex-wrap:wrap;align-items:baseline;margin:16px 0;font-size:14px;line-height:1.6;color:var(--label);font-variant-numeric:tabular-nums}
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
/* the cabin from above, nose up: its outline, the column letters, a hairline and a name for each part of the cabin
   (an EXIT at each end where a door is), the row numbers in the aisle; the window seats are buttons, the others drawn */
.mapw{display:flex;justify-content:center}
.fus{position:relative;width:max-content;max-width:100%;padding:var(--nose) var(--fp) 16px;border:1px solid var(--line);border-radius:50% 50% 14px 14px/var(--nose) var(--nose) 14px 14px;background:var(--panel)}
.fus.wb{--md:16px;--ai:16px;--g:2px;--fp:8px}
.row{position:relative;display:flex;align-items:center;justify-content:center;gap:var(--g);height:var(--rp)}.row.cols{height:22px}
.c,.mid{flex:none;width:var(--md)}.c.cw{width:var(--st)}
.c,.ai{font:500 11px/1 var(--f);color:var(--label);text-align:center;font-variant-numeric:tabular-nums}
.ai{flex:none;width:var(--ai)}
.mid{height:var(--st);border-radius:4px;background:var(--mid)}
.zl{display:flex;align-items:center;gap:8px;height:30px}.zl i{flex:1;height:1px;background:var(--hair)}.zl b{font:500 11px/1 var(--f);color:var(--label);white-space:nowrap}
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
#rand{grid-area:rd;justify-self:end}
.nk{grid-area:nk;min-width:0}
.nk label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.nk input{width:100%;height:44px;padding:0 12px;border:1px solid var(--line);border-radius:4px;background:var(--panel);font-size:16px;transition:border-color .15s}
.nk input::placeholder{color:var(--label)}.nk input:focus{border-color:var(--link);outline:1px solid var(--link);outline-offset:0}
#claim{grid-area:go;min-width:96px}
/* seated: the window (the camera's 16:9 picture on black, edge to edge on a phone), and the boarding pass */
.stage{position:relative;aspect-ratio:16/9;margin:0 -16px 16px;overflow:hidden;background:#0B0B0C;color:#fff}
.stage.vid{background:#000}
.stage canvas{position:absolute;inset:0;display:block;width:100%;height:100%;opacity:0;transition:opacity .4s}.stage canvas.on{opacity:1}
.ph{position:absolute;left:50%;top:50%;z-index:2;width:max-content;max-width:84%;margin:0;transform:translate(-50%,-50%);text-align:center;font:400 13px/1.5 var(--f);color:#9C9CA1;pointer-events:none}
.vid .ph{padding:6px 12px;border-radius:4px;background:rgba(0,0,0,.55);color:#fff}
.hud{position:absolute;left:12px;bottom:12px;z-index:3;display:flex;align-items:center;max-width:calc(100% - 68px);height:28px;padding:0 10px;border-radius:4px;background:rgba(0,0,0,.55);font:500 12px/1 var(--f);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}
.hud .lv{display:inline-flex;align-items:center;gap:6px}.hud .lv i{width:6px;height:6px;border-radius:50%;background:#E5484D}.hud .lv::after{content:"·";margin-right:6px}
#hudS{min-width:0;overflow:hidden;text-overflow:ellipsis}
.fs{position:absolute;right:12px;bottom:12px;z-index:3;display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:4px;background:rgba(0,0,0,.55);color:#fff;transition:background-color .15s}
.fs:hover{background:rgba(0,0,0,.75)}
.fs svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.fs .x2,.full .fs .x1{display:none}.full .fs .x2{display:block}
/* the full view: the whole picture, uncropped, edge to edge (the browser's full screen where it has one) */
.stage.full{position:fixed;inset:0;z-index:60;margin:0;border-radius:0;aspect-ratio:auto}
.full .hud,.full .fs{bottom:calc(12px + env(safe-area-inset-bottom))}
.bp{padding:16px 20px 0;border:1px solid var(--line);border-top:3px solid var(--teal);border-radius:6px;background:var(--panel)}
.bh{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.bs{font:500 13px/1.2 var(--f);color:var(--link);white-space:nowrap}.bs.on{color:var(--bronze)}
.bm{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:14px}
.nm{min-width:0;font:600 18px/1.3 var(--f);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sn{flex:none;font:600 36px/1 var(--f);font-variant-numeric:tabular-nums}
.bx{margin:10px 0 0;font-size:13px;line-height:1.5;color:var(--label);font-variant-numeric:tabular-nums}
.qr{display:flex;align-items:center;gap:14px;margin-top:16px;padding:16px 0;border-top:1px solid var(--hair)}
.qr img{flex:none;display:block;width:88px;height:88px;border-radius:2px;background:#fff}
.qr p{margin:0 0 2px;font-size:13px;line-height:1.5}
.acts{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}
/* changing seats: the seat map over the window */
.drawer{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;background:rgba(15,42,46,.45)}
.sheet{width:100%;max-width:600px;max-height:88vh;overflow:auto;padding:0 16px calc(16px + env(safe-area-inset-bottom));border:1px solid var(--line);border-bottom:0;border-radius:8px 8px 0 0;background:var(--panel)}
.sheet .hd{position:sticky;top:0;z-index:7;padding:16px 0 8px;background:var(--panel)}
.hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}.hdr h2{margin:0;font:500 17px/1.3 var(--f)}.hdr small{display:block;margin-top:2px;font-size:12.5px;color:var(--label)}
.hint{margin:0 0 8px;font-size:13px;color:var(--label)}.hint b{font-weight:600;color:var(--ink)}#mvGo{width:100%;margin-bottom:8px}
.foot{margin:32px 0 0;padding-top:16px;border-top:1px solid var(--line);text-align:center;font-size:12px;color:var(--label)}
/* a phone: seated, the window right under the header (the boarding pass names the flight) */
@media(max-width:859px){.fl.sm{display:none}}
@media(min-width:760px){.drawer{align-items:center}.sheet{max-height:90vh;border-bottom:1px solid var(--line);border-radius:8px}}
/* a computer: bigger seats, the wings beside rows 10-19, the selection beside the cabin, the window beside the pass */
@media(min-width:860px){:root{--st:34px;--md:34px;--ai:36px;--g:6px;--rp:40px;--fp:16px;--nose:56px}.fus.wb{--md:28px;--ai:30px;--g:4px;--fp:14px}
 main{padding-left:24px;padding-right:24px}.top .in{height:60px;padding:0 24px}.top .logo{height:24px}.fl{margin:20px 0}
 .row.wg::before,.row.wg::after{content:"";position:absolute;top:0;bottom:0;width:36px;background:var(--hair)}
 .row.wg::before{right:calc(100% + var(--fp) + 1px)}.row.wg::after{left:calc(100% + var(--fp) + 1px)}
 .row.w0::before{border-top-left-radius:6px}.row.w0::after{border-top-right-radius:6px}.row.w9::before{border-bottom-left-radius:6px}.row.w9::after{border-bottom-right-radius:6px}
 .mapc{padding:20px 24px 28px}
 .brd{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:24px;align-items:start}
 .pick{top:16px;bottom:auto;grid-template-columns:minmax(0,1fr);grid-template-areas:"sl" "nk" "go" "rd";gap:16px;margin:0;padding:20px;border:1px solid var(--line);border-radius:6px}
 .sl{display:block}.sl b{display:block;font-size:32px;line-height:1.1}.sl span{display:block;margin-top:4px}
 .nk label{position:static;display:block;width:auto;height:auto;margin:0 0 6px;overflow:visible;clip:auto;font-size:13px;color:var(--label)}
 #claim{width:100%}#rand{justify-self:center}
 .view{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:24px;align-items:start}.stage{margin:0;border-radius:6px}}
@media(min-width:1024px){.view{grid-template-columns:minmax(0,1fr) 320px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body>
<header class="top"><div class="in">${LOGO}<span class="pt">全民靠窗座</span><span class="air" id="air" hidden><i></i>LIVE</span></div></header>
<main>
<p class="fl" id="fl"><b id="fno"></b><span id="frt"></span><span id="fac"></span><span id="cnt"></span></p>
<div id="msg" role="status" aria-live="polite"></div>
<section id="closed" class="card closed" hidden><h2>目前沒有開放登機</h2><p>靠窗座只在直播期間開放，下次直播時再回到這個頁面即可。</p></section>
<section id="board" class="brd" hidden>
 <div class="card mapc"><div class="mh"><h2 class="eb">選擇靠窗座位</h2><div class="lg"><span><i class="sw"></i>可選</span><span><i class="sw tk"></i>有人</span><span><i class="sw sel"></i>已選</span><span><i class="sw sp"></i>上直播</span></div></div><div class="mapw" id="map"></div></div>
 <div class="pick"><div class="sl" id="selT"><b class="no">—</b><span>尚未選位</span></div>
  <div class="nk"><label for="nick">暱稱</label><input id="nick" maxlength="12" autocomplete="nickname" placeholder="選填，最多 12 字" enterkeyhint="done"></div>
  <button type="button" class="pri" id="claim" disabled>入座</button><button type="button" class="lnk" id="rand">幫我隨便選一個</button></div>
</section>
<section id="seated" hidden><div class="view">
 <div class="stage" id="cab"><canvas id="cv"></canvas><p class="ph" id="ph">連線中…</p><div class="hud"><span class="lv" id="live" hidden><i></i>直播</span><span id="hudS"></span></div><button type="button" class="fs" id="fsB" aria-pressed="false" aria-label="全螢幕" title="全螢幕"><svg class="x1" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg><svg class="x2" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg></button></div>
 <div class="side"><div class="bp" id="bp"></div><div class="acts"><button type="button" class="ol" id="mapB">換座位</button><button type="button" class="ol" id="leave">離座</button></div></div>
</div></section>
<footer class="foot">模擬飛行虛擬航空公司的直播活動</footer>
</main>
<div class="drawer" id="drawer" hidden><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="dwT"><div class="hd"><div class="hdr"><div><h2 id="dwT">換座位</h2><small id="dwN"></small></div><button type="button" class="ol" id="dwX">關閉</button></div><div id="dwMsg"></div></div><div class="mapw" id="map2"></div></div></div>
<script>
(function(){"use strict";
var CODE=location.pathname.split("/")[3]||"",KEY="pcab:"+CODE;
var $=function(s){return document.querySelector(s)};
var esc=function(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})};
var S=null,ME=null,PASS="",SEL="",MV="",BPH="",busy=false,pollT=0,lost=false,hidT=0,pkT=0,msgT=0,cpT=0,FULL=false;
try{PASS=sessionStorage.getItem(KEY)||""}catch(e){}
try{$("#nick").value=localStorage.getItem("pcab:nick")||""}catch(e){}
function keep(p){PASS=p||"";try{if(PASS)sessionStorage.setItem(KEY,PASS);else sessionStorage.removeItem(KEY)}catch(e){}}
/* the line at the top: a problem stays, good news goes after a few seconds */
function say(t,ok){var m=$("#msg");clearTimeout(msgT);msgT=0;m.textContent=t||"";m.className=ok?"ok":"";if(t&&ok)msgT=setTimeout(function(){msgT=0;m.textContent="";m.className=""},6000)}
var ZN={fwd:"前段",wing:"機翼上方",aft:"後段"},SD={L:"左側",R:"右側"};
/* the server's refusals (in English, for the API), said in the page's own words */
function why(e){var d=(e&&e.data)||{},s=e&&e.status,t=(e&&e.message)||"",n;
 if(d.taken)return "這個座位剛被選走，請換一個。";
 if(d.full)return d.count>=d.maxSeats?"目前客滿（"+d.count+"/"+d.maxSeats+"），有人離座後就會釋出座位。":"目前沒有空的靠窗座。";
 if(s===429){n=/([0-9]+) window seats/.exec(t);return n?"同一個網路最多只能坐 "+n[1]+" 個座位，請先離開其中一個。":"操作太頻繁，請稍候再試。"}
 if(s===403)return "目前沒有開放登機：靠窗座只在直播期間開放。";
 if(s===400)return "請選擇一個靠窗座位。";
 if(s===503)return "靠窗座暫時無法使用，請稍後再試。";
 return "連線發生問題，請稍後再試。"}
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
 if(m){ME=m;keep(m.pass);lost=false}else{if(ME&&!lost){lost=true;say("你的座位已釋出（離開超過 10 分鐘，或客艙已重設），請重新選位。")}ME=null;keep("");vClose()}
 render()}
function render(){if(!S)return;var on=!!S.on;
 $("#fl").className=on&&ME?"fl sm":"fl";$("#fno").textContent=S.flight||"POLARIS";
 $("#frt").textContent=S.from&&S.to?S.from+" → "+S.to:"";$("#fac").textContent=S.ac||"";
 $("#cnt").textContent=on?(S.active?S.count+"/"+S.maxSeats+" 人已入座":"客滿 "+S.count+"/"+S.maxSeats):"未開放登機";
 $("#air").hidden=!on;$("#closed").hidden=on;$("#board").hidden=!on||!!ME;$("#seated").hidden=!on||!ME;
 if(!on){vClose();dwClose();return}
 if(ME){seated();if(!V.retry)vOpen()}else{if(SEL&&S.seats[SEL])SEL="";$("#map").innerHTML=mapHtml(SEL,"");selUi()}
 if(!$("#drawer").hidden)dwUi()}
/* the seat map: the cabin nose up, the window seats are buttons, the seats between only drawn, the row numbers in the aisle */
function mapHtml(sel,mine){var L=S.letters.split(""),W=S.win,ai=S.layout==="wb"?[3,7]:[3],h='<div class="fus '+esc(S.layout)+'"><div class="row cols">',i,l,r;
 for(i=0;i<L.length;i++){if(ai.indexOf(i)>=0)h+='<span class="ai"></span>';h+='<span class="c'+(L[i]===W.L||L[i]===W.R?" cw":"")+'">'+esc(L[i])+"</span>"}
 h+="</div>";
 for(r=1;r<=S.rows;r++){if(r===1||r===10||r===20)h+=zone(r);
  h+='<div class="row'+(r>=10&&r<=19?" wg"+(r===10?" w0":r===19?" w9":""):"")+'">';
  for(i=0;i<L.length;i++){l=L[i];if(ai.indexOf(i)>=0)h+='<span class="ai">'+r+"</span>";if(l!==W.L&&l!==W.R){h+='<span class="mid"></span>';continue}
   var id=r+l,o=S.seats[id],on=!!(S.spotlight&&S.spotlight.seat===id),c="st "+(l===W.L?"wl":"wr"),lab="";
   if(o&&id!==mine)c+=" tk";if(id===mine){c+=" me";lab=id}if(id===sel){c+=" sel";lab=id}if(on)c+=" sp";
   h+='<button type="button" class="'+c+'" data-seat="'+esc(id)+'" title="'+esc(id+" · "+(id===mine?"你的座位":o?(o.name||"旅客")+" 已入座":"可選"))+'" aria-label="'+esc(id+(id===mine?"，你的座位":o?"，"+(o.name||"旅客")+" 已入座":"，可選")+(on?"，上直播中":""))+'"'+(o&&id!==mine?' aria-disabled="true"':"")+">"+(lab?esc(lab):o?"<i></i>":"")+"</button>"}
  h+="</div>"}
 return h+"</div>"}
/* each part of the cabin: its name on a hairline, an EXIT at each end where a door is */
function zone(r){var x=r===1?"":'<span class="ex">EXIT</span>';return '<div class="zl">'+x+"<i></i><b>"+ZN[r===1?"fwd":r===10?"wing":"aft"]+"</b><i></i>"+x+"</div>"}
function sideOf(id){return id.slice(-1)===S.win.L?"L":"R"}
function zoneOf(id){var r=parseInt(id,10);return r<=9?"fwd":r<=19?"wing":"aft"}
function selUi(){clearTimeout(pkT);pkT=0;var t=$("#selT"),c=$("#claim");
 t.innerHTML=SEL?"<b>"+esc(SEL)+"</b><span>"+esc(SD[sideOf(SEL)]+"・"+ZN[zoneOf(SEL)])+"</span>":'<b class="no">—</b><span>尚未選位</span>';
 c.textContent=S&&S.on&&!S.active?"客滿":"入座";c.disabled=busy||!S||!S.active||!SEL;$("#rand").disabled=busy||!S||!S.active}
/* a taken seat tapped: who sits there, for a moment (the selection stays) */
function peek(id,dw){var o=S&&S.seats[id];if(!o)return;var n=esc(o.name||"旅客");
 if(dw){$("#dwMsg").innerHTML='<p class="hint"><b>'+esc(id)+"</b> "+n+" 已入座</p>";return}
 clearTimeout(pkT);$("#selT").innerHTML='<b class="tk">'+esc(id)+"</b><span>"+n+" 已入座</span>";pkT=setTimeout(selUi,2600)}
/* the boarding pass (drawn again only when it changes, so its QR code is not fetched again with every state) */
function seated(){var m=ME,on=!!(S.spotlight&&S.spotlight.seat===m.seat),where=SD[m.side]+ZN[m.zone],
 meta=[S.flight||"POLARIS",S.from&&S.to?S.from+" → "+S.to:"",S.ac,where].filter(Boolean).join(" · "),
 h='<div class="bh"><h2 class="eb">登機證</h2>'+(on?'<span class="bs on">上直播中</span>':'<span class="bs">已入座</span>')+"</div>"+
  '<div class="bm"><b class="nm">'+esc(m.name||"旅客")+'</b><b class="sn">'+esc(m.seat)+"</b></div>"+
  '<p class="bx">'+esc(meta)+"</p>"+
  '<div class="qr"><img src="/live/cabin/'+esc(encodeURIComponent(CODE))+'/qr.svg" alt="分享靠窗座 QR Code" width="88" height="88"><div><p>掃描分享給朋友一起入座</p><button type="button" class="lnk" id="copy">複製連結</button></div></div>';
 if(h!==BPH){BPH=h;$("#bp").innerHTML=h}
 $("#hudS").textContent=where+" · "+m.seat}
/* the page's own link, for a friend */
function copy(b){var u=location.protocol+"//"+location.host+"/live/cabin/"+CODE,done=function(ok){b.textContent=ok?"已複製":"無法複製，請直接分享網址";clearTimeout(cpT);cpT=setTimeout(function(){b.textContent="複製連結"},2400)};
 try{navigator.clipboard.writeText(u).then(function(){done(true)},function(){done(false)})}catch(e){done(false)}}
/* ---- claiming, moving, leaving ---- */
function claim(seat){if(busy)return;busy=true;selUi();var name=$("#nick").value;try{localStorage.setItem("pcab:nick",name)}catch(e){}
 var was=ME&&ME.seat;vClose();
 return post("/claim",{seat:seat,name:name,pass:PASS}).then(function(j){SEL="";MV="";lost=false;apply(j);say(j.moved?"已換到 "+j.seat+"。":"已入座 "+j.seat+"，歡迎登機。",true);dwClose()},
  function(e){if(e.data&&e.data.seats){S.seats=e.data.seats;S.count=e.data.count;S.active=e.data.active}say(why(e));if(was)vOpen();render()}).then(function(){busy=false;selUi();poll()})}
function leave(){if(busy)return;busy=true;vClose();post("/leave",{pass:PASS}).catch(function(){}).then(function(){busy=false;ME=null;keep("");lost=false;say("你已離座。",true);poll()})}
document.addEventListener("click",function(e){var t=e.target.closest&&e.target.closest("button");if(!t||t.disabled)return;
 var id=t.getAttribute("data-seat");
 if(id){if(t.getAttribute("aria-disabled")==="true"){peek(id,!!t.closest("#map2"));return}if(t.closest("#map")){SEL=SEL===id?"":id;$("#map").innerHTML=mapHtml(SEL,"");selUi();return}
  if(t.closest("#map2")&&ME&&id!==ME.seat){MV=MV===id?"":id;dwUi()}return}
 if(t.id==="claim"){claim(SEL||"random");return}if(t.id==="rand"){claim("random");return}if(t.id==="fsB"){full(!FULL);return}if(t.id==="copy"){copy(t);return}
 if(t.id==="leave"){leave();return}if(t.id==="mapB"){$("#drawer").hidden=false;dwUi();var me=$("#map2 .me");if(me&&me.scrollIntoView)me.scrollIntoView({block:"center"});return}if(t.id==="dwX"){dwClose();return}if(t.id==="mvGo"){claim(MV);return}});
$("#drawer").addEventListener("click",function(e){if(e.target===$("#drawer"))dwClose()});
document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;if(FULL){full(false);return}if(!$("#drawer").hidden)dwClose()});
function dwClose(){$("#drawer").hidden=true;MV=""}
function dwUi(){if(!S)return;$("#dwN").textContent=S.count+"/"+S.maxSeats+" 人已入座";if(MV&&S.seats[MV])MV="";$("#map2").innerHTML=mapHtml(MV,ME?ME.seat:"");
 $("#dwMsg").innerHTML=MV?'<button type="button" class="pri" id="mvGo">換到 '+esc(MV)+"</button>":'<p class="hint">點選空的靠窗座位即可換座。</p>'}
/* the full view: the camera's whole picture (not the row's crop), edge to edge, in the browser's full screen where it has one */
function full(on){FULL=!!on;var c=$("#cab"),fe=document.fullscreenElement||document.webkitFullscreenElement||null,f;
 if(FULL)c.classList.add("full");else c.classList.remove("full");$("#fsB").setAttribute("aria-pressed",FULL?"true":"false");$("#fsB").setAttribute("aria-label",FULL?"離開全螢幕":"全螢幕");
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
 w.binaryType="arraybuffer";V.ws=w;if(!V.shown)ph("連線中…");
 w.onmessage=function(e){if(V.ws!==w)return;if(typeof e.data==="string"){var j;try{j=JSON.parse(e.data)}catch(x){return}vMsg(j)}else if(e.data instanceof ArrayBuffer)vFrame(e.data)};
 w.onclose=function(e){if(V.ws!==w)return;V.ws=null;vReset();
  if(e.code===4004){ph("這個座位已不屬於你。");poll();return}
  if(e.code===4001){poll().then(function(){vLater(400)});return}
  if(e.code===4029){ph("窗景連線已滿，稍後自動重試。");vLater(30000);return}
  if(e.code===4028){ph("連線太頻繁，稍後自動重試。");vLater(10000);return}
  if(e.code===4012||e.code===4002){vLater(300);return}
  ph("重新連線中…");vLater()};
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
 ph(V.shown?"":"目前等待窗景畫面連入…")}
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
function vH264(buf,key){if(typeof VideoDecoder!=="function"||typeof EncodedVideoChunk!=="function"){if(!V.nowc){V.nowc=true;ph("這個瀏覽器無法播放窗景畫面（H.264），請改用 Chrome、Edge 或 Safari 16.4 以上版本。")}return}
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
 if(V.shown&&Date.now()-V.lastAt>6000){ph("畫面暫停中…");$("#live").hidden=true}else if(V.shown&&$("#ph").textContent&&Date.now()-V.lastAt<2000){ph("");$("#live").hidden=false}},1000);
/* hidden for a minute: the window closes (Polaris Cam sends nothing for it) and the seat is no longer kept; back: at once */
document.addEventListener("visibilitychange",function(){clearTimeout(hidT);if(document.hidden){hidT=setTimeout(function(){if(document.hidden)vClose()},60000);clearTimeout(pollT);pollT=0}else{poll().then(function(){if(ME)vOpen()})}});
poll()})();
</script></body></html>`;

/* ---------- Cabin Window Seats 全民靠窗座 (Operations admin › Broadcast, Dec 2026) ----------
   The viewers of a Polaris live broadcast take a window seat on the flight, on their phone, with no sign-in, and look
   out of it: the left windows show one of Polaris Cam's cameras, the right windows another (the director picks which,
   so the pilot keeps Cam 1 and Cam 2 for the cockpit and the outside). Each row looks a little different (where the
   window is cropped and how far it is zoomed: forward, over the wing, aft). The director turns the cabin on, sees who
   sits where, and can put one seat on the overlay in OBS ("WINDOW VIEW · SEAT 23A · <nickname>").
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

/* ---- the page: the boarding pass and the window (mobile first, no frameworks), in the Polaris website's own design
   (tokens.css at night: teal #1A6772 and #7CC2C9, bronze #C3A487, mist; Marcellus, Jost and IBM Plex Mono). Its script
   has no backslash, no ` and no template strings: it is inside this one ---- */
const LOGO = ((ADMIN_HTML.match(/<svg class="logo"[\s\S]*?<\/svg>/) || [''])[0]).replace('class="logo"', 'class="logo" aria-label="Polaris Airways"');
/* the compass star of the Polaris emblem (four long points, four short), alone and in its ring; the route's aeroplane */
const STAR_D = 'M12 .5 13.25 10.1 16.6 7.4 13.9 10.75 21 12 13.9 13.25 16.6 16.6 13.25 13.9 12 23.5 10.75 13.9 7.4 16.6 10.1 13.25 3 12 10.1 10.75 7.4 7.4 10.75 10.1Z';
const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="' + STAR_D + '"/></svg>';
const EMBLEM = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" stroke-width=".4"/><path fill="currentColor" d="' + STAR_D + '"/></svg>';
const STAR_URL = (fill) => 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="' + fill + '" d="' + STAR_D + '"/></svg>') + '")';
/* a wing (left; the right one is its mirror), stretched to rows 10-19: its outline drawn, an engine under it */
const WING = (side) => '<svg class="wing ' + side + '" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="wf" d="M100 1 0 26 0 44 100 88"/><rect class="en" x="58" y="1" width="9" height="15" rx="4.5" ry="1.6"/></svg>';
const PLANE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z" transform="rotate(90 12 12)"/></svg>';
/* the website's typefaces (the page's CSP lets in these two hosts, and nothing else) */
const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=Jost:wght@400;500;600&family=Marcellus&display=swap">';
const GONE_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#061012"><title>Polaris Airways · Window Seats</title>${FONTS}
<style>html{background:#04090B}body{margin:0;min-height:100vh;color:#E8EDED;font:16px/1.6 Jost,"Avenir Next","Segoe UI",system-ui,sans-serif;background:radial-gradient(70% 22% at 50% 0,rgba(195,164,135,.13),transparent 75%),radial-gradient(130% 75% at 50% -10%,#11353B 0,#0A2226 30%,#061012 62%,#04090B 100%) fixed}
main{max-width:440px;margin:0 auto;padding:20vh 24px 40px;text-align:center}svg{width:42px;height:42px;color:#C3A487}small{display:block;margin:18px 0 12px;font:500 10.5px/1.2 Jost,system-ui,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#C3A487}
h1{font:400 28px/1.2 Marcellus,Georgia,serif;margin:0 0 14px}p{color:#93A9AB;margin:0;font-size:15px}</style></head>
<body><main>${EMBLEM}<small>Polaris Airways · Cabin Window</small><h1>This boarding link is not valid</h1><p>這個登機連結無效或已更新。請從直播畫面上的連結或 QR code 重新進入。</p><p style="margin-top:8px">Open the link shown on the live broadcast again.</p></main></body></html>`;
export const CABIN_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#061012">
<title>Polaris Airways · Window Seats 全民靠窗座</title>${FONTS}
<style>
:root{--ink:#E8EDED;--label:#93A9AB;--dim:#62787B;--teal:#1A6772;--teal2:#2E8B97;--accent:#7CC2C9;--bronze:#C3A487;--bronze-d:#A78970;--bronze-s:#C9B39F;--mist:#E3E9E9;--red:#F06A6A;--line:rgba(195,164,135,.2);
 --f-ui:Jost,"Avenir Next","Segoe UI",system-ui,-apple-system,sans-serif;--f-disp:Marcellus,Optima,"Palatino Linotype",Georgia,serif;--f-mono:"IBM Plex Mono",ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;
 --st:30px;--rp:36px;--md:15px;--ai:14px;--rn:20px;--g:3px;--np:84px;--zh:30px;color-scheme:dark}
*{box-sizing:border-box}[hidden]{display:none!important}
html{background:#04090B}
body{margin:0;min-height:100vh;color:var(--ink);font:400 15px/1.5 var(--f-ui);-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
/* the night cabin: a deep teal sky with a warm horizon at the top, and the website's hairline grid fading out below it */
body::before{content:"";position:fixed;inset:0;z-index:-2;background:radial-gradient(70% 22% at 50% 0,rgba(195,164,135,.14),transparent 75%),radial-gradient(130% 75% at 50% -10%,#11353B 0,#0A2226 30%,#061012 62%,#04090B 100%)}
body::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:linear-gradient(rgba(124,194,201,.05) 1px,transparent 1px) 0 0/72px 72px,linear-gradient(90deg,rgba(124,194,201,.05) 1px,transparent 1px) 0 0/72px 72px;-webkit-mask:radial-gradient(90% 55% at 50% 0,#000,transparent 80%);mask:radial-gradient(90% 55% at 50% 0,#000,transparent 80%)}
button,input{font:inherit;color:inherit}
button{cursor:pointer;min-height:48px;padding:8px 14px;border-radius:4px;border:1px solid rgba(195,164,135,.42);background:rgba(195,164,135,.04);color:var(--bronze-s);font:500 14.5px/1.2 var(--f-ui);letter-spacing:.04em;transition:background-color .2s,border-color .2s,color .2s,box-shadow .2s,transform .2s}
button:not(:disabled):not(.st):hover{background:rgba(195,164,135,.1);border-color:var(--bronze);color:#EEE2D5}
button small{display:block;margin-top:3px;font:500 9.5px/1.2 var(--f-ui);letter-spacing:.18em;text-transform:uppercase;opacity:.7}
button:disabled{opacity:.4;cursor:default}
button.pri{background:linear-gradient(180deg,#2E8B97,#1A6772);border-color:rgba(124,194,201,.55);color:#fff;box-shadow:0 10px 26px rgba(26,103,114,.36),inset 0 1px 0 rgba(255,255,255,.2)}
button.pri:not(:disabled):hover{background:linear-gradient(180deg,#38A3B0,#1E7783);border-color:var(--accent);color:#fff}
button:focus-visible,input:focus-visible,.shade:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.eb{margin:0;font:500 10.5px/1.2 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:var(--bronze)}
h2{margin:8px 0 0;font:400 27px/1.15 var(--f-disp);letter-spacing:.01em}h2 small{display:block;margin-top:6px;font:400 13px/1.4 var(--f-ui);letter-spacing:.08em;color:var(--label)}
/* the masthead: the Polaris logo, a bronze hairline, the product */
.top{display:flex;align-items:center;gap:14px;max-width:1080px;margin:0 auto;padding:calc(16px + env(safe-area-inset-top)) 16px 15px;background:linear-gradient(90deg,transparent,rgba(195,164,135,.42),transparent) 0 100%/100% 1px no-repeat}
.top .logo{height:24px;width:auto;aspect-ratio:15092/3905;display:block;flex:none}.lg1{fill:#E3E9E9}.lg2{fill:#C3A487}
.top .sep{flex:none;width:1px;height:30px;background:linear-gradient(transparent,rgba(195,164,135,.7),transparent)}
.tt{min-width:0}.tt small{display:block;font:500 9.5px/1 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:var(--bronze);white-space:nowrap}
.tt b{display:block;margin-top:6px;font:400 16px/1 var(--f-disp);color:var(--ink);white-space:nowrap}
.air{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:7px;padding:6px 11px;border-radius:999px;border:1px solid rgba(240,106,106,.32);background:rgba(240,106,106,.07);font:500 10px/1 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:#F6DCDC;white-space:nowrap}
.air i,.hud .lv i{width:6px;height:6px;border-radius:50%;background:var(--red);animation:lp 2s infinite}
@keyframes lp{0%{box-shadow:0 0 0 0 rgba(240,106,106,.6)}70%,100%{box-shadow:0 0 0 6px rgba(240,106,106,0)}}
main{max-width:1080px;margin:0 auto;padding:0 16px calc(28px + env(safe-area-inset-bottom));overflow-x:clip}
/* the flight: number and aircraft, the route, how full the cabin is */
.fl{display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"fi rt oc";align-items:center;gap:10px 36px;margin:22px 0 18px;padding:18px 26px;border:1px solid var(--line);border-radius:8px;background:linear-gradient(180deg,rgba(14,40,44,.78),rgba(8,24,27,.62));box-shadow:inset 0 1px 0 rgba(255,255,255,.04),0 18px 44px rgba(0,0,0,.32)}
.fl small,.bp small,.strip small,.sl small{display:block;font:500 9.5px/1.2 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:var(--bronze);white-space:nowrap}
.fi{grid-area:fi;min-width:0}.fi b{display:block;margin-top:5px;font:500 19px/1.15 var(--f-mono);letter-spacing:.05em;color:var(--accent)}.fi span{display:block;margin-top:4px;font:400 12.5px/1.3 var(--f-ui);color:var(--label);white-space:nowrap}
.rt{display:flex;align-items:center;gap:16px;min-width:0}.rt b{display:block;font:400 34px/1 var(--f-disp);letter-spacing:.05em}.rt small{margin-top:7px;color:var(--label)}.rt .to{text-align:right}
.fl .rt{grid-area:rt}.fl.sm{padding-top:14px;padding-bottom:14px}.fl.sm .rt{display:none}
.path{position:relative;flex:1;min-width:44px;height:20px}
.path::before{content:"";position:absolute;left:0;right:0;top:50%;height:1px;background:linear-gradient(90deg,rgba(195,164,135,.08),rgba(195,164,135,.66) 50%,rgba(195,164,135,.08));-webkit-mask:linear-gradient(90deg,#000 calc(50% - 17px),transparent 0 calc(50% + 17px),#000 0);mask:linear-gradient(90deg,#000 calc(50% - 17px),transparent 0 calc(50% + 17px),#000 0)}
.path svg{position:absolute;left:50%;top:50%;width:20px;height:20px;margin:-10px 0 0 -10px;fill:var(--bronze)}
.oc{grid-area:oc;min-width:0;text-align:right}.oc b{display:block;margin-top:5px;font:500 19px/1.15 var(--f-mono);font-variant-numeric:tabular-nums;white-space:nowrap}
.oc .bar{display:block;width:132px;max-width:100%;height:2px;margin:9px 0 0 auto;border-radius:2px;background:rgba(227,233,233,.1);overflow:hidden}.oc .bar i{display:block;width:0;height:100%;background:linear-gradient(90deg,#A78970,#E0C9AF);transition:width .6s}
.oc span:last-child{display:block;margin-top:7px;font:400 12px/1.2 var(--f-ui);color:var(--label);white-space:nowrap}
#msg:empty{display:none}#msg{margin:0 0 18px;padding:12px 16px;border-radius:4px;border:1px solid rgba(240,106,106,.32);border-left:2px solid var(--red);background:rgba(240,106,106,.08);font-size:14px}
#msg.ok{border-color:rgba(124,194,201,.3);border-left-color:var(--accent);background:rgba(124,194,201,.08)}
.card{border:1px solid var(--line);border-radius:8px;background:linear-gradient(180deg,rgba(14,40,44,.72),rgba(8,24,27,.6));padding:22px}
.cl{padding:44px 24px;text-align:center}.cl .em{display:block;width:44px;height:44px;margin:0 auto 18px;color:var(--bronze)}.cl .em svg{display:block;width:100%;height:100%}.cl .tx{max-width:520px;margin:14px auto 0;color:var(--label)}
/* choosing a window: the cabin, and beside it (below, on a phone) the selection */
.bh{margin:8px 0 18px}
.lg{display:flex;flex-wrap:wrap;gap:8px 18px;margin-top:16px;font:400 12.5px/1.2 var(--f-ui);color:var(--label)}.lg span{display:inline-flex;align-items:center;gap:8px;white-space:nowrap}
.sw{display:inline-block;width:14px;height:16px;border-radius:5px 5px 3px 3px;border:1px solid rgba(124,194,201,.55);background:rgba(124,194,201,.08);box-shadow:inset 0 -2px 0 rgba(124,194,201,.25)}
.sw.tk{border-color:rgba(195,164,135,.42);background:rgba(195,164,135,.18);box-shadow:inset 0 -2px 0 rgba(195,164,135,.25)}.sw.sel{border-color:var(--mist);background:linear-gradient(160deg,#38A3B0,#1A6772)}.sw.sp{border-color:var(--bronze);box-shadow:0 0 0 2px rgba(195,164,135,.28),0 0 10px rgba(195,164,135,.55)}
.mapw{padding:4px 0 26px}
/* the fuselage, nose up: the Polaris star on the nose, the flight deck's windows, the wings at rows 10-19, the aisles */
.fus{position:relative;margin:0 auto;width:max-content;max-width:100%;padding:var(--np) 12px 84px;border-radius:50%/150px 150px 120px 120px;border:1px solid rgba(124,194,201,.22);
 background:linear-gradient(90deg,rgba(124,194,201,.09),rgba(124,194,201,.015) 16%,transparent 50%,rgba(124,194,201,.015) 84%,rgba(124,194,201,.09)),linear-gradient(180deg,#0F2C31,#0A2024 38%,#081A1D);
 box-shadow:inset 0 1px 0 rgba(255,255,255,.06),inset 0 0 36px rgba(0,0,0,.4),0 34px 70px rgba(0,0,0,.5)}
.fus::before{content:"";position:absolute;left:50%;top:50px;width:54px;height:12px;margin-left:-27px;border-radius:50% 50% 4px 4px/100% 100% 4px 4px;background:linear-gradient(90deg,rgba(124,194,201,.36) 0 46%,transparent 46% 54%,rgba(124,194,201,.36) 54%)}
.fus .nz{position:absolute;left:50%;top:20px;width:20px;height:20px;margin-left:-10px;color:var(--bronze)}.fus .nz svg{display:block;width:100%;height:100%}
.fus .tl{position:absolute;left:50%;bottom:16px;width:1px;height:26px;margin-left:-.5px;background:linear-gradient(rgba(195,164,135,0),rgba(195,164,135,.55))}
.fus.wb{--md:11px;--ai:10px;--g:2px}
.wing{position:absolute;top:calc(var(--np) + 2 * var(--zh) + 9 * var(--rp));height:calc(10 * var(--rp));width:46px;overflow:visible;pointer-events:none}
.wing.l{left:-47px}.wing.r{right:-47px;transform:scaleX(-1)}
.wing .wf{fill:rgba(124,194,201,.1);stroke:rgba(195,164,135,.62);stroke-width:1;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.wing .en{display:none;fill:rgba(124,194,201,.14);stroke:rgba(124,194,201,.42);stroke-width:1;vector-effect:non-scaling-stroke}
.row{display:flex;align-items:center;gap:var(--g);height:var(--rp)}
.row .rn{flex:none;width:var(--rn);text-align:center;font:500 10px/1 var(--f-mono);color:var(--dim);font-variant-numeric:tabular-nums}
.row .ai{flex:none;width:var(--ai);align-self:stretch;background:linear-gradient(rgba(195,164,135,.16),rgba(195,164,135,.16)) 50% 0/1px 100% no-repeat}
.row .mid{flex:none;width:var(--md);height:calc(var(--st) - 9px);border-radius:4px 4px 3px 3px;background:rgba(227,233,233,.045);box-shadow:inset 0 -2px 0 rgba(227,233,233,.06)}
.zl{display:flex;align-items:center;gap:10px;width:0;min-width:100%;height:var(--zh);font:500 9px/1 var(--f-ui);letter-spacing:.2em;text-transform:uppercase;color:var(--bronze);white-space:nowrap}
.zl::before,.zl::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,transparent,rgba(195,164,135,.4))}.zl::after{background:linear-gradient(90deg,rgba(195,164,135,.4),transparent)}
/* a window seat: free (dark glass), taken (bronze glass, someone in it), chosen, yours (Polaris teal in a bronze ring), on air (a star) */
.st{position:relative;flex:none;width:var(--st);height:var(--st);min-height:0;padding:0;border-radius:9px 9px 6px 6px;border:1px solid rgba(124,194,201,.5);color:var(--accent);background:linear-gradient(180deg,rgba(124,194,201,.13),rgba(124,194,201,.04));box-shadow:inset 0 -3px 0 rgba(124,194,201,.2),inset 0 1px 0 rgba(255,255,255,.06);transition:transform .18s,box-shadow .18s,background-color .18s,border-color .18s}
.st::after{content:"";position:absolute;top:28%;bottom:28%;width:2px;border-radius:2px;background:currentColor;opacity:.5}.st.wl::after{left:3px}.st.wr::after{right:3px}
.st:not(.tk):not(.me):not(.sel):hover{transform:translateY(-1px);border-color:var(--accent);background:linear-gradient(180deg,rgba(124,194,201,.3),rgba(124,194,201,.1));box-shadow:inset 0 -3px 0 rgba(124,194,201,.3),0 0 0 3px rgba(124,194,201,.12),0 0 18px rgba(124,194,201,.42)}
.st.tk{cursor:default;color:var(--bronze);border-color:rgba(195,164,135,.36);background:linear-gradient(180deg,rgba(195,164,135,.22),rgba(195,164,135,.08));box-shadow:inset 0 -3px 0 rgba(195,164,135,.18)}
.st i{position:absolute;left:50%;top:20%;width:28%;height:28%;transform:translateX(-50%);border-radius:50%;background:currentColor;opacity:.8}
.st i::after{content:"";position:absolute;left:50%;top:125%;width:210%;height:90%;transform:translateX(-50%);border-radius:999px 999px 2px 2px;background:inherit}
.st.sel{color:#fff;border-color:var(--mist);background:linear-gradient(160deg,#38A3B0,#1A6772);box-shadow:0 0 0 2px #071417,0 0 0 3.5px rgba(227,233,233,.9),0 0 22px rgba(124,194,201,.55)}
.st.me{color:#fff;border-color:var(--bronze);background:linear-gradient(160deg,#2E8B97,#1A6772);box-shadow:0 0 0 2px #071417,0 0 0 4px var(--bronze),0 0 18px rgba(195,164,135,.4);animation:mp 2.6s ease-in-out infinite}
@keyframes mp{50%{box-shadow:0 0 0 2px #071417,0 0 0 4px var(--bronze),0 0 30px 5px rgba(195,164,135,.6)}}
.st.sp{background:linear-gradient(180deg,rgba(214,186,156,.34),rgba(195,164,135,.12));box-shadow:0 0 0 2px #071417,0 0 0 3.5px var(--bronze),0 0 18px 3px rgba(195,164,135,.55)}
.st.sp::before{content:"";position:absolute;top:-8px;right:-8px;z-index:2;width:16px;height:16px;border-radius:50%;background:${STAR_URL('#1B1510')} 50% 50%/10px 10px no-repeat,linear-gradient(180deg,#E6D0B9,#B08F72);box-shadow:0 2px 6px rgba(0,0,0,.55)}
/* the selection: in the side panel (a computer) or held at the bottom of the screen (a phone) */
.pick{display:grid;gap:12px}
.sl{display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-areas:"b s" "b t";align-items:center;gap:3px 14px}
.sl b{grid-area:b;min-width:64px;height:52px;padding:0 10px;display:grid;place-items:center;border-radius:4px;border:1px solid rgba(195,164,135,.36);background:rgba(195,164,135,.06);font:400 26px/1 var(--f-disp);color:#F2E6D9}
.sl b.no{color:var(--dim)}.sl b.tk{color:var(--bronze);border-style:dashed}
.sl small{grid-area:s;align-self:end}.sl span{grid-area:t;align-self:start;min-width:0;font:400 13px/1.35 var(--f-ui);color:var(--label)}
.nk label{display:block;margin:0 0 7px;font:500 9.5px/1.2 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:var(--label)}
.nk input{width:100%;height:48px;padding:0 14px;border-radius:4px;border:1px solid rgba(195,164,135,.3);background:rgba(3,10,12,.55);font:400 16px var(--f-ui);transition:border-color .2s,box-shadow .2s}
.nk input::placeholder{color:var(--dim)}.nk input:focus{outline:0;border-color:var(--accent);box-shadow:0 0 0 3px rgba(124,194,201,.16)}
.pick .bt{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.sticky{position:sticky;bottom:0;z-index:6;margin:0 -16px;padding:14px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid var(--line);background:linear-gradient(180deg,rgba(6,18,20,.84),rgba(4,12,14,.95));-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}
.mini{display:flex;align-items:center;gap:16px;padding-bottom:18px;border-bottom:1px solid rgba(195,164,135,.14)}
.mini .mb{flex:none;width:60px;height:82px;padding:7px;border-radius:50%/40%;background:radial-gradient(ellipse at 50% 28%,#2E4549,#13262A);box-shadow:0 0 0 1px rgba(195,164,135,.32),inset 0 -6px 12px rgba(0,0,0,.5)}
.mini .mw{display:grid;place-items:center;width:100%;height:100%;border-radius:47%/38%;background:repeating-linear-gradient(180deg,rgba(255,255,255,.02) 0 1px,transparent 1px 5px),linear-gradient(180deg,#1D3539,#11252A);color:rgba(195,164,135,.6)}.mini .mw svg{width:20px;height:20px}
.mini p{margin:0;font-size:12.5px;line-height:1.5;color:var(--label)}
/* seated: the boarding pass, and the window */
.view{display:grid;gap:18px}.cabin{order:-1}
#bp{filter:drop-shadow(0 22px 34px rgba(0,0,0,.5))}
.bpT,.bpB{position:relative;border:1px solid rgba(195,164,135,.26)}
.bpT{border-bottom:0;border-radius:12px 12px 0 0;background:linear-gradient(180deg,#10292D,#0C2124);-webkit-mask:radial-gradient(circle 11px at 0 100%,transparent 10.5px,#000 11px) 0 0/51% 100% no-repeat,radial-gradient(circle 11px at 100% 100%,transparent 10.5px,#000 11px) 100% 0/51% 100% no-repeat;mask:radial-gradient(circle 11px at 0 100%,transparent 10.5px,#000 11px) 0 0/51% 100% no-repeat,radial-gradient(circle 11px at 100% 100%,transparent 10.5px,#000 11px) 100% 0/51% 100% no-repeat}
.bpB{border-top:0;border-radius:0 0 12px 12px;background:linear-gradient(180deg,#0C2124,#091B1E);-webkit-mask:radial-gradient(circle 11px at 0 0,transparent 10.5px,#000 11px) 0 0/51% 100% no-repeat,radial-gradient(circle 11px at 100% 0,transparent 10.5px,#000 11px) 100% 0/51% 100% no-repeat;mask:radial-gradient(circle 11px at 0 0,transparent 10.5px,#000 11px) 0 0/51% 100% no-repeat,radial-gradient(circle 11px at 100% 0,transparent 10.5px,#000 11px) 100% 0/51% 100% no-repeat}
.bpB::before{content:"";position:absolute;left:18px;right:18px;top:0;border-top:1.5px dashed rgba(195,164,135,.42)}
.bnd{position:relative;overflow:hidden;margin:-1px -1px 0;padding:16px 20px 18px;border-radius:12px 12px 0 0;background:linear-gradient(135deg,#1A6772,#0D3B42);color:#fff}
.bnd .wm{position:absolute;right:-30px;top:-34px;width:156px;height:156px;color:rgba(227,233,233,.13);pointer-events:none}.bnd .wm svg{display:block;width:100%;height:100%}
.bnd .hd2{position:relative;display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.bnd .br{font:400 12.5px/1 var(--f-disp);letter-spacing:.2em;text-transform:uppercase;color:var(--mist);white-space:nowrap}.bnd .eb{color:#DCC2A6;white-space:nowrap}
.who{position:relative;display:flex;align-items:flex-end;justify-content:space-between;gap:14px;margin-top:22px}
.bnd small{color:rgba(227,233,233,.68)}
.who .px{min-width:0}.who .px b{display:block;margin-top:6px;font:500 20px/1.2 var(--f-ui);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.who .sn{flex:none;text-align:right}.who .sn b{display:block;margin-top:4px;font:400 50px/.92 var(--f-disp);letter-spacing:.02em;color:#F4E8DB;text-shadow:0 2px 16px rgba(0,0,0,.25)}
.bp .rt{padding:18px 20px 22px}.bp .rt b{font-size:28px}
.bpB .g{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 14px;padding:22px 20px 16px}
.g b{display:block;margin-top:6px;font:500 13.5px/1.2 var(--f-mono);letter-spacing:.05em;text-transform:uppercase;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.g b.ok{color:var(--accent)}.g b.on{color:#E6D0B9}.g b svg{width:11px;height:11px;margin-right:6px;vertical-align:-1px;color:var(--bronze)}
.bpB .f{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 20px;padding:12px 0 16px;border-top:1px solid rgba(195,164,135,.12)}
.bpB .f span{min-width:0;font:500 11px/1.2 var(--f-mono);letter-spacing:.1em;color:var(--label);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bpB .f svg{flex:none;width:120px;height:30px;color:rgba(227,233,233,.8)}
.acts{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px}
/* the window: a cabin sidewall, its bezel, the picture behind the pane, the shade, and over it all the recessed rim */
.cabin{position:relative;padding:16px 18px 18px;border:1px solid var(--line);border-radius:10px;background:radial-gradient(120% 55% at 50% 0,rgba(124,194,201,.1),transparent 65%),linear-gradient(180deg,#112A2E,#0C1F22 55%,#091719);box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 26px 60px rgba(0,0,0,.45)}
.cabin::before{content:"";position:absolute;left:12%;right:12%;top:-1px;height:1px;background:linear-gradient(90deg,transparent,rgba(195,164,135,.75),transparent)}
.hud{display:flex;align-items:center;gap:10px;width:max-content;max-width:100%;margin:0 auto 18px;padding:5px 5px 5px 14px;border-radius:999px;border:1px solid rgba(124,194,201,.2);background:rgba(4,16,18,.62);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);font:500 10px/1 var(--f-ui);letter-spacing:.16em;text-transform:uppercase;color:var(--label);white-space:nowrap}
.hud .lv,.hud .sb{flex:none;display:inline-flex;align-items:center;gap:7px;color:var(--ink)}.hud .sb{color:var(--label)}.hud .sb i{width:7px;height:7px;border-radius:50%;border:1px solid var(--label)}
.hud .lv:not([hidden])+.sb{display:none}
.hud .hs{min-width:0;padding-left:10px;border-left:1px solid rgba(124,194,201,.22);color:var(--ink);overflow:hidden;text-overflow:ellipsis}
.hud .hc{flex:none;padding:4px 7px;border-radius:999px;border:1px solid rgba(124,194,201,.3);font:500 9.5px/1 var(--f-mono);letter-spacing:.06em;color:var(--accent)}.hud .hc:empty{display:none}
.hud .fs{flex:none;display:grid;place-items:center;width:30px;height:30px;min-height:0;padding:0;border-radius:50%;border:1px solid rgba(195,164,135,.42);background:rgba(195,164,135,.06);color:var(--bronze-s)}
.hud .fs svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.hud .fs .x2,.full .hud .fs .x1{display:none}.full .hud .fs .x2{display:block}
.bez{position:relative;width:min(74vw,300px);aspect-ratio:5/7;margin:0 auto;padding:18px;border-radius:50%/40%;background:radial-gradient(ellipse at 50% 26%,#2E4549 0,#1B2F33 46%,#0F1F22 100%);box-shadow:0 0 0 1px rgba(195,164,135,.3),inset 0 2px 1px rgba(255,255,255,.1),inset 0 -14px 26px rgba(0,0,0,.5),0 24px 46px rgba(0,0,0,.55),0 0 90px rgba(124,194,201,.07)}
.bez::before{content:"";position:absolute;inset:7px;border-radius:50%/40%;border:1px solid rgba(255,255,255,.05);pointer-events:none}
.win{position:relative;width:100%;height:100%;border-radius:47%/38%;overflow:hidden;isolation:isolate;background:linear-gradient(180deg,#0B252A,#123B42 55%,#1F5560)}
.win canvas{position:absolute;inset:0;width:100%;height:100%;display:block;opacity:0;transition:opacity .8s}.win canvas.on{opacity:1}
.win .vig{position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at 50% 50%,transparent 50%,rgba(0,0,0,var(--vig,.42)) 100%)}
.win .gl{position:absolute;inset:0;pointer-events:none;background:linear-gradient(125deg,rgba(255,255,255,.16) 0,rgba(255,255,255,.04) 22%,transparent 42%)}
.shade{position:absolute;left:0;right:0;top:0;z-index:2;height:100%;overflow:hidden;cursor:ns-resize;touch-action:none;transition:height 1.1s cubic-bezier(.2,.8,.2,1);background:repeating-linear-gradient(180deg,rgba(255,255,255,.022) 0 1px,transparent 1px 6px),linear-gradient(180deg,#1D3539,#142A2E 60%,#11252A);box-shadow:0 6px 16px rgba(0,0,0,.55)}
.shade::after{content:"";position:absolute;left:50%;bottom:10px;width:46px;height:6px;margin-left:-23px;border-radius:3px;background:linear-gradient(180deg,#DCC4AA,#A78970);box-shadow:0 1px 2px rgba(0,0,0,.55)}
.shade.drag{transition:none}
.shade .sm{position:absolute;left:50%;top:22%;width:46px;height:46px;margin-left:-23px;color:rgba(195,164,135,.55);transition:opacity .6s}.shade .sm svg{display:block;width:100%;height:100%}
.shade .sm+b{position:absolute;left:0;right:0;top:calc(22% + 60px);text-align:center;font:500 9px/1 var(--f-ui);letter-spacing:.26em;text-transform:uppercase;color:rgba(195,164,135,.66);transition:opacity .6s}
.win.vid .shade .sm,.win.vid .shade .sm+b{opacity:0}
.rim{position:absolute;inset:0;z-index:3;border-radius:inherit;pointer-events:none;box-shadow:inset 0 0 0 1.5px rgba(195,164,135,.5),inset 0 0 0 6px rgba(6,14,16,.7),inset 0 12px 26px rgba(0,0,0,.55)}
.ph{position:absolute;left:50%;top:54%;z-index:4;width:max-content;max-width:78%;transform:translateX(-50%);text-align:center;font:400 13px/1.5 var(--f-ui);color:var(--mist);text-shadow:0 1px 3px rgba(0,0,0,.7);pointer-events:none}
.win.vid .ph{top:auto;bottom:14%;padding:7px 14px;border-radius:16px;border:1px solid rgba(124,194,201,.22);background:rgba(4,14,16,.76);font-size:12px}
.strip{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);margin-top:20px;padding-top:14px;border-top:1px solid rgba(195,164,135,.16)}
.strip div{min-width:0;padding:0 6px;text-align:center;border-left:1px solid rgba(124,194,201,.12)}.strip div:first-child{border-left:0}.strip small{overflow:hidden;text-overflow:ellipsis}
.strip b{display:block;margin-top:6px;font:500 15px/1.2 var(--f-mono);font-variant-numeric:tabular-nums;white-space:nowrap}
/* the full view: the whole picture, uncropped, edge to edge (the browser's full screen where it has one) */
.cabin.full{position:fixed;inset:0;z-index:60;margin:0;padding:0;border:0;border-radius:0;background:#000}
.cabin.full::before,.full .vig,.full .gl,.full .rim,.full .shade,.full .strip{display:none}
.full .bez{position:absolute;inset:0;width:auto;height:auto;aspect-ratio:auto;padding:0;border-radius:0;background:#000;box-shadow:none}.full .bez::before{display:none}
.full .win{border-radius:0;background:#000}.full .win.vid .ph{bottom:84px}
.full .hud{position:absolute;left:50%;bottom:calc(18px + env(safe-area-inset-bottom));z-index:6;margin:0;transform:translateX(-50%);background:rgba(2,8,10,.66)}
/* the seat map over the window seat (moving seats) */
.drawer{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;background:rgba(2,8,10,.66);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}
.sheet{width:100%;max-width:600px;max-height:88vh;overflow:auto;padding:0 16px calc(18px + env(safe-area-inset-bottom));border:1px solid var(--line);border-bottom:0;border-radius:14px 14px 0 0;background:linear-gradient(180deg,#0E2428,#091A1D);box-shadow:0 -20px 60px rgba(0,0,0,.5)}
.sheet .hd{position:sticky;top:0;z-index:7;padding:18px 0 6px;background:linear-gradient(#0E2428 86%,rgba(14,36,40,0))}.sheet .hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}
.sheet .hd h2{font-size:23px;margin:0}.sheet .hd button{min-height:40px;padding:6px 14px;font-size:13px}
.hint{margin:0 0 12px;font-size:13px;color:var(--label)}.hint b{font:400 15px var(--f-disp);color:var(--bronze-s)}
.foot{margin:40px 0 0;padding-top:20px;border-top:1px solid rgba(195,164,135,.14);text-align:center;font:400 12px/1.6 var(--f-ui);color:var(--dim)}.foot b{display:block;margin-bottom:4px;font:400 11px/1.4 var(--f-disp);letter-spacing:.32em;text-transform:uppercase;color:var(--bronze)}
@media(max-width:859px){.nk label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.mini{display:none}}
@media(max-width:719px){.fl{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"fi oc" "rt rt";gap:14px 16px;margin-top:16px;padding:16px 18px}.fl .rt{padding-top:14px;border-top:1px solid rgba(195,164,135,.14)}.fl.sm{grid-template-areas:"fi oc"}.rt b{font-size:28px}.top .ttx{display:none}}
@media(max-width:420px){.air .x{display:none}.bnd{padding-left:16px;padding-right:16px}.bp .rt{padding-left:16px;padding-right:16px}.bpB .g{padding-left:16px;padding-right:16px}.bpB .f{margin:0 16px}.who .sn b{font-size:44px}.cabin{padding-left:12px;padding-right:12px}}
/* small phones: a widebody's wings narrower below 400px, and below 350px the seats a little smaller, so the cabin fits the screen */
@media(max-width:400px){.wb .wing{width:26px}.wb .wing.l{left:-27px}.wb .wing.r{right:-27px}}
@media(max-width:400px){.nb .wing{width:40px}.nb .wing.l{left:-41px}.nb .wing.r{right:-41px}}
@media(max-width:350px){.row{gap:2px}:root{--st:26px;--rp:32px;--md:12px;--ai:12px;--rn:16px}.fus{padding-left:8px;padding-right:8px}.fus.wb{--md:9px;--ai:8px}.top{gap:10px}.top .logo{height:20px}.tt b{font-size:14px}.sl b{min-width:56px;font-size:23px}.hud{gap:8px;padding-left:11px}}
@media(min-width:760px){.drawer{align-items:center}.sheet{max-height:90vh;border-bottom:1px solid var(--line);border-radius:12px}}
@media(min-width:860px){main{padding-left:24px;padding-right:24px}.top{padding-left:24px;padding-right:24px}.top .logo{height:26px}.tt b{font-size:17px}
 :root{--st:34px;--rp:42px;--md:18px;--ai:22px;--rn:24px;--g:4px;--np:92px}.fus.wb{--md:16px;--ai:18px;--g:3px}.fus::before{top:56px}.fus .nz{top:24px}
 .wing{width:44px}.wing.l{left:-45px}.wing.r{right:-45px}
 .brd{display:grid;grid-template-columns:minmax(0,1fr) 340px;grid-template-areas:"bh pk" "mp pk";gap:0 32px;align-items:start}.bh{grid-area:bh}.mapw{grid-area:mp}
 .sticky{grid-area:pk;position:sticky;top:20px;bottom:auto;margin:8px 0 0;padding:22px;border:1px solid var(--line);border-radius:8px;background:linear-gradient(180deg,rgba(14,40,44,.84),rgba(8,24,27,.74));box-shadow:0 24px 60px rgba(0,0,0,.4)}.pick{gap:16px}
 .view{grid-template-columns:minmax(0,420px) minmax(0,1fr);gap:28px;align-items:start}.cabin{order:0;padding:18px 28px 20px}.hud{margin-bottom:16px}.bez{width:316px}
 .fl.sm{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"fi oc";padding:12px 24px}.fl.sm .fi,.fl.sm .oc{display:flex;align-items:center;gap:16px}.fl.sm .fi>*,.fl.sm .oc>*{margin:0}.fl.sm .oc .bar{width:96px}}
/* a computer's own seat map (not the one over the window): long swept wings, engines under them */
@media(min-width:1100px){.mapw .wing{width:132px}.mapw .wing.l{left:-133px}.mapw .wing.r{right:-133px}.mapw .wing .en{display:inline}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body>
<header class="top">${LOGO}<span class="sep"></span><div class="tt"><small>Cabin Window</small><b>全民靠窗座<span class="ttx"> · Window Seats</span></b></div><span class="air" id="air" hidden><i></i>Live<span class="x"> broadcast</span></span></header>
<main>
<section class="fl" id="fl"><div class="fi"><small>Flight 航班</small><b id="fno">POLARIS</b><span id="fac"></span></div>
 <div class="rt"><div><b id="from">———</b><small>Depart 出發</small></div><span class="path">${PLANE}</span><div class="to"><b id="to">———</b><small>Arrive 抵達</small></div></div>
 <div class="oc"><small>Seated 已登機</small><b id="cnt">—</b><span class="bar"><i id="cntB"></i></span><span id="fmt">Polaris live broadcast</span></div></section>
<div id="msg" role="status" aria-live="polite"></div>
<section id="closed" class="card cl" hidden><span class="em">${EMBLEM}</span><p class="eb">Cabin closed · 艙門已關閉</p><h2>Boarding has closed<small>登機已結束</small></h2><p class="tx">The window seats open during Polaris live broadcasts. Keep this page: it opens again with the next one.<br>靠窗座只在 Polaris 直播期間開放，下次直播時再回來這個頁面。</p></section>
<section id="board" class="brd" hidden><div class="bh"><p class="eb">Seat selection · 選位</p><h2>Choose your window<small>選擇你的靠窗座位</small></h2>
 <div class="lg"><span><i class="sw"></i>Free 空位</span><span><i class="sw tk"></i>Taken 已有人</span><span><i class="sw sel"></i>Your pick 你的選擇</span><span><i class="sw sp"></i>On air 直播中</span></div></div>
 <div class="mapw"><div id="map"></div></div>
 <div class="pick sticky"><div class="mini" aria-hidden="true"><div class="mb"><div class="mw">${STAR}</div></div><p>Your window opens here once you have a seat: the flight's live camera, framed as your row sees it.<br>選好座位後，專屬你的窗景就在這裡。</p></div>
  <div class="sl" id="selT"><b class="no">—</b><small>Your window 你的座位</small><span>Tap a window seat, or let us pick one. 點選一個靠窗座位，或隨機分配。</span></div>
  <div class="nk"><label for="nick">Nickname 暱稱 · optional, 12 characters</label><input id="nick" maxlength="12" autocomplete="nickname" placeholder="Nickname 暱稱 (optional)" enterkeyhint="go"></div>
  <div class="bt"><button type="button" class="pri" id="claim">領取登機證<small>Claim seat</small></button><button type="button" id="rand">隨機靠窗<small>Random window</small></button></div></div></section>
<section id="seated" hidden><div class="view">
 <div><div class="bp" id="bp"></div><div class="acts"><button type="button" id="mapB">換座位<small>Change seat</small></button><button type="button" id="leave">離座<small>Leave seat</small></button></div></div>
 <div class="cabin" id="cab"><div class="hud"><span class="lv" id="live" hidden><i></i>Live</span><span class="sb"><i></i>Standby</span><span class="hs" id="hudS">Window</span><span class="hc" id="hudC"></span><button type="button" class="fs" id="fsB" aria-pressed="false" aria-label="Full view 全景" title="Full view 全景"><svg class="x1" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg><svg class="x2" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg></button></div>
  <div class="bez"><div class="win" id="win"><canvas id="cv"></canvas><div class="vig" id="vig"></div><div class="gl"></div><div class="shade" id="shade" role="slider" aria-label="Window shade 遮光板" aria-valuemin="0" aria-valuemax="100" tabindex="0"><span class="sm">${STAR}</span><b>Polaris · Cabin Window</b></div><div class="rim"></div><div class="ph" id="ph">Connecting…</div></div></div>
  <div class="strip" id="strip"></div></div></div></section>
<footer class="foot"><b>Polaris Airways</b>Polaris Airways is a virtual airline for flight simulation. 這是模擬飛行的虛擬航空公司直播。</footer>
</main>
<div class="drawer" id="drawer" hidden><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="dwT"><div class="hd"><div class="hdr"><h2 id="dwT">Seat map<small id="dwN"></small></h2><button type="button" id="dwX">Close 關閉</button></div><div id="dwMsg"></div></div><div id="map2"></div></div></div>
<script>
(function(){"use strict";
var CODE=location.pathname.split("/")[3]||"",KEY="pcab:"+CODE;
var $=function(s){return document.querySelector(s)};
var esc=function(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})};
var STAR='${STAR}',EMBLEM='${EMBLEM}',PLANE='${PLANE}',WINGS='${WING('l') + WING('r')}';
var S=null,ME=null,PASS="",SEL="",MV="",busy=false,pollT=0,lost=false,hidT=0,pkT=0,FULL=false;
try{PASS=sessionStorage.getItem(KEY)||""}catch(e){}
try{$("#nick").value=localStorage.getItem("pcab:nick")||""}catch(e){}
function keep(p){PASS=p||"";try{if(PASS)sessionStorage.setItem(KEY,PASS);else sessionStorage.removeItem(KEY)}catch(e){}}
function say(t,ok){var m=$("#msg");m.textContent=t||"";m.className=ok?"ok":""}
var ZN={fwd:"Forward cabin 前艙",wing:"Over the wing 機翼上方",aft:"Aft cabin 後艙"},ZL={fwd:"Forward 前艙",wing:"Over wing 機翼",aft:"Aft 後艙"},ZS={fwd:"Forward",wing:"Over wing",aft:"Aft"},
 PN={parked:"At the gate",taxi:"Taxiing",takeoff:"Takeoff",climb:"Climbing",cruise:"Cruising",descent:"Descending",approach:"On approach",landing:"Landing"};
function call(path,opt){opt=opt||{};var o={credentials:"same-origin",cache:"no-store",method:opt.method||"GET",headers:opt.headers||{}};if(opt.body)o.body=opt.body;
 return fetch("/live/cabin/"+CODE+path,o).then(function(r){return r.json().catch(function(){return null}).then(function(j){if(!r.ok){var e=new Error((j&&j.error)||("HTTP "+r.status));e.status=r.status;e.data=j;throw e}return j})})}
function post(path,b){return call(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)})}
/* the state: every 5 s while seated (it keeps the seat), every 10 s while choosing; not while the page is hidden */
function poll(){clearTimeout(pollT);pollT=0;if(document.hidden)return Promise.resolve();
 return call("/state",{headers:PASS?{"X-Cabin-Pass":PASS}:{}}).then(apply,function(e){if(e.status===404){location.reload();return}if(e.status!==429)say(e.message)}).then(function(){if(!document.hidden){clearTimeout(pollT);pollT=setTimeout(poll,ME?5000:10000)}})}
function apply(j){if(!j)return;
 /* Broadcast's source moved to another channel (src): the window connects again at once, to the new one */
 if(S&&j.src!==S.src&&V.ws){var w=V.ws;V.ws=null;try{w.close()}catch(e){}vReset()}
 S=j;var m=j.mine;
 if(m){ME=m;keep(m.pass);lost=false}else{if(ME&&!lost){lost=true;say("Your seat was released (10 minutes away, or the cabin was reset). Pick a window again. 你的座位已釋出，請重新選位。")}ME=null;keep("");vClose()}
 render()}
function flTxt(f){if(!f)return [];var o=[];if(f.alt!=null)o.push(["Altitude 高度",f.alt>=18000?"FL"+String(Math.round(f.alt/100)).padStart(3,"0"):Math.round(f.alt).toLocaleString("en-US")+" ft"]);if(f.gs!=null)o.push(["Speed 地速",Math.round(f.gs)+" kt"]);if(f.ph)o.push(["Now 階段",PN[f.ph]||f.ph]);return o}
function render(){if(!S)return;
 var sm=!!(S.on&&ME);$("#fl").className=sm?"fl sm":"fl";$("#fno").textContent=S.flight||"POLARIS";
 $("#fac").textContent=sm?[S.from&&S.to?S.from+" → "+S.to:"",S.ac].filter(Boolean).join(" · "):(S.ac?S.ac+" · ":"")+(S.layout==="wb"?"Widebody 廣體":"Narrowbody 窄體");$("#from").textContent=S.from||"———";$("#to").textContent=S.to||"———";
 $("#cnt").textContent=S.on?S.count+" / "+S.maxSeats:"—";$("#cntB").style.width=(S.on&&S.maxSeats?Math.min(100,Math.round(S.count/S.maxSeats*100)):0)+"%";
 $("#fmt").textContent=S.on?(S.active?"Boarding now · 登機中":"Cabin full · 客滿"):"Boarding closed · 已關閉";$("#air").hidden=!S.on;
 $("#closed").hidden=!!S.on;$("#board").hidden=!S.on||!!ME;$("#seated").hidden=!S.on||!ME;
 if(!S.on){vClose();$("#live").hidden=true;return}
 if(ME){seated();if(!V.retry)vOpen()}else{if(SEL&&S.seats[SEL])SEL="";$("#map").innerHTML=mapHtml(SEL,"");selUi()}
 if(!$("#drawer").hidden)dwUi()}
/* the seat map: the fuselage nose up, the windows are buttons, the seats between only drawn */
function mapHtml(sel,mine){var L=S.letters.split(""),W=S.win,ai=S.layout==="wb"?[3,7]:[3],h='<div class="fus '+S.layout+'"><span class="nz">'+STAR+"</span>"+WINGS;
 for(var r=1;r<=S.rows;r++){if(r===1||r===10||r===20)h+='<div class="zl">'+esc(ZL[r===1?"fwd":r===10?"wing":"aft"])+"</div>";h+='<div class="row"><span class="rn">'+r+"</span>";
  for(var i=0;i<L.length;i++){var l=L[i];if(ai.indexOf(i)>=0)h+='<span class="ai"></span>';if(l!==W.L&&l!==W.R){h+='<span class="mid"></span>';continue}
   var id=r+l,o=S.seats[id],on=S.spotlight&&S.spotlight.seat===id,c="st "+(l===W.L?"wl":"wr");if(o&&id!==mine)c+=" tk";if(id===mine)c+=" me";if(id===sel)c+=" sel";if(on)c+=" sp";
   h+='<button type="button" class="'+c+'" data-seat="'+id+'" title="'+esc(id+(o?" · "+(o.name||"Passenger"):" · free"))+'" aria-label="'+esc("Seat "+id+(id===mine?", yours":o?", taken by "+(o.name||"a passenger"):", free")+(on?", on the broadcast":""))+'"'+(o&&id!==mine?' aria-disabled="true"':"")+">"+(o?"<i></i>":"")+"</button>"}
  h+='<span class="rn">'+r+"</span></div>"}
 return h+'<span class="tl"></span></div>'}
function sideOf(id){return id.slice(-1)===S.win.L?"L":"R"}
function zoneOf(id){var r=parseInt(id,10);return r<=9?"fwd":r<=19?"wing":"aft"}
function selUi(){clearTimeout(pkT);pkT=0;var t=$("#selT");
 if(SEL)t.innerHTML="<b>"+esc(SEL)+"</b><small>Your window 你的座位</small><span>"+(sideOf(SEL)==="L"?"Left window 左側":"Right window 右側")+" · "+esc(ZN[zoneOf(SEL)])+"</span>";
 else t.innerHTML='<b class="no">—</b><small>Your window 你的座位</small><span>Tap a window seat, or let us pick one. 點選一個靠窗座位，或隨機分配。</span>';
 $("#claim").disabled=busy||!S||!S.active;$("#rand").disabled=busy||!S||!S.active}
/* a taken seat tapped: who sits there, for a moment (the selection stays) */
function peek(id,dw){var o=S&&S.seats[id];if(!o)return;var n=esc(o.name||"A passenger");
 if(dw){$("#dwMsg").innerHTML='<p class="hint"><b>'+esc(id)+"</b> · "+n+" is seated here 已有旅客</p>";return}
 clearTimeout(pkT);$("#selT").innerHTML='<b class="tk">'+esc(id)+"</b><small>Taken 已有人</small><span>"+n+" is seated here 已有旅客</span>";pkT=setTimeout(selUi,2600)}
function bars(s){var h=0,x=0,o="";for(var i=0;i<s.length;i++)h=(h*31+s.charCodeAt(i))>>>0;for(var k=0;k<38&&x<118;k++){h=(h*1103515245+12345)>>>0;var w=1+(h>>>16)%3;if(k%2===0)o+='<rect x="'+x+'" y="0" width="'+w+'" height="30"/>';x+=w+1}return '<svg viewBox="0 0 120 30" aria-hidden="true" fill="currentColor">'+o+"</svg>"}
function seated(){var m=ME,fno=S.flight||"POLARIS",on=S.spotlight&&S.spotlight.seat===m.seat,sd=m.side==="L"?"Left":"Right";
 $("#bp").innerHTML='<div class="bpT"><div class="bnd"><span class="wm">'+EMBLEM+'</span><div class="hd2"><span class="br">Polaris Airways</span><span class="eb">Boarding pass · 登機證</span></div>'+
  '<div class="who"><div class="px"><small>Passenger 旅客</small><b>'+esc(m.name||"Guest 旅客")+'</b></div><div class="sn"><small>Seat 座位</small><b>'+esc(m.seat)+"</b></div></div></div>"+
  '<div class="rt"><div><b>'+esc(S.from||"———")+'</b><small>From 出發</small></div><span class="path">'+PLANE+'</span><div class="to"><b>'+esc(S.to||"———")+"</b><small>To 抵達</small></div></div></div>"+
  '<div class="bpB"><div class="g"><div><small>Flight 航班</small><b>'+esc(fno+(S.ac?" · "+S.ac:""))+'</b></div><div><small>Side / View 窗側</small><b>'+sd+" · "+esc(m.seat.slice(-1))+'</b></div>'+
  '<div><small>Cabin 艙區</small><b>'+esc(ZS[m.zone]||"—")+'</b></div><div><small>Status 狀態</small>'+(on?'<b class="on">'+STAR+"On air 直播中</b>":'<b class="ok">Seated 已入座</b>')+"</div></div>"+
  '<div class="f"><span>'+esc(fno+" · SEAT "+m.seat+" · "+sd.toUpperCase())+"</span>"+bars(m.seat+fno)+"</div></div>";
 $("#hudS").textContent=sd+" "+(m.zone==="wing"?"wing":m.zone==="fwd"?"forward":"aft")+" · "+m.seat;
 $("#vig").style.setProperty("--vig",String(m.vignette));
 var f=flTxt(S.fl);$("#strip").innerHTML=f.length?f.map(function(x){return "<div><small>"+esc(x[0])+"</small><b>"+esc(x[1])+"</b></div>"}).join(""):"<div><small>Flight data 飛行資料</small><b>—</b></div>"}
/* ---- claiming, moving, leaving ---- */
function claim(seat){if(busy)return;busy=true;selUi();var name=$("#nick").value;try{localStorage.setItem("pcab:nick",name)}catch(e){}
 var was=ME&&ME.seat;vClose();
 return post("/claim",{seat:seat,name:name,pass:PASS}).then(function(j){SEL="";MV="";lost=false;apply(j);say(j.moved?"Moved to seat "+j.seat+". 已換到 "+j.seat+"。":"Welcome aboard, seat "+j.seat+"! 歡迎登機！",true);dwClose()},
  function(e){if(e.data&&e.data.seats){S.seats=e.data.seats;S.count=e.data.count;S.active=e.data.active}say(e.message);if(was)vOpen();render()}).then(function(){busy=false;selUi();poll()})}
function leave(){if(busy)return;busy=true;vClose();post("/leave",{pass:PASS}).catch(function(){}).then(function(){busy=false;ME=null;keep("");lost=false;say("You left your seat. 你已離座。",true);poll()})}
document.addEventListener("click",function(e){var t=e.target.closest&&e.target.closest("button");if(!t||t.disabled)return;
 var id=t.getAttribute("data-seat");
 if(id){if(t.getAttribute("aria-disabled")==="true"){peek(id,!!t.closest("#map2"));return}if(t.closest("#map")){SEL=SEL===id?"":id;$("#map").innerHTML=mapHtml(SEL,"");selUi();return}
  if(t.closest("#map2")&&ME&&id!==ME.seat){MV=MV===id?"":id;dwUi()}return}
 if(t.id==="claim"){claim(SEL||"random");return}if(t.id==="rand"){claim("random");return}if(t.id==="fsB"){full(!FULL);return}
 if(t.id==="leave"){leave();return}if(t.id==="mapB"){$("#drawer").hidden=false;dwUi();var me=$("#map2 .me");if(me&&me.scrollIntoView)me.scrollIntoView({block:"center"});return}if(t.id==="dwX"){dwClose();return}if(t.id==="mvGo"){claim(MV);return}});
$("#drawer").addEventListener("click",function(e){if(e.target===$("#drawer"))dwClose()});
document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;if(FULL){full(false);return}if(!$("#drawer").hidden)dwClose()});
function dwClose(){$("#drawer").hidden=true;MV=""}
function dwUi(){if(!S)return;$("#dwN").textContent=S.count+" / "+S.maxSeats+" aboard · 已登機";if(MV&&S.seats[MV])MV="";$("#map2").innerHTML=mapHtml(MV,ME?ME.seat:"");
 $("#dwMsg").innerHTML=MV?'<div class="acts" style="grid-template-columns:1fr;margin:0 0 14px"><button type="button" class="pri" id="mvGo">Move to seat '+esc(MV)+"<small>換到 "+esc(MV)+"</small></button></div>":'<p class="hint">Tap a free window to move there. 點空位即可換座。</p>'}
/* the full view: the camera's whole picture (not the row's crop), edge to edge, in the browser's full screen where it has one */
function full(on){FULL=!!on;var c=$("#cab"),fe=document.fullscreenElement||document.webkitFullscreenElement||null,f;
 if(FULL)c.classList.add("full");else c.classList.remove("full");$("#fsB").setAttribute("aria-pressed",FULL?"true":"false");
 try{document.documentElement.style.overflow=FULL?"hidden":""}catch(e){}
 try{if(FULL&&!fe){f=c.requestFullscreen||c.webkitRequestFullscreen;if(f){f=f.call(c);if(f&&f.catch)f.catch(function(){})}}
  else if(!FULL&&fe){f=document.exitFullscreen||document.webkitExitFullscreen;if(f){f=f.call(document);if(f&&f.catch)f.catch(function(){})}}}catch(e){}}
function fsOff(){if(FULL&&!(document.fullscreenElement||document.webkitFullscreenElement))full(false)}
document.addEventListener("fullscreenchange",fsOff);document.addEventListener("webkitfullscreenchange",fsOff);
/* ---- the window: one camera, live (cam.js 'guest': a 16-byte header, then a JPEG or H.264 Annex-B) ---- */
var V={ws:null,want:false,retry:0,fails:0,live:false,cam:-1,w:0,h:0,dur:33,seq:0,acked:0,un:0,codec:0,dec:null,cfg:"",cw:0,ch:0,needKey:true,tsUs:0,keyAt:0,errN:0,retryAt:0,busy:false,next:null,frame:null,raf:0,shown:false,lastAt:0,nowc:false,offAt:0,cl:0};
var cv=$("#cv"),g2=cv.getContext("2d");
function ph(t){var p=$("#ph");p.textContent=t||"";p.hidden=!t}
function vOpen(){if(V.ws||!ME||!PASS||document.hidden||!S||!S.on)return;V.want=true;clearTimeout(V.retry);V.retry=0;var w;
 try{w=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/live/cabin/"+CODE+"/ws?pass="+encodeURIComponent(PASS))}catch(e){vLater();return}
 w.binaryType="arraybuffer";V.ws=w;if(!V.shown)ph("Connecting to the window camera… 連線中");
 w.onmessage=function(e){if(V.ws!==w)return;if(typeof e.data==="string"){var j;try{j=JSON.parse(e.data)}catch(x){return}vMsg(j)}else if(e.data instanceof ArrayBuffer)vFrame(e.data)};
 w.onclose=function(e){if(V.ws!==w)return;V.ws=null;vReset();
  if(e.code===4004){ph("This window seat is no longer yours. 座位已釋出");poll();return}
  if(e.code===4001){poll().then(function(){vLater(400)});return}
  if(e.code===4029){ph("The window cameras are full right now: trying again shortly. 目前滿座，稍後重試");vLater(30000);return}
  if(e.code===4028){ph("Busy right now: trying again shortly. 連線太頻繁，稍後重試");vLater(10000);return}
  if(e.code===4012||e.code===4002){vLater(300);return}
  ph("Reconnecting… 重新連線中");vLater()};
 w.onerror=function(){}}
/* the window again in ms (or after a growing wait); the state's polls do not open it sooner (a 4028 or 4029 waits) */
function vLater(ms){clearTimeout(V.retry);V.retry=0;if(!V.want||!ME)return;var n=V.fails=V.fails+1;V.retry=setTimeout(function(){V.retry=0;vOpen()},ms!=null?ms:Math.min(30000,2000*Math.pow(2,Math.min(4,n-1))))}
function vClose(){if(FULL)full(false);V.want=false;clearTimeout(V.retry);V.retry=0;var w=V.ws;V.ws=null;if(w)try{w.close()}catch(e){}vReset();shade(1);V.shown=false;cv.className="";$("#win").classList.remove("vid");$("#live").hidden=true}
function vDecStop(){var d=V.dec;V.dec=null;V.cfg="";V.cw=0;V.ch=0;if(d)try{if(d.state!=="closed")d.close()}catch(e){}if(V.frame){try{V.frame.close()}catch(e){}V.frame=null}}
function vReset(){vDecStop();V.seq=0;V.acked=0;V.un=0;V.codec=0;V.needKey=true;V.tsUs=0;V.next=null;V.busy=false;V.live=false;V.offAt=0}
/* the window's own socket closed here and opened again (ms later): the picture stays until the new one comes */
function vRe(ms){var w=V.ws;V.ws=null;if(w)try{w.close()}catch(e){}vReset();vLater(ms)}
/* its camera off: the decoder let go (a key frame starts a new one); off for 30 s, the window asks again where to look */
function vMsg(j){if(j.t==="hello"){V.fails=0;V.cam=j.cam;V.live=!!j.live}else if(j.t==="cam"){V.live=!!j.live}else return;
 if(V.live){V.offAt=0;return}
 if(!V.offAt)V.offAt=Date.now();vDecStop();V.needKey=true;
 ph(V.shown?"":"The window camera is not on yet. It shows here as soon as it is. 窗外鏡頭尚未開啟");if(!V.shown)shade(1)}
function vAck(){var w=V.ws;if(!V.seq||V.seq===V.acked||!w||w.readyState!==1)return;try{w.send(JSON.stringify({t:"ack",cam:V.cam,seq:V.seq}));V.acked=V.seq;V.un=0}catch(e){}}
function vKey(){var w=V.ws,now=Date.now();if(now-V.keyAt<1000||!w||w.readyState!==1)return;try{w.send(JSON.stringify({t:"key",cam:V.cam}));V.keyAt=now}catch(e){}}
setInterval(vAck,400);setInterval(function(){if(V.ws&&V.ws.readyState===1)try{V.ws.send("ping")}catch(e){}},30000);
function vFrame(buf){if(buf.byteLength<18)return;var b=new Uint8Array(buf,0,16),d=new DataView(buf);if(b[0]!==80||b[1]!==1)return;
 var cam=b[2],codec=b[3],key=(b[4]&1)===1;if(V.cam>=0&&cam!==V.cam)return;
 V.seq=d.getUint32(12,true);V.w=d.getUint16(6,true);V.h=d.getUint16(8,true);V.dur=d.getUint16(10,true)||33;V.lastAt=Date.now();
 if(codec!==V.cl){V.cl=codec;$("#hudC").textContent=codec===2?"H.264":codec===1?"JPEG":""}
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
function vH264(buf,key){if(typeof VideoDecoder!=="function"||typeof EncodedVideoChunk!=="function"){if(!V.nowc){V.nowc=true;ph("This browser cannot play the window camera (H.264). Try Chrome, Edge, or Safari 16.4 or later. 請改用 Chrome、Edge 或新版 Safari")}return}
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
 if(!V.shown){V.shown=true;cv.className="on";$("#win").classList.add("vid");ph("");setTimeout(function(){if(V.shown&&SH.v>0.9)shade(0.12)},250)}
 $("#live").hidden=false}
setInterval(function(){if(V.ws&&V.ws.readyState===1&&!V.live&&V.offAt&&Date.now()-V.offAt>30000){vRe(0);return}
 if(V.shown&&Date.now()-V.lastAt>6000){ph("The picture paused… 畫面暫停");$("#live").hidden=true}else if(V.shown&&$("#ph").textContent&&Date.now()-V.lastAt<2000){ph("");$("#live").hidden=false}},1000);
/* the shade: dragged up or down, or tapped to open or close */
var SH={v:1,y0:0,v0:1,moved:false,down:false};
function shade(v){SH.v=Math.max(0,Math.min(1,v));var s=$("#shade");s.style.height=(SH.v*100)+"%";s.setAttribute("aria-valuenow",String(Math.round(SH.v*100)))}
(function(){var s=$("#shade");
 s.addEventListener("pointerdown",function(e){SH.down=true;SH.moved=false;SH.y0=e.clientY;SH.v0=SH.v;s.classList.add("drag");try{s.setPointerCapture(e.pointerId)}catch(x){}});
 s.addEventListener("pointermove",function(e){if(!SH.down)return;var H=$("#win").getBoundingClientRect().height||1,dy=e.clientY-SH.y0;if(Math.abs(dy)>4)SH.moved=true;if(SH.moved)shade(SH.v0+dy/H)});
 var up=function(){if(!SH.down)return;SH.down=false;s.classList.remove("drag");if(!SH.moved)shade(SH.v>0.5?0.12:0.95)};
 s.addEventListener("pointerup",up);s.addEventListener("pointercancel",up);
 s.addEventListener("keydown",function(e){if(e.key==="ArrowUp"){shade(SH.v-0.1);e.preventDefault()}else if(e.key==="ArrowDown"){shade(SH.v+0.1);e.preventDefault()}else if(e.key===" "||e.key==="Enter"){shade(SH.v>0.5?0.12:0.95);e.preventDefault()}})})();
shade(1);
/* hidden for a minute: the window closes (Polaris Cam sends nothing for it) and the seat is no longer kept; back: at once */
document.addEventListener("visibilitychange",function(){clearTimeout(hidT);if(document.hidden){hidT=setTimeout(function(){if(document.hidden)vClose()},60000);clearTimeout(pollT);pollT=0}else{poll().then(function(){if(ME)vOpen()})}});
poll()})();
</script></body></html>`;

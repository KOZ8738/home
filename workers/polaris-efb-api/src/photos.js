/* ---------- Photos: the pilots' shared album of simulator pictures (EFB › Photos, Dec 2026) ----------
   A pilot uploads screenshots from their simulator in the EFB's Photos app; every pilot signed in to the EFB sees
   them at once, newest first, with the pilot's name and Pilot ID. There is no review before a photo shows (the
   owner's choice, Dec 2026): staff take a photo down afterwards on /admin › Photos ("Take photos down"), which
   deletes its pictures for good. A pilot can delete their own photos in the app.

   The EFB makes the pictures on the pilot's device: the photo at most 3840 px on its long side and a thumbnail at
   most 640 px, WebP (JPEG where the browser cannot make WebP), drawn afresh on a canvas, so nothing else in the
   original file (where it was taken, the camera, the simulator's own tags) is sent. The server takes only JPEG and
   WebP, reads their size from the file itself, and takes out any metadata (EXIF, XMP, comments) an EFB changed by
   hand might still send, before keeping them.

   Kept:
     R2, the bucket bound as CHARTS (polaris-efb-charts; the charts are under jp/, cn/, ea/…), under photos/:
         photos/<id>/f   the photo          photos/<id>/t   its thumbnail
       (a bucket of their own, if one is ever bound as PHOTO_BUCKET, is used instead)
     the Durable Object PHOTOS, one named "album" (SQLite):
         photo  one row a photo: id, u (Pilot ID), n (the pilot's name, as their sign-in had it), cap (caption),
                w, h, tw, th (the photo's and the thumbnail's size), ct, tct (their types), bytes, tbytes,
                t (uploaded, ms) and, once taken down, gone (when), gby (the staff member's email), gwhy (why).
                A taken-down photo's row stays, its pictures deleted, so staff can see what was taken down, by whom
                and why; a photo the pilot deletes goes altogether.
         up     each upload's time, for the daily limit (kept two days)
   Limits (PHOTO_LIMITS): 30 uploads a pilot in 24 hours, 300 photos a pilot, 20000 in the album; the photo 12 MB and
   4096 px on its long side, the thumbnail 600 KB and 800 px; a caption 200 characters.

   For pilots signed in to the EFB (the Bearer token, see auth.js):
     GET  /api/efb/photos[?mine=1][&before=<cursor>] -> { photos: [{ id, u, n, cap, w, h, tw, th, t, mine, tu, fu }],
                                                         next, total, me: { day, dayMax, total, totalMax } }
     POST /api/efb/photos      multipart: photo, thumb, cap -> { photo }
     POST /api/efb/photos/del  { id }                       -> { ok, id }   (the pilot's own photos only)
   The pictures, by signed link (an <img> cannot send the sign-in header). A link is the same all day (UTC), so the
   browser keeps the picture, and works until the end of the next day:
     GET  /api/efb/photos/i/<id>/<f|t>?e=<expiry>&s=<signature>[&dl=1]
   Staff (Cloudflare Access and the roles, see mail.js: reading wants the Photos page; taking down, "photos"):
     GET  /admin/api/photos[?u=<Pilot ID>][&gone=1][&before=<cursor>] -> { photos, next, total, limits }
     POST /admin/api/photos/down  { id, why }                         -> { ok, photo } */
import { linkSig } from './auth.js';

export const PHOTO_LIMITS = { day: 30, pilot: 300, album: 20000, bytes: 12 * 1048576, tbytes: 600 * 1024, px: 4096, tpx: 800, cap: 200, why: 200, page: 48 };
export const PHOTO_ROUTE = /^\/api\/efb\/photos(\/(del|i\/[A-Za-z0-9_-]{16}\/[ft]))?\/?$/;
const DAY = 86_400_000;
const ID = /^[A-Za-z0-9_-]{16}$/;
const PILOT = /^[A-Za-z0-9_-]{1,32}$/;
export class PhotoError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const J = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const bucket = (env) => (env && (env.PHOTO_BUCKET || env.CHARTS)) || null;
const rkey = (id, k) => 'photos/' + id + '/' + k;
/* one line of text: no control characters, spaces run together, at most n characters (not splitting one) */
const line = (v, n) => [...String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, n).join('').trim();
const newId = () => { let s = ''; for (const x of crypto.getRandomValues(new Uint8Array(12))) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_'); };
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

/* ---------- the pictures themselves: JPEG and WebP, read without a library ---------- */
const asc = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));
const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
/* a JPEG's segments up to its first scan ({ m: marker, i: start, end }) and where that scan starts; null if broken */
function jpegSegs(b) {
  if (!(b.length > 4 && b[0] === 0xff && b[1] === 0xd8)) return null;
  const segs = []; let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }   /* fill */
    if (m === 0xd8 || m === 0xd9 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) return null;   /* not before the first scan */
    const len = u16be(b, i + 2), end = i + 2 + len;
    if (len < 2 || end > b.length) return null;
    segs.push({ m, i, end });
    if (m === 0xda) return { segs, scan: i };
    i = end;
  }
  return null;
}
/* a WebP's chunks ({ tag, i: start, end }), within the size its RIFF header gives; null if broken */
function webpChunks(b) {
  if (!(b.length >= 20 && asc(b, 0, 4) === 'RIFF' && asc(b, 8, 4) === 'WEBP')) return null;
  const end = Math.min(b.length, 8 + u32le(b, 4)), out = []; let i = 12;
  while (i + 8 <= end) {
    const tag = asc(b, i, 4), n = u32le(b, i + 4), e = i + 8 + n;
    if (e > end) return null;
    out.push({ tag, i, end: Math.min(end, e + (n & 1)) }); i = e + (n & 1);
  }
  return out.length ? out : null;
}
/* the type and size of a picture, from the file itself: { ct, w, h }, with anim: true for a moving WebP; null if it
   is neither a JPEG nor a WebP that can be read */
export function imgInfo(b) {
  const j = jpegSegs(b);
  if (j) { const f = j.segs.find((s) => s.m >= 0xc0 && s.m <= 0xcf && s.m !== 0xc4 && s.m !== 0xc8 && s.m !== 0xcc && s.end - s.i >= 9); return f ? { ct: 'image/jpeg', h: u16be(b, f.i + 5), w: u16be(b, f.i + 7) } : null; }
  const c = webpChunks(b); if (!c) return null;
  const x = c[0], d = x.i + 8;
  if (x.tag === 'VP8X' && x.end - d >= 10) return { ct: 'image/webp', w: 1 + u24le(b, d + 4), h: 1 + u24le(b, d + 7), ...(b[d] & 0x02 ? { anim: true } : {}) };
  if (x.tag === 'VP8 ' && x.end - d >= 10 && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a) return { ct: 'image/webp', w: (b[d + 6] | (b[d + 7] << 8)) & 0x3fff, h: (b[d + 8] | (b[d + 9] << 8)) & 0x3fff };
  if (x.tag === 'VP8L' && x.end - d >= 5 && b[d] === 0x2f) { const v = u32le(b, d + 1); return { ct: 'image/webp', w: (v & 0x3fff) + 1, h: ((v >>> 14) & 0x3fff) + 1 }; }
  return null;
}
/* the same picture without its metadata, not decoded again (not a byte of the image changes): a JPEG keeps its
   tables, frames and colour profile (APP0 JFIF, APP2 ICC, APP14 Adobe) and loses EXIF, XMP, every other APP segment
   and its comments; a WebP loses its EXIF and XMP chunks (and the flags that said it had them) */
export function stripMeta(b) {
  const j = jpegSegs(b);
  if (j) {
    const keep = j.segs.filter((s) => s.m !== 0xda && !((s.m >= 0xe1 && s.m <= 0xef && s.m !== 0xe2 && s.m !== 0xee) || s.m === 0xfe));
    const n = 2 + keep.reduce((a, s) => a + s.end - s.i, 0) + (b.length - j.scan), out = new Uint8Array(n);
    out[0] = 0xff; out[1] = 0xd8; let o = 2;
    for (const s of keep) { out.set(b.subarray(s.i, s.end), o); o += s.end - s.i; }
    out.set(b.subarray(j.scan), o);
    return out;
  }
  const c = webpChunks(b); if (!c) throw new PhotoError(415, 'Not a JPEG or WebP picture');
  const keep = c.filter((x) => x.tag !== 'EXIF' && x.tag !== 'XMP '), n = 12 + keep.reduce((a, x) => a + x.end - x.i, 0), out = new Uint8Array(n);
  out.set(b.subarray(0, 12)); let o = 12;
  for (const x of keep) { if (x.tag === 'VP8X') { out.set(b.subarray(x.i, x.end), o); out[o + 8] &= ~0x0c; } else out.set(b.subarray(x.i, x.end), o); o += x.end - x.i; }
  const r = n - 8; out[4] = r & 255; out[5] = (r >>> 8) & 255; out[6] = (r >>> 16) & 255; out[7] = (r >>> 24) & 255;
  return out;
}
/* one uploaded picture checked and cleaned: { buf, w, h, ct } */
function cleanPic(b, max, what) {
  const i = imgInfo(b);
  if (!i) throw new PhotoError(415, 'The ' + what + ' must be a JPEG or WebP picture');
  if (i.anim) throw new PhotoError(415, 'Moving pictures can’t be uploaded');
  if (i.w < 16 || i.h < 16 || Math.max(i.w, i.h) > max) throw new PhotoError(400, 'The ' + what + ' is ' + i.w + ' × ' + i.h + ' pixels; it can be ' + max + ' on its long side at most');
  const buf = stripMeta(b), k = imgInfo(buf);
  if (!k || k.w !== i.w || k.h !== i.h) throw new PhotoError(400, 'The ' + what + ' could not be read');
  return { buf, w: i.w, h: i.h, ct: i.ct };
}

/* ---------- the Durable Object: the album's index ---------- */
export class PhotoAlbum {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS photo (id TEXT PRIMARY KEY, u TEXT NOT NULL, n TEXT NOT NULL DEFAULT '', cap TEXT NOT NULL DEFAULT '',
      w INTEGER NOT NULL, h INTEGER NOT NULL, tw INTEGER NOT NULL, th INTEGER NOT NULL, ct TEXT NOT NULL, tct TEXT NOT NULL,
      bytes INTEGER NOT NULL, tbytes INTEGER NOT NULL, t INTEGER NOT NULL, gone INTEGER NOT NULL DEFAULT 0, gby TEXT NOT NULL DEFAULT '', gwhy TEXT NOT NULL DEFAULT '')`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS photo_t ON photo (gone, t)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS photo_u ON photo (u, gone, t)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS up (u TEXT NOT NULL, t INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS up_u ON up (u, t)');
  }
  rows(q, ...b) { return this.sql.exec(q, ...b).toArray(); }
  one(q, ...b) { return this.rows(q, ...b)[0] || null; }

  async fetch(req) {
    let a; try { a = await req.json(); } catch (e) { return J({ error: 'Bad call' }, 400); }
    try { return J(this.call(a)); }
    catch (e) { return J({ error: e.message || 'Error' }, e.status || 500); }
  }

  call(a) {
    switch (a && a.op) {
      case 'room': return this.room(String(a.u || ''), a.check !== false);
      case 'add': return this.add(a.p || {});
      case 'list': return this.list(a);
      case 'del': return this.del(String(a.id || ''), String(a.u || ''));
      case 'down': return this.down(String(a.id || ''), String(a.by || ''), String(a.why || ''));
      default: throw new PhotoError(400, 'Unknown call');
    }
  }
  get(id) { return this.one('SELECT * FROM photo WHERE id = ?', id); }

  /* what the pilot has used; with check, whether one more photo fits (429 for the pilot's limits, 507 the album's) */
  room(u, check = true) {
    const now = Date.now(), L = PHOTO_LIMITS;
    this.sql.exec('DELETE FROM up WHERE t < ?', now - 2 * DAY);
    const day = this.one('SELECT COUNT(*) AS n FROM up WHERE u = ? AND t > ?', u, now - DAY).n;
    const mine = this.one('SELECT COUNT(*) AS n FROM photo WHERE u = ? AND gone = 0', u).n;
    if (check) {
      if (day >= L.day) throw new PhotoError(429, 'You have uploaded ' + L.day + ' photos in the last 24 hours, the most there can be. Please try again later.');
      if (mine >= L.pilot) throw new PhotoError(429, 'You have ' + L.pilot + ' photos, the most a pilot can keep. Delete some to upload more.');
      if (this.one('SELECT COUNT(*) AS n FROM photo WHERE gone = 0').n >= L.album) throw new PhotoError(507, 'The album is full. Please ask Polaris staff to make room.');
    }
    return { me: { day, dayMax: L.day, total: mine, totalMax: L.pilot } };
  }

  /* a new photo (its pictures already in R2), if it still fits: the limits are checked again here, one upload after
     another, so two at once never go past them */
  add(p) {
    const u = String(p.u || ''), id = String(p.id || '');
    if (!PILOT.test(u) || !ID.test(id)) throw new PhotoError(400, 'Bad photo');
    this.room(u);
    const last = this.one('SELECT MAX(t) AS t FROM photo'), t = Math.max(Date.now(), ((last && last.t) || 0) + 1);
    const int = (v) => Math.max(0, Math.round(+v || 0));
    this.sql.exec('INSERT INTO photo (id, u, n, cap, w, h, tw, th, ct, tct, bytes, tbytes, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, u, line(p.n, 80), line(p.cap, PHOTO_LIMITS.cap), int(p.w), int(p.h), int(p.tw), int(p.th), String(p.ct || ''), String(p.tct || ''), int(p.bytes), int(p.tbytes), t);
    this.sql.exec('INSERT INTO up (u, t) VALUES (?, ?)', u, Date.now());
    return { photo: this.get(id) };
  }

  /* newest first (taken down: most recently taken down first); before: the cursor "<time>.<id>" of the last one shown */
  list(a) {
    const n = Math.max(1, Math.min(100, (a.n | 0) || PHOTO_LIMITS.page)), col = a.gone ? 'gone' : 't';
    const where = [a.gone ? 'gone > 0' : 'gone = 0'], b = [];
    if (a.u) { where.push('u = ? COLLATE NOCASE'); b.push(String(a.u)); }
    const total = this.one('SELECT COUNT(*) AS n FROM photo WHERE ' + where.join(' AND '), ...b).n;
    const c = String(a.before || '').match(/^(\d{1,15})\.([A-Za-z0-9_-]{16})$/);
    if (c) { where.push('(' + col + ' < ? OR (' + col + ' = ? AND id < ?))'); b.push(+c[1], +c[1], c[2]); }
    const rows = this.rows('SELECT * FROM photo WHERE ' + where.join(' AND ') + ' ORDER BY ' + col + ' DESC, id DESC LIMIT ?', ...b, n + 1);
    const more = rows.length > n; if (more) rows.pop();
    const last = rows[rows.length - 1];
    return { photos: rows, next: more && last ? last[col] + '.' + last.id : null, total };
  }

  /* the pilot deleting their own photo: its row goes too */
  del(id, u) {
    const r = this.get(id);
    if (!r || r.gone) throw new PhotoError(404, 'That photo is not there any more');
    if (r.u !== u) throw new PhotoError(403, 'You can delete only your own photos');
    this.sql.exec('DELETE FROM photo WHERE id = ?', id);
    return { ok: true, photo: r };
  }

  /* staff taking a photo down: the row stays, with who and why */
  down(id, by, why) {
    const r = this.get(id);
    if (!r) throw new PhotoError(404, 'That photo is not there any more');
    if (r.gone) return { ok: true, photo: r, already: true };
    this.sql.exec('UPDATE photo SET gone = ?, gby = ?, gwhy = ? WHERE id = ?', Date.now(), line(by, 120), line(why, PHOTO_LIMITS.why), id);
    return { ok: true, photo: this.get(id) };
  }
}

/* ---------- Worker side ---------- */
async function album(env, a) {
  if (!env || !env.PHOTOS || typeof env.PHOTOS.idFromName !== 'function') throw new PhotoError(503, 'Photos are not set up on the server yet');
  let r;
  try { r = await env.PHOTOS.get(env.PHOTOS.idFromName('album')).fetch('https://photos/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) }); }
  catch (e) { console.warn('[photos] album', e && e.message); throw new PhotoError(503, 'Photos are not available right now'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new PhotoError(r.status, j.error || 'Photos are not available right now');
  return j;
}
/* the links to a photo's two pictures: the same all day (UTC), good until the end of the next day */
export const linkExpiry = (now) => (Math.floor(now / DAY) + 2) * DAY;
async function links(env, base, id) {
  const e = linkExpiry(Date.now()), [ts, fs] = await Promise.all(['t', 'f'].map((k) => linkSig(env, 'ph.' + id + '.' + k + '.' + e)));
  const at = (k, s) => base + '/api/efb/photos/i/' + id + '/' + k + '?e=' + e + '&s=' + s;
  return { tu: at('t', ts), fu: at('f', fs) };
}
const pub = (r, me, L) => ({ id: r.id, u: r.u, n: r.n, cap: r.cap, w: r.w, h: r.h, tw: r.tw, th: r.th, t: r.t, ...(me != null ? { mine: r.u === me } : {}), ...L });
async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new PhotoError(415, 'Send JSON');
  const t = await req.text(); if (t.length > 4096) throw new PhotoError(413, 'Too large');
  try { return JSON.parse(t) || {}; } catch (e) { throw new PhotoError(400, 'Bad body'); }
}
async function dropFiles(env, id) {
  const B = bucket(env); if (!B) return;
  await B.delete([rkey(id, 'f'), rkey(id, 't')]).catch((e) => console.warn('[photos] delete', id, e && e.message));
}
const fail = (e, where) => { if (!(e instanceof PhotoError)) console.warn('[' + where + ']', e && e.message); return [{ error: e instanceof PhotoError ? e.message : 'Photos are not available right now' }, e instanceof PhotoError ? e.status : 500]; };

async function upload(req, env, me, base) {
  const B = bucket(env); if (!B) throw new PhotoError(503, 'Photos are not set up on the server yet');
  if (!/^multipart\/form-data\b/i.test(req.headers.get('Content-Type') || '')) throw new PhotoError(415, 'Send the photo as a form');
  if (+(req.headers.get('Content-Length') || 0) > PHOTO_LIMITS.bytes + PHOTO_LIMITS.tbytes + 65536) throw new PhotoError(413, 'That photo is too large (12 MB at most)');
  await album(env, { op: 'room', u: me.u });   /* over a limit: said before the upload is read */
  let fd; try { fd = await req.formData(); } catch (e) { throw new PhotoError(400, 'That upload could not be read'); }
  const f = fd.get('photo'), t = fd.get('thumb');
  if (!f || typeof f === 'string' || !t || typeof t === 'string') throw new PhotoError(400, 'The photo and its thumbnail are both needed');
  if (f.size > PHOTO_LIMITS.bytes) throw new PhotoError(413, 'That photo is too large (12 MB at most)');
  if (t.size > PHOTO_LIMITS.tbytes) throw new PhotoError(413, 'The thumbnail is too large');
  const P = cleanPic(new Uint8Array(await f.arrayBuffer()), PHOTO_LIMITS.px, 'photo'), T = cleanPic(new Uint8Array(await t.arrayBuffer()), PHOTO_LIMITS.tpx, 'thumbnail');
  if (Math.abs(P.w / P.h - T.w / T.h) > 0.05 * (P.w / P.h)) throw new PhotoError(400, 'The thumbnail is not of this photo');
  const cap = fd.get('cap'), id = newId();
  await B.put(rkey(id, 'f'), P.buf, { httpMetadata: { contentType: P.ct } });
  try {
    await B.put(rkey(id, 't'), T.buf, { httpMetadata: { contentType: T.ct } });
    const r = await album(env, { op: 'add', p: { id, u: me.u, n: me.n || '', cap: typeof cap === 'string' ? cap : '', w: P.w, h: P.h, tw: T.w, th: T.h, ct: P.ct, tct: T.ct, bytes: P.buf.length, tbytes: T.buf.length } });
    return { photo: pub(r.photo, me.u, await links(env, base, id)) };
  } catch (e) { await dropFiles(env, id); throw e; }
}

/* /api/efb/photos and /api/efb/photos/del, for a pilot signed in (me: their sign-in, see sessionOf) */
export async function photosPublic(req, url, env, h, me) {
  const res = (b, s = 200) => J(b, s, h);
  if (!me || !me.u) return res({ error: 'Sign in first' }, 401);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (path === '/api/efb/photos' && (req.method === 'GET' || req.method === 'HEAD')) {
      const mine = url.searchParams.get('mine') === '1';
      const [L, R] = await Promise.all([album(env, { op: 'list', u: mine ? me.u : '', before: url.searchParams.get('before') || '', n: PHOTO_LIMITS.page }), album(env, { op: 'room', u: me.u, check: false })]);
      const photos = await Promise.all(L.photos.map(async (r) => pub(r, me.u, await links(env, url.origin, r.id))));
      return res({ photos, next: L.next, total: L.total, me: R.me });
    }
    if (path === '/api/efb/photos' && req.method === 'POST') return res(await upload(req, env, me, url.origin));
    if (path === '/api/efb/photos/del' && req.method === 'POST') {
      const b = await readJson(req), id = String(b.id || '');
      if (!ID.test(id)) throw new PhotoError(400, 'Which photo?');
      await album(env, { op: 'del', id, u: me.u });
      await dropFiles(env, id);
      return res({ ok: true, id });
    }
    return res({ error: 'Method not allowed' }, 405);
  } catch (e) { return res(...fail(e, 'photos')); }
}

/* /api/efb/photos/i/<id>/<f|t>: a picture, by its signed link (see links) */
export async function photoImage(req, url, env, h = {}) {
  const m = url.pathname.match(/^\/api\/efb\/photos\/i\/([A-Za-z0-9_-]{16})\/([ft])\/?$/);
  if (!m) return null;
  const no = (s, t) => new Response(t, { status: s, headers: { ...h, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (req.method !== 'GET' && req.method !== 'HEAD') return no(405, 'Method not allowed');
  const [, id, k] = m, e = Number(url.searchParams.get('e')), s = String(url.searchParams.get('s') || ''), now = Date.now();
  if (!Number.isSafeInteger(e) || e <= now || e > now + 3 * DAY || !same(s, await linkSig(env, 'ph.' + id + '.' + k + '.' + e))) return no(403, 'This link to a photo has run out. Open the photo in the EFB again.');
  const B = bucket(env); if (!B) return no(503, 'Photos are not set up on the server yet');
  let o; try { o = await B.get(rkey(id, k)); } catch (er) { console.warn('[photos] read', id, er && er.message); return no(503, 'Photos are not available right now'); }
  if (!o) return no(404, 'That photo is not there any more');
  const ct = (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream';
  const hd = { ...h, 'Content-Type': ct, 'Cache-Control': 'private, max-age=' + Math.max(60, Math.floor((e - now) / 1000)), ETag: o.httpEtag, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Referrer-Policy': 'no-referrer' };
  if (url.searchParams.get('dl') === '1') hd['Content-Disposition'] = 'attachment; filename="polaris-photo-' + id + (ct === 'image/webp' ? '.webp' : '.jpg') + '"';
  if (req.headers.get('If-None-Match') === o.httpEtag || req.method === 'HEAD') {
    try { if (o.body && o.body.cancel) await o.body.cancel(); } catch (er) { /* nothing to let go */ }
    return new Response(null, { status: req.method === 'HEAD' ? 200 : 304, headers: hd });
  }
  return new Response(o.body, { status: 200, headers: hd });
}

/* /admin/api/photos and /admin/api/photos/down (who: the staff member signed in; mail.js has checked their role) */
export async function photosAdmin(req, url, path, env, who) {
  try {
    if (path === '/admin/api/photos' && (req.method === 'GET' || req.method === 'HEAD')) {
      const u = String(url.searchParams.get('u') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32), gone = url.searchParams.get('gone') === '1';
      const L = await album(env, { op: 'list', u, gone, before: url.searchParams.get('before') || '', n: 60 });
      const photos = await Promise.all(L.photos.map(async (r) => ({ ...pub(r, null, r.gone ? {} : await links(env, url.origin, r.id)), bytes: r.bytes, ...(r.gone ? { gone: r.gone, gby: r.gby, gwhy: r.gwhy } : {}) })));
      return J({ photos, next: L.next, total: L.total, limits: PHOTO_LIMITS });
    }
    if (path === '/admin/api/photos/down' && req.method === 'POST') {
      const b = await readJson(req), id = String(b.id || '');
      if (!ID.test(id)) throw new PhotoError(400, 'Which photo?');
      const r = await album(env, { op: 'down', id, by: who || '', why: typeof b.why === 'string' ? b.why : '' });
      await dropFiles(env, id);
      return J({ ok: true, photo: { ...pub(r.photo, null, {}), gone: r.photo.gone, gby: r.photo.gby, gwhy: r.photo.gwhy } });
    }
    return J({ error: 'Not found' }, 404);
  } catch (e) { return J(...fail(e, 'photos admin')); }
}

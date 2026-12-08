/* Photos (Dec 2026): the pilots' shared album of simulator pictures (src/photos.js). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/photos.test.mjs
   The pictures: JPEG and WebP read without a library (size from the file itself), metadata taken out without
   decoding again (EXIF with a GPS block, XMP, a comment); the album (its Durable Object on node:sqlite): limits a day,
   a pilot and the album, newest first page by page, a pilot deleting only their own, staff taking one down (the row
   stays, the pictures go); the routes: sign-in, uploads checked, signed links to the pictures (tampered, run out,
   the other picture's), the admin's list and take-down; and the wiring (index.js, mail.js roles, admin page,
   wrangler.toml). R2 and the Durable Object namespace are stood in for; time is the test's. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let NOW = Date.UTC(2026, 11, 8, 6, 0, 0);
Date.now = () => NOW;
process.removeAllListeners('warning');   /* node:sqlite says it is experimental: not a test failure */
const realWarn = console.warn; console.warn = () => {};

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

const { DatabaseSync } = await import('node:sqlite');
function mkSql() {
  const db = new DatabaseSync(':memory:');
  return { db, exec(q, ...b) { const st = db.prepare(q), rows = /^\s*(SELECT|WITH)\b/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
}
const P = await import('../src/photos.js');
const { PhotoAlbum, PHOTO_LIMITS, imgInfo, stripMeta, photosPublic, photoImage, photosAdmin, linkExpiry, PHOTO_ROUTE } = P;

/* small pictures made with Pillow: 64 × 36, with EXIF (Make "TestCam", Model, a GPS block), XMP ("GPS 25N") and,
   in the JPEG, a comment; thumbnails 32 × 18; a lossless WebP */
const FX = {"jpeg": "/9j/4QA9aHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wLwA8eDp4bXBtZXRhPkdQUyAyNU48L3g6eG1wbWV0YT7/4AAQSkZJRgABAQAAAQABAAD/4QCARXhpZgAATU0AKgAAAAgAAwEPAAIAAAAIAAAAMgEQAAIAAAAIAAAAOoglAAQAAAABAAAAQgAAAABUZXN0Q2FtAE1vZGVsLVgAAAIAAQACAAAAAk4AAAAAAgAFAAAAAwAAAGAAAAAAAAAAGQAAAAEAAAAEAAAAAQAAAAAAAAAB//4AEHNlY3JldCBjb21tZW50/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8AAEQgAJABAAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8A8BisParkVh7VvxWHtV2Kw9q+vnjDy8Jj/MwIrD2q7FYe1b8Vh7VdisPauOpjD6XCY/zMCKw9quRWHtW/FYe1XYrD2rjnjD6TCY/zMCKw9quxWHtW/FYe1XYrD2rinjD6XCY/zORisParsVh7VvxWHtV2Kw9qyqYw/lzCY/zMCKw9quRWHtXQRWHtVyKw9q46mMPpMJj/ADMCKw9quxWHtW/FYe1XYrD2rinjD6XCY/zMCKw9quxWHtW/FYe1XIrD2rjnjD6TCY/zOLhhTjirsUKelFFdE2z+bsI2XYoU9KuRQp6UUVx1Gz6TCNl2KFPSrsMKccUUVx1Gz6XCNl2KFPSrkMKccUUVxzbPpMI2f//Z", "webp": "UklGRpgBAABXRUJQVlA4WAoAAAAMAAAAPwAAIwAAVlA4INQAAACwBwCdASpAACQAPmEmjUWwIiEhNUoCAAwJZgGEAfHhYjse98n+/YDMqxHmHMV8ThVJSE7xHffj128SbRsh9WQREuuFyibAAP794r1beySX62yOcBf/5v5LnUEkIXeUg+LTfRQD3Tv0YoqMZQPXf/rbXTxJuybhKTShzSfYL/abZmDf+Vha0u7AXLEXpS+/Hwwl4wBtVNuC+o+VzOfAn1tTI31nBQVMmQZ46MKM9s7ARRJwdYx9Vka0kYwxiKhl1JKYuTfNWCd+dF5Vd+/PFx3F7KjAAEVYSUZ4AAAATU0AKgAAAAgAAwEPAAIAAAAIAAAAMgEQAAIAAAAIAAAAOoglAAQAAAABAAAAQgAAAABUZXN0Q2FtAE1vZGVsLVgAAAIAAQACAAAAAk4AAAAAAgAFAAAAAwAAAGAAAAAAAAAAGQAAAAEAAAAEAAAAAQAAAAAAAAABWE1QIB4AAAA8eDp4bXBtZXRhPkdQUyAyNU48L3g6eG1wbWV0YT4=", "twebp": "UklGRogAAABXRUJQVlA4IHwAAAAQBQCdASogABIAPp0+mUg/oyIhMAgD8BOJaACdMoR5n7NxnNBXSrQACzOYOUsAsI1gAP72qgtTWmkz25gaX9BjUYl5l+HCw2lBwRTvqFej5fzDtfuxbtt8SsTeXhOmFNcl8W/XJoWzinMKMVaSWK21eVj5Wy0TYJqm3AAA", "tjpeg": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAASACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDhIdK/2a0IdJ/2a6WHSv8AZq/DpX+zXdUx/meXgsz21Oah0np8tX4dK/2a6aHSv9mr8Olf7NedUx/mfZ4LM9tSpCo9BV+FRxwKKK8+ofkWC6F+FRxwK0IVHoKKK82qfZ4Lof/Z", "lossless": "UklGRjIAAABXRUJQVlA4TCYAAAAvP8AIALkyRPQ/dhHR/wCRtk3Z/esefwgkbfG2fwBjAtDVB6j/Dw=="};
const pic = (k) => new Uint8Array(Buffer.from(FX[k], 'base64'));
const has = (b, s) => Buffer.from(b).includes(Buffer.from(s));

function mkEnv() {
  const album = new PhotoAlbum({ storage: { sql: mkSql() } }), r2 = new Map(); let n = 0;
  const env = {
    SESSION_KEY: 'test-session-key',
    PHOTOS: { idFromName: (x) => x, get: () => ({ fetch: (u, init) => album.fetch(new Request(u, init)) }) },
    CHARTS: {
      put: async (k, v, o) => { r2.set(k, { v: new Uint8Array(v), ct: o && o.httpMetadata && o.httpMetadata.contentType, etag: '"e' + (++n) + '"' }); },
      get: async (k) => { const o = r2.get(k); return o ? { body: o.v, httpMetadata: { contentType: o.ct }, httpEtag: o.etag } : null; },
      delete: async (ks) => { for (const k of [].concat(ks)) r2.delete(k); },
    },
  };
  return { env, album, r2 };
}
const ME = { u: 'PAW0006', n: 'Test Pilot' }, OTHER = { u: 'PAW0100', n: 'Other Pilot' };
const H = { 'Access-Control-Allow-Origin': 'https://koz8738.com' };
const ORIGIN = 'https://efb-api.test';
const call = (env, req, me) => photosPublic(req, new URL(req.url), env, H, me);
function upReq(photo, thumb, cap, types = ['image/jpeg', 'image/webp']) {
  const fd = new FormData();
  if (photo) fd.append('photo', new Blob([photo], { type: types[0] }), 'photo');
  if (thumb) fd.append('thumb', new Blob([thumb], { type: types[1] }), 'thumb');
  if (cap != null) fd.append('cap', cap);
  return new Request(ORIGIN + '/api/efb/photos', { method: 'POST', body: fd });
}
const get = (q = '') => new Request(ORIGIN + '/api/efb/photos' + q);
const del = (id) => new Request(ORIGIN + '/api/efb/photos/del', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
const img = (env, link, init) => { const u = new URL(link); return photoImage(new Request(u, init), u, env, H); };
const body = async (r) => new Uint8Array(await r.arrayBuffer());
let seq = 0;
const rowOf = (u, extra = {}) => ({ id: ('id' + String(++seq).padStart(14, '0')).slice(-16), u, n: 'P ' + u, cap: '', w: 64, h: 36, tw: 32, th: 18, ct: 'image/webp', tct: 'image/webp', bytes: 1000, tbytes: 100, ...extra });

/* ================= the pictures ================= */
await test('imgInfo: the size from the file itself, JPEG (its frame), WebP (VP8X, VP8, VP8L); anything else is not taken', async () => {
  assert.deepEqual(imgInfo(pic('jpeg')), { ct: 'image/jpeg', w: 64, h: 36 });
  assert.deepEqual(imgInfo(pic('webp')), { ct: 'image/webp', w: 64, h: 36 });
  assert.deepEqual(imgInfo(pic('twebp')), { ct: 'image/webp', w: 32, h: 18 });
  assert.deepEqual(imgInfo(pic('tjpeg')), { ct: 'image/jpeg', w: 32, h: 18 });
  assert.deepEqual(imgInfo(pic('lossless')), { ct: 'image/webp', w: 64, h: 36 });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 64, 0, 0, 0, 36, 8, 2, 0, 0, 0]);
  assert.equal(imgInfo(png), null, 'PNG');
  assert.equal(imgInfo(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')), null, 'SVG');
  assert.equal(imgInfo(pic('jpeg').slice(0, 200)), null, 'a JPEG cut short before its frame');
  const a = pic('webp'); a[20] |= 0x02; assert.equal(imgInfo(a).anim, true, 'an animated WebP is marked');
});

await test('stripMeta: a JPEG loses EXIF (the GPS block), XMP and its comment; its picture data stays byte for byte', async () => {
  const j = pic('jpeg'); assert.ok(has(j, 'TestCam') && has(j, 'GPS 25N') && has(j, 'secret comment'), 'the fixture has them');
  const s = stripMeta(j);
  for (const t of ['TestCam', 'Model-X', 'GPS 25N', 'secret comment', 'Exif']) assert.equal(has(s, t), false, t);
  assert.equal(s[0], 0xff); assert.equal(s[1], 0xd8); assert.ok(has(s, 'JFIF'), 'APP0 JFIF kept');
  assert.deepEqual(imgInfo(s), imgInfo(j));
  const sos = (b) => { for (let i = 0; i < b.length - 1; i++) if (b[i] === 0xff && b[i + 1] === 0xda) return i; return -1; };
  assert.deepEqual(Buffer.from(s.subarray(sos(s))), Buffer.from(j.subarray(sos(j))), 'from the scan on, the same bytes');
  assert.ok(s.length < j.length);
  assert.deepEqual(Buffer.from(stripMeta(s)), Buffer.from(s), 'a clean JPEG comes back the same');
});

await test('stripMeta: a WebP loses its EXIF and XMP chunks and the flags that said so; RIFF size right; VP8 data the same', async () => {
  const w = pic('webp'); assert.ok(has(w, 'TestCam') && has(w, 'GPS 25N'));
  assert.ok(w[20] & 0x0c, 'the fixture flags EXIF and XMP');
  const s = stripMeta(w);
  for (const t of ['TestCam', 'GPS 25N', 'EXIF', 'XMP ']) assert.equal(has(s, t), false, t);
  assert.equal(s[20] & 0x0c, 0, 'VP8X flags cleared');
  assert.equal(Buffer.from(s).readUInt32LE(4), s.length - 8, 'RIFF size');
  assert.deepEqual(imgInfo(s), imgInfo(w));
  const vp8 = (b) => { const B = Buffer.from(b), i = B.indexOf('VP8 '); return B.subarray(i, i + 8 + B.readUInt32LE(i + 4)); };
  assert.deepEqual(vp8(s), vp8(w), 'the picture chunk is the same');
  assert.deepEqual(Buffer.from(stripMeta(pic('twebp'))), Buffer.from(pic('twebp')), 'a plain VP8 WebP comes back the same');
});

/* ================= the routes ================= */
await test('routes: PHOTO_ROUTE takes the list, del and the picture links, nothing else', async () => {
  for (const p of ['/api/efb/photos', '/api/efb/photos/', '/api/efb/photos/del', '/api/efb/photos/i/AbCdEfGhIjKlMn_-/f', '/api/efb/photos/i/AbCdEfGhIjKlMn_-/t']) assert.ok(PHOTO_ROUTE.test(p), p);
  for (const p of ['/api/efb/photosx', '/api/efb/photos/i/short/f', '/api/efb/photos/i/AbCdEfGhIjKlMn_-/x', '/api/efb/photos/up', '/api/efb/photos/i/AbCdEfGhIjKlMn_-/f/x']) assert.equal(PHOTO_ROUTE.test(p), false, p);
});

let UP;
await test('upload: signed in only; a JPEG photo and a WebP thumbnail are kept without their metadata, with a clean caption', async () => {
  const { env, r2 } = mkEnv(); UP = { env, r2 };
  assert.equal((await call(env, upReq(pic('jpeg'), pic('twebp'), 'x'), null)).status, 401);
  const r = await call(env, upReq(pic('jpeg'), pic('twebp'), '  Sunset over\nRJTT \u0007 runway 34R  '), ME);
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://koz8738.com');
  const p = (await r.json()).photo;
  assert.match(p.id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(p.u, 'PAW0006'); assert.equal(p.n, 'Test Pilot'); assert.equal(p.cap, 'Sunset over RJTT runway 34R');
  assert.equal(p.w, 64); assert.equal(p.h, 36); assert.equal(p.tw, 32); assert.equal(p.th, 18); assert.equal(p.mine, true);
  const f = r2.get('photos/' + p.id + '/f'), t = r2.get('photos/' + p.id + '/t');
  assert.equal(f.ct, 'image/jpeg'); assert.equal(t.ct, 'image/webp');
  for (const s of ['TestCam', 'GPS 25N', 'secret comment']) assert.equal(has(f.v, s), false, 'kept photo: ' + s);
  assert.match(p.tu, new RegExp('^' + ORIGIN + '/api/efb/photos/i/' + p.id + '/t\\?e=\\d+&s=[\\w-]{32}$'));
  assert.match(p.fu, new RegExp('^' + ORIGIN + '/api/efb/photos/i/' + p.id + '/f\\?e=\\d+&s=[\\w-]{32}$'));
  UP.p = p;
  const long = await call(env, upReq(pic('jpeg'), pic('twebp'), 'é'.repeat(260)), ME);
  assert.equal([...(await long.json()).photo.cap].length, PHOTO_LIMITS.cap, 'a caption is cut at 200 characters');
});

await test('upload: what is refused, and nothing kept when it is', async () => {
  const { env, r2 } = mkEnv();
  const st = async (req, want, re) => { const r = await call(env, req, ME), j = await r.json(); assert.equal(r.status, want, JSON.stringify(j)); if (re) assert.match(j.error, re); };
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 64, 0, 0, 0, 36, 8, 2, 0, 0, 0]);
  await st(upReq(png, pic('twebp')), 415, /JPEG or WebP/);
  await st(upReq(pic('jpeg'), null), 400, /both/);
  await st(upReq(pic('jpeg'), pic('jpeg')), 200);   /* a thumbnail the size of the photo is fine */
  await st(upReq(pic('lossless'), pic('tjpeg'), '', ['image/webp', 'image/jpeg']), 200);   /* a lossless WebP, a JPEG thumbnail */
  /* a thumbnail of another shape */
  const sq = pic('tjpeg'); { const b = Buffer.from(sq.buffer, sq.byteOffset, sq.length); const i = b.indexOf(Buffer.from([0xff, 0xc0])); b.writeUInt16BE(32, i + 5); b.writeUInt16BE(32, i + 7); }
  await st(upReq(pic('jpeg'), sq), 400, /not of this photo/);
  /* a photo larger than 4096 px on its long side (its frame says 5000 × 2813) */
  const big = pic('jpeg'); { const b = Buffer.from(big.buffer, big.byteOffset, big.length); const i = b.indexOf(Buffer.from([0xff, 0xc0])); b.writeUInt16BE(2813, i + 5); b.writeUInt16BE(5000, i + 7); }
  await st(upReq(big, pic('twebp')), 400, /4096/);
  /* an animated WebP */
  const anim = pic('webp'); anim[20] |= 0x02;
  await st(upReq(anim, pic('twebp'), '', ['image/webp', 'image/webp']), 415, /Moving/);
  await st(new Request(ORIGIN + '/api/efb/photos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), 415);
  await st(new Request(ORIGIN + '/api/efb/photos', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': String(14 * 1048576) }, body: 'x' }), 413);
  const kept = [...r2.keys()].filter((k) => k.endsWith('/f')).length;
  assert.equal(kept, 2, 'only the two uploads that were taken are kept (' + kept + ')');
});

await test('the list: newest first, mine or everyone\'s, with signed links and what the pilot has used', async () => {
  const { env } = UP;
  const r = await call(env, get(), ME), j = await r.json();
  assert.equal(r.status, 200); assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.equal(j.photos.length, 2); assert.equal(j.total, 2); assert.equal(j.next, null);
  assert.ok(j.photos[0].t > j.photos[1].t, 'newest first'); assert.equal(j.photos[1].id, UP.p.id);
  assert.deepEqual(j.me, { day: 2, dayMax: 30, total: 2, totalMax: 300 });
  const o = await (await call(env, get(), OTHER)).json();
  assert.equal(o.photos.every((p) => p.mine === false), true, 'another pilot sees them, not as theirs');
  assert.equal((await (await call(env, get('?mine=1'), OTHER)).json()).photos.length, 0);
  assert.equal((await (await call(env, get('?mine=1'), ME)).json()).photos.length, 2);
});

await test('the pictures: by signed link only, the right one, until it runs out; download; the same link all day', async () => {
  const { env, r2 } = UP, p = UP.p;
  let r = await img(env, p.fu);
  assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await body(r)), Buffer.from(r2.get('photos/' + p.id + '/f').v));
  assert.match(r.headers.get('Cache-Control'), /^private, max-age=\d+$/);
  assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
  r = await img(env, p.tu); assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Type'), 'image/webp');
  /* the thumbnail's signature on the photo, a changed signature, a changed expiry, no signature */
  const u = new URL(p.fu), t = new URL(p.tu);
  assert.equal((await img(env, p.fu.replace(u.searchParams.get('s'), t.searchParams.get('s')))).status, 403, 'the other picture\'s signature');
  const s = u.searchParams.get('s'); assert.equal((await img(env, p.fu.replace(s, (s[0] === 'A' ? 'B' : 'A') + s.slice(1)))).status, 403, 'changed');
  assert.equal((await img(env, p.fu.replace('e=' + u.searchParams.get('e'), 'e=' + (+u.searchParams.get('e') + 86400000)))).status, 403, 'a later expiry');
  assert.equal((await img(env, ORIGIN + '/api/efb/photos/i/' + p.id + '/f')).status, 403, 'no signature');
  r = await img(env, p.fu + '&dl=1'); assert.match(r.headers.get('Content-Disposition'), /^attachment; filename="polaris-photo-[\w-]{16}\.jpg"$/);
  r = await img(env, p.fu, { headers: { 'If-None-Match': r2.get('photos/' + p.id + '/f').etag } }); assert.equal(r.status, 304);
  assert.equal((await img(env, p.fu, { method: 'POST' })).status, 405);
  /* the link is the same all day (UTC), works to the end of the next day, and then not */
  const e = +u.searchParams.get('e'); assert.equal(e, Date.UTC(2026, 11, 10)); assert.equal(linkExpiry(Date.UTC(2026, 11, 8, 23, 59)), e);
  const was = NOW; NOW = Date.UTC(2026, 11, 9, 23, 59); assert.equal((await img(env, p.fu)).status, 200, 'still good the next evening');
  NOW = Date.UTC(2026, 11, 10, 0, 0, 1); assert.equal((await img(env, p.fu)).status, 403, 'run out'); NOW = was;
});

await test('deleting: only the pilot\'s own photo; its pictures go at once; then it is not there', async () => {
  const { env, r2 } = UP, id = UP.p.id;
  let r = await call(env, del(id), OTHER); assert.equal(r.status, 403); assert.match((await r.json()).error, /only your own/);
  assert.ok(r2.has('photos/' + id + '/f'));
  r = await call(env, del(id), ME); assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, id });
  assert.equal(r2.has('photos/' + id + '/f') || r2.has('photos/' + id + '/t'), false);
  assert.equal((await call(env, del(id), ME)).status, 404);
  assert.equal((await img(env, UP.p.fu)).status, 404);
  assert.equal((await (await call(env, get(), ME)).json()).photos.some((p) => p.id === id), false);
  assert.equal((await call(env, new Request(ORIGIN + '/api/efb/photos/del', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"../x"}' }), ME)).status, 400);
  assert.equal((await call(env, new Request(ORIGIN + '/api/efb/photos/del', { method: 'POST', body: 'id=x' }), ME)).status, 415);
});

/* ================= the album's limits and pages ================= */
await test('limits: 30 uploads a pilot in 24 hours (deleting does not give them back), 300 photos a pilot, the album\'s size', async () => {
  const al = new PhotoAlbum({ storage: { sql: mkSql() } });
  for (let i = 0; i < 30; i++) { NOW += 1000; al.call({ op: 'add', p: rowOf('PAW0006') }); }
  assert.throws(() => al.call({ op: 'add', p: rowOf('PAW0006') }), (e) => e.status === 429 && /30 photos in the last 24 hours/.test(e.message));
  assert.doesNotThrow(() => al.call({ op: 'add', p: rowOf('PAW0100') }), 'another pilot is not held up');
  const mine = al.call({ op: 'list', u: 'PAW0006', n: 100 }).photos;
  for (const p of mine.slice(0, 5)) al.call({ op: 'del', id: p.id, u: 'PAW0006' });
  assert.throws(() => al.call({ op: 'room', u: 'PAW0006' }), (e) => e.status === 429, 'deleting does not give uploads back');
  assert.deepEqual(al.call({ op: 'room', u: 'PAW0006', check: false }).me, { day: 30, dayMax: 30, total: 25, totalMax: 300 });
  NOW += 86_400_000 + 1; assert.doesNotThrow(() => al.call({ op: 'room', u: 'PAW0006' }), 'a day later');
  assert.equal(al.one('SELECT COUNT(*) AS n FROM up').n, 31, 'kept two days');
  NOW += 2 * 86_400_000; al.call({ op: 'room', u: 'PAW0006', check: false }); assert.equal(al.one('SELECT COUNT(*) AS n FROM up').n, 0, 'then let go');
  const L = { ...PHOTO_LIMITS };
  try {
    PHOTO_LIMITS.pilot = 26; al.call({ op: 'add', p: rowOf('PAW0006') });
    assert.throws(() => al.call({ op: 'add', p: rowOf('PAW0006') }), (e) => e.status === 429 && /26 photos, the most a pilot can keep/.test(e.message));
    PHOTO_LIMITS.pilot = 300; PHOTO_LIMITS.album = 27;
    assert.throws(() => al.call({ op: 'add', p: rowOf('PAW0200') }), (e) => e.status === 507 && /album is full/.test(e.message));
  } finally { Object.assign(PHOTO_LIMITS, L); }
  assert.throws(() => al.call({ op: 'add', p: { ...rowOf('PAW0006'), id: 'short' } }), (e) => e.status === 400);
  assert.throws(() => al.call({ op: 'add', p: { ...rowOf('PAW 6') } }), (e) => e.status === 400);
});

await test('pages: 100 photos, 48 a page, newest first, no photo twice or missed; two at the same moment keep their order', async () => {
  const al = new PhotoAlbum({ storage: { sql: mkSql() } }), ids = [], day = PHOTO_LIMITS.day;
  /* the clock stands still: the album's own clock still never repeats a time */
  try { PHOTO_LIMITS.day = 1000; for (let i = 0; i < 100; i++) ids.push(al.call({ op: 'add', p: rowOf(i % 2 ? 'PAW0006' : 'PAW0100') }).photo.id); }
  finally { PHOTO_LIMITS.day = day; }
  const seen = []; let before = '', pages = 0;
  do { const L = al.call({ op: 'list', before, n: 48 }); assert.equal(L.total, 100); seen.push(...L.photos.map((p) => p.id)); before = L.next || ''; pages++; } while (before && pages < 5);
  assert.equal(pages, 3); assert.deepEqual(seen, ids.slice().reverse());
  const ts = al.rows('SELECT t FROM photo').map((r) => r.t); assert.equal(new Set(ts).size, 100, 'every photo its own time');
  assert.equal(al.call({ op: 'list', u: 'paw0006', n: 100 }).photos.length, 50, 'by pilot, any case');
  assert.equal(al.call({ op: 'list', before: 'x.y', n: 10 }).photos[0].id, ids[99], 'a bad cursor is the first page');
});

/* ================= staff ================= */
await test('admin: the list with links and sizes; Take down deletes the pictures, keeps the row with who and why; JSON only', async () => {
  const { env, r2 } = mkEnv();
  const p = (await (await call(env, upReq(pic('jpeg'), pic('twebp'), 'Final approach'), ME)).json()).photo;
  const A = (path, init) => { const req = new Request(ORIGIN + path, init); const u = new URL(req.url); return photosAdmin(req, u, u.pathname, env, 'ops@polaris.test'); };
  let j = await (await A('/admin/api/photos')).json();
  assert.equal(j.photos.length, 1); assert.equal(j.photos[0].bytes, r2.get('photos/' + p.id + '/f').v.length); assert.ok(j.photos[0].tu && j.photos[0].fu);
  assert.equal(j.photos[0].mine, undefined); assert.equal(j.limits.day, 30);
  assert.equal((await A('/admin/api/photos/down', { method: 'POST', body: JSON.stringify({ id: p.id }) })).status, 415);
  const r = await A('/admin/api/photos/down', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id, why: 'Real-world\nphoto, not a simulator' }) });
  assert.equal(r.status, 200); const d = (await r.json()).photo;
  assert.equal(d.gby, 'ops@polaris.test'); assert.equal(d.gwhy, 'Real-world photo, not a simulator'); assert.equal(d.gone, NOW);
  assert.equal(r2.has('photos/' + p.id + '/f') || r2.has('photos/' + p.id + '/t'), false, 'the pictures are deleted');
  assert.equal((await (await call(env, get(), ME)).json()).photos.length, 0, 'gone from the pilots\' album');
  assert.equal((await call(env, del(p.id), ME)).status, 404, 'the pilot cannot delete it again');
  j = await (await A('/admin/api/photos?gone=1')).json();
  assert.equal(j.photos.length, 1); assert.equal(j.photos[0].cap, 'Final approach'); assert.equal(j.photos[0].tu, undefined, 'no links to deleted pictures');
  assert.equal((await A('/admin/api/photos?u=PAW0006')).status, 200);
  assert.equal((await (await A('/admin/api/photos/down', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id }) })).json()).ok, true, 'twice is fine');
  assert.equal((await A('/admin/api/photos/down', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'nope' }) })).status, 400);
});

await test('not set up: no Durable Object or no bucket answers 503, never a crash', async () => {
  const { env } = mkEnv();
  assert.equal((await call({ ...env, PHOTOS: undefined }, get(), ME)).status, 503);
  assert.equal((await call({ ...env, CHARTS: undefined }, upReq(pic('jpeg'), pic('twebp')), ME)).status, 503);
  const broken = { ...env, PHOTOS: { idFromName: (x) => x, get: () => ({ fetch: async () => { throw new Error('down'); } }) } };
  const r = await call(broken, get(), ME); assert.equal(r.status, 503); assert.match((await r.json()).error, /not available/);
});

/* ================= the wiring ================= */
await test('wiring: index.js routes Photos and exports PhotoAlbum; wrangler.toml binds PHOTOS with its migration; the admin knows the page', async () => {
  const idx = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(idx, /export \{ PhotoAlbum \} from '\.\/photos\.js';/);
  assert.match(idx, /if \(PHOTO_ROUTE\.test\(new URL\(req\.url\)\.pathname\)\)/);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /name = "PHOTOS"\nclass_name = "PhotoAlbum"/);
  assert.match(toml, /tag = "photos-v1"\nnew_sqlite_classes = \["PhotoAlbum"\]/);
  const { ROLE_PAGES, ROLE_ACTS, ACT_PAGES } = await import('../src/mail.js');
  assert.ok(ROLE_PAGES.includes('photos')); assert.ok(ROLE_ACTS.includes('photos')); assert.deepEqual(ACT_PAGES.photos, ['photos']);
  const { ADMIN_HTML } = await import('../src/admin.js');
  assert.match(ADMIN_HTML, /\["photos","Photos"\]/); assert.match(ADMIN_HTML, /photos:"photos"/); assert.match(ADMIN_HTML, /<main id="photos" hidden>/);
  assert.match(ADMIN_HTML, /html\.no-p-photos \.side a\[data-tab="photos"\]/); assert.match(ADMIN_HTML, /html\.no-a-photos :is\(\[data-padown\],\.pa-ask\)/);
  const { PRIVACY_HTML } = await import('../src/privacy.js');
  assert.match(PRIVACY_HTML, /<section id="photos"><h2>Photos<\/h2>/); assert.match(PRIVACY_HTML, /href="#photos"/);
});

console.warn = realWarn;
console.log(passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));

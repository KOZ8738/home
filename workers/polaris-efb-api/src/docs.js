/* ---------- Polaris documents ----------
   Company manuals, SOPs and notices as PDF files. Staff put them on /admin (Documents tab, behind Cloudflare Access);
   every signed-in pilot sees them in the EFB (Flight › Documents › Polaris Airways) and can keep them on the device to
   read offline. A file is kept in KV in pieces of up to 8 MB (one KV value holds 25 MB at most, and a request body
   should stay small), uploaded one piece per request and checked when the upload is finished. The admin page makes a
   small JPEG of the first page (the cover) in the browser. Links to a file or a cover carry a short signature that
   lasts 6 to 12 hours, as mail attachments do, because an <img> or a new tab cannot send the sign-in. Replacing a file
   makes a new version (v); the old version's pieces are deleted once the new one is in.

   A document can ask pilots to confirm they have read it (ack): the EFB shows "I have read it" in the viewer, and the
   admin lists who has and who has not, for the version now published. The receipts are kept in the crew Durable
   Object (crew.js, docAck), not in KV, so a tap is not a KV write.

   KV (STORE):  docs:v1:index           -> [{ id, title, folder, rev, name, size, pages, v, n, cover, ack, t, by, up, upBy, ed, edBy, ver, upId }]
                docs:v1:f:<id>:<v>:<up>:<i> -> piece i of version v of the file, sent by upload up (upId on the document)
                                           (docs:v1:f:<id>:<v>:<i>: an upload with no id, from a page from before Dec 2026)
                                           KV metadata { s: bytes, t: when, up }
                docs:v1:c:<id>:<v>      -> the cover (JPEG; KV metadata { t: when })
   Two staff replacing one document at once both send version v: each upload's pieces have keys of their own, so a
   late piece of the one that lost never lands on the pieces of the one in use. Pieces and covers no longer in the
   index are deleted once KV's copy of the index has the change too (the pilots' side reads that copy); until then the
   sweep takes them later, and never one that either the ledger's index or KV's still names.
   The index is changed through the ops ledger (ledger.js, its "doc:docs" object, Dec 2026), one change after another,
   so two staff saving at once, or the page's cover arriving while someone renames the document, never write the
   index back without the other's change; KV keeps the copy the pilots' side reads. /admin reads the ledger's (KV can
   be a minute behind). ver (a document's last change, ms) is what the editor opened: a save that sends it as base
   while the document has changed since is refused (409, with the document as it is now), so nobody saves over a
   change they never saw. A cover added later (the page draws it after the upload) is not a change of that kind. */

import { crew } from './crew.js';
import { docEdit, docView, hasLedger } from './ledger.js';

class DocError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; if (extra) Object.assign(this, extra); } }
export const DOC_PIECE = 8 * 1024 * 1024;
const FILE_MAX = 100 * 1024 * 1024, TOTAL_MAX = 700 * 1024 * 1024, COVER_MAX = 400 * 1024, DOCS_MAX = 300;
const LINK_MS = 6 * 3600_000;
const IDX = 'docs:v1:index';
const fKey = (id, v, i, up) => 'docs:v1:f:' + id + ':' + v + ':' + (up ? up + ':' : '') + i;
const fPre = (id, v) => 'docs:v1:f:' + id + ':' + (v == null ? '' : v + ':');
/* a piece's key -> { id, v, up ('' none), i } */
const pOf = (name) => { const p = name.split(':'); return p.length >= 7 ? { id: p[3], v: +p[4], up: p[5], i: +p[6] } : { id: p[3], v: +p[4], up: '', i: +p[5] }; };
/* which upload's pieces a document reads: id, version and upload id */
const liveOf = (d) => d.id + ':' + d.v + ':' + (d.upId || '');
const cKey = (id, v) => 'docs:v1:c:' + id + ':' + v;
const okId = (s) => /^[a-z0-9]{8,24}$/.test(String(s || ''));
/* an upload's own id (the page makes one per file it sends): its pieces carry it, so two uploads of one document at
   once cannot finish with each other's pieces */
const okUp = (s) => /^[a-z0-9]{8,24}$/.test(String(s || ''));
const DOCS_DOWN = 'Polaris documents are temporarily unavailable; please try again';
const STALE = 'Someone else changed this document since you opened it. Reload it to see their change, then make yours again.';
/* a document's version for the editor: its last change (one saved before Dec 2026 has none: the time of its last one) */
const verOf = (d) => +(d && (d.ver || d.ed || d.up || d.t)) || 0;
const withVer = (d) => ({ ...d, ver: verOf(d) });
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const fileName = (s) => String(s || 'document.pdf').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'document.pdf';

/* ---- storage ---- */
let mem = null; // { at, list } a short cache for the pilots' list
const coll = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
/* a storage error is an error (500), never an empty list: an empty list would take the documents off every pilot's device */
async function readIndex(kv) { const v = await kv.get(IDX, 'json'); return Array.isArray(v) ? v : []; }
/* the index as /admin sees it: the ledger's (fresh), else KV's (fresh only without the ledger, where KV is all there is) */
async function adminIndex(env) {
  if (!hasLedger(env)) return { list: await readIndex(env.STORE), fresh: true };
  const { v, fresh } = await docView(env, 'docs', { Err: DocError, msg: DOCS_DOWN });
  return { list: Array.isArray(v[IDX]) ? v[IDX] : [], fresh };
}
/* a change to the index, through the ledger: fn(list) -> { list?, ...answer } (no list: nothing to change), made again
   on the newer index when another change beat it there, so it only works out the change (writes nothing itself) */
async function idxEdit(env, fn) {
  const r = await docEdit(env, 'docs', async (v) => {
    const out = await fn((v[IDX] || []).slice());
    if (out && out.list) out.put = { [IDX]: out.list.sort((a, b) => coll.compare(a.folder || '', b.folder || '') || coll.compare(a.title || '', b.title || '')) };
    return out;
  }, { Err: DocError, msg: DOCS_DOWN });
  mem = null; return r;
}
async function keysOf(kv, prefix) {
  const out = []; let cursor;
  do { const r = await kv.list({ prefix, cursor }); out.push(...r.keys); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
async function dropKeys(kv, keys) { for (const k of keys) await kv.delete(k.name); }
/* the bytes of uploads not finished (or left half way, until sweep takes them), apart from this one's own earlier try
   (id, v, up: its pieces are written over): they count against TOTAL_MAX too (P2, Nov 2026), so uploads that never
   finish cannot fill KV. -> { other, own }: own, the bytes of this upload's pieces already here other than piece i
   (which the one now sent replaces) */
async function pendingBytes(kv, list, id, v, i, up) {
  const live = new Set(list.map(liveOf)); let other = 0, own = 0;
  for (const k of await keysOf(kv, 'docs:v1:f:')) {
    const p = pOf(k.name), s = (k.metadata && +k.metadata.s) || 0;
    if (live.has(p.id + ':' + p.v + ':' + p.up)) continue;
    if (p.id === id && p.v === v && p.up === (up || '')) { if (p.i !== i) own += s; continue; }
    other += s;
  }
  return { other, own };
}
/* an error's message: one of ours as it is; anything else (a bug) logged and said in plain words */
const errMsg = (e) => { if (e && e.status && e.message) return e.message; console.warn('[docs]', (e && e.stack) || e); return 'Something went wrong on the server. Please try again.'; };

/* the file, piece after piece, as one response */
function fileResponse(kv, d, headers) {
  let i = 0;
  const body = new ReadableStream({
    async pull(ctl) {
      if (i >= d.n) { ctl.close(); return; }
      const buf = await kv.get(fKey(d.id, d.v, i++, d.upId), 'arrayBuffer');
      if (!buf) { ctl.error(new Error('A piece of this document is missing')); return; }
      ctl.enqueue(new Uint8Array(buf));
    },
  });
  let out = body;
  /* on Cloudflare: a known length, so the EFB can show how far a download has come */
  if (typeof FixedLengthStream === 'function') { const fl = new FixedLengthStream(d.size); body.pipeTo(fl.writable).catch(() => {}); out = fl.readable; }
  return new Response(out, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="' + fileName(d.name) + '"', 'X-Doc-Size': String(d.size), 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers } });
}

/* ---- pilots (the EFB) ---- */
/* GET /api/efb/docs: every document, with a signed link for its file and cover */
export async function docsPublic(req, env, h, sess, linkSig) {
  const kv = env && env.STORE; if (!kv) throw new DocError(503, 'Storage is not set up');
  if (!sess) throw new DocError(401, 'Sign in to see Polaris documents');
  if (!mem || Date.now() - mem.at > 20000) mem = { at: Date.now(), list: await readIndex(kv) };
  /* links good until the end of the next 6-hour block, so they stay the same between checks */
  const e = (Math.floor(Date.now() / LINK_MS) + 2) * LINK_MS, docs = [];
  /* the version of each document this pilot confirmed reading, when one asks for it */
  let mine = {};
  if (mem.list.some((d) => d.ack)) { try { mine = (await crew(env, { op: 'docAcks', u: sess.u })).acks || {}; } catch (er) { mine = {}; } }
  for (const d of mem.list) {
    const r = d.ack && mine[d.id] && mine[d.id][sess.u];
    docs.push({ id: d.id, title: d.title, folder: d.folder || '', rev: d.rev || '', name: d.name || '', size: d.size || 0, pages: d.pages || 0, v: d.v, up: d.up || d.t || 0, cover: !!d.cover, e, k: await linkSig(env, 'doc:' + d.id + ':' + d.v + ':' + e),
      ...(d.ack ? { ack: true, read: r ? r.v : 0, readAt: r ? r.t : 0 } : {}) });
  }
  const raw = JSON.stringify(docs); let hsh = 2166136261;
  for (let i = 0; i < raw.length; i++) { hsh ^= raw.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0; }
  const tag = '"d-' + hsh.toString(36) + '"';
  if ((req.headers.get('If-None-Match') || '') === tag) return new Response(null, { status: 304, headers: { ...h, ETag: tag, 'Cache-Control': 'no-cache' } });
  return new Response(JSON.stringify({ docs, at: new Date().toISOString() }), { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag } });
}
async function linkDoc(url, env, linkSig) {
  const id = String(url.searchParams.get('id') || ''), v = +url.searchParams.get('v') || 0, e = +url.searchParams.get('e') || 0, k = String(url.searchParams.get('k') || '');
  if (!okId(id) || !(v > 0) || !(e > Date.now()) || !k || k !== await linkSig(env, 'doc:' + id + ':' + v + ':' + e)) throw new DocError(401, 'This document link has expired. Open Documents in the EFB again.');
  return { id, v };
}
/* POST /api/efb/docs/ack { id, v }: the signed-in pilot has read this version of a document that asks for it */
export async function docAckPublic(req, env, h, sess) {
  const res = (b, s) => jsonRes(b, s || 200, h);
  try {
    if (!sess) throw new DocError(401, 'Sign in to confirm documents');
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new DocError(415, 'Send JSON');
    let b; try { b = await req.json(); } catch (er) { throw new DocError(400, 'Bad body'); }
    const kv = env && env.STORE; if (!kv) throw new DocError(503, 'Storage is not set up');
    const d = (await readIndex(kv)).find((x) => x.id === String(b.id || ''));
    if (!d) throw new DocError(404, 'That document no longer exists');
    if (!d.ack) throw new DocError(400, 'This document does not ask for a confirmation');
    if (+b.v !== d.v) throw new DocError(409, 'A newer version of this document is out. Open it again to read that one.');
    return res(await crew(env, { op: 'docAck', id: d.id, u: sess.u, v: d.v }));
  } catch (er) { return res({ error: er.message || 'Error' }, er.status || 500); }
}
/* GET /api/efb/doc-file?id=&v=&e=&k=: the PDF */
export async function docFile(url, env, h, linkSig) {
  const kv = env && env.STORE; if (!kv) throw new DocError(503, 'Storage is not set up');
  const { id, v } = await linkDoc(url, env, linkSig);
  const d = (await readIndex(kv)).find((x) => x.id === id);
  if (!d) throw new DocError(404, 'This document has been removed');
  if (d.v !== v) throw new DocError(410, 'There is a newer version of this document. Refresh Documents to get it.');
  return fileResponse(kv, d, h);
}
/* GET /api/efb/doc-cover?id=&v=&e=&k=: the first page, small */
export async function docCover(url, env, h, linkSig) {
  const kv = env && env.STORE; if (!kv) throw new DocError(503, 'Storage is not set up');
  const { id, v } = await linkDoc(url, env, linkSig);
  const buf = await kv.get(cKey(id, v), 'arrayBuffer');
  if (!buf) throw new DocError(404, 'No cover');
  return new Response(buf, { status: 200, headers: { ...h, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
}

/* ---- /admin (the caller checked Cloudflare Access; who = the staff member's email) ---- */
let swept = 0;
const SWEEP_AGE = 86400_000;
/* pieces and covers that no document uses (an upload left half way, an old version whose deletion waited for KV's
   copy), a day old or more: at most once an hour. Only on the word of a fresh index (the ledger's), and never what
   KV's copy of the index still names either (pilots read that one; it may not have a replace or a delete yet). The
   day's wait keeps what an upload under way wrote meanwhile (its pieces and its cover are new). A cover kept before
   covers carried their time has none: it is given one now, and goes a day later if still unused */
async function sweep(kv, list, fresh) {
  if (!fresh || Date.now() - swept < 3600_000) return; swept = Date.now();
  const both = [...list, ...(await readIndex(kv))], live = new Set(both.map(liveOf)), liveC = new Set(both.map((d) => d.id + ':' + d.v)), old = Date.now() - SWEEP_AGE;
  for (const k of await keysOf(kv, 'docs:v1:f:')) {
    const p = pOf(k.name);
    if (!live.has(p.id + ':' + p.v + ':' + p.up) && (!k.metadata || !(k.metadata.t > old))) await kv.delete(k.name);
  }
  for (const k of await keysOf(kv, 'docs:v1:c:')) {
    const p = k.name.split(':'), t = k.metadata && +k.metadata.t; // docs v1 c id v
    if (liveC.has(p[3] + ':' + p[4]) || t > old) continue;
    if (!t) { const buf = await kv.get(k.name, 'arrayBuffer'); if (buf) await kv.put(k.name, buf, { metadata: { t: Date.now() } }); continue; }
    await kv.delete(k.name);
  }
}
const vOfKey = (k) => +k.name.split(':')[4];   // docs v1 f|c id v …
export async function docsAdmin(req, url, path, env, who, ctx) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    /* the list, with how much room is used; each document with its ver (what an edit sends back as base) */
    if (path === '/admin/api/docs' && req.method === 'GET') {
      const { list, fresh } = await adminIndex(env), used = list.reduce((s, d) => s + (d.size || 0), 0);
      const p = sweep(kv, list, fresh).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(p);
      /* who confirmed reading which version ({ [id]: { [pilot]: { v, t } } }) */
      let acks = {}, acksErr = '';
      if (list.some((d) => d.ack)) { try { acks = (await crew(env, { op: 'docAcks' })).acks || {}; } catch (er) { acksErr = 'Read confirmations are not available right now: ' + er.message; } }
      return jsonRes({ docs: list.map(withVer), used, max: TOTAL_MAX, fileMax: FILE_MAX, piece: DOC_PIECE, count: list.length, countMax: DOCS_MAX, acks, acksErr });
    }
    /* one piece of a file being uploaded: raw bytes (a form on another site cannot send this type). ?id=&v=&i=&size=
       and up= (the upload's own id, optional for a page from before Dec 2026) */
    if (path === '/admin/api/docs/piece' && req.method === 'POST') {
      if (!/^application\/octet-stream\b/i.test(req.headers.get('Content-Type') || '')) throw new DocError(415, 'Send the file as application/octet-stream');
      const id = String(url.searchParams.get('id') || ''), v = +url.searchParams.get('v'), i = +url.searchParams.get('i'), size = +url.searchParams.get('size'), up = url.searchParams.get('up');
      if (!okId(id) || !Number.isInteger(v) || v < 1 || v > 1e6 || !Number.isInteger(i) || i < 0 || i >= Math.ceil(FILE_MAX / DOC_PIECE) || (up != null && !okUp(up))) throw new DocError(400, 'Bad upload');
      if (!(size > 0)) throw new DocError(400, 'Bad upload: the file size is missing');
      if (size > FILE_MAX) throw new DocError(413, 'This file is larger than ' + Math.round(FILE_MAX / 1048576) + ' MB');
      if (i >= Math.ceil(size / DOC_PIECE)) throw new DocError(400, 'Bad upload: this file has fewer pieces');
      if (+(req.headers.get('Content-Length') || 0) > DOC_PIECE) throw new DocError(413, 'This piece is too large');
      const { list, fresh } = await adminIndex(env), old = list.find((d) => d.id === id);
      if (old && v <= old.v) throw new DocError(409, 'This document changed meanwhile. Reload the page and try again.');
      if (!old && list.length >= DOCS_MAX) throw new DocError(400, 'There are already ' + DOCS_MAX + ' documents. Delete some first.');
      /* an upload starting: the pieces left half way a day ago or more go first (at most once an hour) */
      if (i === 0) await sweep(kv, list, fresh).catch((e) => console.warn('[docs sweep]', e && e.message));
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) throw new DocError(400, 'This piece is empty');
      if (buf.byteLength > DOC_PIECE) throw new DocError(413, 'This piece is too large');
      if (i === 0 && new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength))) !== '%PDF-') throw new DocError(400, 'This is not a PDF file');
      /* the room, counted for every piece (not only the first: a piece can come without one before it), with the
         uploads still under way, and this one as the larger of the size it says and what it has sent */
      const used = list.filter((d) => d.id !== id).reduce((s, d) => s + (d.size || 0), 0), { other: pend, own } = await pendingBytes(kv, list, id, v, i, up);
      if (used + pend + Math.max(size, own + buf.byteLength) > TOTAL_MAX) throw new DocError(413, 'Not enough room: ' + Math.round(used / 1048576) + ' of ' + Math.round(TOTAL_MAX / 1048576) + ' MB are used' + (pend ? ', and ' + Math.max(1, Math.round(pend / 1048576)) + ' MB by uploads not finished yet' : '') + '. Delete or replace a document first' + (pend ? ', or try again tomorrow' : '') + '.');
      /* under this upload's own key (up): never over the pieces of another upload of the same version */
      await kv.put(fKey(id, v, i, up), buf, { metadata: { s: buf.byteLength, t: Date.now(), ...(up ? { up } : {}) } });
      return jsonRes({ ok: true, i, s: buf.byteLength });
    }
    /* finish an upload (file), or change the title, folder or revision of a document. base: the document's ver as the
       page opened it (409 with current when it has changed since) */
    if (path === '/admin/api/docs' && req.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) throw new DocError(415, 'Send JSON');
      let b; try { b = await req.json(); } catch (e) { throw new DocError(400, 'Bad body'); }
      const id = String(b.id || '');
      if (!okId(id)) throw new DocError(400, 'Bad document id');
      const title = clean(b.title, 120); if (!title) throw new DocError(400, 'Give the document a title');
      const base = b.base == null ? null : +b.base;
      /* the file's pieces, checked before the index is changed (KV only: nothing in the index yet points at them) */
      let F = null;
      if (b.file) {
        const f = b.file, v = +f.v, size = +f.size, n = +f.n, up = f.up == null ? null : String(f.up);
        if (!Number.isInteger(v) || v < 1) throw new DocError(409, 'This document changed meanwhile. Reload the page and try again.');
        if (!(size > 0 && size <= FILE_MAX) || n !== Math.ceil(size / DOC_PIECE)) throw new DocError(400, 'Bad file size');
        if (up != null && !okUp(up)) throw new DocError(400, 'Bad upload');
        /* this upload's pieces only (its up; none: the keys of a page from before) */
        const all = (await keysOf(kv, fPre(id, v))).filter((k) => pOf(k.name).up === (up || '')), keys = all.filter((k) => pOf(k.name).i < n), got = keys.reduce((s, k) => s + ((k.metadata && k.metadata.s) || 0), 0);
        if (keys.length !== n || got !== size) throw new DocError(400, 'The upload is not complete (' + keys.length + ' of ' + n + ' pieces arrived). Try again.');
        /* another upload of this version already in: refused before its cover is written over */
        const cur = (await adminIndex(env)).list.find((d) => d.id === id);
        if (cur && v <= cur.v) throw new DocError(409, 'This document changed meanwhile. Reload the page and try again.');
        let cover = false;
        if (b.cover) {
          let bin; try { bin = Uint8Array.from(atob(String(b.cover).replace(/^data:image\/jpeg;base64,/, '')), (c) => c.charCodeAt(0)); } catch (e) { bin = null; }
          /* (version v is not in the index yet: no pilot sees this cover until the index says so) */
          if (bin && bin.length <= COVER_MAX && bin[0] === 0xff && bin[1] === 0xd8) { await kv.put(cKey(id, v), bin.buffer, { metadata: { t: Date.now() } }); cover = true; }
        }
        F = { f, v, size, n, up: up || '', all, keys, cover };
      }
      let r;
      try {
        r = await idxEdit(env, (list) => {
          const old = list.find((d) => d.id === id);
          if (!old && !b.file) throw new DocError(404, 'That document no longer exists');
          if (old && base != null && base !== verOf(old)) throw new DocError(409, STALE, { current: withVer(old) });
          if (!old && list.length >= DOCS_MAX) throw new DocError(400, 'There are already ' + DOCS_MAX + ' documents. Delete some first.');
          const doc = old ? { ...old } : { id, t: Date.now(), by: who };
          doc.title = title; doc.folder = clean(b.folder, 60); doc.rev = clean(b.rev, 40);
          if (b.ack != null) { if (b.ack) doc.ack = true; else delete doc.ack; }
          if (F) {
            if (old && F.v <= old.v) throw new DocError(409, 'This document changed meanwhile. Reload the page and try again.');
            const used = list.filter((d) => d.id !== id).reduce((s, d) => s + (d.size || 0), 0);
            if (used + F.size > TOTAL_MAX) throw new DocError(413, 'Not enough room for this file. Delete or replace a document first.', { room: true });
            Object.assign(doc, { v: F.v, n: F.n, size: F.size, name: clean(F.f.name, 160) || 'document.pdf', pages: Math.max(0, Math.min(1e5, Math.round(+F.f.pages || 0))), cover: F.cover, up: Date.now(), upBy: who });
            if (F.up) doc.upId = F.up; else delete doc.upId;   // whose pieces the file is read from
          } else { doc.ed = Date.now(); doc.edBy = who; }
          doc.ver = Math.max(Date.now(), verOf(old) + 1);
          return { doc, replaced: !!(old && F), list: [doc, ...list.filter((d) => d.id !== id)] };
        });
      } catch (e) { if (F && e && e.room) await dropKeys(kv, F.keys); throw e; }
      /* only now, the index committed: the pieces past the end (an earlier try of this upload: no index names them),
         and the replaced versions' pieces and covers (versions before this one: a later upload under way keeps its
         own) once KV's copy of the index has the change too (kvSynced); until then the sweep takes them, later */
      if (F) {
        await dropKeys(kv, F.all.filter((k) => pOf(k.name).i >= F.n));
        if (r.replaced && r.kvSynced !== false) {
          await dropKeys(kv, (await keysOf(kv, fPre(id))).filter((k) => vOfKey(k) < r.doc.v));
          await dropKeys(kv, (await keysOf(kv, 'docs:v1:c:' + id + ':')).filter((k) => vOfKey(k) < r.doc.v));
        }
      }
      return jsonRes({ ok: true, doc: withVer(r.doc) });
    }
    if (path === '/admin/api/docs' && req.method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '');
      const r = await idxEdit(env, (list) => {
        if (!list.some((d) => d.id === id)) throw new DocError(404, 'That document no longer exists');
        return { list: list.filter((d) => d.id !== id) };
      });
      /* its pieces and covers, once no index lists it, KV's copy included (else the sweep, later) */
      if (r.kvSynced !== false) {
        await dropKeys(kv, await keysOf(kv, fPre(id)));
        await dropKeys(kv, await keysOf(kv, 'docs:v1:c:' + id + ':'));
      }
      return jsonRes({ ok: true });
    }
    /* a cover for a document that has none (the admin draws the first page): POST /admin/api/docs/cover?id=&v=, a JPEG.
       Only that document's cover flag changes in the index (through the ledger, on the index as it is then); the
       picture is kept first, so the flag never says there is one that is not */
    if (path === '/admin/api/docs/cover' && req.method === 'POST') {
      /* the picture itself, as the admin page sends it (a form on another site cannot send this type) */
      if (!/^(image\/jpeg|application\/octet-stream)\b/i.test(req.headers.get('Content-Type') || '')) throw new DocError(415, 'Send the cover as image/jpeg');
      const id = String(url.searchParams.get('id') || ''), v = +url.searchParams.get('v'), d = (await adminIndex(env)).list.find((x) => x.id === id);
      if (!d) throw new DocError(404, 'That document no longer exists');
      if (d.v !== v) throw new DocError(409, 'This document changed meanwhile');
      const bin = new Uint8Array(await req.arrayBuffer());
      if (!bin.length || bin.length > COVER_MAX || bin[0] !== 0xff || bin[1] !== 0xd8) throw new DocError(400, 'The cover must be a JPEG of at most ' + Math.round(COVER_MAX / 1024) + ' KB');
      await kv.put(cKey(id, v), bin.buffer, { metadata: { t: Date.now() } });
      await idxEdit(env, (list) => {
        const cur = list.find((x) => x.id === id && x.v === v);
        if (!cur || cur.cover) return null;   // replaced or deleted meanwhile (the sweep takes this cover), or has one
        return { list: list.map((x) => (x === cur ? { ...x, cover: true } : x)) };
      });
      return jsonRes({ ok: true });
    }
    /* staff can look at what pilots get */
    if ((path === '/admin/api/docs/file' || path === '/admin/api/docs/cover') && req.method === 'GET') {
      const id = String(url.searchParams.get('id') || ''), d = (await adminIndex(env)).list.find((x) => x.id === id);
      if (!d) throw new DocError(404, 'That document no longer exists');
      if (path.endsWith('/file')) return fileResponse(kv, d, { 'Cache-Control': 'no-store' });
      const buf = d.cover ? await kv.get(cKey(d.id, d.v), 'arrayBuffer') : null;
      if (!buf) throw new DocError(404, 'No cover');
      return new Response(buf, { status: 200, headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ error: errMsg(e), ...(e && e.current ? { current: e.current } : {}) }, (e && e.status) || 500); }
}
export { DocError };

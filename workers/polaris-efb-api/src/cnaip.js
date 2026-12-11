/* ---------- Official AIP data for the EFB's map: China and Japan (Nov 2026) ----------
   China: the CAAC eAIP (https://www.eaipchina.cn/dataset) publishes the AIP as an AIXM 5.1.1 data set each AIRAC.
   Japan: JCAB's SWIM portal (AIP File Download, 3_AIP(Shapefile, KML)) publishes the AIP's map data as KML each AIRAC.
   Both need a sign-in that can't be done from here (China's has an image check), so an admin downloads the zip and drops
   it on /admin › Nav Data. The admin page opens it in the browser (China: every file checked against the SHA-256 in its
   checksum.xml), reduces it to what the EFB uses and sends only that here (POST /admin/api/navdata/cn or /jp). The next
   AIRAC can be uploaded early: the EFB switches to it by itself at its effective time (China: 00:00 Beijing, the day
   before the AIRAC date; Japan: 00:00 UTC on the AIRAC date).

   KV (STORE), with <p> = cnaip:v1: or jpaip:v1:
     <p>idx -> { at, cycles: [{ cycle, pub, eff, issue, ver, uid, file, sha, size, st, cells, at, by }] }
     <p>apt:<cycle> -> { ZGSZ: { i, ia, n, c, p, el, mv, rw: [{ d, len, wid, sfc, ends: [...] }], ils, fq } } (China only)
     <p>asp:<cycle> -> GeoJSON airspace with its limits
     <p>c:<cycle>:<lat>,<lon> -> one 8-degree cell of airways, fixes and navaids, as the IFR map's rows
   <p>idx is changed through the ops ledger (ledger.js, "doc:cnaip" / "doc:jpaip", Dec 2026), one change after another,
   and only once every part of an upload is kept; /admin reads the ledger's (KV can be a minute behind).

   The pilots' side is for signed-in pilots only, because the data comes from AIPs that need an account:
     GET /api/efb/aip/ifr?lv=H|L&cell=lat,lon  airways, fixes and navaids of every region in one IFR cell
                                                (/api/efb/cn/ifr is the same, for EFBs from before Japan)
     GET /api/efb/aip/ifr?lv=H|L&cells=lat,lon;lat,lon;...  up to 16 cells in one request (one CORS preflight):
                                                { lv, cycle, cycles, cells: { "lat,lon": what cell= answers, ... } }
     GET /api/efb/cn/asp, /api/efb/jp/asp      the airspace
     GET /api/efb/cn/apt?icao=ZGSZ             runways with declared distances, ILS and approach frequencies

   Kept so the map does not wait (Dec 2026), always after the sign-in is checked (index.js reads the session before
   calling cnPublic; a signed-out request is answered before anything is read or kept):
     - an isolate keeps up to 32 parsed 8-degree cells for 10 minutes (MEMO), so the four 4-degree quarters and the
       8-degree cell of one place read and parse its KV key once; reads of one request share one read on its way;
     - the edge (caches.default) keeps each cell's answer and each region's airspace for 7 days, under a key naming
       the AIRAC in force and when it was uploaded (cycle.at): a new AIRAC coming into force, or an AIRAC uploaded
       again, is a new key, so nothing stale is served and nothing is purged;
     - the EFB may keep an answer for a day (private, never past the next AIRAC's effective time) and asks again with
       its ETag (304). A failed read (503) is never kept anywhere, and neither is a cell the index names that KV
       does not have yet (KV can be a minute behind an upload). */
import { kvJson, StoreError } from './kvread.js';
import { docEdit, docView, hasLedger, kvRetire } from './ledger.js';

const KEEP_PAST = 1, BODY_MAX = 12_000_000;
/* box: lat0, lon0, lat1, lon1 of what each covers, with a margin (China's Sanya FIR reaches far south; Japan's Fukuoka
   FIR far east over the Pacific) */
export const AIP_REG = {
  cn: { p: 'cnaip:v1:', box: [0, 70, 56, 140], product: /^AIP-DS$/i, apt: true, name: 'China' },
  jp: { p: 'jpaip:v1:', box: [17, 120, 50, 170], product: /^AIP-JP$/i, apt: false, name: 'Japan' },
};
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

const IDX = {}, APT = {};
const down = (rg) => AIP_REG[rg || 'cn'].name + ' AIP data is temporarily unavailable; please try again';
/* the AIRAC index: null when nothing was uploaded yet. A storage error (or an index that is not one) throws StoreError
   503 and is not kept: an upload or a delete never writes the other AIRACs away from an empty read, and pilots are
   told it is unavailable rather than given no airways (kvread.js) */
export async function cnIndex(env, fresh, rg) {
  const r = AIP_REG[rg || 'cn'], m = IDX[rg || 'cn'];
  if (!fresh && m && Date.now() - m.t < 60_000) return m.v;
  const v = await kvJson(env.STORE, r.p + 'idx', { shape: 'object', msg: down(rg) });
  if (v && v.cycles != null && !Array.isArray(v.cycles)) { console.warn('[' + r.p + 'idx] not an AIRAC index'); throw new StoreError(503, down(rg)); }
  IDX[rg || 'cn'] = { v, t: Date.now() }; return v;
}
/* the uploaded AIRAC in force now: the newest one whose effective time has come */
export function cnActive(idx, now) {
  const t = now || Date.now();
  return ((idx && idx.cycles) || []).filter((c) => Date.parse(c.eff) <= t).sort((a, b) => Date.parse(b.eff) - Date.parse(a.eff))[0] || null;
}
const cellOk = (k) => /^-?\d{1,2},-?\d{1,3}$/.test(k) && +k.split(',')[0] % 8 === 0 && +k.split(',')[1] % 8 === 0;
const lineS = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);
const setIdx = (rg, v) => { IDX[rg] = { v, t: Date.now() }; delete APT[rg]; };

/* ---- what is kept for the pilots' side (see the top) ---- */
const AIPV = 1;                                        /* the answers' format: changed, nothing kept from before is used */
const EDGE = 'https://cache.polaris.internal/', EDGE_TTL = 7 * 86400, CLIENT_TTL = 86400;
const MEMO = new Map(), MEMO_MAX = 32, MEMO_TTL = 600_000;   /* '<rg>:<ver>:<lat>,<lon>' -> { t, v } (finished reads only) */
function memoGet(k) {
  const e = MEMO.get(k); if (!e) return null;
  MEMO.delete(k); if (Date.now() - e.t > MEMO_TTL) return null;
  MEMO.set(k, e); return e.v;                          /* used last: kept longest */
}
function memoSet(k, v) { MEMO.delete(k); MEMO.set(k, { t: Date.now(), v }); while (MEMO.size > MEMO_MAX) MEMO.delete(MEMO.keys().next().value); }
/* which upload of which AIRAC: the cycle and when it was uploaded, so the same AIRAC uploaded again is new too */
const verOf = (act) => (act ? act.cycle + '.' + Math.max(0, Math.floor(+act.at || 0)).toString(36) : '-');
/* seconds until the next uploaded AIRAC comes into force (Infinity when none is waiting) */
function untilNext(idx, now) {
  let t = Infinity; for (const c of (idx && idx.cycles) || []) { const e = Date.parse(c.eff); if (e > now && e - now < t) t = e - now; }
  return t / 1000;
}
const edge = () => (typeof caches !== 'undefined' && caches && caches.default) || null;
async function edgeGet(key) {
  const c = edge(); if (!c) return null;
  try { const r = await c.match(new Request(key)); return r ? await r.text() : null; } catch (e) { return null; }
}
async function edgePut(key, body, ctx) {
  const c = edge(); if (!c) return;
  const p = c.put(new Request(key), new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + EDGE_TTL } })).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
}
const etagIn = (req) => String(req.headers.get('If-None-Match') || '').split(',').map((s) => s.trim().replace(/^W\//, ''));
const varyOf = (h) => ((h && h.Vary) ? h.Vary + ', Authorization' : 'Authorization');
async function hashHex(t) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join(''); }

/* KV keys the index no longer names: deleted now once KV's copy of the index has the change (r.kvSynced, ledger.js
   docEdit); while it has not, pilots reading that copy may still be sent to them, so KV lets them go by itself in an
   hour (kvRetire) */
async function dropKeys(env, r, keys) {
  if (r && r.kvSynced === false) { await kvRetire(env.STORE, keys); return; }
  await Promise.all(keys.map((k) => env.STORE.delete(k).catch(() => {})));
}
async function dropCycle(env, rg, c, r) {
  const kv = env.STORE, p = AIP_REG[rg].p, keys = [p + 'apt:' + c.cycle, p + 'asp:' + c.cycle];
  let cur; do { const l = await kv.list({ prefix: p + 'c:' + c.cycle + ':', cursor: cur }); l.keys.forEach((k) => keys.push(k.name)); cur = l.list_complete ? null : l.cursor; } while (cur);
  await dropKeys(env, r, keys);
}

/* the AIRAC index as /admin sees it: the ledger's (KV can be a minute behind) */
export async function aipIndex(env, rg) {
  if (!hasLedger(env)) return cnIndex(env, true, rg);
  return idxOf(rg, (await docView(env, rg + 'aip', { Err: StoreError, msg: down(rg) })).v[AIP_REG[rg].p + 'idx']);
}
function idxOf(rg, v) {
  if (v != null && (!v || typeof v !== 'object' || Array.isArray(v) || (v.cycles != null && !Array.isArray(v.cycles)))) { console.warn('[' + AIP_REG[rg].p + 'idx] not an AIRAC index'); throw new StoreError(503, down(rg)); }
  return v;
}
/* a change to the index, one after another through the ops ledger ("doc:cnaip" / "doc:jpaip"): fn(idx or null) ->
   { idx?, ...answer }, made again on the newer index when another change beat it there */
async function idxEdit(env, rg, fn) {
  const K = AIP_REG[rg].p + 'idx';
  const r = await docEdit(env, rg + 'aip', async (v) => { const out = await fn(idxOf(rg, v[K])); if (out && out.idx) out.put = { [K]: out.idx }; return out; }, { Err: StoreError, msg: down(rg) });
  if (r && r.idx) setIdx(rg, r.idx);
  return r;
}
/* an 8-degree cell that touches the region's box (what regionCell can ever serve) */
const inBox = (rg, k) => { const b = AIP_REG[rg].box, [la, lo] = k.split(',').map(Number); return !(la + 8 <= b[0] || la >= b[2] || lo + 8 <= b[1] || lo >= b[3]); };

/* admin: POST /admin/api/navdata/cn|jp (an upload), POST /admin/api/navdata/cn|jp/delete { cycle }. A storage error
   answers as itself (503), not as navdata.js's catch-all 500 */
export async function cnAdmin(req, path, env, by) {
  try { return await cnAdminRun(req, path, env, by); }
  catch (e) { if (e instanceof StoreError) return jsonRes({ error: e.message }, e.status); throw e; }
}
async function cnAdminRun(req, path, env, by) {
  const pm = path.match(/^\/admin\/api\/navdata\/(cn|jp)(\/delete)?$/); if (!pm) return jsonRes({ error: 'Not found' }, 404);
  const rg = pm[1], R = AIP_REG[rg], P = R.p;
  const kv = env.STORE, who = lineS(typeof by === 'string' ? by : (by && by.email) || '', 120), now = Date.now();
  if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
  if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
  if (pm[2]) {
    let b = {}; try { b = await req.json(); } catch (e) {}
    const cy = String(b.cycle || '');
    const r = await idxEdit(env, rg, (idx0) => {
      const idx = idx0 || { cycles: [] }, c = (idx.cycles || []).find((x) => x.cycle === cy);
      if (!c) return { missing: true };
      return { c, idx: { ...idx, cycles: idx.cycles.filter((x) => x !== c), at: now } };
    });
    if (r.missing) return jsonRes({ error: 'That AIRAC is not uploaded' }, 404);
    /* its data, once the index no longer names it (KV's copy of the index behind: in an hour) */
    await dropCycle(env, rg, r.c, r);
    return jsonRes({ ok: true, cycles: r.idx.cycles });
  }
  /* the size is known before the body is read: one too large is refused without reading it */
  if (+(req.headers.get('Content-Length') || 0) > BODY_MAX) return jsonRes({ error: 'The data is too large' }, 413);
  const t = await req.text();
  if (t.length > BODY_MAX) return jsonRes({ error: 'The data is too large' }, 413);
  let b; try { b = JSON.parse(t); } catch (e) { return jsonRes({ error: 'That is not JSON' }, 400); }
  const m = (b && b.meta) || {};
  if (!/^\d{6}$/.test(String(m.pub || '')) || !Date.parse(m.eff) || !R.product.test(String(m.product || ''))) return jsonRes({ error: 'The data set details are missing or wrong' }, 400);
  if (!b.apt || typeof b.apt !== 'object' || !b.asp || b.asp.type !== 'FeatureCollection' || !Array.isArray(b.asp.features) || !b.cells || typeof b.cells !== 'object') return jsonRes({ error: 'The data is incomplete' }, 400);
  /* only cells of the region's own box: one outside is never served (regionCell), and is not kept */
  const cells = Object.keys(b.cells).filter((k) => cellOk(k) && inBox(rg, k));
  if ((R.apt && !Object.keys(b.apt).length) || !cells.length) return jsonRes({ error: R.apt ? 'The data set has no airports or airways' : 'The data set has no airways' }, 400);
  const cycle = String(m.pub).slice(2), eff = new Date(Date.parse(m.eff)).toISOString();
  /* the index must be readable before anything is written: a failed read stops here (503), nothing half-uploaded */
  await aipIndex(env, rg);
  /* every part kept before the index names the upload: one that fails stops here, and the index stays as it was */
  const puts = await Promise.allSettled([
    R.apt ? kv.put(P + 'apt:' + cycle, JSON.stringify(b.apt)) : null,
    kv.put(P + 'asp:' + cycle, JSON.stringify(b.asp)),
    ...cells.map((k) => { const c = b.cells[k] || {}; return kv.put(P + 'c:' + cycle + ':' + k, JSON.stringify({ routes: Array.isArray(c.routes) ? c.routes : [], fixes: Array.isArray(c.fixes) ? c.fixes : [], navs: Array.isArray(c.navs) ? c.navs : [] })); })]);
  const bad = puts.filter((x) => x.status === 'rejected');
  if (bad.length) { console.warn('[' + P + '] upload', cycle, bad.length + ' parts not kept:', bad[0].reason && bad[0].reason.message); return jsonRes({ error: 'Some of the data could not be kept (' + bad.length + ' parts): nothing was changed. Send it again.' }, 503); }
  const st = {}; Object.entries(b.st || {}).forEach(([k, v]) => { if (/^[a-zA-Z]{1,12}$/.test(k) && Number.isFinite(+v)) st[k] = +v; });
  const ent = { cycle, pub: String(m.pub), eff, issue: lineS(m.issue, 40), ver: lineS(m.ver, 12), uid: lineS(m.uid, 60), file: lineS(b.file, 160), sha: /^[0-9a-f]{64}$/.test(b.sha || '') ? b.sha : '', size: +b.size || 0, st, cells, at: now, by: who };
  const r = await idxEdit(env, rg, (idx0) => {
    const idx = idx0 || { cycles: [] }, old = (idx.cycles || []).find((x) => x.cycle === cycle);
    const L = (idx.cycles || []).filter((x) => x.cycle !== cycle).concat([ent]).sort((a, c) => Date.parse(a.eff) - Date.parse(c.eff));
    /* keep what's in force now, everything uploaded for later, and the one before (to look back at); drop older ones */
    const act = cnActive({ cycles: L }, now), ai = act ? L.indexOf(act) : -1, keep = L.filter((x, i) => ai < 0 || i >= ai - KEEP_PAST), gone = L.filter((x) => !keep.includes(x));
    return { old, gone, idx: { at: now, cycles: keep } };
  });
  /* only now, the index committed: a re-upload of the same AIRAC drops its old cells that this one has not, and the
     AIRACs no longer kept go (KV's copy of the index behind: in an hour, dropKeys) */
  const { idx: out, old, gone } = r;
  if (old) await dropKeys(env, r, (old.cells || []).filter((k) => !cells.includes(k)).map((k) => P + 'c:' + cycle + ':' + k));
  await Promise.all(gone.map((c) => dropCycle(env, rg, c, r).catch(() => {})));
  return jsonRes({ ok: true, cycle, eff, active: (cnActive(out, now) || {}).cycle || null, cycles: out.cycles });
}
/* an IFR cell (sz degrees) that touches the region's box */
const touches = (rg, la, lo, sz) => { const b = AIP_REG[rg].box; return !(la + sz <= b[0] || la >= b[2] || lo + sz <= b[1] || lo >= b[3]); };
const SETTLE_MS = 120_000;
const settled = (act, now = Date.now()) => !act || !act.at || now - act.at >= SETTLE_MS;
/* one 8-degree cell of an uploaded AIRAC, parsed: from the isolate's MEMO, from a read this request already has on its
   way (run: a Map per request; a promise is never shared between requests), or read from KV. null: the index names
   it but KV does not have it (yet); not kept. A failed read throws StoreError (503) and is not kept either. */
async function parentCell(env, rg, act, pk, run) {
  const k = rg + ':' + verOf(act) + ':' + pk, stable = settled(act), hit = stable ? memoGet(k) : null;
  if (hit) return hit;
  if (run && run.has(k)) return run.get(k);
  const p = (async () => {
    /* no KV cacheTtl: the 7-day edge cache and MEMO serve warm reads, so a re-upload of the same AIRAC never reads
       an hour-old KV copy and pins it into the edge cache under the new version key */
    const d = await kvJson(env.STORE, AIP_REG[rg].p + 'c:' + act.cycle + ':' + pk, { shape: 'object', msg: down(rg) });
    if (!d) return null;
    const arr = (x) => Object.freeze(Array.isArray(x) ? x : []);
    /* frozen: what is shared between requests is never changed by one of them (a 4-degree quarter is a new list) */
    const v = Object.freeze({ routes: arr(d.routes), fixes: arr(d.fixes), navs: arr(d.navs) });
    if (stable) memoSet(k, v); return v;
  })();
  if (run) { run.set(k, p); p.catch(() => {}); }
  return p;
}
/* one region's rows for one IFR cell: { cn: 'ok'|'none'|'outside', cycle, routes, fixes, navs, miss? } (miss: the
   index names the 8-degree cell but KV did not have it; the answer is not kept). act: the region's AIRAC in force,
   when the caller has read it already (undefined: read here) */
async function regionCell(env, rg, la, lo, sz, act, run) {
  const none = (why, cy) => ({ cn: why, cycle: cy || null, routes: [], fixes: [], navs: [] });
  if (!touches(rg, la, lo, sz)) return none('outside');
  if (act === undefined) act = cnActive(await cnIndex(env, false, rg));
  if (!act) return none('none');
  const pk = (Math.floor(la / 8) * 8) + ',' + (Math.floor(lo / 8) * 8);
  /* the index says which 8-degree cells the AIRAC has: one it does not have is not read */
  if (!(act.cells || []).includes(pk)) return none('ok', act.cycle);
  const d = await parentCell(env, rg, act, pk, run);
  let routes = d ? d.routes : [], fixes = d ? d.fixes : [], navs = d ? d.navs : [];
  if (sz === 4) { /* a 4-degree cell is a quarter of an 8-degree one */
    const inC = (x, y) => y >= la && y < la + 4 && x >= lo && x < lo + 4;
    routes = routes.filter((r) => { let x0 = 999, x1 = -999, y0 = 999, y1 = -999; (r[9] || []).forEach((g) => g.forEach((p) => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }));
      return x1 >= lo && x0 < lo + 4 && y1 >= la && y0 < la + 4; });
    fixes = fixes.filter((f) => inC(f[2], f[3])); navs = navs.filter((n) => inC(n[4], n[5]));
  }
  return { cn: 'ok', cycle: act.cycle, routes, fixes, navs, ...(d ? {} : { miss: true }) };
}

/* named points (fixes and navaids) within km of a place, from the AIP data of China and Japan, for lining charts up
   on the Map: [[name, lat, lon], ...] */
export async function aipPoints(env, lat, lon, km = 300) {
  const out = [], seen = new Set(), c = Math.cos(lat * Math.PI / 180), dLa = km / 111.2, dLo = km / (111.2 * Math.max(0.2, c));
  const add = (n, la, lo) => { if (!n || !isFinite(la) || !isFinite(lo)) return; const d = Math.hypot(la - lat, (lo - lon) * c) * 111.2; if (d > km) return; const k = n + ',' + la.toFixed(4) + ',' + lo.toFixed(4); if (seen.has(k)) return; seen.add(k); out.push([String(n), +la, +lo]); };
  for (const rg of Object.keys(AIP_REG)) {
    const b = AIP_REG[rg].box; if (lat + dLa <= b[0] || lat - dLa >= b[2] || lon + dLo <= b[1] || lon - dLo >= b[3]) continue;
    for (let la = Math.floor((lat - dLa) / 4) * 4; la < lat + dLa; la += 4) for (let lo = Math.floor((lon - dLo) / 4) * 4; lo < lon + dLo; lo += 4) {
      const r = await regionCell(env, rg, la, lo, 4).catch(() => null); if (!r || r.cn !== 'ok') continue;
      for (const f of r.fixes) add(f[1], f[3], f[2]);
      for (const n of r.navs) add(n[1], n[5], n[4]);
    }
  }
  return out;
}

/* pilots: GET /api/efb/aip/ifr, /api/efb/cn/*, /api/efb/jp/asp (signed in). index.js calls this outside its own catch,
   so a storage error is answered here: JSON 503 with the CORS headers, never an exception or an empty answer (and
   never kept: jsonRes says no-store, and nothing that failed is put in the edge cache or the MEMO) */
export async function cnPublic(req, url, env, h, me, ctx) {
  try { return await cnPublicRun(req, url, env, h, me, ctx); }
  catch (e) { if (!(e instanceof StoreError)) console.warn('[aip]', e && e.message); return jsonRes({ error: e instanceof StoreError ? e.message : 'AIP data is not available right now' }, e instanceof StoreError ? e.status : 500, h); }
}
const CELLS_MAX = 16;
/* one IFR cell's answer as cell= gives it: { body (JSON text), keep }, from the edge, or made (the regions at once) and
   kept there. keep false: the index names an 8-degree cell KV did not have (yet), and the answer is kept nowhere, not
   by the EFB either. c = { la, lo, inside: the regions it touches }; vers[rg] = { act, v } */
async function ifrCellBody(env, kind, lv, c, vers, run, ctx) {
  const sz = lv === 'H' ? 8 : 4, key = EDGE + 'aip-ifr/v' + AIPV + '/' + kind + '/' + Object.keys(AIP_REG).map((rg) => (c.inside.includes(rg) ? vers[rg].v : '-')).join('/') + '/' + lv + '/' + c.la + ',' + c.lo;
  const stable = c.inside.every((rg) => settled(vers[rg].act));
  if (stable && c.inside.length) { const hit = await edgeGet(key); if (hit != null) return { body: hit, keep: true }; }
  const out = { lv, cell: [c.la, c.lo], routes: [], fixes: [], navs: [], cn: c.inside.length ? 'none' : 'outside', cycle: null, cycles: {} };
  /* China and Japan read at once; put together in the regions' order, as before */
  const rs = await Promise.all(c.inside.map((rg) => regionCell(env, rg, c.la, c.lo, sz, vers[rg].act, run)));
  let keep = stable;
  rs.forEach((r, i) => {
    if (r.miss) keep = false;
    if (r.cn !== 'ok') return;
    out.cn = 'ok'; out.cycles[c.inside[i]] = r.cycle; if (!out.cycle) out.cycle = r.cycle;
    out.routes.push(...r.routes); out.fixes.push(...r.fixes); out.navs.push(...r.navs);
  });
  const body = JSON.stringify(out);
  if (keep && c.inside.length) await edgePut(key, body, ctx);
  return { body, keep };
}
/* the AIRAC in force in each of these regions (their indexes at once): { rg: { act, v } }, and how long the EFB may
   keep what it is given: a day at most, never past the time the next uploaded AIRAC comes into force */
async function regionVers(env, rgs) {
  const now = Date.now(), vers = {}; let left = CLIENT_TTL;
  await Promise.all(rgs.map(async (rg) => {
    const idx = await cnIndex(env, false, rg), act = cnActive(idx, now);
    vers[rg] = { act, v: verOf(act) }; left = Math.min(left, untilNext(idx, now));
  }));
  return { vers, age: Math.max(0, Math.floor(left)) };
}
/* "lat,lon;lat,lon": every cell on the grid and on the earth, each once, at most CELLS_MAX; null when not */
function cellList(s, sz) {
  if (!s || s.length > 400) return null;
  const out = [], seen = new Set();
  for (const part of s.split(';')) {
    const m = part.match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) return null;
    const la = +m[1] + 0, lo = +m[2] + 0;              /* + 0: "-0" is 0 */
    if (la % sz || lo % sz || la < -90 || la + sz > 90 || lo < -180 || lo + sz > 180) return null;
    const k = la + ',' + lo; if (seen.has(k)) continue;
    seen.add(k); out.push({ la, lo, k });
  }
  return out.length && out.length <= CELLS_MAX ? out : null;
}
async function cnPublicRun(req, url, env, h, me, ctx) {
  if (req.method !== 'GET') return jsonRes({ error: 'Method not allowed' }, 405, h);
  const path = url.pathname.replace(/\/+$/, ''), vary = varyOf(h), priv = { 'Cache-Control': 'private, max-age=1800', Vary: vary };
  if (path === '/api/efb/aip/ifr' || path === '/api/efb/cn/ifr') {
    const lv = url.searchParams.get('lv') === 'H' ? 'H' : 'L', sz = lv === 'H' ? 8 : 4;
    const kind = path === '/api/efb/cn/ifr' ? 'cn' : 'aip', regs = kind === 'cn' ? ['cn'] : Object.keys(AIP_REG);
    const many = url.searchParams.has('cells');
    let list;
    if (many) {
      list = cellList(String(url.searchParams.get('cells') || ''), sz);
      if (!list) return jsonRes({ error: 'cells=lat,lon;lat,lon;... (up to ' + CELLS_MAX + ' cells on the ' + sz + ' degree grid)' }, 400, h);
    } else {
      const m = String(url.searchParams.get('cell') || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) return jsonRes({ error: 'cell=lat,lon' }, 400, h);
      const la = +m[1], lo = +m[2]; if (la % sz || lo % sz) return jsonRes({ error: 'cell must be on the ' + sz + ' degree grid' }, 400, h);
      list = [{ la, lo }];
    }
    list.forEach((c) => { c.inside = regs.filter((rg) => touches(rg, c.la, c.lo, sz)); });
    /* signed out: no data, nothing read and nothing kept (a cell outside every region says so, as before) */
    if (!me) {
      const blank = (c) => ({ lv, cell: [c.la, c.lo], routes: [], fixes: [], navs: [], cn: c.inside.length ? 'signin' : 'outside', cycle: null, cycles: {} });
      return jsonRes(many ? { lv, cycle: null, cycles: {}, cells: Object.fromEntries(list.map((c) => [c.k, blank(c)])) } : blank(list[0]), 200, { ...h, Vary: vary });
    }
    /* signed in: which AIRACs (a region that cannot be read: 503, before anything is answered or kept) */
    const rgs = regs.filter((rg) => list.some((c) => c.inside.includes(rg)));
    const { vers, age } = await regionVers(env, rgs);
    const vtag = rgs.map((rg) => rg + vers[rg].v).join('-') || 'x';
    const etag = '"aip-v' + AIPV + '-' + kind + '-' + vtag + '-' + lv + '-' + (many ? 'n' + list.length + '-' + await hashHex(list.map((c) => c.k).join(';')) : list[0].la + '_' + list[0].lo) + '"';
    const hd = { ...h, 'Cache-Control': 'private, max-age=' + age, Vary: vary, ETag: etag };
    if (etagIn(req).includes(etag)) return new Response(null, { status: 304, headers: hd });
    const run = new Map(), got = await Promise.all(list.map((c) => ifrCellBody(env, kind, lv, c, vers, run, ctx))), bodies = got.map((x) => x.body);
    /* a cell KV did not have yet: asked again next time, not kept for a day nor answered 304 under this ETag */
    if (got.some((x) => !x.keep)) { hd['Cache-Control'] = 'no-store'; delete hd.ETag; }
    let body = bodies[0];
    if (many) {
      /* the AIRACs of the regions any of the cells is in (a cell in a region with an AIRAC in force says "ok" with it) */
      const cycles = {}; rgs.forEach((rg) => { if (vers[rg].act) cycles[rg] = vers[rg].act.cycle; });
      const cy = Object.values(cycles)[0] || null;
      body = '{"lv":' + JSON.stringify(lv) + ',"cycle":' + JSON.stringify(cy) + ',"cycles":' + JSON.stringify(cycles) + ',"cells":{' + list.map((c, i) => JSON.stringify(c.k) + ':' + bodies[i]).join(',') + '}}';
    }
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...hd } });
  }
  const pm = path.match(/^\/api\/efb\/(cn|jp)\/(asp|apt)$/); if (!pm) return jsonRes({ error: 'Not found' }, 404, h);
  const rg = pm[1], R = AIP_REG[rg];
  if (!me) return jsonRes({ error: 'Sign in to see ' + R.name + ' AIP data', signin: true }, 401, h);
  const idx = await cnIndex(env, false, rg), act = cnActive(idx);
  if (pm[2] === 'asp') {
    if (!act) return jsonRes({ cycle: null, fc: { type: 'FeatureCollection', features: [] } }, 200, { ...h, ...priv });
    const ver = verOf(act), stable = settled(act), etag = '"aip-v' + AIPV + '-asp-' + rg + ver + '"';
    const hd = { ...h, 'Cache-Control': stable ? 'private, max-age=' + Math.max(0, Math.floor(Math.min(CLIENT_TTL, untilNext(idx, Date.now())))) : 'no-store', Vary: vary, ...(stable ? { ETag: etag } : {}) };
    if (stable && etagIn(req).includes(etag)) return new Response(null, { status: 304, headers: hd });
    const key = EDGE + 'aip-asp/v' + AIPV + '/' + rg + '/' + ver;
    let body = stable ? await edgeGet(key) : null;
    if (body == null) {
      let raw; try { raw = await env.STORE.get(R.p + 'asp:' + act.cycle); } catch (e) { throw new StoreError(503, down(rg)); }
      body = '{"cycle":' + JSON.stringify(act.cycle) + ',"eff":' + JSON.stringify(act.eff) + ',"fc":' + (raw || '{"type":"FeatureCollection","features":[]}') + '}';
      /* kept only when KV had it and the upload has settled across KV PoPs */
      if (raw && stable) await edgePut(key, body, ctx); else { hd['Cache-Control'] = 'no-store'; delete hd.ETag; }
    }
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...hd } });
  }
  if (!R.apt) return jsonRes({ error: 'Not found' }, 404, h);
  const icao = String(url.searchParams.get('icao') || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(icao)) return jsonRes({ error: 'Enter a 4 letter ICAO code' }, 400, h);
  if (!act) return jsonRes({ cycle: null, apt: null }, 200, { ...h, ...priv });
  /* kept for the whole AIRAC once read: only a read that worked (a failed one is a 503, tried again next time) */
  if (!APT[rg] || APT[rg].cycle !== act.cycle) { const v = await kvJson(env.STORE, R.p + 'apt:' + act.cycle, { shape: 'object', msg: down(rg), get: { cacheTtl: 3600 } }); APT[rg] = { cycle: act.cycle, v: v || {} }; }
  return jsonRes({ cycle: act.cycle, eff: act.eff, apt: APT[rg].v[icao] || null }, 200, { ...h, ...priv });
}

/* ---------- The Map's Aeronautical layer: navaids and runway ends worldwide (Dec 2026) ----------
   From OurAirports (public domain, https://ourairports.com/data/), the same source as the map's airports: every VOR,
   VOR-DME, VORTAC, TACAN, NDB and DME with its ident, name and frequency, and both ends of every runway with
   coordinates, for the extended centrelines. The EFB draws them on any base map, next to the FAA's airways for the US
   and the AIPs' for China and Japan (/api/efb/ifr, /api/efb/aip/ifr) and openAIP's airspace.

     GET /api/efb/aero?set=nav       -> { v, nav: [[ident, name, k, freq, lat, lon, hi]] }  the whole world (~170 KB gzip)
          k: 'V' VOR or VOR-DME, 'T' VORTAC or TACAN, 'N' NDB or NDB-DME, 'D' DME
          freq: VOR and DME in MHz ('113.10'), NDB in kHz ('373'); hi: 1 for a navaid of the high airways (HI or BOTH,
          high power), the ones the map shows zoomed out
     GET /api/efb/aero?cell=lat,lon  -> { v, cell, rwy: [[apt, le, lela, lelo, he, hela, helo, lenFt]] }  one 8-degree
          cell (by the le end), runways of 3000 ft and longer, open, not water

   KV (STORE): aero:v1:nav and aero:v1:rwy (the whole world, built from the two CSV files, ~0.5 and ~1 MB),
   aero:v1:t (when). Rebuilt in the background every 14 days, like the airports (apts). Each answer is kept at the
   edge for a day (per version), and the parsed runways in the isolate for an hour, so a pan over a region reads KV
   once. Public, like the airports: the data is public domain. */

const SRC = 'https://davidmegginson.github.io/ourairports-data/';
const KV_P = 'aero:v1:', REBUILD = 14 * 86400_000, MEM_TTL = 3600_000;
export const AERO_CELL = 8;

/* one CSV line into its fields (quotes, doubled quotes inside them) */
export function csvSplit(ln) {
  const out = []; let f = '', q = false;
  for (let i = 0; i < ln.length; i++) {
    const c = ln[i];
    if (q) { if (c === '"') { if (ln[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(f); f = ''; } else if (c !== '\r') f += c;
  }
  out.push(f); return out;
}
/* rows as objects keyed by the header line */
function csvEach(text, fn) {
  const lines = String(text || '').split('\n'); if (!lines.length) return;
  const head = csvSplit(lines[0]), col = {}; head.forEach((k, i) => { col[k] = i; });
  for (let k = 1; k < lines.length; k++) { const ln = lines[k]; if (!ln || !ln.trim()) continue; const f = csvSplit(ln); fn((n) => (col[n] == null ? '' : f[col[n]] || '')); }
}
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const KIND = { VOR: 'V', 'VOR-DME': 'V', VORTAC: 'T', TACAN: 'T', NDB: 'N', 'NDB-DME': 'N', DME: 'D' };

/* navaids.csv -> [[ident, name, k, freq, lat, lon, hi]] */
export function navRows(text) {
  const out = [];
  csvEach(text, (g) => {
    const k = KIND[String(g('type')).toUpperCase()], id = String(g('ident')).trim().toUpperCase(), lat = parseFloat(g('latitude_deg')), lon = parseFloat(g('longitude_deg'));
    if (!k || !/^[A-Z0-9]{1,5}$/.test(id) || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    const khz = parseFloat(g('frequency_khz')), dkhz = parseFloat(g('dme_frequency_khz'));
    let freq = '';
    if (k === 'N') { if (isFinite(khz) && khz > 0) freq = String(Math.round(khz * 10) / 10); }
    else { const f = isFinite(khz) && khz > 1000 ? khz : isFinite(dkhz) && dkhz > 1000 ? dkhz : NaN; if (isFinite(f)) freq = (f / 1000).toFixed(2); }
    if (k === 'T' && !freq && g('dme_channel')) freq = 'CH' + String(g('dme_channel')).replace(/^0+/, '');
    const use = String(g('usageType')).toUpperCase(), pw = String(g('power')).toUpperCase();
    const hi = (k === 'V' || k === 'T') && (use === 'HI' || (use === 'BOTH' && pw !== 'LOW')) ? 1 : 0;
    const name = String(g('name')).replace(/\s+/g, ' ').trim().slice(0, 28);
    out.push([id, name, k, freq, r4(lat), r4(lon), hi]);
  });
  return out;
}

/* runways.csv -> [[apt, le, lela, lelo, he, hela, helo, lenFt]]: open, both ends placed, 3000 ft and longer, not water */
export function rwyRows(text) {
  const out = [];
  csvEach(text, (g) => {
    if (g('closed') === '1') return;
    const len = parseFloat(g('length_ft')); if (!isFinite(len) || len < 3000) return;
    if (/WAT/i.test(g('surface'))) return;
    const a = [parseFloat(g('le_latitude_deg')), parseFloat(g('le_longitude_deg')), parseFloat(g('he_latitude_deg')), parseFloat(g('he_longitude_deg'))];
    if (!a.every((v) => isFinite(v)) || Math.abs(a[0]) > 90 || Math.abs(a[2]) > 90 || Math.abs(a[1]) > 180 || Math.abs(a[3]) > 180) return;
    /* the two ends a few metres apart (or the same point) can't give a direction */
    if (Math.hypot(a[0] - a[2], (a[1] - a[3]) * Math.cos(a[0] * Math.PI / 180)) < 0.003) return;
    const apt = String(g('airport_ident')).trim().toUpperCase(); if (!/^[A-Z0-9-]{2,8}$/.test(apt)) return;
    const id = (s) => String(s || '').trim().toUpperCase().slice(0, 4);
    out.push([apt, id(g('le_ident')), r4(a[0]), r4(a[1]), id(g('he_ident')), r4(a[2]), r4(a[3]), Math.round(len)]);
  });
  return out;
}

/* the runways of one cell (by the le end) */
export function rwyCell(rows, la, lo, sz) {
  const s = sz || AERO_CELL;
  return rows.filter((r) => r[2] >= la && r[2] < la + s && r[3] >= lo && r[3] < lo + s);
}
export function cellParse(v, sz) {
  const s = sz || AERO_CELL, m = String(v || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) return null;
  const la = +m[1], lo = +m[2]; if (la % s || lo % s || la < -88 || la > 88 - s || lo < -180 || lo >= 180) return null;
  return [la, lo];
}

/* the whole world, from OurAirports, into KV */
export async function aeroBuild(env, fetchT) {
  const get = async (f) => { const r = await fetchT(SRC + f, 30000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' } }); if (!r.ok) throw new Error('OurAirports ' + f + ' ' + r.status); return r.text(); };
  const nav = navRows(await get('navaids.csv')), rwy = rwyRows(await get('runways.csv'));
  if (nav.length < 1000 || rwy.length < 1000) throw new Error('OurAirports data looks incomplete');
  const v = new Date().toISOString().slice(0, 10), a = JSON.stringify({ v, nav }), b = JSON.stringify({ v, rwy });
  const kv = env && env.STORE;
  if (kv) { await kv.put(KV_P + 'nav', a, { expirationTtl: 60 * 86400 }); await kv.put(KV_P + 'rwy', b, { expirationTtl: 60 * 86400 }); await kv.put(KV_P + 't', String(Date.now()), { expirationTtl: 60 * 86400 }); }
  MEM.rwy = { at: Date.now(), v, rows: rwy };
  return { nav: a, rwy: b };
}

const MEM = { rwy: null, building: null };
/* one build at a time in this isolate (a pan asks for several cells at once on a cold start) */
function buildOnce(env, fetchT) {
  if (!MEM.building) MEM.building = aeroBuild(env, fetchT).finally(() => { MEM.building = null; });
  return MEM.building;
}
async function body(env, ctx, set, fetchT) {
  const kv = env && env.STORE;
  let b = kv ? await kv.get(KV_P + set).catch(() => null) : null;
  if (!b) return (await buildOnce(env, fetchT))[set];
  const t = kv ? +(await kv.get(KV_P + 't').catch(() => 0)) || 0 : 0;
  if (Date.now() - t > REBUILD && ctx && ctx.waitUntil && !MEM.building) ctx.waitUntil(buildOnce(env, fetchT).catch(() => {}));
  return b;
}
async function rwyAll(env, ctx, fetchT) {
  if (MEM.rwy && Date.now() - MEM.rwy.at < MEM_TTL) return MEM.rwy;
  const j = JSON.parse(await body(env, ctx, 'rwy', fetchT));
  MEM.rwy = { at: Date.now(), v: j.v, rows: Array.isArray(j.rwy) ? j.rwy : [] };
  return MEM.rwy;
}

/* d: { fetchT, HttpError } from index.js */
export async function aeroRoute(url, env, ctx, h, d) {
  const set = url.searchParams.get('set'), cellQ = url.searchParams.get('cell');
  const hdr = { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' };
  if (set === 'nav') {
    const b = await body(env, ctx, 'nav', d.fetchT).catch((e) => { throw new d.HttpError(502, 'Navaids are not available just now (' + (e.message || 'error') + ')'); });
    return new Response(b, { status: 200, headers: hdr });
  }
  const c = cellParse(cellQ); if (!c) throw new d.HttpError(400, 'set=nav, or cell=lat,lon on the ' + AERO_CELL + ' degree grid');
  const all = await rwyAll(env, ctx, d.fetchT).catch((e) => { throw new d.HttpError(502, 'Runways are not available just now (' + (e.message || 'error') + ')'); });
  const cache = typeof caches !== 'undefined' ? caches.default : null, ck = new Request('https://aero-cache.local/v1/' + all.v + '/' + c[0] + '/' + c[1]);
  let r = cache ? await cache.match(ck) : null;
  if (!r) {
    r = new Response(JSON.stringify({ v: all.v, cell: c, rwy: rwyCell(all.rows, c[0], c[1]) }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
    if (cache) { const p = cache.put(ck, r.clone()); if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p; }
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(hdr)) hd.set(k, v);
  return new Response(r.body, { status: 200, headers: hd });
}
/* (tests) */
export function _aeroReset() { MEM.rwy = null; MEM.building = null; }

/* ---------- Nav Data (/admin, Nov 2026): where the EFB's navigation data comes from, region by region, and whether
   each is current ----------
   GET  /admin/api/navdata           -> { now, airac: { cur, next }, src: [ source… ], at }
   POST /admin/api/navdata/check {id} | {ids} -> asks one source, or up to three, again now (without either, the three
        checked longest ago), then the same answer; the page's Check all goes through them three at a time
   POST /admin/api/navdata/cn, /cn/delete -> China's AIP data set, uploaded from this page (cnaip.js)
   POST /admin/api/navdata/remind-test -> the AIRAC reminder email, as a test, to the person asking (airacmail.js)
   A source: { id, area ('Asia and Pacific'|'Europe'|'Americas'|'Worldwide', the page's tabs), region, name, by, link, what, how, state: 'ok'|'warn'|'bad'|'off', line, rows: [[label, value]], at }
   The checks are a few small requests (the FAA's chart index head, one FAA AIS count, the CAA eAIP (ROC)'s list, one
   openAIP tile) and a look through what the EFB server keeps (airport maps, pilots' simulator procedures). They run
   about every 6 hours from the hourly cron (a few each run), or when staff press Check, and are kept in KV nav:v1:chk. Nothing here
   changes the data itself: each source keeps updating itself as before.
   deps (from index.js): { airac(t), twEdition(), major() -> { airports: [{ icao, layoutAt }] }, layouts() -> the same for
   every airport whose map the hourly cron keeps, majorCount, ea (eaip.js deps) }
   The eAIP charts (eaip.js: Hong Kong, Singapore, the UK, Norway, Malaysia, Sweden, Finland, the Netherlands, Denmark)
   each have a card "ea-<region>": the edition in force on the State's own site and the next one, and one aerodrome's
   chart list read the way pilots get it (ESSA, EHAM…), so a site that changes its layout or turns the server away shows. */

import { cnAdmin, aipIndex } from './cnaip.js';
import { AIPCH } from './jpcharts.js';
import { remindStatus, remindTest } from './airacmail.js';
import { EA, eaStatus } from './eaip.js';

const CHK = 'nav:v1:chk', H6 = 6 * 3600_000, DAY = 86400_000;
const AIS_FS = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/ArcGIS/rest/services/';
const UA = { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' };
const jsonRes = (b, s) => new Response(JSON.stringify(b), { status: s || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
async function fetchT(u, ms, init) { const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms); try { return await fetch(u, { ...(init || {}), signal: ac.signal }); } finally { clearTimeout(t); } }
const errMsg = (e) => (e && e.name === 'AbortError' ? 'no answer in time' : String((e && e.message) || e)).slice(0, 160);
const day = (t) => new Date(t).toISOString().slice(0, 10);

/* the sources, in the order the page shows them */
const SRC = [
  { id: 'us-charts', area: 'Americas', region: 'United States', name: 'Charts', by: 'FAA d-TPP', link: 'https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/dtpp/', what: 'Airport diagrams, SIDs, STARs and approach charts (Charts app)', how: 'Automatic: the cycle in force, every AIRAC' },
  { id: 'us-enroute', area: 'Americas', region: 'United States', name: 'En-route data', by: 'FAA AIS open data', link: 'https://adds-faa.opendata.arcgis.com/', what: 'Airways, fixes, navaids, airspace and US runways (Map, IFR layers)', how: 'Automatic: asked live, the FAA keeps it current' },
  { id: 'tw-charts', area: 'Asia and Pacific', region: 'ROC', name: 'AIP charts', by: 'CAA eAIP', link: 'https://ais.caa.gov.tw/eaip/', what: 'Charts for the RCxx airports (Charts app)', how: 'Automatic: each AIP amendment on its effective date' },
  { id: 'cn-charts', area: 'Asia and Pacific', region: 'China', name: 'AIP charts', by: 'CAAC eAIP', link: 'https://www.eaipchina.cn/', what: 'AD 2.24 charts for the Zxxx airports (Charts app)', how: 'Uploaded here each AIRAC from the eAIP Full Package; only aerodromes not uploaded yet are sent' },
  { id: 'cn-aip', area: 'Asia and Pacific', region: 'China', name: 'AIP data set', by: 'CAAC eAIP', link: 'https://www.eaipchina.cn/dataset', what: 'Airspace, airways, fixes, navaids and runways (AIXM 5.1.1)', how: 'Uploaded here each AIRAC (the eAIP needs a sign-in)' },
  { id: 'jp-aip', area: 'Asia and Pacific', region: 'Japan', name: 'AIP map data', by: 'JCAB SWIM portal', link: 'https://top.swim.mlit.go.jp/swim/', what: 'Airspace, airways, fixes and navaids (KML)', how: 'Uploaded here each AIRAC (SWIM needs a sign-in)' },
  { id: 'jp-charts', area: 'Asia and Pacific', region: 'Japan', name: 'AIP charts', by: 'JCAB SWIM portal', link: 'https://top.swim.mlit.go.jp/swim/', what: 'AD 2 charts for the RJxx and ROxx airports (Charts app)', how: 'Uploaded here each AIRAC; only new aerodrome folders are sent' },
  ...Object.keys(EA).sort((a, b) => EA[a].country.localeCompare(EA[b].country)).map((k) => ({ id: 'ea-' + k.toLowerCase(), area: ['HK', 'SG', 'MY', 'KR'].includes(k) ? 'Asia and Pacific' : 'Europe', region: EA[k].country, name: 'AIP charts', by: EA[k].host, link: EA[k].site || EA[k].home,
    what: 'Charts for the ' + EA[k].pre + ' airports (Charts app), for signed-in pilots', how: EA[k].kind === 'dk' ? 'Automatic: Naviair lists the charts in force' : 'Automatic: each AIP amendment on its effective date' })),
  { id: 'openaip', area: 'Worldwide', region: 'Worldwide', name: 'Airspace and navaids', by: 'openAIP', link: 'https://www.openaip.net/', what: 'Airspace, navaids and reporting points on the Map, FIR outlines', how: 'Automatic: openAIP updates continuously' },
  { id: 'fir', area: 'Worldwide', region: 'Worldwide', name: 'FIR boundaries', by: 'openAIP, VATSpy Data Project', link: 'https://github.com/vatsimnetwork/vatspy-data-project', what: 'FIR outlines and codes on the Map', how: 'Automatic: rebuilt weekly' },
  { id: 'apts', area: 'Worldwide', region: 'Worldwide', name: 'Airports', by: 'OurAirports', link: 'https://ourairports.com/data/', what: 'Airport names, positions and runways (search, Map); navaids and runway ends for the Map’s Aeronautical layer', how: 'Automatic: rebuilt every 14 days' },
  { id: 'layouts', area: 'Worldwide', region: 'Worldwide', name: 'Airport maps', by: 'OpenStreetMap', link: 'https://www.openstreetmap.org/', what: 'Taxiways, stands and holding points of the airports Polaris flies to', how: 'Automatic: kept for every Polaris airport (a few each hour), others when asked' },
  { id: 'navproc', area: 'Worldwide', region: 'Pilots’ simulators', name: 'Procedures', by: 'Polaris Navdata', link: '', what: 'SIDs, STARs and approaches read from each pilot’s own MSFS (Set departure / arrival / approach)', how: 'From each pilot’s simulator, kept 90 days, for that pilot only' },
];

/* ---- the checks (each returns what the page needs from it) ----
   A source id comes from the page (POST …/check): it is looked up only among CHECKS' own names (isCheck), and CHECKS
   has no prototype, so "constructor" or "__proto__" is no check. (Before Dec 2026 CHECKS[id] took "constructor":
   Object(env) answered, and every variable and secret of the Worker was kept in nav:v1:chk. readChk keeps only the
   real sources' answers, so such a record is cleaned on the next write.) */
export const CHECKS = Object.assign(Object.create(null), {
  async 'us-charts'(env, d) {
    const c = d.airac(), n = d.airac(Date.parse(c.to) + 60_000);
    const has = async (cy) => { const r = await fetchT(`https://aeronav.faa.gov/d-tpp/${cy}/xml_data/d-TPP_Metafile.xml`, 15000, { method: 'HEAD', headers: UA }); return r.ok; };
    const [a, b] = await Promise.all([has(c.cycle).catch((e) => ({ err: errMsg(e) })), has(n.cycle).catch(() => false)]);
    if (a && a.err) return { err: a.err, cur: c.cycle, next: n.cycle };
    return { cur: c.cycle, curOk: !!a, next: n.cycle, nextOk: !!b, nextFrom: n.from };
  },
  async 'us-enroute'() {
    const q = new URLSearchParams({ where: '1=1', returnCountOnly: 'true', f: 'json', geometry: '-123,37,-121,38.5', geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects' });
    const r = await fetchT(AIS_FS + 'ATS_Route/FeatureServer/0/query?' + q, 15000, { headers: { ...UA, Accept: 'application/json' } });
    if (!r.ok) return { err: 'HTTP ' + r.status };
    const j = await r.json().catch(() => null);
    if (!j || j.error || !(j.count >= 0)) return { err: (j && j.error && j.error.message) || 'no answer' };
    return { count: j.count };
  },
  async 'tw-charts'(env, d) {
    const { cur, next } = await d.twEdition();
    return { amdt: cur.amdt, eff: cur.eff, next: next ? { amdt: next.amdt, eff: next.eff } : null };
  },
  async openaip(env) {
    if (!env.OPENAIP_API_KEY) return { err: 'No openAIP key on the server (OPENAIP_API_KEY)' };
    const r = await fetchT('https://api.tiles.openaip.net/api/data/openaip/7/107/54.pbf', 15000, { headers: { ...UA, 'x-openaip-api-key': env.OPENAIP_API_KEY } });
    if (r.status === 401 || r.status === 403) return { err: 'openAIP refused the key (HTTP ' + r.status + ')' };
    if (!r.ok && r.status !== 204) return { err: 'HTTP ' + r.status };
    const n = r.status === 204 ? 0 : (await r.arrayBuffer()).byteLength;
    return { bytes: n };
  },
  async layouts(env, d) {
    const L = ((await (d.layouts || d.major)()) || {}).airports || [], have = L.filter((a) => a.layoutAt);
    return { n: have.length, of: L.length, oldest: have.length ? Math.min(...have.map((a) => a.layoutAt)) : 0, missing: L.filter((a) => !a.layoutAt).map((a) => a.icao).slice(0, 12) };
  },
  async navproc(env) {
    const kv = env.STORE, apts = new Set(), pilots = new Set(); let n = 0, last = 0, cursor;
    for (let p = 0; p < 10; p++) {
      const r = await kv.list({ prefix: 'np:', cursor, limit: 1000 });
      for (const k of r.keys) { const m = k.name.match(/^np:([^:]+):([A-Z0-9]{3,4})$/); if (!m) continue; n++; pilots.add(m[1]); apts.add(m[2]); if (k.expiration) last = Math.max(last, k.expiration * 1000 - 90 * DAY); }
      if (r.list_complete) break; cursor = r.cursor;
    }
    return { n, apts: apts.size, pilots: pilots.size, last, top: [...apts].sort().slice(0, 40) };
  },
});

for (const k of Object.keys(EA)) CHECKS['ea-' + k.toLowerCase()] = (env, d) => eaStatus(k, d.ea);

export const isCheck = (id) => typeof id === 'string' && Object.hasOwn(CHECKS, id);
/* what is kept: { at, r: { source id: its answer } }, the real sources' only (anything else in the record is
   dropped, and so is an answer that is not a plain record). The health check (navhealth.js) reads the record itself with
   kvJson (a read that fails is a failure there, not "nothing checked") and cleans it here */
export function cleanChk(v) {
  const r = {}, src = v && typeof v === 'object' && v.r && typeof v.r === 'object' && !Array.isArray(v.r) ? v.r : {};
  for (const id of Object.keys(src)) if (isCheck(id) && src[id] && typeof src[id] === 'object' && !Array.isArray(src[id])) r[id] = src[id];
  return { at: Math.max(0, +(v && v.at) || 0), r };
}
export async function readChk(kv) { try { return cleanChk(await kv.get(CHK, 'json')); } catch (e) { return { at: 0, r: {} }; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* the sources most in need of a check: never checked first, then the oldest */
const stalest = (chk, n, older = 0, now = Date.now()) => Object.keys(CHECKS).filter((i) => !chk.r[i] || now - (chk.r[i].at || 0) > older)
  .sort((a, b) => ((chk.r[a] && chk.r[a].at) || 0) - ((chk.r[b] && chk.r[b].at) || 0)).slice(0, n);
export const NAV_BATCH = 3;
/* sources the hourly cron checks in one run: CRON_BATCH × 6 runs covers all of them within the 6 hours */
const CRON_BATCH = Math.max(NAV_BATCH, Math.ceil(Object.keys(CHECKS).length / 5));
/* ask a few sources again and keep the answers. An eAIP check is a few requests to another site (with a retry each),
   so the page checks them three at a time and the cron a few each run, never all at once (the Workers Free plan's
   50 requests an invocation set this; on Workers Paid it is the sites' own load that matters). The answers are merged into what is stored at the end, read again
   just before the write, so a page and the cron checking at the same time keep each other's answers. */
export async function navCheck(env, d, only) {
  const kv = env.STORE, ids = (Array.isArray(only) ? only : only ? [only] : stalest(await readChk(kv), NAV_BATCH)).filter(isCheck), got = {};
  for (let i = 0; i < ids.length; i += NAV_BATCH) await Promise.all(ids.slice(i, i + NAV_BATCH).map(async (id) => {
    const t = Date.now(); let v;
    try { v = await CHECKS[id](env, d); } catch (e) { v = { err: errMsg(e) }; }
    got[id] = { ...v, at: Date.now(), ms: Date.now() - t };
  }));
  const chk = await readChk(kv);
  for (const id of Object.keys(got)) if (isCheck(id)) chk.r[id] = got[id];
  chk.at = Math.max(chk.at || 0, ...Object.values(got).map((x) => x.at));
  /* KV takes one write a second to the same key */
  for (let i = 0; i < 3; i++) { try { await kv.put(CHK, JSON.stringify(chk)); break; } catch (e) { if (i === 2) throw e; await sleep(1100 * (i + 1)); } }
  return chk;
}
/* from the hourly cron: the sources checked longest ago, once they are about 6 hours old, CRON_BATCH of them (three at
   a time), so the checks spread out over the 6 hours. The AIRAC reminder emails (airacmail.js) are not here: they
   stay on the 20-minute cron (index.js), so one goes out within 20 minutes of its time. */
export async function navCron(env, d) {
  if (!env || !env.STORE) return;
  const ids = stalest(await readChk(env.STORE), CRON_BATCH, H6 - 30 * 60_000);
  if (ids.length) await navCheck(env, d, ids).catch((e) => console.warn('[navdata]', ids.join(','), e && e.message));
}

/* ---- the page's answer ---- */
const ago = (t, now) => { const m = Math.round((now - t) / 60000); return m < 2 ? 'just now' : m < 120 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'; };
const inDays = (t, now) => { const d = Math.ceil((t - now) / DAY); return d <= 0 ? 'today' : d === 1 ? 'tomorrow' : 'in ' + d + ' days'; };
/* an AIP upload's card (China's data set, Japan's map data): what is in use, what waits, whether the next AIRAC is in */
function aipCard(o, idx, cur, next, now, fail, apt) {
  /* what the EFB serves is the newest upload whose own effective time has come */
  const L = (idx && idx.cycles) || [], by = (cy) => L.find((c) => c.cycle === cy);
  const act = L.filter((c) => Date.parse(c.eff) <= now).sort((a, b) => Date.parse(b.eff) - Date.parse(a.eff))[0] || null;
  const dt = (t) => day(t) + ' ' + new Date(t).toISOString().slice(11, 16) + 'Z';
  o.at = (idx && idx.at) || 0;
  o.cn = { cycles: L.map((c) => ({ cycle: c.cycle, eff: c.eff, at: c.at, by: c.by || '', file: c.file || '', size: c.size || 0, st: c.st || {}, issue: c.issue || '', ver: c.ver || '', inUse: !!act && c.cycle === act.cycle, later: Date.parse(c.eff) > now })) };
  o.rows.push(['In use', act ? 'AIRAC ' + act.cycle + ' · since ' + dt(Date.parse(act.eff)) : 'Nothing yet']);
  const nx = by(next.cycle);
  o.rows.push(['Next', 'AIRAC ' + next.cycle + ' · ' + day(Date.parse(next.from)) + ' · ' + (nx ? 'uploaded, switches ' + dt(Date.parse(nx.eff)) : 'not uploaded')]);
  const st = act && act.st;
  if (st && (st.apt || st.seg)) o.rows.push(['Data', (apt ? st.apt + ' airports · ' : '') + (st.asp || 0) + ' airspaces · ' + (st.seg || 0) + ' airway legs · ' + (st.fix || 0) + ' fixes · ' + (st.nav || 0) + ' navaids']);
  if (!L.length) { o.state = 'off'; o.line = 'Waiting for the first upload'; return; }
  if (!act) { fail('No upload is in force yet: the EFB shows none of this data'); return; }
  if (act.cycle < cur.cycle && !by(cur.cycle)) { fail('AIRAC ' + cur.cycle + ' is not uploaded: the EFB still shows AIRAC ' + act.cycle); return; }
  o.line = 'AIRAC ' + act.cycle + ' in use';
  if (!nx && Date.parse(cur.to) - now < 14 * DAY) { o.state = 'warn'; o.line = 'AIRAC ' + next.cycle + ' starts ' + inDays(Date.parse(next.from), now) + ': upload it'; }
}
/* a card for one AIP's charts kept in R2 (jpcharts.js): Japan's, China's. cur: the AIRAC in force, which must have its
   upload, as for aipCard */
function chartsCard(o, st, S, now, fail, cur) {
        if (!st) { fail('The chart storage (R2) is not connected'); return; }
        const A = (st && st.apts) || {}, ids = Object.keys(A).sort();
        o.at = (st && st.at) || 0;
        o.jc = { apts: ids.map((a) => ({ a, v: A[a].map((v) => ({ eff: v.eff, n: v.n, size: v.size, at: v.at })) })) };
        if (!ids.length) { o.state = 'off'; o.line = 'Waiting for the first upload'; return; }
        /* "in use" counts the versions in force; an aerodrome with only a later one shows that one to pilots meanwhile */
        let n = 0, size = 0, inUse = 0; const later = [], early = [];
        ids.forEach((a) => { const p = S.pick(A[a], now); if (p.act && !p.pending) { inUse++; n += p.act.n; size += p.act.size; } else if (p.act) early.push(a);
          A[a].forEach((v) => { if (S.effT(v.eff) > now) later.push(a + ' ' + v.eff.slice(6, 8) + '/' + v.eff.slice(4, 6)); }); });
        const nAd = (k) => k + (k === 1 ? ' aerodrome' : ' aerodromes'), list = (L) => L.slice(0, 8).join(', ') + (L.length > 8 ? ' and ' + (L.length - 8) + ' more' : '');
        o.line = nAd(ids.length) + (early.length ? ' · ' + inUse + ' in force' : ' · ' + n + ' charts');
        o.rows.push(['In use', inUse ? nAd(inUse) + ' · ' + n + ' charts · ' + (size >= 1048576 ? Math.round(size / 1048576) + ' MB' : Math.max(1, Math.round(size / 1024)) + ' KB') : 'none in force yet']);
        o.rows.push(['Waiting', later.length ? list(later) : 'none']);
        if (early.length) o.rows.push(['Not in force yet', list(early) + ': pilots see the waiting charts until then. Upload the AIP date in force to fill the gap.']);
        o.rows.push(['Uploaded', day(o.at) + ' · ' + ago(o.at, now)]);
        /* the AIRAC in force not uploaded: pilots still get the charts from before it. A version dated from the cycle's
           first day on is that cycle's (China's take effect at 00:00 Beijing, the day before), as the AIRAC reminder
           emails count it (airacmail.js remindNeeds) */
        if (cur) {
          const from = Date.parse(cur.from) - DAY, newest = ids.map((a) => A[a].reduce((m, v) => Math.max(m, S.effT(v.eff)), 0)).reduce((m, t) => Math.max(m, t), 0);
          if (!ids.some((a) => A[a].some((v) => S.effT(v.eff) >= from))) fail('AIRAC ' + cur.cycle + ' is not uploaded: pilots still get the charts of before it (the newest in force from ' + day(newest) + ')');
        }
}
async function navStatus(env, d) {
  const kv = env.STORE, now = Date.now(), cur = d.airac(now), next = d.airac(Date.parse(cur.to) + 60_000), chk = await readChk(kv);
  const [fir, aptsT, cn] = await Promise.all([kv.get('fir:v2b', 'json').catch(() => null), kv.get('apts:v1:t').catch(() => null), aipIndex(env, 'cn').catch(() => null)]);
  const [jp, jpc, cnc] = await Promise.all([aipIndex(env, 'jp').catch(() => null), env.CHARTS ? AIPCH.jp.status(env).catch(() => null) : null, env.CHARTS ? AIPCH.cn.status(env).catch(() => null) : null]);
  const soon = Date.parse(cur.to) - now < 7 * DAY;
  const out = SRC.map((s) => {
    const r = chk.r[s.id] || null, o = { ...s, state: 'ok', line: '', rows: [], at: r ? r.at : 0 };
    const fail = (t) => { o.state = 'bad'; o.line = t; };
    switch (s.id) {
      case 'us-charts':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail('The FAA chart index did not answer: ' + r.err); break; }
        if (!r.curOk) { fail('AIRAC ' + r.cur + ' is not on the FAA server'); break; }
        o.line = 'AIRAC ' + r.cur + ' in use';
        o.rows.push(['In use', 'AIRAC ' + r.cur + ' · since ' + day(Date.parse(cur.from))]);
        o.rows.push(['Next', 'AIRAC ' + r.next + ' · ' + day(Date.parse(r.nextFrom)) + ' · ' + (r.nextOk ? 'published, switches by itself' : 'not published yet')]);
        if (!r.nextOk && soon) { o.state = 'warn'; o.line = 'AIRAC ' + r.next + ' starts ' + inDays(Date.parse(r.nextFrom), now) + ' and is not on the FAA server yet'; }
        break;
      case 'us-enroute':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail('FAA AIS did not answer: ' + r.err); break; }
        o.line = 'Answering · current as the FAA publishes it';
        o.rows.push(['Test', r.count + ' airways around San Francisco · ' + r.ms + ' ms']);
        break;
      case 'tw-charts':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail('The CAA eAIP did not answer: ' + r.err); break; }
        o.line = 'AMDT ' + r.amdt + ' in use';
        o.rows.push(['In use', 'AIP AMDT ' + r.amdt + ' · since ' + r.eff]);
        o.rows.push(['Next', r.next ? 'AMDT ' + r.next.amdt + ' · ' + r.next.eff + ' · switches by itself' : 'None announced yet']);
        break;
      case 'cn-aip': aipCard(o, cn, cur, next, now, fail, true); break;
      case 'jp-aip': aipCard(o, jp, cur, next, now, fail, false); break;
      case 'jp-charts': chartsCard(o, jpc, AIPCH.jp, now, fail, cur); break;
      case 'cn-charts': chartsCard(o, cnc, AIPCH.cn, now, fail, cur); break;
      case 'openaip':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail(r.err); break; }
        o.line = 'Answering · updated continuously by openAIP';
        o.rows.push(['Test', 'A map tile over the ROC · ' + Math.round(r.bytes / 1024) + ' KB · ' + r.ms + ' ms']);
        break;
      case 'fir': {
        const st = fir && fir.v && fir.v.stat;
        if (!fir) { o.state = 'off'; o.line = 'Built the first time the Map asks'; break; }
        o.at = fir.t; o.line = (st ? st.oaip + ' FIRs from openAIP, ' + st.vatspy + ' from VATSpy' : 'Built') + ' · ' + ago(fir.t, now);
        o.rows.push(['Built', day(fir.t) + ' · ' + ago(fir.t, now)]);
        if (st && st.err) o.rows.push(['Note', 'openAIP: ' + st.err]);
        if (now - fir.t > 14 * DAY) { o.state = 'warn'; o.line = 'Not rebuilt for ' + Math.round((now - fir.t) / DAY) + ' days'; }
        break; }
      case 'apts': {
        const t = +aptsT || 0;
        if (!t) { o.state = 'off'; o.line = 'Built the first time the EFB asks'; break; }
        o.at = t; o.line = 'Built ' + ago(t, now); o.rows.push(['Built', day(t) + ' · ' + ago(t, now)]);
        /* rebuilt every 14 days (and kept 30, so a warning at 30 could never show) */
        if (now - t > 16 * DAY) { o.state = 'warn'; o.line = 'Not rebuilt for ' + Math.round((now - t) / DAY) + ' days'; }
        break; }
      case 'layouts':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail(r.err); break; }
        o.line = r.n + ' of ' + r.of + ' Polaris airports ready';
        o.rows.push(['Ready', r.n + ' of ' + r.of + (r.oldest ? ' · the oldest built ' + ago(r.oldest, now) : '')]);
        if (r.missing && r.missing.length) o.rows.push(['Still to build', r.missing.join(', ') + ' (a few every hour)']);
        if (r.n < r.of / 2) o.state = 'warn';
        break;
      case 'navproc':
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err) { fail(r.err); break; }
        if (!r.n) { o.state = 'off'; o.line = 'No pilot has read procedures from a simulator yet'; break; }
        o.line = r.apts + ' airport' + (r.apts === 1 ? '' : 's') + ' from ' + r.pilots + ' pilot' + (r.pilots === 1 ? '' : 's') + "' simulators";
        o.rows.push(['Kept', r.n + ' airport lists · the newest ' + ago(r.last, now)]);
        if (r.top && r.top.length) o.rows.push(['Airports', r.top.join(' ')]);
        break;
      default:
        if (!s.id.startsWith('ea-')) break;
        if (!r) { o.state = 'off'; o.line = 'Not checked yet'; break; }
        if (r.err && r.n == null && !r.eff) { fail('The site did not answer: ' + r.err); break; }
        if (r.kind === 'dk') {
          o.line = r.apts + ' aerodromes · ' + r.test + ' ' + r.n + ' charts';
          o.rows.push(['In use', 'The charts in force on Naviair AIM (AIRAC of ' + r.eff + ')']);
          o.rows.push(['Test', r.test + ': ' + (r.nf ? 'no charts found' : r.n + ' charts')]);
          if (r.nf || !r.n) { o.state = 'warn'; o.line = 'The list answers, but no charts were found for ' + r.test; }
          break;
        }
        o.line = 'Edition of ' + r.eff + ' in use';
        o.rows.push(['In use', (r.amdt ? 'AMDT ' + r.amdt + ' · ' : '') + 'effective ' + r.eff]);
        o.rows.push(['Next', r.next ? r.next.eff + ' · switches by itself' : 'None announced yet']);
        o.rows.push(['Test', r.test + ': ' + (r.err ? r.err : r.nf ? 'no charts found' : r.n + ' charts')]);
        if (r.err || r.nf || !r.n) { o.state = 'warn'; o.line = 'The edition answers, but the charts of ' + r.test + ' could not be read'; }
        break;
    }
    return o;
  });
  return { now, airac: { cur, next }, src: out, at: chk.at || 0, checks: Object.keys(CHECKS), batch: NAV_BATCH, remind: await remindStatus(env).catch(() => null) };
}

export async function navdataAdmin(req, path, env, d, who) {
  if (!env || !env.STORE) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (path === '/admin/api/navdata/jpcharts' || path.startsWith('/admin/api/navdata/jpcharts/')) return await AIPCH.jp.admin(req, path, env, who);
    if (path === '/admin/api/navdata/cncharts' || path.startsWith('/admin/api/navdata/cncharts/')) return await AIPCH.cn.admin(req, path, env, who);
    if (/^\/admin\/api\/navdata\/(cn|jp)(\/delete)?$/.test(path)) return await cnAdmin(req, path, env, who);
    if (path === '/admin/api/navdata' && req.method === 'GET') return jsonRes(await navStatus(env, d));
    /* the AIRAC reminder, as a test, to the person asking */
    if (path === '/admin/api/navdata/remind-test' && req.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
      const email = typeof who === 'string' ? who : (who && who.email) || '';
      if (!email) return jsonRes({ error: 'Who you are is not known' }, 400);
      return jsonRes({ ...(await remindTest(env, d, email)), status: await navStatus(env, d) });
    }
    if (path === '/admin/api/navdata/check' && req.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
      let b = {}; try { b = await req.json(); } catch (e) { b = {}; }
      /* {id}, or {ids: [up to three]}; without either, the three checked longest ago */
      const ids = Array.isArray(b && b.ids) ? b.ids.map(String) : b && b.id ? [String(b.id)] : [];
      if (ids.length > NAV_BATCH) return jsonRes({ error: 'At most ' + NAV_BATCH + ' sources at a time' }, 400);
      if (ids.some((id) => !isCheck(id))) return jsonRes({ error: 'That source is not checked from here' }, 400);
      await navCheck(env, d, ids.length ? ids : null);
      return jsonRes(await navStatus(env, d));
    }
    return jsonRes({ error: 'Not found' }, 404);
  } catch (e) { return jsonRes({ error: errMsg(e) }, 500); }
}

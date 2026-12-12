/* ---------- AIP Japan charts (JCAB, SWIM portal › AIP File Download), uploaded on /admin › Nav Data (Nov 2026) ----------
   JCAB publishes each aerodrome's AD 2 charts as separate PDFs, one folder per aerodrome named for the date its
   charts took effect (1_AIP(PDF)/<AIP date>/AD2_Separate/RJTT__20261126/RJTT__IAC (ILS Z RWY34L)_20260416.pdf). The
   portal needs a sign-in, so an admin drops that folder on /admin › Nav Data; the page sends each aerodrome folder that
   isn't here yet, file by file, then commits it. A folder dated later than today waits and takes over on its date
   (00:00 UTC); the one in force before it stays until then, and the pilots get neither its list nor its PDFs before. The PDFs are kept in R2 (CHARTS), only for signed-in pilots.

   R2 (CHARTS): jp/<ICAO>/<yyyymmdd>/<up>/<i>.pdf (jp/<ICAO>/<yyyymmdd>/<i>.pdf: one uploaded before Dec 2026)
   KV (STORE):  jpch:v1:idx -> { at, apts: { RJTT: [{ eff: '20261126', n, size, at, by }] } }
                jpch:v1:a:<ICAO>:<yyyymmdd> -> { eff, up, files: [{ i, key, code, group, name, d, s }], old: [{ up, at }] }

   Admin: GET  /admin/api/navdata/jpcharts                   -> { apts } what is here
          POST /admin/api/navdata/jpcharts/put?apt=&eff=&i=&up= -> one PDF (the body) -> { ok, s, up }
          POST /admin/api/navdata/jpcharts/commit { apt, eff, up, files: [{ i, file, s }] }
          POST /admin/api/navdata/jpcharts/delete { apt }
   An upload (up: its own id, [a-z0-9]{8,24}, made by the page; a put without one, once the aerodrome and date have a
   list, makes one and answers it) puts its PDFs under a folder of its own, so sending an aerodrome again never writes over the PDFs its list in use points at: a pilot
   never opens one chart under another's name, and an upload that fails half way changes nothing. The commit switches
   the list to the new folder; the folder it replaced is kept for an hour (RETIRE_MS: a list read a moment before still
   names it) and goes with a later commit of the same aerodrome and date, as does a folder of an upload never committed
   once it is two days old. The index is changed through the ops ledger (ledger.js, "doc:jpch" / "doc:cnch").
   Pilots: the Charts list (/api/efb/charts?icao=RJxx|ROxx) and /api/efb/chart-pdf?cycle=JPyyyymmdd&file=RJTT/<key>

   AIP China's charts (CAAC eAIP, the Full Package of each AIRAC) go the same way (Nov 2026): one version per AIRAC for
   every aerodrome, named for its effective date in Beijing (00:00 Beijing = 16:00 UTC the day before), under cn/ and
   cnch:v1:, through /admin/api/navdata/cncharts…, with cycle=CNyyyymmdd and file=ZBAA/<chart number, as 3P-8>. */
import { kvJson, plainObj, StoreError } from './kvread.js';
import { docEdit, docView, hasLedger } from './ledger.js';

/* how long the version before the one in force still opens, for a Charts list opened before the change (pdf) */
const GRACE = 24 * 3600_000;
/* an upload's folder replaced by a later one is kept this long; one never committed goes once ABANDON_MS old */
const RETIRE_MS = 3600_000, ABANDON_MS = 2 * 86400_000;
const okUp = (s) => /^[a-z0-9]{8,24}$/.test(String(s || ''));
const newUp = () => { const b = new Uint8Array(9); crypto.getRandomValues(b); return [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 16); };
const PDF_MAX = 60 * 1024 * 1024, FILES_MAX = 400, SWIM = 'https://top.swim.mlit.go.jp/swim/', EAIP = 'https://www.eaipchina.cn/';
const jsonRes = (body, status, headers) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const effIso = (e) => e.slice(0, 4) + '-' + e.slice(4, 6) + '-' + e.slice(6, 8);
const lineS = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

/* "RJTT__IAC (ILS Y RWY34R(CAT II & III))_20251002.pdf" -> the Charts list's group and name */
export function jpChartInfo(file, apt) {
  const m = String(file || '').match(/^([A-Z]{4})__(.+)_(\d{8})\.pdf$/i);
  if (!m || (apt && m[1].toUpperCase() !== apt)) return null;
  const key = m[2].trim(), d = m[3], i0 = key.indexOf('('), i1 = key.lastIndexOf(')');
  /* "IAC(RNP Y RWY10" has lost its closing bracket */
  const head = (i0 > 0 ? key.slice(0, i0) : key).replace(/[＊*]/g, '').trim(), inner0 = i0 > 0 ? key.slice(i0 + 1, i1 > i0 ? i1 : key.length).trim() : '',
    inner = inner0.split('(').length > inner0.split(')').length ? inner0 + ')' : inner0;
  const nice = (s) => s.replace(/[＊*]/g, '').replace(/_/g, '/').replace(/\s+/g, ' ').trim();
  /* a SID or STAR chart with several procedures parts them with two spaces: "HIKNE  IKAROS" -> "HIKNE, IKAROS" */
  const procs = (s) => nice(s.replace(/[＊*]/g, '').trim().replace(/\s{2,}(?!-)/g, ', '));
  let code = 'DAU', group = 'Other', name = nice(key);
  if (/^ADC\b/i.test(head)) { code = 'APD'; group = 'Airport diagram'; name = 'Aerodrome chart' + (head.match(/-(\d+)$/) ? ' ' + head.match(/-(\d+)$/)[1] : ''); }
  else if (/^APDC\b/i.test(head)) { code = 'HOT'; group = 'Hot spots'; name = 'Parking and docking chart' + (inner ? ' ' + nice(inner) : ''); }
  else if (/^GMC\b/i.test(head)) { code = 'APD'; group = 'Airport diagram'; name = 'Ground movement chart' + (inner ? ' ' + nice(inner) : ''); }
  else if (/^SID\b/i.test(head)) { code = 'DP'; group = 'Departures'; name = inner ? procs(inner) : nice(key); }
  else if (/^(STAR|Standard Arrival)\b/i.test(head)) { code = 'STR'; group = 'Arrivals'; name = inner ? procs(inner) : nice(key); }
  else if (/^IAC\b/i.test(head)) { code = 'IAP'; group = 'Approaches'; name = nice(inner || key); }
  else if (/^AOC\b/i.test(head)) name = 'Obstacle chart ' + head.replace(/^AOC\s*/i, '') + (inner ? ' ' + nice(inner) : '');
  else if (/^PATC\b/i.test(head)) name = 'Precision approach terrain chart' + (inner ? ' ' + nice(inner) : '');
  else if (/^Other Chart\b/i.test(head)) name = nice(inner || key);
  else if (/^AD ?2$/i.test(head)) name = 'AD 2 aerodrome data';
  return { key, code, group, name: name.replace(/\s+/g, ' ').trim(), d };
}

/* "ZBAA-3P-8:SID RNAV RWY01/36L(ELKUR)" (eAIP AD 2.24) -> the Charts list's group and name; the chart number is its key */
export function cnChartInfo(file, apt) {
  const m = String(file || '').match(/^(Z[A-Z]{3})-(\d[0-9A-Z]{0,5}(?:-[0-9A-Z]{1,4})?):\s*(.*)$/i);
  if (!m || (apt && m[1].toUpperCase() !== apt)) return null;
  const key = m[2].toUpperCase(), t = m[3].replace(/\s+/g, ' ').trim(), T = t.toUpperCase(), rest = (re) => t.replace(re, '').trim();
  let code = 'DAU', group = 'Other', name = t || key;
  if (/^DATABASE CODING TABLE/.test(T)) return null;
  if (/^ADC\b/.test(T)) { code = 'APD'; group = 'Airport diagram'; name = 'Aerodrome chart' + (rest(/^ADC\b/i) ? ' ' + rest(/^ADC\b/i) : ''); }
  else if (/^(GMC|AERODROME GROUND MOVEMENT)\b/.test(T)) { code = 'APD'; group = 'Airport diagram'; name = 'Ground movement chart' + (rest(/^(GMC|AERODROME GROUND MOVEMENT)\b/i) ? ' ' + rest(/^(GMC|AERODROME GROUND MOVEMENT)\b/i) : ''); }
  else if (/^APDC\b/.test(T)) { code = 'HOT'; group = 'Hot spots'; name = 'Parking and docking chart' + (rest(/^APDC\b/i) ? ' ' + rest(/^APDC\b/i) : ''); }
  else if (/^DGS\b/.test(T)) { code = 'HOT'; group = 'Hot spots'; name = 'Docking guidance' + (rest(/^DGS\b/i) ? ' ' + rest(/^DGS\b/i) : ''); }
  /* named for their fixes when the chart gives them ("RNAV RWY01/36L(ELKUR)"), else kept whole ("SID RWY13") */
  else if (/^SID\b/.test(T)) { code = 'DP'; group = 'Departures'; name = /\(/.test(t) ? rest(/^SID\b/i) : t; }
  else if (/^STAR\b/.test(T)) { code = 'STR'; group = 'Arrivals'; name = /\(/.test(t) ? rest(/^STAR\b/i) : t; }
  else if (/^IAC\b/.test(T)) { code = 'IAP'; group = 'Approaches'; name = rest(/^IAC\b/i) || 'IAC'; }
  else if (/^(ILS|LOC|VOR|NDB|RNP|GLS|LDA|GNSS)\b.*\bRWY/.test(T)) { code = 'IAP'; group = 'Approaches'; }
  else if (/^AOC\b/.test(T)) name = 'Obstacle chart' + (rest(/^AOC\b/i) ? ' ' + rest(/^AOC\b/i) : '');
  else if (/^PATC\b/.test(T)) name = 'Precision approach terrain chart' + (rest(/^PATC\b/i) ? ' ' + rest(/^PATC\b/i) : '');
  else if (/^ATCSMAC\b/.test(T)) name = 'ATC surveillance minimum altitude chart' + (rest(/^ATCSMAC\b/i) ? ' ' + rest(/^ATCSMAC\b/i) : '');
  else if (/^FDA\b/.test(T)) name = 'Flight procedure design area' + (rest(/^FDA\b/i) ? ' ' + rest(/^FDA\b/i) : '');
  else if (/^WAY ?POINT LIST/.test(T)) name = 'Waypoint list';
  return { key, code, group, name: name.replace(/\s+/g, ' ').trim(), d: '' };
}

/* one store per AIP: where its files and lists go, how its aerodromes and versions are named */
function mk(R) {
  const IDXK = R.p + ':v1:idx', LK = (a, e) => R.p + ':v1:a:' + a + ':' + e, OK = (a, e, i, up) => R.r2 + '/' + a + '/' + e + '/' + (up ? up + '/' : '') + i + '.pdf';
  /* a version takes effect at 00:00 local time on its date */
  const effT = (e) => Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8)) - R.off * 3600_000;
  const aptOk = (a) => R.apt.test(a), effOk = (e) => /^20\d{6}$/.test(e) && !isNaN(effT(e));
  let MEM = null;
  const DOWN = R.label + ' charts are temporarily unavailable; please try again';
  /* no index yet: no aerodromes. A storage error (or an index that is not one) throws 503 and is not kept: a commit
     or a delete never writes every other aerodrome's charts away from an empty read (kvread.js) */
  async function readIdx(env, fresh) {
    if (!fresh && MEM && Date.now() - MEM.t < 60_000) return MEM.v;
    const raw = await kvJson(env.STORE, IDXK, { shape: 'object', msg: DOWN });
    if (raw && raw.apts != null && !plainObj(raw.apts)) { console.warn('[' + R.p + '] the chart index is not an index'); throw new StoreError(503, DOWN); }
    const v = raw ? { ...raw, apts: raw.apts || {} } : { at: 0, apts: {} }; MEM = { v, t: Date.now() }; return v;
  }
  /* an aerodrome's chart list for a version: null when it is not there, 503 when it cannot be read */
  const readList = (env, apt, eff) => kvJson(env.STORE, LK(apt, eff), { shape: 'object', msg: DOWN, get: { cacheTtl: 300 } });
  /* the version in force: the latest whose date has come, else (nothing yet) the first one to come */
  function pick(vers, now) {
    const t = now || Date.now(), L = (vers || []).slice().sort((a, b) => effT(a.eff) - effT(b.eff));
    const past = L.filter((v) => effT(v.eff) <= t), act = past.length ? past[past.length - 1] : L[0] || null;
    const next = act ? L.find((v) => effT(v.eff) > Math.max(t, effT(act.eff))) || null : null;
    return { act, next, pending: !!act && effT(act.eff) > t };
  }
  /* the index as /admin sees it: the ledger's (KV can be a minute behind another location's commit) */
  async function adminIdx(env) {
    if (!hasLedger(env)) return readIdx(env, true);
    const raw = (await docView(env, R.p, { Err: StoreError, msg: DOWN })).v[IDXK];
    return idxOf(raw);
  }
  function idxOf(raw) {
    if (raw != null && (!plainObj(raw) || (raw.apts != null && !plainObj(raw.apts)))) { console.warn('[' + R.p + '] the chart index is not an index'); throw new StoreError(503, DOWN); }
    return raw ? { ...raw, apts: raw.apts || {} } : { at: 0, apts: {} };
  }
  /* a change to the index, one after another through the ops ledger: fn(idx) -> { idx?, ...answer }, made again on the
     newer index when another change beat it there (so it only works out the change) */
  async function idxEdit(env, fn) {
    const r = await docEdit(env, R.p, async (v) => { const out = await fn(idxOf(v[IDXK])); if (out && out.idx) out.put = { [IDXK]: out.idx }; return out; }, { Err: StoreError, msg: DOWN });
    MEM = null; return r;
  }
  /* versions taken out of the index while KV's copy of it had not caught up (docEdit's kvSynced false): pilots read
     that copy, so their PDFs stay. They wait in the index's drop list ({ apt, eff, at }) and go with a later commit or
     delete once RETIRE_MS old (by then the copy has long caught up), unless that version was uploaded again meanwhile */
  const dropsOf = (idx) => (Array.isArray(idx.drop) ? idx.drop.filter((d) => d && aptOk(d.apt) && effOk(d.eff)) : []);
  function takeDue(idx, now) {
    const L = dropsOf(idx), inUse = (d) => (idx.apts[d.apt] || []).some((v) => v.eff === d.eff);
    const due = L.filter((d) => now - (+d.at || 0) >= RETIRE_MS && !inUse(d)), keep = L.filter((d) => !due.includes(d) && !inUse(d));
    if (keep.length) idx.drop = keep; else delete idx.drop;
    return due;
  }
  /* the versions a change took out: their files now, or (KV's copy behind) later */
  async function dropOrRetire(env, r, apt, vers, now) {
    if (!vers.length) return;
    if (r.kvSynced !== false) { for (const v of vers) await dropVersion(env, apt, v.eff).catch(() => {}); return; }
    await idxEdit(env, (idx) => { const L = dropsOf(idx).filter((d) => !(d.apt === apt && vers.some((v) => v.eff === d.eff))); idx.drop = [...L, ...vers.map((v) => ({ apt, eff: v.eff, at: now }))]; return { idx }; })
      .catch((e) => console.warn('[' + R.p + '] retire', e && e.message));
  }
  async function dropVersion(env, apt, eff) {
    const pre = R.r2 + '/' + apt + '/' + eff + '/';
    let cur; do { const l = await env.CHARTS.list({ prefix: pre, cursor: cur }); if (l.objects.length) await env.CHARTS.delete(l.objects.map((o) => o.key)); cur = l.truncated ? l.cursor : null; } while (cur);
    await env.STORE.delete(LK(apt, eff)).catch(() => {});
  }
  /* the folders of one aerodrome's version no list uses any more: those it replaced over RETIRE_MS ago (gone: { up: true }),
     and uploads never committed, ABANDON_MS old. keep: the folder in use, and those replaced less than RETIRE_MS ago */
  async function dropFolders(env, apt, eff, keep, gone) {
    const pre = R.r2 + '/' + apt + '/' + eff + '/', old = Date.now() - ABANDON_MS, del = [];
    let cur; do {
      const l = await env.CHARTS.list({ prefix: pre, cursor: cur });
      for (const o of l.objects) {
        const m = o.key.slice(pre.length).match(/^(?:([a-z0-9]+)\/)?\d+\.pdf$/); if (!m) continue;
        const up = m[1] || '';   // '' the folder of an upload from before Dec 2026
        if (keep.has(up)) continue;
        if (gone.has(up) || (o.uploaded && +new Date(o.uploaded) < old)) del.push(o.key);
      }
      cur = l.truncated ? l.cursor : null;
    } while (cur);
    for (let i = 0; i < del.length; i += 1000) await env.CHARTS.delete(del.slice(i, i + 1000));
  }
  /* a storage error answers as itself (503), not as navdata.js's catch-all 500 */
  async function admin(req, path, env, by) {
    try { return await adminRun(req, path, env, by); }
    catch (e) { if (e instanceof StoreError) return jsonRes({ error: e.message }, e.status); throw e; }
  }
  async function adminRun(req, path, env, by) {
    if (!env.CHARTS) return jsonRes({ error: 'The chart storage (R2) is not connected' }, 503);
    const who = lineS(typeof by === 'string' ? by : (by && by.email) || '', 120), now = Date.now(), url = new URL(req.url), B = '/admin/api/navdata/' + R.path;
    if (path === B && req.method === 'GET') return jsonRes({ apts: (await adminIdx(env)).apts || {} });
    if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
    if (path === B + '/put') {
      const apt = String(url.searchParams.get('apt') || ''), eff = String(url.searchParams.get('eff') || ''), i = +url.searchParams.get('i'), up0 = url.searchParams.get('up');
      if (!aptOk(apt) || !effOk(eff) || !Number.isInteger(i) || i < 0 || i >= FILES_MAX || (up0 != null && !okUp(up0))) return jsonRes({ error: 'Bad chart' }, 400);
      /* the chart itself, as the admin page sends it (a form on another site cannot send these types) */
      if (!/^application\/(pdf|octet-stream)\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send the chart as application/pdf' }, 415);
      const n = +(req.headers.get('Content-Length') || 0); if (n > PDF_MAX) return jsonRes({ error: 'That PDF is too large' }, 413);
      const buf = await req.arrayBuffer(); const u = new Uint8Array(buf, 0, Math.min(5, buf.byteLength));
      if (buf.byteLength > PDF_MAX) return jsonRes({ error: 'That PDF is too large' }, 413);
      if (String.fromCharCode(...u) !== '%PDF-') return jsonRes({ error: 'That is not a PDF' }, 400);
      /* into this upload's own folder, never over the PDFs a list in use points at. Without up (a page from before
         Dec 2026, or a first put): the folder of old only while this aerodrome and date have no list yet (nothing in
         use to write over: the old page commits as before); else a new folder, whose up is answered (a page that sends
         it with the rest and the commit goes on; one that does not is told to reload at the commit) */
      let up = up0 || '';
      if (!up && (await kvJson(env.STORE, LK(apt, eff), { shape: 'object', msg: DOWN }))) up = newUp();
      await env.CHARTS.put(OK(apt, eff, i, up), buf, { httpMetadata: { contentType: 'application/pdf' } });
      return jsonRes({ ok: true, s: buf.byteLength, ...(up ? { up } : {}) });
    }
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
    let b = {}; try { b = await req.json(); } catch (e) {}
    const apt = String(b.apt || '');
    if (!aptOk(apt)) return jsonRes({ error: 'Bad aerodrome' }, 400);
    if (path === B + '/delete') {
      /* the index first (no pilot is sent to the PDFs any more), then the files */
      const r = await idxEdit(env, (idx) => { const vers = idx.apts[apt] || []; delete idx.apts[apt]; idx.at = now; return { vers, due: takeDue(idx, now), idx }; });
      for (const d of r.due) await dropVersion(env, d.apt, d.eff).catch(() => {});
      await dropOrRetire(env, r, apt, r.vers, now);
      return jsonRes({ ok: true });
    }
    if (path !== B + '/commit') return jsonRes({ error: 'Not found' }, 404);
    const eff = String(b.eff || ''), files = Array.isArray(b.files) ? b.files : [], up = b.up == null || b.up === '' ? '' : String(b.up);
    if (!effOk(eff) || !files.length || files.length > FILES_MAX || (up && !okUp(up))) return jsonRes({ error: 'Bad chart list' }, 400);
    /* the index must be readable before anything is written (a failed read: 503, nothing changed) */
    await adminIdx(env);
    const prev = await kvJson(env.STORE, LK(apt, eff), { shape: 'object', msg: DOWN });
    /* without the upload's id: the folder of old, only for a first list (put sent the PDFs of a later one each to a
       folder of its own, from a page from before Dec 2026: it must reload) */
    if (!up && prev) return jsonRes({ error: 'This page is out of date: reload it, then send the folder again' }, 409);
    const out = [], seen = new Set();
    for (const f of files) {
      const i = +f.i, info = R.info(f.file, apt);
      if (!Number.isInteger(i) || i < 0 || i >= FILES_MAX || !info || seen.has(info.key)) return jsonRes({ error: 'Bad chart in the list: ' + lineS(f.file, 80) }, 400);
      seen.add(info.key); out.push({ i, ...info, s: +f.s || 0, ...(f.chg ? { chg: 1 } : {}) });
    }
    /* every PDF must be in this upload's folder before the list says so */
    const heads = await Promise.all(out.map((f) => env.CHARTS.head(OK(apt, eff, f.i, up))));
    const miss = out.filter((f, k) => !heads[k]); if (miss.length) return jsonRes({ error: miss.length + ' of the PDFs did not arrive: send the folder again' }, 409);
    if (R.sort) out.sort((a, c) => (a.code === 'APD' ? 0 : 1) - (c.code === 'APD' ? 0 : 1) || a.group.localeCompare(c.group) || a.name.localeCompare(c.name, 'en', { numeric: true }));
    /* the switch: the list now points at this folder. The one it replaced is kept a while (old), for a list read a
       moment before; those replaced over RETIRE_MS ago go below */
    const was = (prev && Array.isArray(prev.old) ? prev.old : []).filter((o) => o && typeof o.up === 'string' && o.up !== up);
    if (prev && Array.isArray(prev.files) && (prev.up || '') !== up) was.push({ up: prev.up || '', at: now });
    const old = was.filter((o) => now - (+o.at || 0) < RETIRE_MS), expired = new Set(was.filter((o) => !old.includes(o)).map((o) => o.up));
    await env.STORE.put(LK(apt, eff), JSON.stringify({ eff, ...(up ? { up } : {}), files: out, ...(old.length ? { old } : {}) }));
    const size = out.reduce((s, f) => s + f.s, 0);
    const r = await idxEdit(env, (idx) => {
      let vers = (idx.apts[apt] || []).filter((v) => v.eff !== eff).concat([{ eff, n: out.length, size, at: now, by: who }]);
      /* keep the version in force and the ones to come; older ones go */
      const { act } = pick(vers, now), gone = vers.filter((v) => act && effT(v.eff) < effT(act.eff));
      vers = vers.filter((v) => !gone.includes(v)).sort((a, c) => effT(a.eff) - effT(c.eff));
      idx.apts[apt] = vers; idx.at = now;
      return { vers, gone, due: takeDue(idx, now), idx };
    });
    const { vers } = r;
    for (const d of r.due) await dropVersion(env, d.apt, d.eff).catch(() => {});
    await dropOrRetire(env, r, apt, r.gone, now);
    await dropFolders(env, apt, eff, new Set([up, ...old.map((o) => o.up)]), expired).catch((e) => console.warn('[' + R.p + '] old folders', e && e.message));
    return jsonRes({ ok: true, apt, versions: vers });
  }
  /* the Charts list for an aerodrome, or null when none were uploaded (the next source's answer then). A storage error
     throws StoreError 503 (index.js answers it as JSON): never "no charts here" for charts that are */
  async function list(icao, env, me) {
    if (!env.CHARTS || !aptOk(icao)) return null;
    const vers = (await readIdx(env)).apts[icao];
    if (!vers || !vers.length) return null;
    const base = { src: R.src, label: R.label, aip: R.aip, airport: { icao, name: '' } };
    if (!me) return { ...base, cycle: null, charts: [], notFound: true, signin: true };
    const { act, next, pending } = pick(vers);
    const L = await readList(env, icao, act.eff);
    if (!L || !Array.isArray(L.files)) return { ...base, cycle: null, charts: [], notFound: true };
    return { ...base, cycle: R.cy + act.eff, eff: effIso(act.eff), from: new Date(effT(act.eff)).toISOString(), to: next ? new Date(effT(next.eff)).toISOString() : null,
      next: next ? { eff: effIso(next.eff) } : null, pending,
      charts: L.files.map((f) => ({ code: f.code, group: f.group, name: f.name, pdf: icao + '/' + f.key, changed: f.chg ? true : f.d === act.eff })), notFound: false };
  }
  /* one chart PDF: cycle=<CY>yyyymmdd&file=<ICAO>/<key>. Only the version the Charts list shows now (pick's act: the
     one in force, or the first to come while none is yet), so a version staff committed ahead stays unseen until its
     date. opt.any (staff on /admin, behind Cloudflare Access): any version uploaded, to check one before it takes over */
  async function pdf(url, env, h, me, opt = {}) {
    const cycle = url.searchParams.get('cycle') || '', file = url.searchParams.get('file') || '';
    const eff = cycle.slice(2), apt = file.slice(0, 4), key = file.slice(5);
    if (!new RegExp('^' + R.cy + '\\d{8}$').test(cycle) || !aptOk(apt) || file[4] !== '/' || !key || key.length > 240) return jsonRes({ error: 'Invalid chart' }, 400, h);
    if (!me) return jsonRes({ error: 'Sign in to see ' + R.label + ' charts' }, 401, h);
    if (!env.CHARTS) return jsonRes({ error: 'Chart storage is not connected' }, 503, h);
    if (!(opt && opt.any)) {
      /* the index as this isolate has it (a minute at most), and once more from KV when that says no: a list read in
         another isolate may already show a version committed since. For GRACE after a version takes over, the one before
         it too: a Charts list opened before then still names it (the EFB keeps a list it has), and its PDFs are still in
         R2 until the next commit drops it */
      const shown = async (fresh) => {
        const now = Date.now(), vers = (await readIdx(env, fresh)).apts[apt] || [], v = pick(vers, now).act;
        if (!v) return false;
        if (v.eff === eff) return true;
        if (now - effT(v.eff) >= GRACE) return false;
        const prev = vers.filter((x) => effT(x.eff) < effT(v.eff)).sort((a, b) => effT(b.eff) - effT(a.eff))[0];
        return !!prev && prev.eff === eff;
      };
      try {
        if (!(await shown(false)) && !(await shown(true))) {
          if (effOk(eff) && effT(eff) > Date.now()) return jsonRes({ error: 'That ' + R.label + ' chart is not in force yet' }, 403, h);
          return jsonRes({ error: 'That chart is no longer in ' + R.label + ' here. Open the chart list again.' }, 404, h);
        }
      } catch (e) { return jsonRes({ error: e.message }, e.status || 503, h); }
    }
    let L; try { L = await readList(env, apt, eff); } catch (e) { return jsonRes({ error: e.message }, e.status || 503, h); }
    const f = L && Array.isArray(L.files) && L.files.find((x) => x.key === key);
    if (!f) return jsonRes({ error: 'That chart is no longer in ' + R.label + ' here. Open the chart list again.' }, 404, h);
    const o = await env.CHARTS.get(OK(apt, eff, f.i, L.up));
    if (!o) return jsonRes({ error: 'The chart file is missing' }, 404, h);
    return new Response(o.body, { status: 200, headers: { ...h, 'Content-Type': 'application/pdf', 'Cache-Control': 'private, max-age=86400', Vary: 'Authorization' } });
  }
  /* the hourly health check (navhealth.js): one chart in force, the way a pilot is sent to it: the first aerodrome
     (by code) with a version in force in KV's index (what the Charts list reads), that version's list, and its first
     PDF's head in R2. -> { ok: true, skipped: true } with nothing in force yet; { ok, apt, eff, key, err }. A storage
     error throws (StoreError), never "nothing uploaded" */
  async function probe(env, now = Date.now()) {
    const A = (await readIdx(env, true)).apts || {};
    let apt = null, act = null;
    for (const a of Object.keys(A).sort()) {
      if (!aptOk(a) || !Array.isArray(A[a])) continue;
      const p = pick(A[a].filter((v) => v && effOk(String(v.eff))), now);
      if (p.act && !p.pending) { apt = a; act = p.act; break; }
    }
    if (!apt) return { ok: true, skipped: true };
    const at = { apt, eff: act.eff };
    if (!env.CHARTS) return { ok: false, ...at, err: 'The chart storage (R2) is not connected' };
    const L = await readList(env, apt, act.eff);
    const f = L && Array.isArray(L.files) ? L.files.find((x) => x && Number.isInteger(x.i)) : null;
    if (!f) return { ok: false, ...at, err: 'The index names this version but its chart list is ' + (L ? 'empty' : 'not in KV') };
    const key = OK(apt, act.eff, f.i, L.up);
    let h; try { h = await env.CHARTS.head(key); } catch (e) { return { ok: false, ...at, key, err: 'R2 did not answer: ' + String((e && e.message) || e).slice(0, 160) }; }
    return h ? { ok: true, ...at, key } : { ok: false, ...at, key, err: 'The chart ' + key + ' is not in R2' };
  }
  /* KV's copy of the index, read now (what the pilots' side reads; the health check compares it with the ledger's) */
  const kvIdx = (env) => readIdx(env, true);
  return { pick, admin, list, pdf, status: (env) => adminIdx(env), effT, probe, kvIdx };
}

const JP = mk({ p: 'jpch', r2: 'jp', path: 'jpcharts', apt: /^R[JO][A-Z]{2}$/, off: 0, src: 'jp', label: 'AIP Japan', aip: SWIM, cy: 'JP', info: jpChartInfo, sort: true });
const CN = mk({ p: 'cnch', r2: 'cn', path: 'cncharts', apt: /^Z[A-Z]{3}$/, off: 8, src: 'cn', label: 'AIP China', aip: EAIP, cy: 'CN', info: cnChartInfo, sort: false });

export const jpPick = JP.pick, jpChartsAdmin = JP.admin, jpChartsList = JP.list, jpChartPdf = JP.pdf, jpChartsStatus = JP.status;
export const cnPick = CN.pick, cnChartsAdmin = CN.admin, cnChartsList = CN.list, cnChartPdf = CN.pdf, cnChartsStatus = CN.status;
export const AIPCH = { jp: JP, cn: CN };

/* ---------- Nav Data health, every hour (Dec 2026) ----------
   After the hourly cron's Nav Data checks (navdata.js navCron), navHealth looks at whether the EFB's navigation data
   is served as it should be, and keeps what it finds as incidents in KV health:v1:nav. Something outside the Worker
   (an ops agent, a monitor) pulls them with a token: GET /api/health/navdata. Nothing here sends mail or changes the
   data; nothing here re-asks the 37 outside sites either (that is navCron's, every 6 hours, kept in nav:v1:chk).

   The probes do not lean on the Nav Data page (navStatus), which shows a store it cannot read as "off": here a read
   that fails is a failure (fail-closed), and one that finds nothing yet is fine.
     P0  kv          KV (STORE) answers: cnaip:v1:idx, jpch:v1:idx and nav:v1:chk read with kvJson (an error or a
                     value that is not what is kept there fails; a key not there yet is fine)
         ledger      the AIP and chart indexes as /admin reads them (aipIndex, AIPCH.*.status) and, with the LEDGER
                     binding, as the ledger has them (docRead: docView would fall back to KV and hide a ledger down)
         r2:jp r2:cn one chart in force, as a pilot is sent to it: the KV index, the aerodrome's list, the PDF's head in
                     R2 (jpcharts.js probe). Nothing uploaded yet is fine
         ext:mass    over half of the outside sources checked fail at once: one incident, not thirty
     P1  aip:cn aip:jp   the AIRAC in force has its airway cells in KV (a list of one key: never the multi-MB values)
         sync:cn sync:jp sync:jpch sync:cnch   KV's copy of an index (what pilots read) matches the ledger's, once the
                     last change is SYNC_GRACE old (degraded: behind; fail: another AIRAC or version in force)
         airac:cur   the AIRAC in force has every upload staff make (airacmail.js remindNeeds)
         airac:next  the next AIRAC's uploads: missing 7 days or less before it = P1, 7 to 14 days = P2
         faa         the FAA's d-TPP has the cycle in force (P1); the next one, 7 days before it starts (P2)
         cron:nav    every source in nav:v1:chk was checked within 12 hours (navCron is running)
         ext:openaip openAIP refused the API key (HTTP 401/403, or no key)
     P2  fir apts aero atc   the derived data sets rebuilt in time (14, 16, 16 and 10 days; the airports also when missing)
         ext:<id>    one outside source (navdata.js CHECKS, not the EFB's own) fails two readings in a row: a reading
                     is one of navCron's checks (r.at), so the same answer read again an hour later is no new evidence
         navdata:exe the Polaris Navdata download (GitHub release "navdata") answers HEAD with 2xx/3xx in 8 s
   A P0 probe that fails is asked once more after deps.retryMs (3 s) before it counts.

   KV health:v1:nav -> { v: 1, at, seq, items: { id: { st, sev, fp, title, detail, since, fails, oks, notifiedAt,
     notifiedFp, flaps, flapping, shown, shownSev, rd, hint, last } }, events: [the last 50] }
     st 'ok'|'degraded'|'fail' (the open incident's; 'ok' when none), sev 'P0'|'P1'|'P2'|null, fp what the problem
     is (a change of it at the same severity is told at once for P0/P1), since when the incident opened (0: none),
     fails/oks bad/good observations in a row, flaps the opens and resolves of the last 24 h, shown the incident the
     last event told about (0: a resolve, or nothing), rd the reading an ext:<id> last counted.
   An incident opens on its first bad observation (ext:<id> and navdata:exe: the second), and resolves after OKS (2) good
   ones in a row. Events: open, escalate (P2 -> P1 -> P0, or degraded -> fail: at once), reminder (the same problem
   still there: P0 every 6 h, P1 every 24 h, P2 never: the puller's digest has them), resolve. An item that opened or
   resolved more than FLAP_N (4) times in 24 h is flapping: that is told once (flapping: true), then nothing until it
   has been still for 6 h, when the puller is brought up to date. A KV key health:v1:mute:<id> (any value; give it an
   expiry) keeps an item's events back; the state still moves, and what was missed is told once the key is gone.
   Event: { seq, incidentId: 'nav:<id>:<since>', id, transition, sev, title, detail, codeFixableHint, adminUrl, at }.
   seq only grows: a state started afresh (none yet, or not readable as one) counts on from the time in seconds, so a
   puller's ?since= cursor never hides new events.

   GET /api/health/navdata (Authorization: Bearer <HEALTH_TOKEN>, a Worker secret) [?since=<seq>]
     -> { ok, at, seq, summary: { p0, p1, p2, total }, items, events } (only events with seq > since). 503 while
     HEALTH_TOKEN is not set, 401 without the token; never the environment, the token or anything else kept. */
import { kvJson, StoreError } from './kvread.js';
import { aipIndex, cnIndex, cnActive, AIP_REG } from './cnaip.js';
import { AIPCH } from './jpcharts.js';
import { remindNeeds } from './airacmail.js';
import { CHECKS, cleanChk } from './navdata.js';
import { hasLedger, docRead } from './ledger.js';

const KEY = 'health:v1:nav', MUTE = 'health:v1:mute:', CHK = 'nav:v1:chk';
export const ADMIN_URL = 'https://efb-api.koz8738.com/admin#navdata';
export const EXE_URL = 'https://github.com/KOZ8738/home/releases/download/navdata/PolarisNavdata.exe';
const MIN = 60_000, H = 3600_000, DAY = 86400_000;
const COOLDOWN = { P0: 6 * H, P1: 24 * H };              /* P2: no reminder of its own */
const SEV = { P0: 3, P1: 2, P2: 1 }, ST = { ok: 0, degraded: 1, fail: 2 };
const EVENTS_MAX = 50, OKS = 2, FLAP_N = 4, FLAP_QUIET = 6 * H;
const SYNC_GRACE = 15 * MIN, CRON_STALE = 12 * H, MASS_MIN = 6, EXE_MS = 8000, RETRY_MS = 3000;
/* navdata.js CHECKS that look at the EFB's own store, not an outside site */
const OWN = new Set(['layouts', 'navproc']);
const UA = { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' };
const msgOf = (e) => (e && (e.name === 'AbortError' || e.name === 'TimeoutError') ? 'no answer in time' : String((e && e.message) || e)).slice(0, 200);
const line = (s, n = 400) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);
const ymd = (t) => { const n = typeof t === 'string' ? Date.parse(t) : +t; return Number.isFinite(n) && n > 0 ? new Date(n).toISOString().slice(0, 10) : '?'; };
const hoursAgo = (t, now) => Math.round((now - t) / H) + ' h ago';
const daysOld = (t, now) => Math.floor((now - t) / DAY) + ' days';

/* what the puller can do about each: "code", "manual" (staff on /admin), "external" (wait for the source), "infra" */
const HINT = {
  kv: 'infra: Cloudflare KV (STORE) is failing; see the Cloudflare status page and Workers Logs ([kv]). Code only if a deploy changed the binding',
  ledger: 'infra: the ops ledger (LEDGER Durable Object) or KV does not answer; see Workers Logs ([ledger])',
  r2: 'manual: the chart index names a PDF R2 (CHARTS) does not have; send that aerodrome again on /admin › Nav Data (infra if R2 itself fails)',
  aip: 'manual: the AIRAC in force has no airway cells in KV; upload it again on /admin › Nav Data',
  sync: 'infra or code: the ledger has not copied its index to KV, which the pilots read; see Workers Logs ([ledger]), its alarm retries the copy',
  airac: 'manual: upload it on /admin › Nav Data (the CAAC eAIP and JCAB SWIM need a sign-in, so staff download it)',
  faa: 'external: the FAA has not put the cycle on aeronav.faa.gov; nothing to fix here',
  cron: 'code: the Nav Data checks (navCron on the hourly cron "7 * * * *") are not running or not saving; see scheduled() in index.js and Workers Logs ([navdata])',
  key: 'manual: openAIP refused the API key; set a new one (wrangler secret put OPENAIP_API_KEY)',
  ext: 'external or code: the site is down, or it changed and its reader (eaip.js, navdata.js CHECKS) needs updating',
  mass: 'code or infra: most outside sources fail at once, so the Worker\'s own requests (or what they share: fetchT, the User-Agent) are the likely cause, not the sites',
  stale: 'code: the data set is not being rebuilt; fir, apts and aero are rebuilt by the EFB server when asked (index.js, aero.js), atc by the "VATSIM ATC index" GitHub Action',
  exe: 'manual: the GitHub release "navdata" or its PolarisNavdata.exe is missing; run the "Build Polaris Navdata" workflow',
};

/* ---- observations: { id, st: 'ok'|'degraded'|'fail'|'unknown', sev, title, detail, hint, fp, need, rd } ----
   unknown: nothing can be said this run (what it reads could not be read, and that is another item's incident): the
   item stays as it is */
const ok = (id, title, detail, x) => ({ id, st: 'ok', sev: null, title, detail: line(detail), ...x });
const bad = (id, st, sev, title, detail, hint, x) => ({ id, st, sev, title: line(title, 200), detail: line(detail), hint, ...x });
const unknown = (id) => ({ id, st: 'unknown' });
const sleep0 = (ms) => new Promise((r) => setTimeout(r, ms));

/* a P0 probe, once more after ms when it throws or answers { ok: false }; the second answer is the answer */
async function twice(fn, o) {
  try { const r = await fn(); if (!r || r.ok !== false) return r; } catch (e) { /* asked again below */ }
  if (o.retryMs > 0) await o.sleep(o.retryMs);
  return fn();
}
const again = (o) => (o.retryMs > 0 ? ' (twice, ' + Math.round(o.retryMs / 100) / 10 + ' s apart)' : '');

/* A1: KV answers. -> { obs, chk: navdata.js's record of the checks, null when it could not be read } */
async function pKv(env, o) {
  try {
    const v = await twice(async () => {
      if (!env.STORE) throw new Error('The STORE binding is missing');
      const got = {};
      for (const k of ['cnaip:v1:idx', 'jpch:v1:idx', CHK]) {
        try { got[k] = await kvJson(env.STORE, k, { shape: 'object' }); } catch (e) { throw new Error(k + ': ' + msgOf(e)); }
      }
      return got;
    }, o);
    return { obs: [ok('kv', 'KV store', 'cnaip:v1:idx, jpch:v1:idx and nav:v1:chk read')], chk: cleanChk(v[CHK]) };
  } catch (e) {
    return { obs: [bad('kv', 'fail', 'P0', 'KV store cannot be read', msgOf(e) + again(o), HINT.kv, { fp: 'kv' })], chk: null };
  }
}

/* A2: the indexes as /admin reads them, and as the ledger has them. -> { obs, L } where L is { cn, jp, jpch, cnch: the
   ledger's index (null: none) }, null without the LEDGER binding (KV is the index), undefined when it failed */
const LDOC = { cn: 'cnaip', jp: 'jpaip', jpch: 'jpch', cnch: 'cnch' };
async function pLedger(env, o) {
  try {
    const L = await twice(async () => {
      const out = {};
      if (hasLedger(env)) {
        for (const [k, doc] of Object.entries(LDOC)) {
          let r; try { r = await docRead(env, doc); } catch (e) { throw new Error('the ledger (doc:' + doc + '): ' + msgOf(e)); }
          const v = r && r.v && typeof r.v === 'object' ? r.v[doc + ':v1:idx'] : null;
          out[k] = v == null ? null : v;
        }
      }
      /* as /admin reads them, shape-checked: a StoreError here is the failure (never .catch(() => null)) */
      await Promise.all([aipIndex(env, 'cn'), aipIndex(env, 'jp'), AIPCH.jp.status(env), AIPCH.cn.status(env)]);
      return out;
    }, o);
    const has = hasLedger(env);
    return { obs: [ok('ledger', 'Ops ledger', has ? 'The AIP and chart indexes answer' : 'No LEDGER binding: the indexes are KV\'s')], L: has ? L : null };
  } catch (e) {
    return { obs: [bad('ledger', 'fail', 'P0', 'The AIP and chart indexes cannot be read', msgOf(e) + again(o), HINT.ledger, { fp: 'ledger' })], L: undefined };
  }
}

/* A3: one chart in force, the way a pilot is sent to it */
async function pR2(env, o, rg) {
  const id = 'r2:' + rg, name = rg === 'jp' ? 'Japan' : 'China';
  try {
    const r = await twice(() => AIPCH[rg].probe(env, o.now), o);
    if (r && r.ok) return ok(id, 'AIP ' + name + ' charts in R2', r.skipped ? 'Nothing in force yet' : r.apt + ' ' + r.eff + ': ' + r.key + ' is there');
    return bad(id, 'fail', 'P0', 'AIP ' + name + ' charts: a PDF pilots are sent to cannot be opened', line(r && r.err) + (r && r.apt ? ' (' + r.apt + ', version ' + r.eff + ')' : '') + again(o), HINT.r2, { fp: r && r.apt ? r.apt + ' ' + r.eff : 'r2' });
  } catch (e) {
    return bad(id, 'fail', 'P0', 'AIP ' + name + ' charts cannot be checked', msgOf(e) + again(o), HINT.r2, { fp: 'read' });
  }
}

/* A5: KV's copy (what pilots read) against the ledger's index. act(idx) -> what is in force, compared as JSON */
function syncObs(id, title, L, lv, kv, act, show, now) {
  if (L === undefined) return unknown(id);
  if (L === null) return ok(id, title, 'No ledger: KV is the index');
  const la = +(lv && lv.at) || 0, ka = +(kv && kv.at) || 0;
  if (la === ka) return ok(id, title, 'KV has the ledger\'s index');
  if (now - Math.max(la, ka) < SYNC_GRACE) return ok(id, title, 'KV is catching up with a change ' + Math.round((now - Math.max(la, ka)) / MIN) + ' min old');
  const a = act(lv), b = act(kv), same = JSON.stringify(a) === JSON.stringify(b);
  if (same) return bad(id, 'degraded', 'P1', title + ': KV\'s copy is behind the ledger', 'The ledger\'s index changed ' + ymd(la) + ' (' + hoursAgo(la, now) + '), KV\'s copy is of ' + (ka ? ymd(ka) : 'nothing') + '; what is in force is the same', HINT.sync, { fp: 'behind' });
  return bad(id, 'fail', 'P1', title + ': pilots are served another version than the ledger\'s', show(a, b), HINT.sync, { fp: 'act ' + JSON.stringify(a) + ' ' + JSON.stringify(b) });
}

/* A4 and A5 for an AIP data set (cnaip.js) */
async function pAip(env, o, rg, L) {
  const R = AIP_REG[rg], name = R.name + ' AIP data', out = [];
  let K;
  try { K = await cnIndex(env, true, rg); }
  catch (e) { return [bad('aip:' + rg, 'fail', 'P1', name + ': its index cannot be read', msgOf(e), HINT.aip, { fp: 'read' }), unknown('sync:' + rg)]; }
  const act = cnActive(K, o.now);
  if (!act) out.push(ok('aip:' + rg, name, 'Nothing in force'));
  else {
    try {
      const l = await env.STORE.list({ prefix: R.p + 'c:' + act.cycle + ':', limit: 1 });
      out.push(l && Array.isArray(l.keys) && l.keys.length ? ok('aip:' + rg, name, 'AIRAC ' + act.cycle + ' in force, its cells kept')
        : bad('aip:' + rg, 'fail', 'P1', name + ': AIRAC ' + act.cycle + ' is in force but has no airways in KV', 'No key under ' + R.p + 'c:' + act.cycle + ': pilots get no airways, fixes or navaids for ' + R.name, HINT.aip, { fp: act.cycle }));
    } catch (e) { out.push(bad('aip:' + rg, 'fail', 'P1', name + ': its cells cannot be listed', msgOf(e), HINT.aip, { fp: 'list' })); }
  }
  const cy = (x) => (cnActive(x, o.now) || {}).cycle || null, f = (c) => (c ? 'AIRAC ' + c : 'nothing');
  out.push(syncObs('sync:' + rg, name + ' index', L, L && L[rg], K, cy, (a, b) => 'The ledger has ' + f(a) + ' in force, KV serves ' + f(b), o.now));
  return out;
}

/* A5 for a chart index (jpcharts.js): the version in force of each aerodrome */
async function pChartsSync(env, o, rg, L) {
  const S = AIPCH[rg], d = rg + 'ch', id = 'sync:' + d, name = 'AIP ' + (rg === 'jp' ? 'Japan' : 'China') + ' chart index';
  let K;
  try { K = await S.kvIdx(env); } catch (e) { return [bad(id, 'fail', 'P1', name + ': KV\'s copy cannot be read', msgOf(e), HINT.sync, { fp: 'read' })]; }
  const act = (x) => {
    const A = (x && x.apts && typeof x.apts === 'object') ? x.apts : {}, m = {};
    for (const a of Object.keys(A).sort()) {
      const p = S.pick((Array.isArray(A[a]) ? A[a] : []).filter((v) => v && /^20\d{6}$/.test(String(v.eff))), o.now);
      if (p.act) m[a] = p.act.eff;
    }
    return m;
  };
  const show = (a, b) => {
    const diff = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);
    return diff.length + ' aerodromes differ (ledger / KV): ' + diff.slice(0, 6).map((k) => k + ' ' + (a[k] || 'none') + ' / ' + (b[k] || 'none')).join(', ') + (diff.length > 6 ? ' and ' + (diff.length - 6) + ' more' : '');
  };
  return [syncObs(id, name, L, L && L[d], K, act, show, o.now)];
}

/* A6, A7: the uploads staff make for the AIRAC in force and the next one */
async function pAirac(env, o) {
  const cur = o.airac(o.now), next = o.airac(Date.parse(cur.to) + 60_000), out = [];
  const names = (L) => L.map((s) => s.name).join(', '), ids = (L) => L.map((s) => s.id).sort().join(',');
  const what = (L) => L.map((s) => s.name + ' (' + s.how + ')').join('; ');
  try {
    const n = await remindNeeds(env, cur);
    out.push(n.need.length ? bad('airac:cur', 'fail', 'P1', 'AIRAC ' + cur.cycle + ' (in force since ' + ymd(cur.from) + ') is not uploaded: ' + names(n.need), 'Pilots still get an earlier cycle\'s data for: ' + what(n.need), HINT.airac, { fp: cur.cycle + ':' + ids(n.need) })
      : ok('airac:cur', 'AIRAC ' + cur.cycle + ' uploads', n.done.length ? 'Uploaded: ' + names(n.done) : 'No region uploaded by staff is in use'));
  } catch (e) { out.push(bad('airac:cur', 'fail', 'P1', 'The AIRAC ' + cur.cycle + ' uploads cannot be checked', msgOf(e), HINT.airac, { fp: 'read' })); }
  try {
    const n = await remindNeeds(env, next), left = Date.parse(next.from) - o.now, d = Math.max(0, Math.ceil(left / DAY));
    if (!n.need.length || left > 14 * DAY) out.push(ok('airac:next', 'AIRAC ' + next.cycle + ' uploads', n.need.length ? 'Starts in ' + d + ' days; not uploaded yet: ' + names(n.need) : n.done.length ? 'Uploaded: ' + names(n.done) : 'No region uploaded by staff is in use'));
    else {
      const p1 = left <= 7 * DAY;
      out.push(bad('airac:next', p1 ? 'fail' : 'degraded', p1 ? 'P1' : 'P2', 'AIRAC ' + next.cycle + ' starts in ' + d + ' days (' + ymd(next.from) + ') and is not uploaded: ' + names(n.need), 'Still to upload: ' + what(n.need), HINT.airac, { fp: next.cycle + ':' + ids(n.need) }));
    }
  } catch (e) { out.push(bad('airac:next', 'fail', 'P2', 'The AIRAC ' + next.cycle + ' uploads cannot be checked', msgOf(e), HINT.airac, { fp: 'read' })); }
  return out;
}

/* A8: the FAA's charts, from navCron's reading (us-charts) */
function pFaa(chk, o) {
  if (!chk) return [unknown('faa')];
  const r = chk.r['us-charts'], cur = o.airac(o.now);
  if (!r) return [ok('faa', 'FAA charts', 'Not checked yet')];
  if (r.err) return [unknown('faa')];                     /* the check itself failed: ext:us-charts has it */
  /* a reading from before the AIRAC changed says nothing of the cycle in force, unless it named it as the next */
  const curOk = r.cur === cur.cycle ? !!r.curOk : r.next === cur.cycle && r.nextOk ? true : null;
  if (curOk === null) return [unknown('faa')];
  if (!curOk) return [bad('faa', 'fail', 'P1', 'FAA charts: AIRAC ' + cur.cycle + ' is not on the FAA server', 'The d-TPP index of ' + cur.cycle + ' was not there when checked ' + hoursAgo(r.at, o.now) + ': the Charts app has no US charts', HINT.faa, { fp: cur.cycle })];
  const nf = Date.parse(r.nextFrom);
  if (r.cur === cur.cycle && !r.nextOk && nf - o.now <= 7 * DAY) return [bad('faa', 'degraded', 'P2', 'FAA charts: AIRAC ' + r.next + ' starts ' + ymd(nf) + ' and is not published yet', 'Checked ' + hoursAgo(r.at, o.now) + '; it switches by itself once the FAA publishes it', HINT.faa, { fp: r.next })];
  return [ok('faa', 'FAA charts', 'AIRAC ' + cur.cycle + ' in use')];
}

/* A10: navCron keeps checking (each source about every 6 hours) */
function pCron(chk, o) {
  if (!chk) return [unknown('cron:nav')];
  const ids = Object.keys(CHECKS).filter((i) => chk.r[i]);
  if (!ids.length) return [ok('cron:nav', 'Nav Data checks (hourly cron)', 'Nothing checked yet')];
  const old = ids.filter((i) => o.now - (+chk.r[i].at || 0) > CRON_STALE);
  if (!old.length) return [ok('cron:nav', 'Nav Data checks (hourly cron)', ids.length + ' sources, each checked within 12 h')];
  const first = old.slice().sort((a, b) => (+chk.r[a].at || 0) - (+chk.r[b].at || 0))[0];
  return [bad('cron:nav', 'fail', 'P1', 'Nav Data checks have stalled: ' + old.length + ' of ' + ids.length + ' sources not checked for over 12 h', 'Each is checked about every 6 h; the oldest, ' + first + ', ' + hoursAgo(+chk.r[first].at || 0, o.now), HINT.cron, { fp: 'stale' })];
}

/* A11: the outside sources, from navCron's readings. bad as the Nav Data page has it (navStatus's fail) */
const extBad = (id, r) => !!(r && r.err) && (!id.startsWith('ea-') || (r.n == null && !r.eff));
function pExt(chk, o) {
  const ids = Object.keys(CHECKS).filter((i) => !OWN.has(i));
  if (!chk) return [unknown('ext:mass'), ...ids.map((i) => unknown('ext:' + i))];
  const seen = ids.filter((i) => chk.r[i]), down = seen.filter((i) => extBad(i, chk.r[i]));
  if (seen.length >= MASS_MIN && down.length * 2 > seen.length) {
    return [bad('ext:mass', 'fail', 'P0', down.length + ' of ' + seen.length + ' outside Nav Data sources fail at once', 'Failing: ' + down.slice(0, 12).join(', ') + (down.length > 12 ? ' and ' + (down.length - 12) + ' more' : '') + '. ' + down[0] + ': ' + line(chk.r[down[0]].err, 120), HINT.mass, { fp: 'mass' }),
      ...ids.map((i) => unknown('ext:' + i))];
  }
  const out = [ok('ext:mass', 'Outside Nav Data sources', down.length + ' of ' + seen.length + ' failing')];
  for (const i of ids) {
    const r = chk.r[i], id = 'ext:' + i;
    if (!r) { out.push(ok(id, 'Nav Data source ' + i, 'Not checked yet')); continue; }
    const rd = +r.at || 0;
    if (i === 'openaip' && r.err && /HTTP 40[13]\b|OPENAIP_API_KEY/.test(String(r.err))) out.push(bad(id, 'fail', 'P1', 'openAIP refused the API key', line(r.err), HINT.key, { rd, fp: 'key' }));
    else if (extBad(i, r)) out.push(bad(id, 'fail', 'P2', 'Nav Data source ' + i + ' does not answer', line(r.err) + ' (checked ' + hoursAgo(rd, o.now) + ')', HINT.ext, { rd, need: 2, fp: 'down' }));
    else out.push(ok(id, 'Nav Data source ' + i, 'Answering', { rd }));
  }
  return out;
}

/* A9: the data sets the EFB server builds and keeps. A value is read as text and only its time picked out: fir:v2b
   and atc:v2:lk are large, and parsing them every hour is not needed */
async function pStale(env, o) {
  const kv = env.STORE, now = o.now;
  const one = async (id, title, fn) => { try { return await fn(); } catch (e) { return bad(id, 'fail', 'P2', title + ' cannot be read', msgOf(e), HINT.stale, { fp: 'read' }); } };
  const stale = (id, title, t, max, what) => (now - t > max ? bad(id, 'degraded', 'P2', title + ' not rebuilt for ' + daysOld(t, now), what + ' ' + ymd(t) + '; it should be rebuilt within ' + Math.round(max / DAY) + ' days', HINT.stale, { fp: 'stale' }) : ok(id, title, what + ' ' + ymd(t)));
  return Promise.all([
    one('fir', 'FIR boundaries', async () => {
      const s = await kv.get('fir:v2b');
      if (!s) return ok('fir', 'FIR boundaries', 'Built the first time the Map asks');
      const m = /^\s*\{\s*"t"\s*:\s*(\d+)/.exec(s), t = m ? +m[1] : +(JSON.parse(s) || {}).t || 0;
      return stale('fir', 'FIR boundaries', t, 14 * DAY, 'Built');
    }),
    one('apts', 'Airports (OurAirports)', async () => {
      const t = +(await kv.get('apts:v1:t')) || 0;
      if (!t) return bad('apts', 'degraded', 'P2', 'Airports (OurAirports) are not built', 'apts:v1:t is not in KV: kept 30 days and rebuilt after 14 when the EFB asks, so nobody asked for a month or the rebuild fails', HINT.stale, { fp: 'missing' });
      return stale('apts', 'Airports (OurAirports)', t, 16 * DAY, 'Built');
    }),
    one('aero', 'Navaids and runway ends (OurAirports)', async () => {
      const t = +(await kv.get('aero:v1:t')) || 0;
      return t ? stale('aero', 'Navaids and runway ends (OurAirports)', t, 16 * DAY, 'Built') : ok('aero', 'Navaids and runway ends (OurAirports)', 'Built the first time the Map asks');
    }),
    one('atc', 'VATSIM ATC index', async () => {
      const s = await kv.get('atc:v2:lk');
      if (!s) return ok('atc', 'VATSIM ATC index', 'Not uploaded yet');
      const m = /"built"\s*:\s*"([^"]{1,40})"/.exec(s.slice(0, 600)), b = m ? m[1] : (JSON.parse(s) || {}).built, t = Date.parse(b) || 0;
      return stale('atc', 'VATSIM ATC index', t, 10 * DAY, 'Built');
    }),
  ]);
}

/* A12: the Polaris Navdata download the EFB links to. A redirect (to GitHub's file host) is the answer: it is not
   followed */
async function pExe(o) {
  const id = 'navdata:exe', title = 'Polaris Navdata download';
  try {
    const r = await o.fetch(EXE_URL, { method: 'HEAD', redirect: 'manual', headers: UA, signal: AbortSignal.timeout(EXE_MS) });
    if (r.status >= 200 && r.status < 400) return ok(id, title, 'HTTP ' + r.status);
    return bad(id, 'fail', 'P2', title + ' answers HTTP ' + r.status, EXE_URL, HINT.exe, { need: 2, fp: 'http' });
  } catch (e) { return bad(id, 'fail', 'P2', title + ' does not answer', msgOf(e) + ' (' + EXE_URL + ')', HINT.exe, { need: 2, fp: 'net' }); }
}

/* a group of probes that threw where none should: each of its items fails (fail-closed) */
async function guard(ids, sev, title, hint, fn) {
  try { return await fn(); } catch (e) { return ids.map((id) => bad(id, 'fail', sev, title + ' cannot be checked', msgOf(e), hint, { fp: 'error' })); }
}

/* ---- the state ---- */
const idOk = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9:-]{0,47}$/.test(id);
const num = (x) => (Number.isFinite(+x) ? +x : 0);
const fresh = () => ({ st: 'ok', sev: null, fp: '', title: '', detail: '', since: 0, fails: 0, oks: 0, notifiedAt: 0, notifiedFp: '', flaps: [], flapping: 0, shown: 0, shownSev: null, rd: null, hint: '', last: null });
/* what is kept, as kept (a record that is not one starts afresh; seq then counts on from the time, never back) */
function stateOf(text, now) {
  let v = null; if (text) { try { v = JSON.parse(text); } catch (e) { v = null; } }
  if (!v || typeof v !== 'object' || v.v !== 1 || !v.items || typeof v.items !== 'object' || Array.isArray(v.items)) return { v: 1, at: 0, seq: Math.floor(now / 1000), items: Object.create(null), events: [] };
  const items = Object.create(null);
  for (const [id, x] of Object.entries(v.items)) {
    if (!idOk(id) || !x || typeof x !== 'object' || Array.isArray(x)) continue;
    const it = fresh();
    for (const k of Object.keys(it)) if (Object.hasOwn(x, k)) it[k] = x[k];
    it.flaps = Array.isArray(it.flaps) ? it.flaps.map(num).filter(Boolean) : [];
    for (const k of ['since', 'fails', 'oks', 'notifiedAt', 'flapping', 'shown']) it[k] = num(it[k]);
    if (!Object.hasOwn(SEV, it.sev)) it.sev = null;
    if (!it.since) { it.st = 'ok'; it.sev = null; }
    else { if (!Object.hasOwn(ST, it.st) || it.st === 'ok') it.st = 'fail'; if (!it.sev) it.sev = 'P1'; }
    if (!Object.hasOwn(SEV, it.shownSev)) it.shownSev = null;
    items[id] = it;
  }
  return { v: 1, at: num(v.at), seq: Math.max(0, Math.floor(num(v.seq))), items, events: Array.isArray(v.events) ? v.events.filter((e) => e && typeof e === 'object' && Number.isFinite(e.seq)).slice(-EVENTS_MAX) : [] };
}
async function readState(kv, now) {
  let t; try { t = await kv.get(KEY); } catch (e) { throw new StoreError(503, 'The health state cannot be read: ' + msgOf(e)); }
  return stateOf(t, now);
}
const rank = (st, sev) => (SEV[sev] || 0) * 10 + (ST[st] || 0);
const quiet = (it, now) => !it.since && !it.shown && !it.fails && !it.oks && !it.flapping && !it.flaps.some((t) => now - t < DAY);
/* an open or a resolve: counted for flapping. true: this one made it flapping (told once, with flapping: true) */
function flap(it, now) {
  it.flaps = it.flaps.filter((t) => now - t < DAY).concat(now);
  if (!it.flapping && it.flaps.length > FLAP_N) { it.flapping = now; return true; }
  return false;
}

/* one run's observations into the state: -> the events told (also added to S.events) */
async function step(S, obs, now, kv) {
  const told = [], by = new Map(), mutes = new Map();
  for (const x of obs) if (x && idOk(x.id)) by.set(x.id, x);
  const muted = async (id) => {
    if (!mutes.has(id)) { let m = false; try { m = (await kv.get(MUTE + id)) != null; } catch (e) { m = false; } mutes.set(id, m); }
    return mutes.get(id);
  };
  for (const id of new Set([...by.keys(), ...Object.keys(S.items)])) {
    let x = by.get(id), it = S.items[id];
    if (!x) {
      /* no longer checked (a source taken out): resolves like any other, then goes */
      if (!it || quiet(it, now)) { delete S.items[id]; continue; }
      x = { id, st: 'ok', sev: null, title: it.title, detail: 'No longer checked' };
    }
    if (x.st === 'unknown') continue;
    if (!it) it = S.items[id] = fresh();
    if (it.flapping && now - Math.max(it.flapping, ...it.flaps) >= FLAP_QUIET) it.flapping = 0;
    const isBad = x.st !== 'ok', isNew = x.rd == null || x.rd !== it.rd;
    if (x.rd != null) it.rd = x.rd;
    it.title = x.title || it.title || id; it.detail = x.detail || '';
    let moved = null;
    if (isBad) {
      it.hint = x.hint || ''; it.last = { title: it.title, detail: it.detail };
      if (isNew) { it.fails++; it.oks = 0; }
      if (!it.since) { if (it.fails >= (x.need || 1)) { it.since = now; moved = 'open'; } }
      else if (rank(x.st, x.sev) > rank(it.st, it.sev)) moved = 'escalate';
      if (it.since) { it.st = x.st; it.sev = x.sev; it.fp = line(x.st + '|' + x.sev + '|' + (x.fp != null ? x.fp : x.title), 300); }
    } else {
      if (isNew) { it.fails = 0; if (it.since) it.oks++; }
      if (it.since && it.oks >= OKS) { moved = 'resolve'; it.since = 0; it.st = 'ok'; it.sev = null; it.oks = 0; it.fp = ''; }
    }
    const announce = moved === 'open' || moved === 'resolve' ? flap(it, now) : false;
    /* what the puller is told: an incident it has not seen yet (new, or held back meanwhile), an escalation, a
       reminder; a resolve of the one it last saw */
    let tr = null;
    if (it.since) {
      if (it.shown !== it.since) tr = 'open';
      else if (moved === 'escalate') tr = 'escalate';
      else if (COOLDOWN[it.sev] && (it.fp !== it.notifiedFp || now - it.notifiedAt >= COOLDOWN[it.sev])) tr = 'reminder';
    } else if (it.shown) tr = 'resolve';
    if (!tr || (it.flapping && !announce) || (await muted(id))) continue;
    const res = tr === 'resolve', last = it.last || {};
    const ev = { seq: ++S.seq, incidentId: 'nav:' + id + ':' + (res ? it.shown : it.since), id, transition: tr, sev: res ? it.shownSev : it.sev,
      title: res ? 'Resolved: ' + (last.title || it.title) : it.title,
      detail: it.detail + (announce ? ' [flapping: ' + it.flaps.length + ' changes in 24 h; nothing more is told until it has been still for 6 h]' : ''),
      codeFixableHint: it.hint || '', adminUrl: ADMIN_URL, at: now, ...(announce ? { flapping: true } : {}) };
    told.push(ev);
    it.notifiedAt = now; it.notifiedFp = it.fp; it.shown = res ? 0 : it.since; it.shownSev = res ? null : it.sev;
  }
  S.events = S.events.concat(told).slice(-EVENTS_MAX); S.at = now;
  return told;
}

/* ---- the hourly run (index.js scheduled, after navCron). deps: navDeps (airac), and for tests now, retryMs,
   sleep, fetch. -> { at, seq, events (told this run), items, obs } ---- */
export async function navHealth(env, deps = {}) {
  if (!env || !env.STORE) return null;
  if (typeof deps.airac !== 'function') throw new Error('navHealth needs deps.airac');
  const now = deps.now != null ? +deps.now : Date.now();
  const o = { now, airac: deps.airac, retryMs: deps.retryMs != null ? Math.max(0, +deps.retryMs || 0) : RETRY_MS, sleep: deps.sleep || sleep0, fetch: deps.fetch || ((u, i) => fetch(u, i)) };
  /* the state first: when it cannot be read, nothing is checked or written (the pull endpoint answers 503 then) */
  const S = await readState(env.STORE, now);
  const [a1, a2, j, c] = await Promise.all([pKv(env, o), pLedger(env, o), pR2(env, o, 'jp'), pR2(env, o, 'cn')]);
  const L = a2.L;
  const groups = await Promise.all([
    guard(['aip:cn', 'sync:cn'], 'P1', 'China AIP data', HINT.aip, () => pAip(env, o, 'cn', L)),
    guard(['aip:jp', 'sync:jp'], 'P1', 'Japan AIP data', HINT.aip, () => pAip(env, o, 'jp', L)),
    guard(['sync:jpch'], 'P1', 'AIP Japan chart index', HINT.sync, () => pChartsSync(env, o, 'jp', L)),
    guard(['sync:cnch'], 'P1', 'AIP China chart index', HINT.sync, () => pChartsSync(env, o, 'cn', L)),
    guard(['airac:cur', 'airac:next'], 'P1', 'The AIRAC uploads', HINT.airac, () => pAirac(env, o)),
    guard(['fir', 'apts', 'aero', 'atc'], 'P2', 'The derived data sets', HINT.stale, () => pStale(env, o)),
    guard(['navdata:exe'], 'P2', 'The Polaris Navdata download', HINT.exe, () => pExe(o)),
  ]);
  const obs = [...a1.obs, ...a2.obs, j, c, ...groups.flat(), ...pFaa(a1.chk, o), ...pCron(a1.chk, o), ...pExt(a1.chk, o)];
  const events = await step(S, obs, now, env.STORE);
  /* one writer (the hourly cron); KV takes one write a second to a key, so a refused write is tried once more */
  try { await env.STORE.put(KEY, JSON.stringify(S)); }
  catch (e) { await sleep0(1100); await env.STORE.put(KEY, JSON.stringify(S)); }
  for (const e of events) console.log('[navhealth] ' + e.transition + ' ' + e.sev + ' ' + e.id + ': ' + e.title);
  return { at: now, seq: S.seq, events, items: S.items, obs };
}

/* ---- GET /api/health/navdata ---- */
const J = (b, s, h) => new Response(JSON.stringify(b), { status: s || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...h } });
/* the token, compared in constant time: both hashed, so neither the length nor the first different byte shows */
async function same(a, b) {
  const enc = new TextEncoder(), [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = u.length ^ v.length;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ (v[i] | 0);
  return d === 0;
}
/* what the puller gets: the items' own fields (nothing else kept is ever named), the events after its cursor */
const ITEM_OUT = ['st', 'sev', 'fp', 'title', 'detail', 'since', 'fails', 'oks', 'notifiedAt', 'notifiedFp', 'flaps', 'hint'];
const EVENT_OUT = ['seq', 'incidentId', 'id', 'transition', 'sev', 'title', 'detail', 'codeFixableHint', 'adminUrl', 'at', 'flapping'];
function view(S, since) {
  const items = {}, summary = { p0: 0, p1: 0, p2: 0, total: 0 };
  for (const id of Object.keys(S.items).sort()) {
    const it = S.items[id], x = {};
    for (const k of ITEM_OUT) x[k] = it[k];
    x.incidentId = it.since ? 'nav:' + id + ':' + it.since : null; x.flapping = !!it.flapping;
    items[id] = x;
    if (it.since && SEV[it.sev]) { summary[it.sev.toLowerCase()]++; summary.total++; }
  }
  const events = S.events.filter((e) => e.seq > since).map((e) => { const x = {}; for (const k of EVENT_OUT) if (Object.hasOwn(e, k)) x[k] = e[k]; return x; });
  return { ok: summary.total === 0, at: S.at, seq: S.seq, summary, items, events };
}
export async function navHealthApi(req, env) {
  try {
    const want = env && typeof env.HEALTH_TOKEN === 'string' ? env.HEALTH_TOKEN : '';
    if (!want) return J({ error: 'Health endpoint not configured' }, 503);
    const m = /^Bearer[ \t]+(\S{1,512})[ \t]*$/i.exec(req.headers.get('Authorization') || '');
    if (!m || !(await same(m[1], want))) return J({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
    if (req.method !== 'GET') return J({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    const q = new URL(req.url).searchParams.get('since');
    if (q != null && !/^\d{1,15}$/.test(q)) return J({ error: 'since must be a whole number (a seq)' }, 400);
    if (!env.STORE) return J({ error: 'Health state is unavailable' }, 503);
    let S; try { S = await readState(env.STORE, Date.now()); } catch (e) { return J({ error: 'Health state is unavailable' }, 503); }
    return J(view(S, q == null ? 0 : +q));
  } catch (e) { console.warn('[navhealth api]', e && e.message); return J({ error: 'Health check failed' }, 500); }
}

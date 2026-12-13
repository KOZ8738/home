/* The EFB's P0 fixes of Dec 2026 (efb/app-*.js), read out of the app script named in efb/index.html and run in a
   stand-in page (vm), as gsx-client.test.mjs does:
     P0-1  the Nav Log's wind is escaped (OFP stored XSS); the plan's PDF is a link only when https://; a #auth= sign-in is
           taken only with the one-time nonce this EFB keeps (login CSRF); another pilot signed in before is signed out
           first; the plan's sync never sends what was here to a pilot who just signed in (pull only), and a plan with a
           far-off time_generated does not win every sync
     P0-2  SimBrief TLR runway lengths in metres are turned into feet once (the table's and OpenStreetMap's stay)
     P0-3  take-off: ASDR checked against the runway; V1 lower as the runway gets tight, up to VR with runway to spare
     P0-4  A321 landing: VAPP takes the gust increment (max 15 kt), and so does the landing distance
     P0-5  Scratch Pad TOW / LW in the plan's unit (KG or LB), with the unit
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/efb-p0.test.mjs
   EFB_APP=app-<build>.js runs the same checks on another build in efb/ (the build before these fixes fails them). */
process.env.TZ = 'UTC';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 4).join('\n     ')); process.exitCode = 1; }
}

const efb = new URL('../../../efb/', import.meta.url);
const app = process.env.EFB_APP || readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
const SRC = readFileSync(new URL(app, efb), 'utf8').replace(/\r\n/g, '\n');
console.log('# ' + app);

/* one top-level statement, from its start at the beginning of a line to the next line at the left edge (the script
   indents every line that continues a statement); opt: '' when the build has no such statement */
function grab(start, opt) {
  const i = SRC.indexOf('\n' + start) + 1;
  if (i <= 0) { if (opt) return ''; assert.fail('not in ' + app + ': ' + start); }
  let k = SRC.indexOf('\n', i);
  while (k >= 0 && k + 1 < SRC.length && /[ \t}\])]/.test(SRC[k + 1])) k = SRC.indexOf('\n', k + 1);
  return SRC.slice(i, k < 0 ? SRC.length : k) + ';\n';
}
/* the lines from one statement up to (not with) another */
function range(from, to) {
  const i = SRC.indexOf('\n' + from) + 1; assert.ok(i > 0, 'not in ' + app + ': ' + from);
  const k = SRC.indexOf('\n' + to, i); assert.ok(k > 0, 'not in ' + app + ': ' + to);
  return SRC.slice(i, k) + '\n';
}
const BASE = ['const esc=', 'const safeHttps=', 'const S=', 'const N=', 'const fmt=', 'const pad=', 'const hhmm=', 'const SAMPLE=', 'function O(', 'function rwyHdg(', 'function components('];

/* a clock the page reads (Date.now and new Date()) that the tests move */
let NOW = Date.UTC(2026, 11, 13, 8, 0, 0);
class TDate extends Date { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }
/* storage as the browser's (sessionStorage / localStorage) */
/* objects made in the page are of its realm: compared as JSON */
const same = (a, b, m) => assert.equal(JSON.stringify(a), JSON.stringify(b), m);
const webStore = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } }; };

function mkPage(parts, exports, extra = {}) {
  const mem = new Map(), timers = [];
  const sb = {
    console, Math, JSON, Date: TDate, URL, atob, escape, Buffer, Uint8Array, Uint32Array, Promise, crypto: globalThis.crypto,
    store: { get: (k, d) => (mem.has(k) ? JSON.parse(mem.get(k)) : d), set: (k, v) => { mem.set(k, JSON.stringify(v)); } }, mem,
    ofp: null, cur: '', render() {}, toast() {}, timers,
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {},
    ...extra,
  };
  const ctx = vm.createContext(sb);
  sb.run = (code) => vm.runInContext(code, ctx);
  sb.api = sb.run(parts.join('') + '\n;({' + exports + '})');
  sb.flush = async () => { for (let n = 0; n < 6; n++) { const t = timers.splice(0); for (const x of t) await x.f(); await new Promise((r) => setImmediate(r)); } };
  return sb;
}
const plan = (o = {}) => ({
  params: { request_id: o.id || 'r1', units: o.units || 'kgs', time_generated: String(o.tg || Math.floor(NOW / 1000) - 3600) },
  general: { icao_airline: 'PAW', flight_number: '123', initial_altitude: '37000' }, origin: { icao_code: o.from || 'RJTT', plan_rwy: '34R', elevation: '21' },
  destination: { icao_code: o.to || 'RJAA', plan_rwy: '16R', elevation: '135' }, alternate: {}, aircraft: { icaocode: o.ac || 'A21N', name: 'A321neo' },
  weights: {}, fuel: {}, times: {}, navlog: { fix: o.fixes || [] }, ...(o.more || {}),
});

/* ================= P0-1: OFP stored XSS ================= */
await test('P0-1 Nav Log: an OFP\'s wind_dir / wind_spd carrying HTML is shown as text, never as markup', () => {
  const P = mkPage([...BASE, 'const cardH=', 'function ofpNavlog('].map((s) => grab(s)), 'ofpNavlog,O');
  P.ofp = plan({ fixes: [
    { ident: 'ABC', via_airway: 'Y1', distance: '10', altitude_feet: '35000', wind_dir: '<img src=x onerror=alert(1)>', wind_spd: '"><svg onload=alert(2)>', oat: '-50', time_total: '600', fuel_plan_onboard: '9000' },
    { ident: 'DEF', via_airway: 'Y1', distance: '20', altitude_feet: '37000', wind_dir: '270', wind_spd: '45', oat: '-54', time_total: '1200', fuel_plan_onboard: '8000' },
    { ident: 'GHI', via_airway: 'Y1', distance: '20', altitude_feet: '37000', wind_dir: '9', wind_spd: '5', oat: '-54', time_total: '1500', fuel_plan_onboard: '7800' }] });
  const h = P.api.ofpNavlog();
  assert.doesNotMatch(h, /<img|<svg/i, 'no element from the plan');
  assert.ok(h.includes('&lt;img src=x onerror=alert(1)&gt;/&quot;&gt;&lt;svg onload=alert(2)&gt;'), 'shown as text');
  assert.ok(h.includes('<td class="num hn">270/45</td>'), 'an ordinary wind as before');
  assert.ok(h.includes('<td class="num hn">009/05</td>'), 'padded as before');
});

await test('P0-1 the plan\'s PDF link: https:// only (javascript: or data: from a pasted or synced plan is no link)', () => {
  const P = mkPage([...BASE, 'const odPdf='].map((s) => grab(s)), 'O,odPdf');
  for (const [dir, link, want] of [['javascript:alert(document.domain)//', 'x.pdf', ''], ['data:text/html,<script>alert(1)</script>', '', ''], [' JavaScript:alert(1)//', 'a', ''],
    ['http://www.simbrief.com/ofp/flightplans/', 'PAW123.pdf', ''], ['https://www.simbrief.com/ofp/flightplans/', 'RJTTRJAA_PDF_1765.pdf', 'https://www.simbrief.com/ofp/flightplans/RJTTRJAA_PDF_1765.pdf']]) {
    P.ofp = plan({ more: { files: { directory: dir, pdf: { link: link || 'p.pdf' } } } });
    assert.equal(P.api.O().pdf, want, 'O().pdf for ' + dir); assert.equal(P.api.odPdf(), want, 'odPdf for ' + dir);
  }
});

/* ================= P0-1: #auth= login CSRF ================= */
const tok = (u, exp = NOW + 864e5) => 'v1.' + Buffer.from(JSON.stringify({ u, pid: 6, n: 'Test Pilot', r: 'Captain', c: '', sid: 's', iat: NOW, exp })).toString('base64url') + '.c2lnbmF0dXJl';
const AUTH_PARTS = () => [...BASE.map((s) => grab(s)), range('const AUTH={tok:', '/* the server\'s sign-in only rides'), grab('function authForget('), grab('function authStart(')];
function authPage(hash, { ss = webStore(), ls = webStore(), signedIn = null, meOk = true } = {}) {
  const calls = [], loc = { hash, pathname: '/efb/', search: '', origin: 'https://koz8738.com', href: 'https://koz8738.com/efb/' + hash }, resets = [], pulls = [];
  const extra = {
    location: loc, history: { replaceState: (a, b, u) => { loc.hash = ''; loc.href = 'https://koz8738.com' + u; } }, sessionStorage: ss, localStorage: ls,
    vam: { url: 'https://efb-api.koz8738.com', user: '' }, EFB_HOST_SERVER: '', authShow() {}, mailLoad() {}, mapPlanReset: (...a) => resets.push(a), vamData: { bookings: 1 }, MAIL: { list: [1], sel: 1 },
    SYN: { t: 0, want: { sbUser: 1 } }, synPull: (f) => pulls.push(f), navigator: { onLine: true, standalone: false }, matchMedia: () => ({ matches: false }),
    fetch: async (u, init = {}) => { calls.push({ u: String(u), method: init.method || 'GET', auth: init.headers && (init.headers.Authorization || (init.headers.get && init.headers.get('Authorization'))) }); return { ok: meOk, status: meOk ? 200 : 401, json: async () => ({}) }; },
  };
  const P = mkPage([], 'x:1', extra);
  if (signedIn) P.mem.set('auth', JSON.stringify(signedIn));
  P.api = P.run(AUTH_PARTS().join('') + '\n;({AUTH,authStart,authTry,authAccept:typeof authAccept==="function"?authAccept:null})');
  Object.assign(P, { calls, loc, resets, pulls, ss, ls });
  return P;
}
const nonce = (c) => c.repeat(32);
const keep = (st, n, t = NOW) => st.setItem('pefb:authN', JSON.stringify({ n, t }));

await test('P0-1 #auth=<token> with no nonce (a link someone else made): dropped from the address, not taken, no word said', async () => {
  for (const hash of ['#auth=' + tok('EVIL001'), '#auth=' + tok('EVIL001') + '&n=', '#auth=' + tok('EVIL001') + '&n=short']) {
    const P = authPage(hash); await P.flush();
    assert.equal(P.loc.hash, '', 'the token leaves the address'); assert.equal(P.calls.length, 0, 'not even checked with the server');
    assert.equal(P.api.AUTH.tok, null, 'not signed in'); assert.equal(P.api.AUTH.msg, '', 'silently');
  }
});

await test('P0-1 #auth=<token>&n=<nonce> not the one this EFB keeps: dropped, and the EFB\'s own nonce is still there', async () => {
  const ss = webStore(); keep(ss, nonce('a'));
  const P = authPage('#auth=' + tok('EVIL001') + '&n=' + nonce('b'), { ss }); await P.flush();
  assert.equal(P.calls.length, 0); assert.equal(P.api.AUTH.tok, null); assert.equal(P.loc.hash, '');
  assert.equal(JSON.parse(ss.getItem('pefb:authN')).n, nonce('a'), 'a wrong one does not use up the real one');
  /* an old nonce (over 15 minutes) is no good either, and goes */
  const s2 = webStore(); keep(s2, nonce('c'), NOW - 16 * 60000);
  const Q = authPage('#auth=' + tok('PAW0006') + '&n=' + nonce('c'), { ss: s2 }); await Q.flush();
  assert.equal(Q.api.AUTH.tok, null, 'expired'); assert.equal(s2.getItem('pefb:authN'), null);
});

await test('P0-1 the sign-in this EFB started (its nonce back): taken once; the same link again is dropped', async () => {
  const ss = webStore(); keep(ss, nonce('d'));
  const hash = '#auth=' + tok('PAW0006') + '&n=' + nonce('d');
  const P = authPage(hash, { ss }); await P.flush();
  assert.equal(P.loc.hash, ''); assert.equal(P.calls.length, 1); assert.match(P.calls[0].u, /\/auth\/me$/);
  assert.equal(P.api.AUTH.tok.u, 'PAW0006', 'signed in'); assert.equal(ss.getItem('pefb:authN'), null, 'the nonce used up');
  const Q = authPage(hash, { ss }); await Q.flush();
  assert.equal(Q.api.AUTH.tok, null, 'a replay is dropped'); assert.equal(Q.calls.length, 0);
  /* a browser where sessionStorage is not to be had keeps it in localStorage instead */
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} }, ls = webStore(); keep(ls, nonce('e'));
  const R = authPage('#auth=' + tok('PAW0006') + '&n=' + nonce('e'), { ss: broken, ls }); await R.flush();
  assert.equal(R.api.AUTH.tok.u, 'PAW0006'); assert.equal(ls.getItem('pefb:authN'), null);
});

await test('P0-1 authStart (in the browser): a 16-byte nonce kept in this tab and sent as n= to /auth/start', async () => {
  const P = authPage('');
  P.api.authStart();
  const m = P.loc.href.match(/^https:\/\/efb-api\.koz8738\.com\/auth\/start\?return=https%3A%2F%2Fkoz8738\.com%2Fefb%2F&n=([0-9a-f]{32})$/);
  assert.ok(m, P.loc.href);
  assert.equal(JSON.parse(P.ss.getItem('pefb:authN')).n, m[1]);
  P.api.authStart(); assert.notEqual(P.loc.href.slice(-32), m[1], 'a new one each time');
});

await test('P0-1 signed in as another pilot: that pilot is signed out first (server and device), then the new pilot', async () => {
  const ss = webStore(); keep(ss, nonce('f'));
  const P = authPage('#auth=' + tok('PAW0006') + '&n=' + nonce('f'), { ss, signedIn: { t: 'OLD-TOKEN', u: 'PAW0001', n: '', r: '', c: '', exp: NOW + 864e5 } });
  assert.equal(P.api.AUTH.tok.u, 'PAW0001');
  await P.flush();
  const out = P.calls.find((c) => /\/auth\/logout$/.test(c.u));
  assert.ok(out, 'the last pilot\'s sign-in ended on the server'); assert.equal(out.method, 'POST'); assert.equal(out.auth, 'Bearer OLD-TOKEN', 'with the last pilot\'s own token');
  assert.equal(P.resets.length, 1, 'the device\'s pilot data cleared (authForget)'); same(P.MAIL, { list: null, sel: null }); same(P.vamData, {});
  same(P.SYN.want, {}, 'nothing the last pilot changed is still to be sent');
  assert.equal(P.api.AUTH.tok.u, 'PAW0006'); assert.ok(P.pulls.includes(true), 'the sync pulls for the new pilot at once');
  /* the same pilot again: no sign-out */
  keep(ss, nonce('g'));
  const Q = authPage('#auth=' + tok('PAW0006') + '&n=' + nonce('g'), { ss, signedIn: { t: 'MINE', u: 'PAW0006', exp: NOW + 864e5 } }); await Q.flush();
  assert.ok(!Q.calls.some((c) => /logout/.test(c.u))); assert.equal(Q.resets.length, 0);
});

/* ================= P0-1: the plan's sync across pilots ================= */
const SYNC_PARTS = () => [...BASE.map((s) => grab(s)), range('const SYN={quiet', 'setTimeout(()=>synPull(true),4000);')];
function syncPage({ synU, local = {}, server = {}, me = 'PAW0006' } = {}) {
  const posts = [], gets = [], srv = { sync: { sb: '', sbAt: 0, ofp: null, ...server.sync }, plan: server.plan || null };
  const P = mkPage([], 'x:1', {
    AUTH: { tok: { u: me, t: 'T', exp: NOW + 864e5 } }, authOn: () => true, authSrv: () => 'https://api', navigator: { onLine: true }, buildCL: () => [], CL: null, MAP: { c: 1 }, ciOfpSync() {},
    fetch: async (u, init = {}) => {
      if (init.method === 'POST') { posts.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
      gets.push(String(u)); if (/\/sync\/ofp$/.test(u)) return { ok: !!srv.plan, json: async () => srv.plan };
      return { ok: true, json: async () => ({ sync: srv.sync }) };
    },
  });
  if (synU != null) P.mem.set('synU', JSON.stringify(synU));
  for (const [k, v] of Object.entries(local)) P.mem.set(k, JSON.stringify(v));
  P.api = P.run(SYNC_PARTS().join('') + '\n;({SYN,synPull,synPush})');
  P.ofp = local.ofp || P.run('SAMPLE');
  Object.assign(P, { posts, gets, srv });
  return P;
}
const sv = (P, k) => P.store.get(k, undefined);

await test('P0-1 sync: another pilot signed in before: nothing of theirs is sent to the new pilot; their username and plan go', async () => {
  const A = plan({ id: 'A1' });
  const P = syncPage({ synU: 'PAW0001', local: { sbUser: 'alice', ofp: A, synSbAt: NOW - 1000, synOfpAt: NOW - 1000 } });
  await P.api.synPull(true); await P.flush();
  same(P.posts, [], 'synPost never called');
  assert.equal(sv(P, 'synU'), 'PAW0006'); assert.equal(sv(P, 'sbUser'), ''); assert.equal(sv(P, 'ofp'), null); assert.ok(P.ofp._sample, 'the plan cleared here');
  P.api.SYN.last = 0; await P.api.synPull(true); await P.flush();
  same(P.posts, [], 'nor on the next pull');
});

await test('P0-1 sync: the first sign-in on this device: pull only; what is here stays here (held), until this pilot changes it', async () => {
  const B = plan({ id: 'B1' });
  const P = syncPage({ synU: '', local: { sbUser: 'bob', ofp: B } });
  await P.api.synPull(true); await P.flush();
  same(P.posts, [], 'synPost never called on the switch');
  assert.equal(sv(P, 'sbUser'), 'bob', 'kept here'); assert.equal(P.ofp.params.request_id, 'B1');
  P.api.SYN.last = 0; await P.api.synPull(true); await P.flush();
  same(P.posts, [], 'held on the next pulls too');
  P.store.set('sbUser', 'bob2'); await P.flush();
  assert.equal(P.posts.length, 1, 'typed by this pilot: sent'); assert.equal(P.posts[0].sb, 'bob2'); assert.ok(!('ofp' in P.posts[0]));
  P.api.SYN.last = 0; await P.api.synPull(true); await P.flush();
  assert.ok(P.posts.every((b) => !b.ofp), 'the plan from before is still never sent');
});

await test('P0-1 sync: the switch takes the new pilot\'s username and plan from the server, and sends nothing', async () => {
  const C = plan({ id: 'C1', from: 'KSFO', to: 'KSEA' });
  const P = syncPage({ synU: '', local: { sbUser: 'bob', ofp: plan({ id: 'B1', tg: Math.floor(NOW / 1000) - 86400 }) },
    server: { sync: { sb: 'carol', sbAt: NOW - 5000, ofp: { at: NOW - 4000, key: 'C1|x|KSFO|KSEA' } }, plan: C } });
  await P.api.synPull(true); await P.flush();
  same(P.posts, []); assert.equal(sv(P, 'sbUser'), 'carol'); assert.equal(P.ofp.params.request_id, 'C1');
  assert.ok(P.gets.some((u) => /\/sync\/ofp$/.test(u)));
  same(sv(P, 'synHold'), {}, 'the server\'s own: no longer held');
});

await test('P0-1 sync: the username typed before the first pull after a switch is not sent ahead of it', async () => {
  const P = syncPage({ synU: 'PAW0001', local: { sbUser: 'alice' } });
  P.store.set('sbUser', 'zed'); await P.flush();
  assert.ok(!P.posts.some((b) => b.sb === 'alice'), 'the last pilot\'s never');
  assert.equal(sv(P, 'synU'), 'PAW0006', 'the pull ran first');
});

await test('P0-1 sync: a plan with a far-off time_generated is sent with a time no later than a minute ahead, and loses to a later plan', async () => {
  const F = plan({ id: 'F1', tg: Math.floor(NOW / 1000) + 10 * 365 * 86400 });
  const P = syncPage({ synU: 'PAW0006', local: { sbUser: 'me', synSbAt: NOW - 1000, ofp: F } });
  P.srv.sync.sb = 'me'; P.srv.sync.sbAt = NOW - 1000;
  await P.api.synPull(true); await P.flush();
  assert.equal(P.posts.length, 1); assert.ok(P.posts[0].at <= NOW + 60000, 'at ' + P.posts[0].at);
  /* ten minutes on, another device loads a plan */
  NOW += 10 * 60000;
  P.srv.sync.ofp = { at: NOW - 1000, key: 'G1|x|RJTT|RJAA' }; P.srv.plan = plan({ id: 'G1' });
  P.api.SYN.last = 0; await P.api.synPull(true); await P.flush();
  assert.equal(P.posts.length, 1, 'not sent again'); assert.equal(P.ofp.params.request_id, 'G1', 'the later plan wins');
});

/* ================= P0-2..P0-5: performance ================= */
const PERF = ['const ACDB=', 'function acType(', 'function AC(', 'const KGLB=', 'const ft=', 'const RWY_DB=', 'function hav(', 'function brg(', 'function osmRunways(', 'const TLR_M_MAX=', 'function tlrMetres(',
  'function runwaysFor(', 'function thsTxt(', 'const LD321=', 'const RCC_XW=', 'function ld321(', 'function pfApt(', 'function pfCalc(', 'const pad3=', 'const kbNow=', 'function kbFill('];
const OPT = new Set(['function osmRunways(', 'const TLR_M_MAX=', 'function tlrMetres(']);
function perfPage(o = {}) {
  const P = mkPage([], 'x:1', { TX: { data: o.tx || {} }, LD: o.ld || { tow: 70000, lw: 62000, tcg: 28 }, GSX: o.gsx || null, PF: o.pf || null });
  P.ofp = o.ofp || plan({ ac: o.ac || 'A21N', units: o.units });
  P.api = P.run([...BASE, ...PERF].map((s) => grab(s, OPT.has(s))).join('') +
    'function ldCalc(){return LD}function wtGsx(){return GSX}function pfState(){return PF}function pfSave(){}\n;({pfCalc,runwaysFor,kbFill,ld321,ft,fromKg,ACDB})');
  return P;
}
const TO = (o = {}) => ({ apt: 'DEP', rwy: '34R', cc: 6, wd: 340, ws: 0, gust: 0, oat: 15, qnh: 1013, flaps: '1+F', ai: 'OFF', packs: 'ON', len: null, ...o });
const LDG = (o = {}) => ({ apt: 'DEST', rwy: '16R', cc: 6, wd: 160, ws: 0, gust: 0, oat: 15, qnh: 1013, flaps: 'FULL', abk: 'MED', rev: 'ON', al: 'OFF', ai: 'OFF', len: 11000, ...o });
const rw = (id, len, more = {}) => ({ identifier: id, length: String(len), length_tora: String(len), length_toda: String(len), length_asda: String(len), length_lda: String(len), magnetic_course: '', ...more });
const tlr = (icao, rs) => ({ tlr: { takeoff: { conditions: { airport_icao: icao }, runway: rs }, landing: { conditions: { airport_icao: icao }, runway: rs } } });

await test('P0-2 SimBrief TLR in metres: LFPB 09 1847 m, LSGG 04 3900 m, KSFO 28L 3618 m come out in feet', () => {
  for (const [icao, rs, id, want] of [
    ['LFPB', [rw('03', 3000), rw('21', 3000), rw('07', 2400), rw('25', 2400), rw('09', 1847), rw('27', 1847)], '09', 6060],
    ['LSGG', [rw('04', 3900), rw('22', 3900)], '04', 12795],
    ['KSFO', [rw('28L', 3618), rw('10R', 3618), rw('01R', 2637), rw('19L', 2637)], '28L', 11870]]) {
    const P = perfPage({ ofp: plan({ more: tlr(icao, rs) }) });
    for (const kind of ['to', 'ld']) {
      const r = P.api.runwaysFor(icao, kind)[id];
      assert.equal(r.len, want, icao + ' ' + id + ' ' + kind); assert.equal(r.src, 'SimBrief');
    }
  }
});

await test('P0-2 SimBrief TLR in feet stays as it is; the built-in table and OpenStreetMap (feet) are never turned again', () => {
  /* feet: KSFO (the table agrees), RJTT (no table), LGSK (a short field, longest 5,341 ft) */
  for (const [icao, rs, id, want] of [['KSFO', [rw('28L', 11870), rw('01R', 8650)], '01R', 8650], ['RJTT', [rw('34R', 11024), rw('16L', 9843), rw('04', 8202)], '34R', 11024],
    ['LGSK', [rw('02', 5341), rw('20', 5341)], '02', 5341]]) {
    const P = perfPage({ ofp: plan({ more: tlr(icao, rs) }) });
    assert.equal(P.api.runwaysFor(icao, 'to')[id].len, want, icao);
  }
  /* the table's runways the TLR does not list: as they are */
  const P = perfPage({ ofp: plan({ more: tlr('KSFO', [rw('28L', 3618)]) }) });
  const R = P.api.runwaysFor('KSFO', 'to');
  assert.equal(R['28L'].len, 11870); assert.equal(R['10R'].len, 11870); assert.equal(R['10R'].src, 'database'); assert.equal(R['19R'].len, 7650);
  same(P.api.runwaysFor('KSEA', 'to')['16L'], { len: 11901, hdg: 163, src: 'database' });
});

/* an OpenStreetMap runway along the parallel lat, len metres long, ref "a/b" (a: the west end's ident, pointing east) */
const osmRwy = (lat, lon, m, ref) => { const dLon = m / (6371000 * Math.cos(lat * Math.PI / 180)) * 180 / Math.PI; return { ref, pts: [[lon, lat], [lon + dLon, lat]] }; };
await test('P0-2 OpenStreetMap settles a TLR it knows: KDEN in metres (16R 4877 m) is turned; OSM\'s own feet stay feet', () => {
  /* without OSM, a metres TLR whose longest runway is over 4,600 reads as feet: short, on the safe side */
  const rs = [rw('09', 3658), rw('27', 3658), rw('16R', 4877), rw('34L', 4877)];
  let P = perfPage({ ofp: plan({ more: tlr('KDEN', rs) }) });
  assert.equal(P.api.runwaysFor('KDEN', 'to')['16R'].len, 4877);
  P = perfPage({ ofp: plan({ more: tlr('KDEN', rs) }), tx: { KDEN: { runways: [osmRwy(39.86, -104.70, 3658, '09/27')] } } });
  const R = P.api.runwaysFor('KDEN', 'to');
  assert.equal(R['16R'].len, Math.round(4877 * 3.28084)); assert.equal(R['09'].len, Math.round(3658 * 3.28084));
  /* OSM alone: its length in feet, once */
  P = perfPage({ tx: { LFPB: { runways: [osmRwy(48.97, 2.44, 1847, '09/27')] } } });
  const o = P.api.runwaysFor('LFPB', 'to')['09'];
  assert.equal(o.src, 'OpenStreetMap'); assert.ok(Math.abs(o.len - 6060) <= 10, String(o.len));
});

/* the take-off: TOGA at 70 °C (above FLEX max: no FLEX) to see V1 against the runway alone */
function toAt(P, o) { P.PF = { mode: 'to', to: TO(o), ld: LDG() }; return P.api.pfCalc(); }
await test('P0-3 take-off: ASDR beyond the runway is refused, even with TODR inside it (dry and wet)', () => {
  const P = perfPage({ ld: { tow: 89000, lw: 70000, tcg: 28 } });
  for (const cc of [6, 5]) {
    const toga = toAt(P, { cc, len: 1e6 }).toga, f = cc < 6 ? 1.08 : 1.03;
    const r = toAt(P, { cc, len: Math.round(toga * (1 + (f - 1) / 2)) });
    assert.ok(r.todr <= r.len && r.asdr > r.len, 'TODR inside, ASDR beyond');
    assert.equal(r.ok, 'no', 'cc ' + cc);
    assert.equal(r.flex, null, 'no FLEX either');
    assert.equal(toAt(P, { cc, len: Math.ceil(toga * f / 0.97) }).ok, 'ok');
  }
  /* any runway: "no" whenever TODR or ASDR is longer, never "ok" within 2 % of the runway */
  for (let len = 4000; len <= 14000; len += 250) for (const cc of [6, 5, 3]) {
    const r = toAt(P, { cc, len });
    if (r.todr > len || r.asdr > len) assert.equal(r.ok, 'no', len + ' cc ' + cc);
    if (r.ok === 'ok') assert.ok(Math.max(r.todr, r.asdr) <= len * 0.98, len + ' cc ' + cc);
    if (r.flex != null) assert.ok(Math.max(r.todr, r.asdr) <= len * 0.95 + 1e-9, 'FLEX keeps both inside 95 %: ' + len);
  }
});

await test('P0-3 V1 goes down as the runway gets tight (to VR-8 dry, VR-12 wet) and up to VR with runway to spare', () => {
  const P = perfPage({ ld: { tow: 80000, lw: 70000, tcg: 28 } });
  for (const [cc, low, high] of [[6, 8, 0], [5, 12, 3]]) {
    const b = toAt(P, { cc, oat: 70, len: 1e6 }), need = Math.max(b.todr, b.asdr), vr = b.vr;
    assert.equal(b.flex, null);
    let last = -1; const seen = [];
    for (let k = 0; k <= 12; k++) {
      const len = Math.round(need * (1 + k * 0.04)), r = toAt(P, { cc, oat: 70, len });
      assert.ok(r.v1 <= vr && r.v1 >= vr - 12, 'within VR-12..VR: ' + r.v1);
      assert.ok(r.v1 >= last, 'V1 never lower on a longer runway (' + len + ' ft: ' + r.v1 + ' after ' + last + ')');
      last = r.v1; seen.push(r.v1);
    }
    assert.equal(seen[0], vr - low, 'at the limit, cc ' + cc); assert.equal(seen[seen.length - 1], vr - high, 'runway to spare, cc ' + cc);
    assert.ok(seen[0] < seen[seen.length - 1]);
  }
  /* wet takes V1 lower than dry on the same runway */
  const len = 12000; assert.ok(toAt(P, { cc: 5, oat: 70, len }).v1 < toAt(P, { cc: 6, oat: 70, len }).v1);
});

function ldAt(P, o) { P.PF = { mode: 'ld', to: TO(), ld: LDG(o) }; return P.api.pfCalc(); }
await test('P0-4 A321 landing: calm wind gusting 15 kt adds 15 kt to VLS (not 5), and the landing distance grows with it', () => {
  const P = perfPage({ ld: { tow: 80000, lw: 70000, tcg: 28 } });
  const calm = ldAt(P, {}), g = ldAt(P, { gust: 15 });
  assert.equal(calm.cor, 5); assert.equal(calm.vapp, calm.vls + 5);
  assert.equal(g.hw, 0); assert.equal(g.cor, 15); assert.equal(g.vapp, g.vls + 15, 'VLS + 15 kt'); assert.equal(g.vls, calm.vls);
  assert.ok(g.ldr > calm.ldr, 'longer landing');
  const { ld321, ft } = P.api, isa = 15 - 1.98 * g.pa / 1000;
  assert.ok(Math.abs(g.ldr - ft(ld321(6, 'MED', 'FULL', 70, 15 / 5, g.pa / 1000, 0, (15 - isa) / 10, 0, 2, false))) < 1e-6, 'the 15 kt in the landing distance');
  assert.equal(ldAt(P, { gust: 30 }).cor, 15, 'never over 15 kt');
  const hg = ldAt(P, { ws: 12, gust: 20 }); assert.equal(hg.hw, 12); assert.equal(hg.cor, 12, '12/3 + (20-12)');
  assert.equal(ldAt(P, { ws: 12 }).cor, 5, 'steady 12 kt: 4 -> 5 as before');
  assert.equal(ldAt(P, { ws: 12, gust: 10 }).cor, 5, 'a gust below the wind adds nothing');
  /* the A350 as before */
  const Q = perfPage({ ac: 'A359', ld: { tow: 250000, lw: 190000, tcg: 28 } }); const a = ldAt(Q, { gust: 15 });
  assert.equal(a.vapp - a.vls, 15);
});

await test('P0-5 Scratch Pad TOW / LW: in the plan\'s unit with the unit (170,000 LB, not 77,111); KG plans in KG', () => {
  const kb = (P) => { P.PF = { mode: 'to', to: TO({ len: 11000 }), ld: LDG() }; const p = { tpl: 'told', fields: {} }; P.api.kbFill(p, true); return p.fields; };
  let f = kb(perfPage({ units: 'lbs', ld: { tow: 170000 / 2.20462, lw: 150000 / 2.20462, tcg: 28 } }));
  assert.ok(f.v1, 'the take-off was worked out'); assert.equal(f.ttow, '170,000 LB'); assert.equal(f.llw, '150,000 LB');
  f = kb(perfPage({ units: 'kgs', ld: { tow: 70412.5, lw: 66388.4, tcg: 28 } }));
  assert.equal(f.ttow, '70,413 KG'); assert.equal(f.llw, '66,388 KG');
  /* GSX's final weights (in the plan's unit) the same */
  f = kb(perfPage({ units: 'lbs', gsx: { tow: 171000, law: 151000 }, ld: { tow: 1, lw: 1, tcg: 28 } }));
  assert.equal(f.ttow, '171,000 LB'); assert.equal(f.llw, '151,000 LB');
});

console.log(`\n${passed} passed, ${failed} failed`);

/* MEDIUM5 pilots with OneAOC (src/oneaoc.js, Jan 2027): the code's format and its exchange, the sealed key, the
   adapters to what the EFB reads, API_KEY_INVALID ending the sign-ins, 503 with the last answer kept, m5: ids never
   meeting vAMSYS ids, the Polaris-only routes refused, the calendar from OneAOC's events, and nothing of OneAOC's
   reaching what /admin reads. Polaris pilots and tokens from before (no src) are checked to work as before.
   Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/oneaoc.test.mjs
   OneAOC is the synthetic stand-in in test/oneaoc-fx.mjs (made-up data in OneAOC's shapes); vAMSYS, KV and the
   Durable Objects are stood in for. Nothing here talks to the real OneAOC. */
process.env.TZ = 'UTC';
process.removeAllListeners('warning');
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FX, fxFetch, fxCode, fxReset, fxState } from './oneaoc-fx.mjs';
import { sessionOf, signedInPilots, isM5, RecUnavailable } from '../src/auth.js';
import { m5CodeOk, exchangeKey, oaCode, m5Seal, m5Unseal, m5User, m5Active, m5Review, m5Id, m5Of, m5Forget, OneAocError,
  adaptPilot, adaptBookings, adaptPirep, adaptLive, adaptFleet, adaptEvents } from '../src/oneaoc.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String((e && e.stack) || e).split('\n').slice(0, 8).join('\n     ')); process.exitCode = 1; }
}
const realNow = Date.now; let SHIFT = 0;
Date.now = () => realNow() + SHIFT;
const later = (ms) => { SHIFT += ms; };

/* ---- stand-ins ---- */
function mkKv() {
  const m = new Map();
  const kv = { m, fail: false, puts: [],
    async get(k, t) { if (kv.fail) throw new Error('KV GET failed: 500'); const v = m.get(k); if (v == null) return null; const type = t && typeof t === 'object' ? t.type : t; return type === 'json' ? JSON.parse(v) : v; },
    async put(k, v, o) { kv.puts.push({ k, o }); m.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
  return kv;
}
function mkNs(name) {
  const ns = { name, calls: [], idFromName: (n) => name + ':' + n, idFromString: (n) => n, newUniqueId: () => name + ':u',
    get: (id) => ({ fetch: async (u, init) => { const r = u instanceof Request ? u : new Request(u, init); let body = null; try { const t = r.method === 'GET' || r.method === 'HEAD' ? '' : await r.text(); body = t ? JSON.parse(t) : null; } catch (e) { body = null; } ns.calls.push({ id, url: r.url, body }); return new Response(JSON.stringify({ ok: true, list: [], checkin: null, sync: null }), { headers: { 'Content-Type': 'application/json' } }); } }) };
  return ns;
}
const KEY = 'test-key', SEAL = 'q'.repeat(43), ORIGIN = 'https://koz8738.com', OA = 'https://oneaoc.test';
const mkEnv = (extra) => ({ STORE: mkKv(), SESSION_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, EFB_URL: ORIGIN + '/efb/', ONEAOC_BASE: OA, ONEAOC_SEAL_KEY: SEAL,
  VAMSYS_CLIENT_ID: 'id', VAMSYS_CLIENT_SECRET: 'secret', CREW: mkNs('CREW'), PM: mkNs('PM'), KB: mkNs('KB'), PFD: mkNs('PFD'), PHOTOS: mkNs('PHOTOS'), LEDGER: mkNs('LEDGER'), CAM: mkNs('CAM'), TASKS: mkNs('TASKS'), ...extra });
/* a vAMSYS sign-in token as auth.js makes it (extra: fields to add, as a forged one would) */
function mint(u, sid, extra) {
  const body = Buffer.from(JSON.stringify({ u, pid: 6, n: 'Polaris Test', r: 'Captain', c: '1234567', sid, iat: Date.now(), exp: Date.now() + 30 * 86400_000, ...(extra || {}) })).toString('base64url');
  return 'v1.' + body + '.' + createHmac('sha256', KEY).update('v1.' + body).digest('base64url');
}
const recPut = (env, u, sids) => env.STORE.m.set('auth:p:' + u, JSON.stringify({ u, pid: 6, name: 'Polaris Test', s: sids.map((sid) => ({ sid, t: Date.now(), exp: Date.now() + 30 * 86400_000 })) }));
/* fetch: OneAOC's stand-in, vAMSYS's answers (counted), nothing else */
const VAM = { calls: [] };
globalThis.fetch = async (input, init) => {
  const req = input instanceof Request ? input : new Request(String(input), init), u = new URL(req.url);
  if (u.origin === OA) return fxFetch(req);
  if (u.hostname === 'vamsys.io') {
    VAM.calls.push(u.pathname + u.search);
    if (u.pathname === '/oauth/token') return new Response(JSON.stringify({ access_token: 'vam', expires_in: 3600 }));
    if (u.pathname.endsWith('/flight-map')) return new Response(JSON.stringify({ data: [{ bookingId: 77, pilot: { username: 'PAW0006' }, booking: { callsign: 'PAW77' }, progress: { latitude: 10, longitude: 20 } }] }));
    if (u.pathname.endsWith('/pilots')) return new Response(JSON.stringify({ data: [{ id: 6, username: 'PAW0006', rank_id: 1 }] }));
    if (u.pathname.endsWith('/pireps')) return new Response(JSON.stringify({ data: [{ id: 5123, booking_id: 1 }] }));
    return new Response(JSON.stringify({ data: [] }));
  }
  throw new Error('unexpected fetch ' + req.url);
};
const { default: worker } = await import('../src/index.js');
const ctx = { waitUntil() {} };
let ipN = 0;
const wfetch = (env, path, init = {}) => worker.fetch(new Request('https://efb-api.koz8738.com' + path, { ...init, headers: { Origin: ORIGIN, 'CF-Connecting-IP': '10.0.0.' + (++ipN % 250), ...(init.headers || {}) } }), env, ctx);
const bearer = (t, init = {}) => ({ ...init, headers: { Authorization: 'Bearer ' + t, ...(init.headers || {}) } });
const postJson = (b, t) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: JSON.stringify(b) });
const oaCalls = (p) => fxState.calls.filter((c) => !p || c.p === p).length;
/* a MEDIUM5 pilot signed in through the real route: { env, token } */
async function m5In(env) {
  const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: fxCode() }));
  assert.equal(r.status, 200, 'exchange');
  return (await r.json()).token;
}
const fresh = () => { fxReset(); m5Forget(); VAM.calls.length = 0; };

/* ================= the code and the exchange's answer ================= */
await test('the EFB one-time code: oaoc_e_ and 43 of [A-Za-z0-9_-], nothing else', () => {
  assert.ok(m5CodeOk(fxCode()));
  assert.ok(m5CodeOk('oaoc_e_' + 'A'.repeat(43)));
  assert.ok(m5CodeOk('oaoc_e_' + 'a_-9'.repeat(10) + 'xyz'));
  for (const bad of ['', 'oaoc_e_', 'oaoc_e_' + 'A'.repeat(42), 'oaoc_e_' + 'A'.repeat(44), 'oaoc_p_' + 'A'.repeat(43), 'OAOC_E_' + 'A'.repeat(43),
    ' oaoc_e_' + 'A'.repeat(43), 'oaoc_e_' + 'A'.repeat(42) + '=', 'oaoc_e_' + 'A'.repeat(42) + '.', 'oaoc_e_' + 'A'.repeat(42) + '\n', null, 42, { code: 'x' }])
    assert.equal(m5CodeOk(bad), false, JSON.stringify(bad));
});

await test('exchangeKey: the key under its usual names, at the top or one level down, with when it runs out', () => {
  const k = 'oaoc_p_' + 'K'.repeat(40), t = Date.UTC(2027, 5, 1);
  assert.deepEqual(exchangeKey({ api_key: k }), { key: k, exp: 0 });
  assert.deepEqual(exchangeKey({ key: k, expires_at: new Date(t).toISOString() }), { key: k, exp: t });
  assert.deepEqual(exchangeKey({ token: k, expires_at: t / 1000 }), { key: k, exp: t }, 'unix seconds');
  assert.deepEqual(exchangeKey({ access_token: k, expires_at: t }), { key: k, exp: t }, 'ms');
  assert.deepEqual(exchangeKey({ accessToken: k }), { key: k, exp: 0 });
  assert.deepEqual(exchangeKey({ data: { api_key: k, expires_at: new Date(t).toISOString() } }), { key: k, exp: t }, 'under data');
  assert.deepEqual(exchangeKey({ api_key: { key: k, id: 'k-1' }, expires_at: new Date(t).toISOString() }), { key: k, exp: t }, 'an object under api_key, expiry beside it');
  assert.deepEqual(exchangeKey({ result: { credential: { secret: k } } }), { key: k, exp: 0 }, 'two levels down');
  const e = exchangeKey({ token: k, expires_in: 3600 }); assert.equal(e.key, k); assert.ok(Math.abs(e.exp - (Date.now() + 3600_000)) < 5000, 'expires_in seconds');
  /* the observed envelope, using synthetic values */
  assert.equal(exchangeKey({ api_key: k, key_id: 'k-1', expires_at: '2028-01-01T00:00:00Z', scopes: ['read'] }).key, k);
});

await test('exchangeKey: nothing that is not a key (the code sent back, an id, short or spaced text, no object)', () => {
  assert.equal(exchangeKey(null), null);
  assert.equal(exchangeKey({}), null);
  assert.equal(exchangeKey({ ok: true, key_id: 'k-123456789012345678' }), null, 'key_id is not the key');
  assert.equal(exchangeKey({ token: 'short' }), null);
  assert.equal(exchangeKey({ token: 'has a space in it 12345' }), null);
  assert.equal(exchangeKey({ token: 'oaoc_e_' + 'A'.repeat(43) }), null, 'the one-time code itself');
  assert.equal(exchangeKey({ api_key: 12345678901234567890 }), null);
  const k = 'oaoc_p_' + 'K'.repeat(40), code = fxCode();
  let field;
  const picked = exchangeKey({ token: 'unrelated'.repeat(3), echo: code, nested: [{ a: { unexpected: k } }] }, code, (n) => { field = n; });
  assert.ok(picked.key === k); assert.equal(field, 'unexpected');
  assert.ok(exchangeKey(k).key === k);
  assert.equal(exchangeKey({ access_token: 'opaque'.repeat(4) }), null);
});

await test('exchange chooses a full key over a prefix, then length and familiar field names', () => {
  const prefix = 'oaoc_p_' + 'a'.repeat(12), value = prefix + 'b'.repeat(13), longer = value + 'c';
  assert.ok(exchangeKey({ prefix, value }).key === value);
  assert.ok(exchangeKey({ value, nested: [{ other: longer }] }).key === longer);
  const preferred = prefix + 'd'.repeat(13);
  assert.ok(exchangeKey({ unknown: value, data: { key: preferred } }).key === preferred);
  /* the start of a longer value is never the key, whatever its field or length */
  const dotted = prefix + '.' + 'e'.repeat(30);
  assert.ok(exchangeKey({ key: prefix, secret: dotted }).key === dotted);
  /* nor a field that only names or shortens one */
  const full = 'oaoc_p_' + 'F'.repeat(43);
  assert.ok(exchangeKey({ access_token: 'oaoc_a_' + 'a'.repeat(43), refresh_token: 'oaoc_r_' + 'r'.repeat(60) }).key === 'oaoc_a_' + 'a'.repeat(43));
  assert.ok(exchangeKey({ id: 'oaoc_k_' + 'i'.repeat(50), api_key: full }).key === full);
  assert.ok(exchangeKey({ keyId: 'oaoc_k_' + 'i'.repeat(50), key_hash: 'oaoc_h_' + 'h'.repeat(64), token_hint: 'oaoc_p_' + 'F'.repeat(44), api_key: full }).key === full);
});

await test('exchange still takes a OneAOC key of any shape from the usual fields (short, dotted, padded)', () => {
  for (const k of ['oaoc_p_' + 'A'.repeat(22), 'oaoc_p_abc.' + 'x'.repeat(40), 'oaoc_p_' + 'x'.repeat(42) + '=', 'oaoc_p_' + 'a'.repeat(12)]) {
    let field;
    const got = exchangeKey({ api_key: k, key_id: 'k-1', expires_at: '2028-01-01T00:00:00Z' }, fxCode(), (n) => { field = n; });
    assert.ok(got && got.key === k && got.exp === Date.parse('2028-01-01T00:00:00Z')); assert.equal(field, 'api_key');
  }
});

await test('exchange prefers the observed api_key and validates it before use', () => {
  const k = 'oaoc_p_' + 'a'.repeat(20), longer = k + 'b'.repeat(30);
  assert.ok(exchangeKey({ data: { token: longer }, api_key: k }).key === k);
  for (const invalid of [fxCode(), k + '\n', k + ' x', k.slice(0, 15), k + 'x'.repeat(512), k.replace('oaoc_', 'other_')])
    assert.ok(exchangeKey({ api_key: invalid }) === null);
  assert.ok(exchangeKey({ api_key: k, data: { token: longer } }, k).key === longer);
});

await test('exchange fallback skips slugs, descriptions and credential metadata subtrees', () => {
  const k = 'oaoc_p_' + 'a'.repeat(20) + '.', other = 'oaoc_r_' + 'b'.repeat(64), slug = 'polaris-efb-readonly';
  for (const answer of [
    { key: slug, data: { api_key: k } }, { value: slug, data: { api_key: k } }, { key: slug, secret: k },
    { access: { token: k }, refresh: { token: other }, previous: { api_key: other } },
    { key_hash: { value: other }, keyID: other, apiKeyID: other, data: { api_key: k } },
    { masked_key: other, unmasked_key: k }, { data: { api_key: k }, label: k + ' (Polaris EFB)' }
  ]) assert.ok(exchangeKey(answer)?.key === k);
  assert.ok(exchangeKey({ data: { api_key: k }, unknown: k + 'x' }) === null);
});

await test('the first auth/me reports credential, scope and account refusals with safe diagnostics', async () => {
  for (const [status, code, expected] of [
    [401, '', 400], [401, 'OTHER', 400], [400, 'API_KEY_EXPIRED', 400], [403, 'API_KEY_INVALID', 400],
    [404, 'API_KEY_REVOKED', 400], [403, 'UNAUTHORIZED', 400], [400, '', 400], [422, '', 400],
    [400, 'VALIDATION_ERROR', 400], [422, 'VALIDATION_ERROR', 400], [403, 'API_SCOPE_REQUIRED', 502],
    [403, 'PILOT_SUSPENDED', 502], [403, '', 502], [404, '', 404], [404, 'PILOT_NOT_FOUND', 404],
    [408, '', 502], [409, 'CONFLICT', 502], [400, 'PILOT_DISABLED', 502], [422, 'PILOT_DISABLED', 502],
    [403, null, 502] // a credential echoed as an error code must never reach the log or the pilot
  ]) {
    fresh(); const env = mkEnv(), logs = [], warn = console.warn, submitted = fxCode();
    fxState.error = { status, code: code ?? submitted };
    console.warn = (...args) => logs.push(args.join(' '));
    try {
      const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: submitted }));
      const j = await r.json();
      const reason = 'HTTP ' + status + (code ? ' ' + code : '');
      const help = code === 'API_SCOPE_REQUIRED' ? 'Tell Polaris staff.' : 'Contact MEDIUM5 or Polaris staff.';
      assert.equal(r.status, expected); assert.ok(!('retry' in j));
      assert.ok(j.error === (expected === 400 ? 'The key OneAOC issued could not be used. Make a new EFB code and tell Polaris staff.' :
        'OneAOC refused sign-in (' + reason + '). ' + help));
      assert.ok(logs.length === 1 && logs[0] === '[m5 exchange] auth/me refused credential field api_key ' + reason);
      assert.equal(env.STORE.puts.length, 0);
    } finally { console.warn = warn; }
  }
});

await test('a spent code needs replacing after throttling, an upstream outage, timeout or a failed pilot record read', async () => {
  for (const failure of [429, 500, 502, 503, 504, 'timeout', 'record']) {
    fresh(); const env = mkEnv(), original = globalThis.fetch, code = fxCode();
    if (failure === 'record') env.STORE.fail = true;
    else if (failure === 'timeout') globalThis.fetch = async (input, init) => {
      if (new URL(input).pathname.endsWith('/auth/me')) throw new DOMException('Timed out', 'AbortError');
      return original(input, init);
    };
    else fxState.error = { status: failure };
    try {
      const r = await wfetch(env, '/auth/m5/exchange', postJson({ code })), j = await r.json();
      assert.ok(fxState.used.has(code)); assert.equal(env.STORE.puts.length, 0);
      assert.equal(r.status, 503); assert.ok(!('retry' in j));
      assert.ok(j.error === 'Sign-in is temporarily unavailable. Wait a minute, then make a new EFB code in OneAOC.');
    } finally { globalThis.fetch = original; }
  }
});

await test('oaCode: OneAOC\'s error code wherever the answer puts it', () => {
  assert.equal(oaCode({ detail: { code: 'API_KEY_INVALID', message: 'x' } }), 'API_KEY_INVALID');
  assert.equal(oaCode({ detail: 'API_KEY_INVALID' }), 'API_KEY_INVALID');
  assert.equal(oaCode({ code: 'API_SCOPE_REQUIRED' }), 'API_SCOPE_REQUIRED');
  assert.equal(oaCode({ error: { code: 'API_KEY_INVALID' } }), 'API_KEY_INVALID');
  assert.equal(oaCode({ error: 'API_KEY_INVALID' }), 'API_KEY_INVALID');
  assert.equal(oaCode({ error_code: 'API_KEY_REVOKED' }), 'API_KEY_REVOKED');
  assert.equal(oaCode({ detail: 'Not Found' }), '', 'words, not a code');
  assert.equal(oaCode({ detail: [{ msg: 'x' }] }), '');
  assert.equal(oaCode(null), '');
  assert.ok(new OneAocError(401, 'x', 'API_KEY_INVALID').keyGone); assert.ok(!new OneAocError(403, 'x', 'API_SCOPE_REQUIRED').keyGone);
});

await test('who the pilot is: M5- and the Dimensionet number; an active status only', () => {
  assert.equal(m5User({ dimensionet_number: '7001' }), 'M5-7001');
  assert.equal(m5User({ dimensionet_number: 'md-0042' }), 'M5-MD0042');
  assert.equal(m5User({ dimensionet_number: '', id: 'ab12cd34-0000-1111-2222-333344445555' }), 'M5-AB12CD340000');
  assert.equal(m5User({}), '');
  assert.ok(isM5('M5-7001') && isM5('m5-7001') && !isM5('PAW0006') && !isM5('M57001') && !isM5('M5-') && !isM5('M5-a b'));
  for (const s of ['active', 'ACTIVE', ' Active ', '在职']) assert.ok(m5Active(s), s);
  for (const s of ['suspended', 'inactive', 'banned', 'pending', '', null, 'active-ish']) assert.ok(!m5Active(s), String(s));
});

await test('the sealed key: AES-256-GCM, opens only for the same pilot and seal key; no seal key: 503 before anything', async () => {
  const env = mkEnv(), k = 'oaoc_p_' + 'S'.repeat(40);
  const s = await m5Seal(env, 'M5-7001', k);
  assert.match(s, /^g1\.[\w-]{16}\.[\w-]+$/); assert.ok(!s.includes(k));
  assert.equal(await m5Unseal(env, 'M5-7001', s), k);
  assert.equal(await m5Unseal(env, 'm5-7001', s), k, 'the username is upper-cased');
  assert.equal(await m5Unseal(env, 'M5-7002', s), null, 'another pilot');
  assert.equal(await m5Unseal({ ...env, ONEAOC_SEAL_KEY: 'r'.repeat(43) }, 'M5-7001', s), null, 'another seal key');
  const p = s.split('.'); p[2] = (p[2][0] === 'A' ? 'B' : 'A') + p[2].slice(1);
  assert.equal(await m5Unseal(env, 'M5-7001', p.join('.')), null, 'changed');
  assert.notEqual(await m5Seal(env, 'M5-7001', k), s, 'a new IV each time');
  assert.equal(await m5Unseal({ ...env, ONEAOC_SEAL_KEY: 'a passphrase that is not base64 at all!' }, 'M5-7001', await m5Seal({ ...env, ONEAOC_SEAL_KEY: 'a passphrase that is not base64 at all!' }, 'M5-7001', k)), k, 'other text is hashed');
  await assert.rejects(m5Seal({ ...env, ONEAOC_SEAL_KEY: '' }, 'M5-7001', k), (e) => e instanceof OneAocError && e.status === 503);
  await assert.rejects(m5Seal({ ...env, ONEAOC_SEAL_KEY: 'short' }, 'M5-7001', k), (e) => e instanceof OneAocError && e.status === 503);
});

/* ================= the adapters ================= */
await test('adaptPilot: profile, stats from the reports, points from the wallet, rows with m5: ids', () => {
  const j = adaptPilot(FX.me, FX.wallet, FX.reports, FX.flights, 'M5-7001');
  assert.deepEqual(j.pilot, { id: FX.me.id, username: 'M5-7001', name: 'Avery Test', rank: 'First Officer', rankAbbr: 'FO', since: null, base: 'RCTP' });
  assert.equal(j.stats.pireps, 2); assert.equal(j.stats.accepted, 1); assert.equal(j.stats.avgLandingRate, Math.round((-182 - 316) / 2));
  assert.equal(j.stats.points, 834); assert.equal(j.stats.flightSeconds, 6120 + 9000); assert.equal(j.stats.flightTime, '4:12'); assert.equal(j.stats.fuelUsed, 8400 + 11200);
  assert.equal(j.pireps.length, 2); assert.equal(j.pireps[0].id, 'm5:' + FX.reports[0].id, 'newest first');
  assert.deepEqual({ ...j.pireps[0], date: 0 }, { id: 'm5:' + FX.reports[0].id, date: 0, flight: 'MF099', callsign: 'MFX099', from: 'VHHH', to: 'RCTP', registration: 'B-FX02', type: 'A359',
    blockMinutes: 120, flightMinutes: 102, landingRate: -182, landingG: null, fuelUsed: 8400, distanceNm: null, points: null, score: null, status: 'Accepted', reviewStatus: 'APPROVED', network: null });
  assert.equal(j.pireps[1].status, 'Awaiting evidence'); assert.equal(j.pireps[1].flight, '', 'its flight not in the list: no made-up number');
  assert.equal(j.source, 'oneaoc');
  const e = adaptPilot({}, null, [], [], 'M5-1'); assert.equal(e.stats.pireps, 0); assert.equal(e.stats.avgLandingRate, null); assert.equal(e.stats.points, null);
});

await test('m5Review: the review in the EFB\'s words (accepted, rejected or returned, awaiting evidence, pending)', () => {
  for (const [a, b] of [['APPROVED', 'Accepted'], ['approved', 'Accepted'], ['REJECTED', 'Rejected'], ['RETURNED', 'Returned'], ['changes requested', 'Returned'], ['PENDING_EVIDENCE', 'Awaiting evidence'],
    ['AWAITING_EVIDENCE', 'Awaiting evidence'], ['PENDING', 'Pending review'], ['IN_REVIEW', 'Pending review'], ['AUTO_FLAGGED', 'Auto flagged'], ['', '']]) assert.equal(m5Review(a), b, a);
});

await test('adaptBookings: the flights still to fly, soonest first, with m5: ids and the OFP id; the roster legs in order with flown or not', () => {
  const j = adaptBookings(FX.flights, FX.roster, FX.me.id);
  assert.deepEqual(j.bookings.map((b) => b.id), ['m5:' + FX.flights[0].id, 'm5:' + FX.flights[1].id], 'COMPLETED left out');
  const b = j.bookings[0];
  assert.equal(b.flight, 'MF101'); assert.equal(b.callsign, 'MFX101'); assert.equal(b.from, 'RCTP'); assert.equal(b.to, 'RJAA'); assert.equal(b.registration, 'B-FX01'); assert.equal(b.type, 'A21N');
  assert.equal(b.departureTime, FX.flights[0].scheduled_dep_utc); assert.equal(b.route, 'PIMOL2A PIMOL A1 MOLKA'); assert.equal(b.simbriefOfpId, FX.flights[0].simbrief_ofp_id); assert.equal(b.src, 'oneaoc');
  assert.equal(j.bookings[1].simbriefOfpId, null); assert.equal(j.bookings[1].route, null);
  assert.deepEqual(j.roster.legs.map((l) => [l.seq, l.flight, l.completed]), [[0, 'MF099', true], [1, 'MF101', false], [2, 'MF102', false]]);
  assert.match(j.roster.legs[0].id, /^m5:/);
  /* another pilot's flight in the list is never taken for the pilot's own */
  assert.equal(adaptBookings([{ ...FX.flights[0], pilot_id: 'someone-else' }], null, FX.me.id).bookings.length, 0);
  assert.equal(adaptBookings([], { roster: null }).roster, null);
});

await test('adaptPirep: OOOI, block, fuel, landing, review; the track as [lat, lon, ft, kt, ms] from "sampled", src OneAOC', () => {
  const j = adaptPirep(FX.reports[0], FX.track, FX.flights[2]);
  assert.equal(j.pirep.id, 'm5:' + FX.reports[0].id); assert.equal(j.pirep.status, 'Accepted'); assert.equal(j.pirep.blockMinutes, 120); assert.equal(j.pirep.fuelUsed, 8400); assert.equal(j.pirep.landingRate, -182);
  assert.equal(j.pirep.out, FX.reports[0].out_utc); assert.equal(j.pirep.in, FX.reports[0].in_utc); assert.equal(j.pirep.departedAt, FX.reports[0].off_utc); assert.equal(j.pirep.route, 'OCEAN1 ELATO');
  assert.equal(j.track.src, 'OneAOC'); assert.equal(j.track.pts.length, 4);
  assert.deepEqual(j.track.pts[1], [23.1, 116.5, 36000, 470, Date.parse(FX.track.sampled[1].utc)]);
  assert.deepEqual(j.approach[0], [5, 1700, 150]);
  assert.equal(adaptPirep(FX.reports[0], { sampled: [{ lat: 1, lon: 2 }] }, null).track, null, 'one point is no track');
  assert.equal(adaptPirep(FX.reports[0], null, null).track, null);
  const big = { sampled: Array.from({ length: 4000 }, (_, i) => ({ lat: i / 1000, lon: 0, alt_ft: i, gs_kt: 300, utc: new Date(i * 1000).toISOString() })) };
  assert.equal(adaptPirep({}, big, null).track.pts.length, 1500, 'thinned as the vAMSYS tracks are');
});

await test('adaptLive: MEDIUM5 flights only; the own one carries the username, the others only their callsign (no pilot, OneAOC or VATSIM id)', () => {
  const j = adaptLive(FX.live, { u: 'M5-7001', pid: FX.me.id });
  assert.equal(j.flights.length, 2, 'the one with no position left out');
  const [mine, other] = j.flights;
  assert.equal(mine.pilot, 'M5-7001'); assert.equal(mine.callsign, 'MFX101'); assert.equal(mine.bookingId, 'm5:' + FX.live.flights[0].flight_id); assert.equal(mine.altitude, 24000); assert.equal(mine.groundspeed, 440); assert.equal(mine.heading, 45);
  assert.equal(other.pilot, ''); assert.equal(other.bookingId, null); assert.equal(other.callsign, 'MFX377');
  const s = JSON.stringify(j); assert.ok(!s.includes(FX.live.flights[1].pilot_id) && !s.includes('1900077') && !s.includes('1900001') && !s.includes(FX.me.id), 'no ids of anyone');
  assert.equal(adaptLive(FX.live, { u: 'M5-9', pid: 'nobody' }).flights.filter((f) => f.pilot).length, 0);
});

await test('adaptFleet: one group per brand and type; adaptEvents: calendar entries (read only) from the usual names', () => {
  const f = adaptFleet(FX.aircraft.items, FX.brands).fleet;
  assert.deepEqual(f.map((g) => [g.name, g.aircraft.map((a) => a.registration)]), [['Fixture Air A21N', ['B-FX01']], ['Fixture Air A359', ['B-FX02']], ['Fixture Regional A21N', ['B-FX03']]]);
  const ev = adaptEvents(FX.events);
  assert.equal(ev.length, 2);
  assert.deepEqual({ ...ev[0], s: 0, e: 0 }, { id: 'm5:ev-fx-1', title: 'Fixture group flight', type: 'event', s: 0, e: 0, allDay: false, rep: '', until: 0, loc: 'RCTP → RJAA', body: 'RCTP to RJAA together.', remind: 0, to: null, src: 'oneaoc' });
  assert.equal(ev[0].s, Date.parse(FX.events.items[0].start_utc)); assert.equal(ev[0].e, Date.parse(FX.events.items[0].end_utc));
  assert.equal(ev[1].title, 'Fixture training night'); assert.equal(ev[1].e, 0);
  assert.deepEqual(adaptEvents({ items: [{ title: 'no start' }, { start: '2027-02-01T00:00:00Z' }, null, 7] }), [], 'no title or no start: left out');
  assert.equal(adaptEvents([{ name: 'bare array', start: '2027-02-01T10:00:00Z' }]).length, 1);
  assert.deepEqual(adaptEvents({ items: [], total: 0 }), []);
});

await test('m5: ids: OneAOC ids always carry m5:, vAMSYS ids (numbers) never read as one', () => {
  assert.equal(m5Id('abc'), 'm5:abc'); assert.equal(m5Of('m5:' + FX.reports[0].id), FX.reports[0].id);
  for (const v of ['5123', 5123, 'M5:abc', 'm5:', 'm5:a/b', 'm5:../x', '', null]) assert.equal(m5Of(v), '', String(v));
});

/* ================= sign-in ================= */
await test('POST /auth/m5/exchange: the code for the EFB\'s own token (src m5); one expiring auth:m5: record including the sealed key', async () => {
  fresh(); const env = mkEnv();
  const token = await m5In(env);
  assert.match(token, /^v1\./);
  const pay = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.equal(pay.u, 'M5-7001'); assert.equal(pay.src, 'm5'); assert.equal(pay.pid, FX.me.id); assert.equal(pay.n, 'Avery Test'); assert.equal(pay.c, '1900001');
  assert.ok(!JSON.stringify(pay).includes('oaoc_'), 'no OneAOC key or code in the token');
  assert.ok(env.STORE.m.has('auth:m5:7001') && !env.STORE.m.has('auth:p:M5-7001'), 'its own prefix');
  const rec = JSON.parse(env.STORE.m.get('auth:m5:7001')); assert.equal(rec.src, 'm5'); assert.equal(rec.base, 'RCTP'); assert.equal(rec.s.length, 1);
  const cred = rec.ck;
  assert.match(cred.v, /^g1\./);
  const issued = [...fxState.keys][0];
  assert.ok(!env.STORE.m.get('auth:m5:7001').includes(issued), 'never in the clear in KV');
  const put = env.STORE.puts.find((p) => p.k === 'auth:m5:7001');
  assert.equal(put.o.expirationTtl, 60 * 86400);
  assert.ok(await m5Unseal(env, pay.u, cred.v, pay.pid) === issued);
  assert.ok(await m5Unseal(env, pay.u, cred.v, 'another') === null);
  /* exactly the exchange and auth/me were asked, the exchange without a key */
  assert.deepEqual(fxState.calls.map((c) => c.m + ' ' + c.p + ' ' + c.key), ['POST /auth/exchange ', 'GET /auth/me yes']);
  const me = await wfetch(env, '/auth/me', bearer(token));
  assert.equal(me.status, 200); const mj = await me.json();
  assert.equal(mj.source, 'oneaoc'); assert.equal(mj.pilot.username, 'M5-7001');
  assert.ok((await sessionOf(new Request('https://x/', bearer(token)), env)).src === 'm5');
});

await test('exchange: a code in the wrong format is refused before OneAOC is asked; a code used once is refused', async () => {
  fresh(); const env = mkEnv();
  for (const c of ['', 'oaoc_p_' + 'A'.repeat(43), 'oaoc_e_short', 'oaoc_e_' + 'A'.repeat(42) + '!']) {
    const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: c }));
    assert.equal(r.status, 400, c); const j = await r.json(); assert.equal(j.source, 'oneaoc'); assert.match(j.error, /one-time code/);
  }
  assert.equal(oaCalls(), 0, 'OneAOC never asked');
  const code = fxCode();
  assert.equal((await wfetch(env, '/auth/m5/exchange', postJson({ code }))).status, 200);
  const again = await wfetch(env, '/auth/m5/exchange', postJson({ code }));
  assert.equal(again.status, 400); assert.match((await again.json()).error, /used already or run out/);
  assert.equal((await wfetch(env, '/auth/m5/exchange', { method: 'POST', body: '{"code":"x"}' })).status, 415, 'JSON only');
});

await test('exchange: no ONEAOC_SEAL_KEY: 503 and the code is not spent (OneAOC not asked)', async () => {
  fresh(); const env = mkEnv({ ONEAOC_SEAL_KEY: '' });
  const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: fxCode() }));
  const j = await r.json(); assert.equal(r.status, 503); assert.equal(j.retry, true); assert.match(j.error, /not set up/);
  assert.equal(oaCalls(), 0);
  assert.equal(env.STORE.puts.length, 0);
});

await test('an unavailable store or exchange returns a retryable 503 before the code is spent', async () => {
  for (const missingStore of [true, false]) {
    fresh(); const env = mkEnv(), store = env.STORE, code = fxCode();
    if (missingStore) delete env.STORE; else fxState.down = true;
    const r = await wfetch(env, '/auth/m5/exchange', postJson({ code })), j = await r.json();
    assert.equal(r.status, 503); assert.equal(j.retry, true);
    assert.ok(j.error === (missingStore ? 'Sign-in is not available on the EFB server' : 'MEDIUM5 (OneAOC) is not available just now'));
    assert.equal(oaCalls('/auth/exchange'), missingStore ? 0 : 1);
    assert.ok(!fxState.used.has(code)); assert.equal(store.puts.length, 0);
  }
});

/* Both failures come after OneAOC accepts the code. Compare complete outputs without printing any values on failure. */
async function checkSpentFailure(env, code, status, message) {
  const { log, warn, error } = console, logs = [];
  console.log = console.warn = console.error = (...args) => logs.push(args);
  try {
    const r = await wfetch(env, '/auth/m5/exchange', postJson({ code })), j = await r.json();
    assert.equal(r.status, status); assert.ok(j.error === message && j.source === 'oneaoc');
    assert.ok(Object.keys(j).sort().join(',') === 'error,source');
    assert.ok(logs.length === 1 && logs[0].length === 2 && logs[0][0] === '[m5 exchange] credential field' && logs[0][1] === 'api_key');
    assert.ok(fxState.used.has(code)); assert.deepEqual(fxState.calls.map(c => c.p), ['/auth/exchange', '/auth/me']);
    assert.equal(env.STORE.puts.length, 0); assert.equal(env.STORE.m.size, 0);
  } finally { Object.assign(console, { log, warn, error }); }
}

await test('exchange: a 200 without a usable pilot directs the pilot to Polaris after the code is spent', async () => {
  const pilot = FX.me;
  try {
    for (const identity of [{ id: undefined }, { id: 'invalid id' }, { dimensionet_number: '', id: '---' }]) {
      fresh(); FX.me = { ...pilot, ...identity };
      await checkSpentFailure(mkEnv(), fxCode(), 502, 'OneAOC did not identify your pilot account. This EFB code has been used. Please contact Polaris staff.');
    }
  } finally { FX.me = pilot; }
});

await test('exchange: a failed pilot record write after auth/me needs a new code and keeps storage details private', async () => {
  fresh(); const env = mkEnv(), code = fxCode(); let attempts = 0;
  env.STORE.put = async () => { attempts++; throw new Error('synthetic storage failure ' + code); };
  await checkSpentFailure(env, code, 503, 'Sign-in is temporarily unavailable. Wait a minute, then make a new EFB code in OneAOC.');
  assert.equal(attempts, 1);
});

await test('a failed Polaris logout write keeps the persisted session and storage details stay out of the shared handler', async () => {
  fresh(); const env = mkEnv(), u = 'PAW7027', t = mint(u, 's1'), logs = [], warn = console.warn;
  recPut(env, u, ['s1']);
  env.STORE.put = async () => { throw new Error('synthetic storage failure ' + t); };
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    const r = await wfetch(env, '/auth/logout', postJson({}, t)), j = await r.json();
    assert.equal(r.status, 503); assert.equal(j.retry, true);
    assert.ok(!JSON.stringify(j).includes(t) && !JSON.stringify(j).includes('synthetic storage failure'));
    assert.ok(logs.length === 1 && !logs[0].includes(t) && !logs[0].includes('synthetic storage failure'));
    assert.equal((await sessionOf(new Request('https://x/', bearer(t)), env))?.u, u);
  } finally { console.warn = warn; }
});

await test('exchange: a pilot who is not active is refused (403), nothing kept; an answer without a key: 502, only its field names logged', async () => {
  fresh(); const env = mkEnv(), was = FX.me.status;
  FX.me.status = 'suspended';
  try { const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: fxCode() })); assert.equal(r.status, 403); assert.match((await r.json()).error, /not active/); }
  finally { FX.me.status = was; }
  assert.ok(![...env.STORE.m.keys()].some((k) => k.startsWith('auth:m5')), 'no record, no key');
  /* an exchange answer with no key in it */
  const realFetch = globalThis.fetch, logs = [], warn = console.warn;
  globalThis.fetch = async (i, n) => { const q = i instanceof Request ? i : new Request(String(i), n); if (new URL(q.url).pathname.endsWith('/auth/exchange')) return new Response(JSON.stringify({ ok: true, grant: 'g-secret-value-12345', n: 3 })); return realFetch(i, n); };
  console.warn = (...a) => logs.push(a.join(' '));
  try { const r = await wfetch(env, '/auth/m5/exchange', postJson({ code: fxCode() })); assert.equal(r.status, 502); }
  finally { globalThis.fetch = realFetch; console.warn = warn; }
  assert.ok(logs.some((l) => /ok:boolean,grant:string,n:number/.test(l)), 'the shape is logged');
  assert.ok(!logs.some((l) => l.includes('g-secret-value')), 'never a value');
});

await test('exchange: the key, the code and the token never appear in a log or an error answer', async () => {
  fresh(); const env = mkEnv(), logs = [], warn = console.warn, log = console.log; const code = fxCode();
  console.warn = (...a) => logs.push(a.join(' ')); console.log = (...a) => logs.push(a.join(' '));
  let token;
  try {
    const r = await wfetch(env, '/auth/m5/exchange', postJson({ code })); token = (await r.json()).token;
    fxState.keys.clear();   // the authorization removed in OneAOC
    const b = await wfetch(env, '/api/efb/bookings', bearer(token)); const bt = await b.text();
    assert.ok(!bt.includes('oaoc_'), 'not in the answer');
  } finally { console.warn = warn; console.log = log; }
  const all = logs.join('\n'); assert.match(all, /credential field api_key/);
  assert.ok(!all.includes('oaoc_') && !all.includes(code) && !all.includes(token.split('.')[2]), 'not in the logs');
});

/* ================= the routes for a MEDIUM5 sign-in ================= */
await test('MEDIUM5: pilot, bookings, PIREP, fleet and calendar come from OneAOC; vAMSYS is not asked', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  const p = await (await wfetch(env, '/api/efb/pilot?username=M5-7001', bearer(t))).json();
  assert.equal(p.pilot.username, 'M5-7001'); assert.equal(p.stats.points, 834); assert.equal(p.pireps.length, 2); assert.equal(p.source, 'oneaoc');
  const b = await (await wfetch(env, '/api/efb/bookings', bearer(t))).json();
  assert.equal(b.bookings.length, 2); assert.ok(b.bookings.every((x) => /^m5:/.test(x.id))); assert.equal(b.roster.legs.length, 3);
  assert.ok(fxState.calls.some((c) => c.p === '/flights' && /status=SCHEDULED&status=DISPATCHED&status=IN_FLIGHT/.test(c.q)), 'the open statuses asked');
  const pr = await wfetch(env, '/api/efb/pirep?id=' + encodeURIComponent(p.pireps[0].id), bearer(t));
  assert.equal(pr.status, 200); const pj = await pr.json(); assert.equal(pj.track.src, 'OneAOC'); assert.equal(pj.pirep.from, 'VHHH');
  assert.equal((await wfetch(env, '/api/efb/pirep?id=5123', bearer(t))).status, 404, 'a vAMSYS id is never one of theirs');
  const f = await (await wfetch(env, '/api/efb/fleet', bearer(t))).json(); assert.equal(f.fleet.length, 3);
  const c = await wfetch(env, '/api/efb/cal', bearer(t)); assert.equal(c.status, 200);
  const cj = await c.json(); assert.equal(cj.items.length, 3); assert.equal(cj.items[0].id, 'm5:past'); assert.deepEqual(cj.vamsys, [], 'no vAMSYS events'); assert.equal(cj.source, 'oneaoc');
  assert.ok(cj.items.every((x) => x.src === 'oneaoc' && x.remind === 0 && x.to === null), 'read only');
  assert.deepEqual(VAM.calls, [], 'vAMSYS not asked');
  assert.ok(!env.STORE.m.has('cal:v1:index') && ![...env.STORE.m.keys()].some((k) => k.startsWith('cal:')), 'the Polaris calendar not read into or written');
});

await test('calendar probes past once per cache period and keeps upcoming on an unsupported scope', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  const load = async () => (await (await wfetch(env, '/api/efb/cal', bearer(t))).json()).items;
  fxState.noPast = true;
  assert.equal((await load()).length, 2); await load();
  assert.deepEqual(fxState.calls.filter((c) => c.p === '/events').map((c) => c.q), ['?scope=upcoming&limit=200', '?scope=past&limit=200']);
  later(301_000); fxState.noPast = false;
  assert.equal((await load()).length, 2); assert.equal(oaCalls('/events'), 3);
  later(3300_000);
  assert.equal((await load()).length, 3); assert.equal(oaCalls('/events'), 5);
});

for (const failure of ['500', 'timeout', 'invalid']) await test('optional past events: ' + failure, async () => {
  fresh(); const env = mkEnv(), t = await m5In(env), original = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    if (new URL(input).searchParams.get('scope') !== 'past') return original(input, init);
    attempts++;
    if (failure === 'timeout') throw new DOMException('Timed out', 'AbortError');
    if (failure === 'invalid') return Response.json({ error: { code: 'API_KEY_INVALID' } }, { status: 401 });
    return Response.json({}, { status: 500 });
  };
  const load = () => wfetch(env, '/api/efb/cal', bearer(t));
  try {
    const first = await load();
    if (failure === 'invalid') {
      assert.equal(first.status, 401); assert.equal(JSON.parse(env.STORE.m.get('auth:m5:7001')).s.length, 0);
      return;
    }
    assert.equal(first.status, 200); assert.equal((await first.json()).items.length, 2);
    await load(); assert.equal(oaCalls('/events'), 1, 'upcoming cached');
    later(301_000); assert.equal((await (await load()).json()).items.length, 2);
    assert.equal(attempts, 1); assert.equal(oaCalls('/events'), 2);
    later(3300_000); await load(); assert.equal(attempts, 2);
  } finally { globalThis.fetch = original; }
});

await test('the first live miss is shared and the edge uses the new polling interval', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env), prior = globalThis.caches, poll = FX.live.min_poll_seconds;
  const ages = [];
  globalThis.caches = { default: { match: async () => new Promise((resolve) => setTimeout(resolve, 20)),
    put: async (k, v) => ages.push(v.headers.get('Cache-Control')) } };
  try {
    FX.live.min_poll_seconds = 90;
    const results = await Promise.all(Array.from({ length: 5 }, () => wfetch(env, '/api/efb/live', bearer(t))));
    assert.ok(results.every((r) => r.status === 200)); assert.equal(oaCalls('/map/live'), 1);
    assert.deepEqual(ages, ['max-age=90']);
    later(91_000); FX.live.min_poll_seconds = 10;
    await wfetch(env, '/api/efb/live', bearer(t));
    assert.equal(ages[1], 'max-age=30');
    later(31_000); FX.live.min_poll_seconds = 99999;
    await wfetch(env, '/api/efb/live', bearer(t));
    assert.equal(ages[2], 'max-age=300');
  } finally { globalThis.caches = prior; FX.live.min_poll_seconds = poll; }
});

await test('a capped logbook marks totals and looks up at most ten recent missing routes, cached per pilot', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env), saved = globalThis.fetch;
  let lookups = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input), path = url.pathname.split('/integrations')[1];
    if (path === '/reports') {
      const start = Number(url.searchParams.get('offset'));
      return Response.json({ items: Array.from({ length: 10 }, (_, i) => ({ id: start + i, flight_id: 'missing-' + (start + i),
        in_utc: new Date(Date.now() + (start + i) * 60000).toISOString() })), next_offset: start + 10 });
    }
    if (path?.startsWith('/flights/')) {
      lookups++;
      return Response.json({ id: path.split('/').at(-1), dep_icao: 'VHHH', arr_icao: 'RCTP' });
    }
    return saved(input, init);
  };
  try {
    const load = async () => (await (await wfetch(env, '/api/efb/pilot', bearer(t))).json());
    const j = await load();
    assert.ok(j.stats.atLeast); assert.equal(j.stats.pireps, 50); assert.equal(j.pireps.length, 30);
    assert.equal(j.pireps[0].id, 'm5:49'); assert.equal(j.pireps[0].from, 'VHHH'); assert.equal(j.pireps[9].to, 'RCTP');
    assert.equal(j.pireps[10].from, ''); assert.equal(lookups, 10);
    later(61_000); await load(); assert.equal(lookups, 10);
  } finally { globalThis.fetch = saved; }
});

await test('shared chart alignment names the editor only within their airline, including undo', async () => {
  fresh(); const env = mkEnv(), m = await m5In(env), p = mint('PAW0006', 's1'); recPut(env, 'PAW0006', ['s1']);
  const path = '/api/efb/ovgeo', body = { icao: 'RCTP', name: 'ILS', geo: { lat: 25.08, lon: 121.23, h: 5000, rot: 0 } };
  const by = async (t) => (await (await wfetch(env, path + '?icao=RCTP&name=ILS', bearer(t))).json()).geo.by;
  await wfetch(env, path, postJson(body, p));
  const read = (init) => wfetch(env, path + '?icao=RCTP&name=ILS', init);
  assert.equal((await (await read()).json()).geo.by, 'Polaris pilot');
  const get = env.STORE.get;
  env.STORE.get = async (k, ...args) => {
    if (k.startsWith('auth:m5:')) throw new Error('KV unavailable');
    return get(k, ...args);
  };
  try { assert.equal((await (await read(bearer(m))).json()).geo.by, 'Polaris pilot'); }
  finally { env.STORE.get = get; }
  assert.equal(await by(p), 'PAW0006'); assert.equal(await by(m), 'Polaris pilot');
  await wfetch(env, path, postJson(body, m));
  assert.equal(await by(p), 'MEDIUM5 pilot'); assert.equal(await by(m), 'M5-7001');
  const undo = await wfetch(env, path, postJson({ ...body, revert: true }, m));
  assert.equal((await undo.json()).geo.by, 'Polaris pilot');
});

await test('MEDIUM5 live map: MEDIUM5 flights only, one copy for every MEDIUM5 pilot, OneAOC asked at most every 30 s (or its min_poll_seconds)', async () => {
  fresh(); const env = mkEnv(), t1 = await m5In(env);
  /* a second MEDIUM5 pilot */
  const was = { ...FX.me }; Object.assign(FX.me, { id: 'second-pilot-id-0000', dimensionet_number: '7002', display_name: 'Blake Test' });
  let t2; try { t2 = await m5In(env); } finally { Object.assign(FX.me, was); }
  const a = await (await wfetch(env, '/api/efb/live', bearer(t1))).json(), b = await (await wfetch(env, '/api/efb/live', bearer(t2))).json();
  assert.equal(oaCalls('/map/live'), 1, 'one request for both');
  assert.equal(a.flights.find((x) => x.callsign === 'MFX101').pilot, 'M5-7001'); assert.equal(b.flights.find((x) => x.callsign === 'MFX101').pilot, '', 'not theirs');
  assert.ok(!a.flights.some((x) => /^PAW/.test(x.callsign)), 'no Polaris flights'); assert.deepEqual(VAM.calls, [], 'vAMSYS flight map not asked');
  later(20_000); await wfetch(env, '/api/efb/live', bearer(t1)); assert.equal(oaCalls('/map/live'), 1, 'within 30 s');
  later(11_000); await wfetch(env, '/api/efb/live', bearer(t2)); assert.equal(oaCalls('/map/live'), 2, 'after 30 s');
  FX.live.min_poll_seconds = 60;
  try { later(31_000); await wfetch(env, '/api/efb/live', bearer(t1)); assert.equal(oaCalls('/map/live'), 3);
    later(45_000); await wfetch(env, '/api/efb/live', bearer(t1)); assert.equal(oaCalls('/map/live'), 3, 'min_poll_seconds 60 kept');
    later(16_000); await wfetch(env, '/api/efb/live', bearer(t1)); assert.equal(oaCalls('/map/live'), 4); }
  finally { FX.live.min_poll_seconds = 30; }
});

await test('Polaris pilots unchanged: /api/efb/live without a token, or with a vAMSYS token, is vAMSYS\'s flight map; OneAOC never asked', async () => {
  fresh(); const env = mkEnv(); recPut(env, 'PAW0006', ['s1']);
  const r = await wfetch(env, '/api/efb/live');
  assert.equal(r.status, 200); const j = await r.json(); assert.equal(j.flights[0].callsign, 'PAW77'); assert.equal(j.flights[0].pilot, 'PAW0006');
  assert.ok(VAM.calls.some((c) => c.includes('/flight-map')));
  const r2 = await wfetch(env, '/api/efb/live', bearer(mint('PAW0006', 's1'))); assert.equal(r2.status, 200); assert.equal((await r2.json()).flights[0].callsign, 'PAW77');
  assert.equal(oaCalls(), 0, 'OneAOC never asked for a Polaris pilot');
  assert.equal(j.source, undefined, 'the answer as before');
});

await test('tokens: one from before (no src) still works; src m5 on a vAMSYS username, or an M5- username without it, is no sign-in', async () => {
  fresh(); const env = mkEnv(); recPut(env, 'PAW0006', ['s1']);
  const old = mint('PAW0006', 's1');
  assert.equal((await sessionOf(new Request('https://x/', bearer(old)), env)).u, 'PAW0006');
  const me = await (await wfetch(env, '/auth/me', bearer(old))).json(); assert.equal(me.source, 'vamsys'); assert.equal(me.pilot.username, 'PAW0006');
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('PAW0006', 's1', { src: 'm5' }))), env), null, 'src m5 on PAW0006');
  /* (a username no other test signs in: auth.js keeps records in memory for 30 s) */
  env.STORE.m.set('auth:m5:7999', JSON.stringify({ u: 'M5-7999', pid: '6', s: [{ sid: 's2', t: Date.now(), exp: Date.now() + 86400_000 }] }));
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('M5-7999', 's2'))), env), null, 'M5- without src');
  assert.ok(await sessionOf(new Request('https://x/', bearer(mint('M5-7999', 's2', { src: 'm5' }))), env), 'with it');
  assert.equal(await sessionOf(new Request('https://x/', bearer(mint('M5-7999', 's9', { src: 'm5' }))), env), null, 'a sid the record does not list');
});

await test('m5: ids and vAMSYS ids never meet: a Polaris pilot\'s /api/efb/pirep?id=m5:… is 404 without vAMSYS being asked for its digits', async () => {
  fresh(); const env = mkEnv(); recPut(env, 'PAW0006', ['s1']);
  const r = await wfetch(env, '/api/efb/pirep?id=' + encodeURIComponent('m5:5123'), bearer(mint('PAW0006', 's1')));
  assert.equal(r.status, 404); assert.ok(!VAM.calls.some((c) => c.includes('/pireps')), 'vAMSYS not asked');
  const ok = await wfetch(env, '/api/efb/pirep?id=5123', bearer(mint('PAW0006', 's1')));
  assert.notEqual(ok.status, 404, 'a vAMSYS id as before'); assert.equal(oaCalls(), 0);
});

await test('a reused number never grants either pilot the other’s sign-in, cached profile, relay or notes', async () => {
  fresh(); const env = mkEnv(), a = await m5In(env), original = { ...FX.me };
  await wfetch(env, '/api/efb/pilot', bearer(a));
  await wfetch(env, '/api/efb/mapnotes', postJson({ a: [{ p: [1, 2] }] }, a));
  const k = 'auth:m5:7001', old = JSON.parse(env.STORE.m.get(k));
  env.STORE.m.set(k, JSON.stringify({ ...old, extra: true }));
  try {
    Object.assign(FX.me, { id: 'different-pilot', display_name: 'Another Test' });
    const b = await m5In(env), rec = JSON.parse(env.STORE.m.get(k));
    assert.equal(rec.s.length, 1); assert.ok(!rec.extra);
    assert.ok(env.PFD.calls.some((c) => c.id === 'PFD:M5-7001.' + original.id.toUpperCase() && c.body.all));
    for (const path of ['/auth/me', '/api/efb/pilot', '/api/efb/bookings', '/api/efb/mapnotes']) {
      assert.equal((await wfetch(env, path, bearer(a))).status, 401);
    }
    assert.equal((await wfetch(env, '/api/efb/mapnotes', bearer(b))).status, 404);
    assert.equal((await (await wfetch(env, '/api/efb/pilot', bearer(b))).json()).pilot.name, FX.me.display_name);
    rec.s.push(old.s[0]); env.STORE.m.set(k, JSON.stringify(rec));
    assert.equal((await wfetch(env, '/auth/me', bearer(a))).status, 401, 'even with a matching sid');
  } finally { Object.assign(FX.me, original); }
});

await test('a missing MEDIUM5 record retries only for the first five minutes', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  env.STORE.m.delete('auth:m5:7001');
  later(299_000);
  assert.equal((await wfetch(env, '/auth/me', bearer(t))).status, 503);
  later(1000);
  assert.equal((await wfetch(env, '/auth/me', bearer(t))).status, 401);
  assert.equal((await wfetch(env, '/api/efb/pilot', bearer(t))).status, 401);
});

await test('a record or credential miss retries, a damaged seal ends all sign-ins', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env); await m5In(env);
  const k = 'auth:m5:7001', rec = JSON.parse(env.STORE.m.get(k)), n = env.STORE.puts.length;
  env.STORE.m.delete(k);
  for (const missing of [true, false]) {
    if (!missing) env.STORE.m.set(k, JSON.stringify({ ...rec, ck: undefined }));
    const r = await wfetch(env, '/api/efb/bookings', bearer(t));
    assert.equal(r.status, 503); assert.ok((await r.json()).retry);
    assert.equal(env.STORE.puts.length, n);
  }
  env.STORE.m.set(k, JSON.stringify(rec));
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t))).status, 200);
  rec.ck.v += 'broken'; env.STORE.m.set(k, JSON.stringify(rec));
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t))).status, 401);
  const after = JSON.parse(env.STORE.m.get(k));
  assert.ok(!after.ck && !after.s.length);
  assert.equal(env.STORE.puts.at(-1).o.expirationTtl, 30 * 86400);
});

await test('keyed 401 ends access, scope errors and outages keep the sign-in', async () => {
  for (const [status, code, expect] of [[401, 'UNAUTHORIZED', 401], [401, 'API_KEY_REVOKED', 401], [401, 'API_KEY_EXPIRED', 401],
    [403, 'API_SCOPE_REQUIRED', 502], [403, 'API_KEY_INVALID', 502], [503, 'API_KEY_INVALID', 503]]) {
    fresh(); const env = mkEnv(), t = await m5In(env);
    fxState.error = { status, code };
    assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t))).status, expect);
    assert.equal(JSON.parse(env.STORE.m.get('auth:m5:7001')).s.length, expect === 401 ? 0 : 1);
  }
});

await test('API_KEY_INVALID (the authorization removed in OneAOC): 401, every MEDIUM5 sign-in of the pilot ends, the sealed key is deleted', async () => {
  fresh(); const env = mkEnv(), t1 = await m5In(env), t2 = await m5In(env);
  assert.equal(JSON.parse(env.STORE.m.get('auth:m5:7001')).s.length, 2, 'two devices');
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t1))).status, 200);
  m5Forget(); fxState.keys.clear();
  const r = await wfetch(env, '/api/efb/bookings', bearer(t1));
  assert.equal(r.status, 401); const j = await r.json(); assert.equal(j.source, 'oneaoc'); assert.equal(j.signedOut, true);
  assert.equal(JSON.parse(env.STORE.m.get('auth:m5:7001')).s.length, 0, 'both devices');
  assert.ok(!JSON.parse(env.STORE.m.get('auth:m5:7001')).ck, 'key gone');
  assert.equal((await wfetch(env, '/auth/me', bearer(t2))).status, 401, 'the other device is signed out too');
  assert.ok(env.PFD.calls.some((c) => c.url === 'https://pfd/revoke' && c.body && c.body.all === true && c.id === 'PFD:M5-7001.' + FX.me.id.toUpperCase()), 'its backup PFD sockets closed');
});

await test('503 and the last answer kept: OneAOC away within 10 minutes gives the last answer (stale: true), later 503 { source: oneaoc }', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  const first = await (await wfetch(env, '/api/efb/bookings', bearer(t))).json(); assert.equal(first.stale, undefined);
  fxState.down = true;
  later(61_000);
  const r = await wfetch(env, '/api/efb/bookings', bearer(t)); assert.equal(r.status, 200);
  const j = await r.json(); assert.equal(j.stale, true); assert.deepEqual(j.bookings.map((x) => x.id), first.bookings.map((x) => x.id), 'the same flights');
  const p = await wfetch(env, '/api/efb/pilot', bearer(t)); assert.equal(p.status, 503, 'nothing kept for it'); const pj = await p.json();
  assert.equal(pj.source, 'oneaoc'); assert.equal(pj.retry, true); assert.match(pj.error, /temporarily unavailable/); assert.equal(p.headers.get('Retry-After'), '30');
  later(10 * 60_000);
  const late = await wfetch(env, '/api/efb/bookings', bearer(t)); assert.equal(late.status, 503, 'too old to show');
  assert.equal(JSON.parse(env.STORE.m.get('auth:m5:7001')).s.length, 1, 'OneAOC away signs no one out');
  fxState.down = false;
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t))).status, 200, 'back');
});

await test('signing out: one device of two keeps the key; the last one deletes it', async () => {
  fresh(); const env = mkEnv(), t1 = await m5In(env), t2 = await m5In(env);
  assert.equal((await wfetch(env, '/auth/logout', bearer(t1, { method: 'POST' }))).status, 200);
  assert.ok(JSON.parse(env.STORE.m.get('auth:m5:7001')).ck, 'the other device still uses it');
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t2))).status, 200);
  assert.equal((await wfetch(env, '/auth/logout', bearer(t2, { method: 'POST' }))).status, 200);
  assert.ok(!JSON.parse(env.STORE.m.get('auth:m5:7001')).ck, 'gone with the last sign-in');
  assert.equal((await wfetch(env, '/api/efb/bookings', bearer(t2))).status, 401);
});

await test('Share my flight for a MEDIUM5 pilot: the page says MEDIUM5 and is never matched to a Polaris flight by its callsign', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  const r = await wfetch(env, '/api/efb/share', postJson({ cs: 'PAW77', dep: 'RCTP', arr: 'RJAA', route: [[25, 121], [35, 140]] }, t));
  assert.equal(r.status, 200); const j = await r.json();
  assert.equal(JSON.parse(env.STORE.m.get('sh:' + j.t)).va, 'm5');
  const d = await (await wfetch(env, '/s/' + j.t + '/data')).json();
  assert.equal(d.va, 'MEDIUM5'); assert.equal(d.pos, null, 'PAW77 is on the Polaris map, yet not taken for this pilot');
  assert.ok(!VAM.calls.some((c) => c.includes('flight-map')), 'the Polaris map not even asked');
  /* a Polaris pilot's share: as before */
  recPut(env, 'PAW0006', ['s1']);
  const r2 = await (await wfetch(env, '/api/efb/share', postJson({ cs: 'PAW77', dep: 'RCTP', arr: 'RJAA', route: [] }, mint('PAW0006', 's1')))).json();
  const d2 = await (await wfetch(env, '/s/' + r2.t + '/data')).json();
  assert.equal(d2.va, undefined); assert.equal(JSON.parse(env.STORE.m.get('sh:' + r2.t)).va, undefined);
});

/* ================= Polaris only ================= */
const POLARIS_ONLY = [['GET', '/api/efb/crew'], ['POST', '/api/efb/crew/checkin', { bookingId: 'm5:' + FX.flights[0].id }], ['POST', '/api/efb/crew/checkout', {}], ['POST', '/api/efb/crew/ofp', { bookingId: 'x' }],
  ['POST', '/api/efb/crew/release', { bookingId: 'x', reason: 'x' }], ['GET', '/api/efb/crew/alarms'], ['POST', '/api/efb/crew/alarms', { list: [] }],
  ['POST', '/api/efb/push/sub', { sub: {} }], ['POST', '/api/efb/push/unsub', { endpoint: 'https://fcm.googleapis.com/x' }], ['POST', '/api/efb/push/state', {}], ['POST', '/api/efb/push/test', {}], ['POST', '/api/efb/push/dnd', {}],
  ['GET', '/api/efb/mail'], ['GET', '/api/efb/mail-att?id=x&k=0&s=x'], ['GET', '/api/efb/pm'], ['POST', '/api/efb/pm', { to: { dept: 'ops' }, subject: 'x', body: 'x' }], ['POST', '/api/efb/pm/state', { ids: [] }],
  ['GET', '/api/efb/aoc'], ['POST', '/api/efb/aoc/ack', { id: 'x', cs: 'MFX101' }], ['GET', '/api/efb/docs'], ['POST', '/api/efb/docs/ack', { id: 'x', v: 1 }], ['GET', '/api/efb/doc-file?id=x'], ['GET', '/api/efb/doc-cover?id=x'],
  ['GET', '/api/efb/photos'], ['POST', '/api/efb/photos', {}], ['POST', '/api/efb/photos/del', { id: 'x' }],
  ['POST', '/api/efb/nav/pair', { name: 'PC' }], ['GET', '/api/efb/nav/pairs'], ['POST', '/api/efb/nav/unpair', { kid: 'x' }], ['POST', '/api/efb/nav/want', { icao: 'RCTP' }], ['GET', '/api/efb/nav/want?icao=RCTP'],
  ['GET', '/api/efb/navproc?icao=RCTP'], ['POST', '/api/efb/navproc', { data: { icao: 'RCTP', dep: [], arr: [], rw: [] } }]];
await test('Polaris-only routes: 403 { error: "Polaris only" } for a MEDIUM5 sign-in, before anything is read or written', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  const before = [...env.STORE.m.keys()].sort().join(), calls = () => ['CREW', 'PM', 'KB', 'PFD', 'PHOTOS', 'LEDGER', 'CAM'].map((n) => env[n].calls.length).join();
  const c0 = calls();
  for (const [m, p, b] of POLARIS_ONLY) {
    const r = await wfetch(env, p, m === 'GET' ? bearer(t) : postJson(b, t));
    assert.equal(r.status, 403, m + ' ' + p); assert.deepEqual(await r.json(), { error: 'Polaris only' }, p);
  }
  assert.equal(calls(), c0, 'no Durable Object reached'); assert.equal([...env.STORE.m.keys()].sort().join(), before, 'nothing written to KV');
  assert.equal(oaCalls('/map/live') + oaCalls('/flights'), 0);
});

await test('Polaris-only routes stay open to Polaris pilots (not 403); what MEDIUM5 keeps (SimBrief sync, Scratch Pad, PFD, share, Hoppie, ovgeo, Weather, notes, AIP) is not refused', async () => {
  fresh(); const env = mkEnv(); recPut(env, 'PAW0006', ['s1']); const pt = mint('PAW0006', 's1');
  for (const [m, p, b] of POLARIS_ONLY) { const r = await wfetch(env, p, m === 'GET' ? bearer(pt) : postJson(b, pt)); assert.notEqual(r.status, 403, 'Polaris ' + m + ' ' + p); }
  const t = await m5In(env);
  for (const [m, p, b] of [['GET', '/api/efb/crew/sync'], ['POST', '/api/efb/crew/sync', { sb: 'fxuser', sbAt: Date.now() }], ['GET', '/api/efb/kb'], ['GET', '/api/efb/wx'], ['GET', '/api/efb/apps'],
    ['GET', '/api/efb/chartnotes?k=' + encodeURIComponent('RCTP|ILS 05L|1')], ['GET', '/api/efb/mapnotes'], ['POST', '/api/efb/pfd/ticket', {}], ['GET', '/api/efb/share'],
    ['POST', '/api/efb/ovgeo', { icao: 'RCTP', name: 'ILS 05L', page: 1, geo: { lat: 25.08, lon: 121.23, h: 5000, rot: 0 } }], ['GET', '/api/efb/gsx']]) {
    const r = await wfetch(env, p, m === 'GET' ? bearer(t) : postJson(b, t));
    assert.ok(r.status !== 403 && r.status !== 401, m + ' ' + p + ' answered ' + r.status);
  }
  const ov = JSON.parse(env.STORE.m.get('ovgeo:v1:RCTP:ILS 05L:1')); assert.equal(ov.by, 'M5-7001', 'a MEDIUM5 pilot may line charts up for everyone');
});

/* ================= nothing of OneAOC's where /admin reads ================= */
await test('no leakage into /admin: after a MEDIUM5 pilot used everything, no KV key /admin reads, no check-in, no Pilots row, no ops cache', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  for (const p of ['/api/efb/pilot', '/api/efb/bookings', '/api/efb/live', '/api/efb/fleet', '/api/efb/cal']) assert.equal((await wfetch(env, p, bearer(t))).status, 200, p);
  for (const [m, p, b] of POLARIS_ONLY) await wfetch(env, p, m === 'GET' ? bearer(t) : postJson(b, t));
  await wfetch(env, '/api/efb/share', postJson({ cs: 'MFX101', dep: 'RCTP', arr: 'RJAA', route: [[25, 121], [35, 140]] }, t));
  /* KV: only the pilot's own record and sealed key, the share and the alignment-free keys; nothing under what /admin
     reads (auth:p: Pilots, np: Nav Data, mail, AOC, calendar, documents, gates, OOOI, check-ins) */
  const keys = [...env.STORE.m.keys()];
  for (const pre of ['auth:p:', 'np:', 'mail:', 'aoc:', 'cal:', 'docs:', 'doc:', 'stands:', 'ooo:', 'ci:', 'pm:', 'photos:', 'admin:', 'trk:'])
    assert.ok(!keys.some((k) => k.startsWith(pre)), 'no ' + pre + ' key: ' + keys.join(' '));
  assert.ok(keys.every((k) => /^(auth:m5:7001|sh:[\w-]+|shu:M5-7001\.[A-Z0-9-]+)$/.test(k)), 'only these: ' + keys.join(' '));
  /* the Pilots tab's list (signedInPilots reads auth:p:) */
  assert.deepEqual(await signedInPilots(env), []);
  /* the crew object (check-ins ci, pushes, alarms, dispatch) never asked about this pilot; nor the mailbox, photos, ledger, cam */
  const crewOps = env.CREW.calls.map((c) => c.body && c.body.op);
  for (const op of ['checkin', 'checkout', 'ciOfp', 'dispCapt', 'sub', 'dnd', 'alarmSync', 'aocAck', 'aocSeen', 'docAck', 'notify', 'navWant', 'schedule']) assert.ok(!crewOps.includes(op), 'crew ' + op);
  for (const n of ['PM', 'PHOTOS', 'LEDGER', 'CAM', 'TASKS']) assert.equal(env[n].calls.length, 0, n);
  assert.ok(!JSON.stringify(env.CREW.calls).includes('oaoc_'), 'no key passed on');
});

await test('no leakage into /admin (the code): the crons and /admin\'s sources never call OneAOC; oneaoc.js reaches none of their stores', () => {
  const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');
  const idx = src('index.js');
  const body = (name) => { const i = idx.indexOf('function ' + name + '('); assert.ok(i >= 0, name); const j = idx.indexOf('\nfunction ', i + 10), k = idx.indexOf('\nasync function ', i + 10); return idx.slice(i, Math.min(...[j, k].filter((x) => x > 0))); };
  for (const f of ['liveTick', 'opsTick', 'wxWatch', 'withTracks']) { if (idx.indexOf('function ' + f + '(') < 0) continue; assert.ok(!/m5[A-Z]|oneaoc/i.test(body(f)), f + ' touches OneAOC'); }
  const sched = idx.slice(idx.indexOf('async scheduled('), idx.indexOf('async queue('));
  assert.ok(sched.length > 100 && !/m5|oneaoc/i.test(sched), 'scheduled() has no OneAOC');
  const adminPart = idx.slice(idx.indexOf("pth === '/admin'"), idx.indexOf("if (req.method !== 'GET') return json({ error: 'Method not allowed' }"));
  assert.ok(adminPart.length > 500 && !/m5[A-Z]|oneaoc/i.test(adminPart), '/admin\'s sources have no OneAOC');
  for (const f of ['admin.js', 'mail.js', 'crew.js', 'ooo.js', 'stands.js', 'watch.js', 'live.js', 'aoc.js', 'pm.js', 'cal.js', 'docs.js', 'photos.js', 'navdata.js', 'ledger.js', 'desk.js', 'cam.js', 'reel.js', 'jobs.js', 'site.js'])
    assert.ok(!/oneaoc|m5Pilot|m5Live|m5Cal/.test(src(f)), f + ' mentions OneAOC');
  const oa = src('oneaoc.js'); const imports = [...oa.matchAll(/from '\.\/([\w-]+)\.js'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['auth'], 'oneaoc.js imports auth.js only');
  assert.ok(!/STORE\.put/.test(oa), 'oneaoc.js writes no KV itself');
  assert.ok(!/admin|OPS_PG/.test(src('auth.js').match(/export async function m5SignIn[\s\S]*?\n}/)[0]), 'm5SignIn writes only the pilot record');
});

await test('KV failing while a MEDIUM5 sign-in is checked is 503 (never 401), as for Polaris pilots', async () => {
  fresh(); const env = mkEnv(), t = await m5In(env);
  m5Forget(); env.STORE.fail = true; later(31_000);
  const r = await wfetch(env, '/api/efb/bookings', bearer(t));
  assert.equal(r.status, 503); assert.equal((await r.json()).retry, true);
  env.STORE.fail = false;
});

/* ================= the EFB (efb/app-*.js, the build efb/index.html names) ================= */
/* one top-level statement of the app script, as the other EFB tests read them (gsx-client.test.mjs) */
const EFB = new URL('../../../efb/', import.meta.url);
const APP = readFileSync(new URL('index.html', EFB), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1], ASRC = readFileSync(new URL(APP, EFB), 'utf8');
function grab(start) {
  const i = ASRC.indexOf('\n' + start) + 1; assert.ok(i > 0, 'not in ' + APP + ': ' + start);
  let k = ASRC.indexOf('\n', i);
  while (k >= 0 && k + 1 < ASRC.length && /[ \t}\])]/.test(ASRC[k + 1])) k = ASRC.indexOf('\n', k + 1);
  return ASRC.slice(i, k < 0 ? ASRC.length : k) + ';';
}
const { default: vm } = await import('node:vm');
function efbPage() {
  const sb = { AUTH: { tok: null }, ofp: { _sample: false, params: {} }, APPS: { mail: {}, photos: {}, admin: {}, calendar: {}, flight: {}, logbook: {}, gsx: {}, wx: {} }, AS_CORE: ['prefs', 'store', 'flight'],
    asState: () => ({ list: ['mail', 'photos', 'admin', 'calendar', 'logbook', 'gsx'] }), atob: (x) => Buffer.from(x, 'base64').toString('binary'), escape, decodeURIComponent };
  vm.createContext(sb);
  const code = ['function m5(', 'const M5_OFF=', 'const m5Off=', 'const vaName=', 'const authB64=', 'function authParse(', 'const lockDefault=', 'const AUTH_PATHS=', 'const AUTH_M5_PATHS=', 'const authPathOk=', 'const asHas=', 'function m5OfpIs('].map(grab).join('\n');
  return { sb, f: vm.runInContext(code + '\n({ m5, m5Off, vaName, coName, authParse, lockDefault, authPathOk, asHas, m5OfpIs })', sb) };
}
await test('the EFB: sign-out clears roster and check-in, even when the previous load finishes later', async () => {
  const { sb } = efbPage(), saved = {}, old = { id: 'previous' };
  let finish;
  const reply = new Promise((resolve) => { finish = resolve; });
  Object.assign(sb, { vam: { url: 'https://fixture.test' }, vamData: {}, MAIL: {}, authOn: () => true,
    RS: { list: [old], ci: old, roster: old, at: 100 }, store: { set: (k, v) => { saved[k] = v; }, get: () => ({}) },
    mapPlanReset() {}, authEnd() {}, vamGet: () => reply });
  vm.runInContext(grab('function rsLoad(') + grab('function authForget(') + 'rsLoad(true);authForget()', sb);
  finish({ bookings: [old], roster: old, checkin: old });
  await new Promise((resolve) => setImmediate(resolve));
  for (const k of ['ci', 'list', 'roster']) assert.equal(sb.RS[k], null);
  assert.equal(saved.checkin, null); assert.equal(sb.RS.at, 0); assert.equal(sb.RS.loading, false);
});

await test('the EFB: the token says MEDIUM5 (src m5) or not; the passcode is the digits after M5-; the words follow the sign-in', () => {
  const { sb, f } = efbPage();
  const p5 = f.authParse(mint('M5-7001', 's1', { src: 'm5' })), pp = f.authParse(mint('PAW0006', 's1')), forged = f.authParse(mint('PAW0006', 's1', { src: 'x' }));
  assert.equal(p5.src, 'm5'); assert.equal(p5.u, 'M5-7001'); assert.equal(pp.src, undefined, 'a Polaris token as before'); assert.equal(forged.src, undefined);
  sb.AUTH.tok = p5; assert.ok(f.m5()); assert.equal(f.lockDefault(), '7001', 'not 57001'); assert.equal(f.vaName(), 'OneAOC'); assert.equal(f.coName(), 'MEDIUM5');
  sb.AUTH.tok = pp; assert.ok(!f.m5()); assert.equal(f.lockDefault(), '0006'); assert.equal(f.vaName(), 'vAMSYS'); assert.equal(f.coName(), 'Polaris');
  sb.AUTH.tok = null; assert.ok(!f.m5());
});
await test('the EFB: a MEDIUM5 sign-in rides on the live map and the fleet too; a Polaris one as before (not on them)', () => {
  const { sb, f } = efbPage();
  for (const [tok, want] of [[{ u: 'M5-7001', src: 'm5' }, true], [{ u: 'PAW0006' }, false]]) {
    sb.AUTH.tok = tok;
    assert.equal(f.authPathOk('/api/efb/live'), want); assert.equal(f.authPathOk('/api/efb/fleet'), want); assert.equal(f.authPathOk('/api/efb/live?x=1'), want);
    for (const pth of ['/api/efb/pilot?username=x', '/api/efb/bookings', '/api/efb/pirep?id=m5:abc', '/api/efb/cal', '/auth/me']) assert.ok(f.authPathOk(pth), pth);
    assert.ok(!f.authPathOk('/api/efb/livex') && !f.authPathOk('/api/efb/airport?icao=RCTP'));
  }
});
await test('the EFB: Mail, Photos and Operations are not there for a MEDIUM5 pilot, whatever the installed list says; a Polaris pilot\'s apps as before', () => {
  const { sb, f } = efbPage();
  sb.AUTH.tok = { u: 'M5-7001', src: 'm5' };
  assert.deepEqual(['mail', 'photos', 'admin', 'calendar', 'logbook', 'gsx', 'flight', 'wx'].map(f.asHas), [false, false, false, true, true, true, true, false]);
  sb.AUTH.tok = { u: 'PAW0006' };
  assert.deepEqual(['mail', 'photos', 'admin', 'calendar', 'logbook', 'gsx', 'flight', 'wx'].map(f.asHas), [true, true, true, true, true, true, true, false]);
});
await test('the EFB: the plan on the device against the OFP OneAOC has for the flight (yes, no, or cannot tell)', () => {
  const { sb, f } = efbPage();
  const id = FX.flights[0].simbrief_ofp_id, booking = { simbriefOfpId: id };
  sb.ofp.params = { static_id: id }; assert.equal(f.m5OfpIs(booking), true);
  for (const simbriefOfpId of [id.slice(0, 6), id.slice(0, -1), id.toLowerCase()])
    assert.equal(f.m5OfpIs({ simbriefOfpId }), null);
  for (const static_id of [id.replace('a', 'A'), id.slice(0, -1) + '1', id.slice(0, 6), id + '1']) {
    sb.ofp.params = { static_id, request_id: id, xml_file: id }; assert.equal(f.m5OfpIs(booking), false);
  }
  sb.ofp.params = { request_id: id }; assert.equal(f.m5OfpIs(booking), null);
  const b = { simbriefOfpId: '1700000001_FXOFP' };
  sb.ofp.params = { request_id: '123456', time_generated: '1700000001' }; assert.equal(f.m5OfpIs(b), true);
  sb.ofp.params = { request_id: '1700000001_FXOFP' }; assert.equal(f.m5OfpIs(b), true);
  sb.ofp.params = { request_id: '999', time_generated: '1699990000' }; assert.equal(f.m5OfpIs(b), false);
  for (const simbriefOfpId of ['fb0f21a5-1144-4abc-8def-000000000000', '123', 'unknown', '1700000001_?']) {
    assert.equal(f.m5OfpIs({ simbriefOfpId }), null);
  }
  sb.ofp.params = {}; assert.equal(f.m5OfpIs(b), null, 'a plan with no ids');
  assert.equal(f.m5OfpIs({ simbriefOfpId: null }), null, 'no OFP in OneAOC');
  sb.ofp = { _sample: true, params: {} }; assert.equal(f.m5OfpIs(b), null, 'no plan loaded');
});
await test('the EFB: Polaris-only calls are not made for a MEDIUM5 sign-in (the server would refuse them: 403)', () => {
  const body = (start) => grab(start);
  const safe = '(typeof m5==="function"&&m5())';
  for (const [start, what] of [['function msAocLoad(', 'AOC messages'], ['function docsLoad(', 'Polaris documents'], ['function ciOfpSync(', 'the final loadsheet and dispatch check'],
    ['const alOn=', 'Clock alarms on the server'], ['function npUpload(', 'Navdata procedures up'], ['function nvPairsLoad(', 'Navdata pairing'], ['async function phoLoad(', 'Photos'],
    ['function pushSync(', 'push'], ['async function rsCheckin(', 'check-in'], ['function nvCloudHtml(', 'Navdata sending by itself'], ['function nvPairsHtml(', 'paired PCs']])
    assert.ok(body(start).includes(safe), what + ' (' + start + ') not held back');
  assert.ok(/mailLoad=function\(\)\{if\(!authOn\(\)\|\|\(typeof m5==="function"&&m5\(\)\)\)return;/.test(ASRC), 'Mail');
  assert.ok(/w5\?Promise\.resolve\(\{checkin:null\}\):vamGet\("\/api\/efb\/crew",15000\)/.test(ASRC), 'bookings without /api/efb/crew');
});
await test('the EFB: what a MEDIUM5 pilot reads leaves out Polaris-only things (App Store Today, Do Not Disturb, the OFP cover)', () => {
  const safe = '(typeof m5==="function"&&m5())';
  assert.ok(ASRC.includes('if(!APPS.photos||typeof asIcon!=="function"||' + safe + ')return h;'), 'Today: no Photos card');
  assert.ok(ASRC.includes('"Plan your first flight",' + safe + '?"Open Flight, see your OneAOC flights'), 'Today: Get started without check-in');
  assert.ok(ASRC.includes('"Calendar",' + safe + '?"Your OneAOC flights and MEDIUM5 events'), 'Today: the Calendar card');
  assert.ok(ASRC.includes('r("Do Not Disturb",' + safe + '?"Holds message and update alerts until you turn it off"'), 'Do Not Disturb: no mail or push');
  assert.ok(ASRC.includes('r("During flight",' + safe + '?"Holds them while your flight is airborne, then tells'), 'During flight: no push');
  assert.equal(ASRC.split('<b>${' + safe + '?"MEDIUM5":"POLARIS AIRWAYS"}</b>').length - 1, 2, 'a booking\'s and the OFP\'s cover say MEDIUM5');
});

console.log(`\n${passed} passed, ${failed} failed`);

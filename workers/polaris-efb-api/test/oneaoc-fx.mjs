/* A stand-in for OneAOC's integration API (MEDIUM5), for the tests and for running the EFB locally.
   Every value here is made up: the shapes follow what OneAOC's GET answers look like (field names and types, probed
   2027-01-01), the names, ids and numbers do not come from OneAOC. POST auth/exchange has never been seen: its answer
   here ({ api_key, key_id, expires_at }) is a guess, which is why oneaoc.js looks for the key under several names.

   As a module:  fxFetch(request) -> Response (what the tests put in place of fetch), FX (the data), fxCode()
   As a server:  node workers/polaris-efb-api/test/oneaoc-fx.mjs [--port 8799]   (127.0.0.1 only)
     GET  /__fx/code                 -> { code } a new EFB one-time code (the owner's real code is pasted instead when
                                        the Worker points at the real OneAOC)
     POST /__fx/revoke | /__fx/down | /__fx/up -> every key issued is no longer good (API_KEY_INVALID) / OneAOC is
                                        away (503) / back */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const ME_ID = '7c1e0b5a-2f4d-4e8a-9b36-1a2b3c4d5e6f';
const OTHER = 'e2d3c4b5-a697-4880-b9ca-dbecfd0e1f20';
const iso = (ms) => new Date(ms).toISOString();
const H = 3600_000, now = Date.now(), day0 = Math.floor(now / 86400_000) * 86400_000;
const rank = { code: 'FO', name: 'First Officer', stripes: 3, stars: 0, min_rating: 400 };
export const FX = {
  me: { id: ME_ID, dimensionet_number: '7001', display_name: 'Avery Test', rank, base_icao: 'RCTP', status: 'active', vatsim_cid: '1900001' },
  vatsim: { linked: true, provider: 'vatsim', cid: '1900001', display_label: null, verified: true, created_at: iso(day0 - 90 * 86400_000) },
  flights: [
    { id: 'f0000001-aaaa-4bbb-8ccc-000000000001', callsign: 'MFX101', flight_number: 'MF101', pilot_id: ME_ID, schedule_id: null, roster_id: 'r0000001-aaaa-4bbb-8ccc-000000000001', dep_icao: 'RCTP', arr_icao: 'RJAA', actual_arr_icao: null,
      aircraft_id: 'a0000001-aaaa-4bbb-8ccc-000000000001', registration: 'B-FX01', aircraft_type_icao: 'A21N', dispatch_mode: 'roster', status: 'DISPATCHED', scheduled_dep_utc: iso(now + 2 * H), scheduled_arr_utc: iso(now + 5.5 * H),
      actual_dep_utc: null, actual_arr_utc: null, simbrief_ofp_id: 'QWERTY_' + 'aB09'.repeat(8), route_string: 'PIMOL2A PIMOL A1 MOLKA' },
    { id: 'f0000002-aaaa-4bbb-8ccc-000000000002', callsign: 'MFX102', flight_number: 'MF102', pilot_id: ME_ID, schedule_id: null, roster_id: 'r0000001-aaaa-4bbb-8ccc-000000000001', dep_icao: 'RJAA', arr_icao: 'RCTP', actual_arr_icao: null,
      aircraft_id: 'a0000001-aaaa-4bbb-8ccc-000000000001', registration: 'B-FX01', aircraft_type_icao: 'A21N', dispatch_mode: 'roster', status: 'SCHEDULED', scheduled_dep_utc: iso(now + 8 * H), scheduled_arr_utc: iso(now + 12 * H),
      actual_dep_utc: null, actual_arr_utc: null, simbrief_ofp_id: '', route_string: '' },
    { id: 'f0000003-aaaa-4bbb-8ccc-000000000003', callsign: 'MFX099', flight_number: 'MF099', pilot_id: ME_ID, schedule_id: null, roster_id: 'r0000000-aaaa-4bbb-8ccc-000000000000', dep_icao: 'VHHH', arr_icao: 'RCTP', actual_arr_icao: 'RCTP',
      aircraft_id: 'a0000002-aaaa-4bbb-8ccc-000000000002', registration: 'B-FX02', aircraft_type_icao: 'A359', dispatch_mode: 'free', status: 'COMPLETED', scheduled_dep_utc: iso(now - 30 * H), scheduled_arr_utc: iso(now - 28 * H),
      actual_dep_utc: iso(now - 30 * H), actual_arr_utc: iso(now - 28.2 * H), simbrief_ofp_id: '1699990000_FXOLD', route_string: 'OCEAN1 ELATO' },
  ],
  roster: { roster: { id: 'r0000001-aaaa-4bbb-8ccc-000000000001', mode: 'line', status: 'ACTIVE', expires_at: iso(now + 6 * 86400_000), legs: [
    { id: 'l0000002-aaaa-4bbb-8ccc-000000000002', sequence: 2, flight_number: 'MF102', dep_icao: 'RJAA', arr_icao: 'RCTP', scheduled_dep_utc: iso(now + 8 * H), scheduled_arr_utc: iso(now + 12 * H), leg_status: 'PENDING', completed: false },
    { id: 'l0000001-aaaa-4bbb-8ccc-000000000001', sequence: 1, flight_number: 'MF101', dep_icao: 'RCTP', arr_icao: 'RJAA', scheduled_dep_utc: iso(now + 2 * H), scheduled_arr_utc: iso(now + 5.5 * H), leg_status: 'DISPATCHED', completed: false },
    { id: 'l0000000-aaaa-4bbb-8ccc-000000000000', sequence: 0, flight_number: 'MF099', dep_icao: 'VHHH', arr_icao: 'RCTP', scheduled_dep_utc: iso(now - 30 * H), scheduled_arr_utc: iso(now - 28 * H), leg_status: 'DONE', completed: true },
  ] } },
  reports: [
    { id: 'p0000001-aaaa-4bbb-8ccc-000000000001', record_id: 'x0000001', flight_id: 'f0000003-aaaa-4bbb-8ccc-000000000003', pilot_id: ME_ID, review_status: 'APPROVED', created_at: iso(now - 28 * H),
      out_utc: iso(now - 30.2 * H), off_utc: iso(now - 30 * H), on_utc: iso(now - 28.3 * H), in_utc: iso(now - 28.2 * H), block_minutes: 120, airborne_seconds: 6120, effective_seconds: null, fuel_used_kg: 8400, fuel_used_source: 'sim', landing_rate_fpm: -182, score: null, anomalies: [] },
    { id: 'p0000002-aaaa-4bbb-8ccc-000000000002', record_id: 'x0000002', flight_id: 'f0000009-aaaa-4bbb-8ccc-000000000009', pilot_id: ME_ID, review_status: 'PENDING_EVIDENCE', created_at: iso(now - 80 * H),
      out_utc: iso(now - 83 * H), off_utc: iso(now - 82.8 * H), on_utc: iso(now - 80.3 * H), in_utc: iso(now - 80.2 * H), block_minutes: 168, airborne_seconds: 9000, effective_seconds: null, fuel_used_kg: 11200, fuel_used_source: 'sim', landing_rate_fpm: -316, score: null, anomalies: [] },
  ],
  track: { flight_id: 'f0000003-aaaa-4bbb-8ccc-000000000003', chunks: 1, points: 4, airport_elevation_ft: 106,
    dep_airport: { icao: 'VHHH', name: 'Test Departure', lat: 22.31, lon: 113.92, elevation_ft: 28 }, arr_airport: { icao: 'RCTP', name: 'Test Arrival', lat: 25.08, lon: 121.23, elevation_ft: 106 },
    sampled: [
      { t: 0, utc: iso(now - 30 * H), lat: 22.31, lon: 113.92, alt_ft: 30, gs_kt: 150, hdg: 70, phase: 3 },
      { t: 900, utc: iso(now - 29.75 * H), lat: 23.1, lon: 116.5, alt_ft: 36000, gs_kt: 470, hdg: 72, phase: 5 },
      { t: 4200, utc: iso(now - 28.8 * H), lat: 24.6, lon: 120.1, alt_ft: 12000, gs_kt: 320, hdg: 60, phase: 7 },
      { t: 6100, utc: iso(now - 28.3 * H), lat: 25.08, lon: 121.23, alt_ft: 110, gs_kt: 140, hdg: 50, phase: 9 },
    ],
    approach_segment: [{ nm_to_threshold: 5, alt_ft: 1700, msl_ft: 1800, gs_kt: 150, ias_kt: null, t: 5900 }, { nm_to_threshold: 0, alt_ft: 50, msl_ft: 156, gs_kt: 140, ias_kt: null, t: 6090 }] },
  live: { flights: [
    { flight_id: 'f0000001-aaaa-4bbb-8ccc-000000000001', flight_number: 'MF101', status: 'IN_FLIGHT', lat: 25.2, lon: 121.9, alt_ft: 24000, gs_kt: 440, hdg_true: 45, phase: 'CLIMB', position_source: 'acars', callsign: 'MFX101', pilot_id: ME_ID, vatsim_cid: '1900001', updated_at: iso(now) },
    { flight_id: 'f0000077-aaaa-4bbb-8ccc-000000000077', flight_number: 'MF377', status: 'IN_FLIGHT', lat: 31.1, lon: 130.2, alt_ft: 37000, gs_kt: 480, hdg_true: 80, phase: 'CRUISE', position_source: 'vatsim', callsign: 'MFX377', pilot_id: OTHER, vatsim_cid: '1900077', updated_at: iso(now) },
    { flight_id: 'f0000078-aaaa-4bbb-8ccc-000000000078', flight_number: 'MF378', status: 'IN_FLIGHT', lat: null, lon: null, alt_ft: 0, gs_kt: 0, hdg_true: 0, phase: 'PREFLIGHT', position_source: 'none', callsign: 'MFX378', pilot_id: OTHER, vatsim_cid: '', updated_at: iso(now) },
  ], counts: { in_flight: 3, held: 0, live_telemetry: 1, vatsim_online: 2 }, server_time: iso(now), min_poll_seconds: 30 },
  aircraft: { items: [
    { id: 'a0000001-aaaa-4bbb-8ccc-000000000001', registration: 'B-FX01', aircraft_type_icao: 'A21N', brand_code: 'FXA', current_icao: 'RCTP', base_icao: 'RCTP', status: 'ACTIVE', image_url: null },
    { id: 'a0000002-aaaa-4bbb-8ccc-000000000002', registration: 'B-FX02', aircraft_type_icao: 'A359', brand_code: 'FXA', current_icao: 'RCTP', base_icao: 'RCTP', status: 'ACTIVE', image_url: null },
    { id: 'a0000003-aaaa-4bbb-8ccc-000000000003', registration: 'B-FX03', aircraft_type_icao: 'A21N', brand_code: 'FXB', current_icao: 'VHHH', base_icao: 'VHHH', status: 'MAINT', image_url: null },
  ], limit: 200, offset: 0, next_offset: null },
  brands: [
    { id: 'b1', code: 'FXA', name: 'Fixture Air', name_zh: '測試航空', name_en: 'Fixture Air', radio_callsign: null, group_name: 'Fixture', callsign_prefix: 'MFX', opr_tag: 'FX', sidestory_tag: '', active: true, theme: { brand: '#123456', accent: '#654321', dark: '#000000', rgb: '18,52,86', skyTop: '#000', skyMid: '#111' }, theme_custom: false, logo_url: null, logo_version: 1, bg_image_url: null },
    { id: 'b2', code: 'FXB', name: 'Fixture Regional', name_zh: '測試區域', name_en: 'Fixture Regional', radio_callsign: null, group_name: 'Fixture', callsign_prefix: 'MFR', opr_tag: 'FR', sidestory_tag: '', active: true, theme: { brand: '#222222', accent: '#333333', dark: '#000000', rgb: '34,34,34', skyTop: '#000', skyMid: '#111' }, theme_custom: false, logo_url: null, logo_version: 1, bg_image_url: null },
  ],
  airports: [{ ident: 'RCTP', name: 'Test Airport One', lat: 25.08, lon: 121.23, elevation_ft: 106, country: 'TW', size_class: 'large', demand: 3, tier: 1 }],
  wallet: { user_id: ME_ID, lifetime_points: '1234.0', balance_points: '834.0', lifetime_points_num: 1234, balance_points_num: 834, rating_points: '512.0', rating_points_num: 512, points: '834.0', points_num: 834, ferry_points: 0, updated_at: iso(now), pilot_rank: rank },
  /* OneAOC's events list has been empty so far: these two use guessed field names */
  events: { items: [
    { id: 'ev-fx-1', title: 'Fixture group flight', start_utc: iso(day0 + 3 * 86400_000 + 12 * H), end_utc: iso(day0 + 3 * 86400_000 + 15 * H), description: '<p>RCTP to RJAA together.</p>', dep_icao: 'RCTP', arr_icao: 'RJAA' },
    { id: 'ev-fx-2', name: 'Fixture training night', starts_at: iso(day0 + 5 * 86400_000 + 11 * H) },
  ], total: 2 },
  branding: { logo_url: null },
};

/* ---- the server's state ---- */
const S = { keys: new Set(), used: new Set(), down: false, calls: [] };
/** a new code in OneAOC's format (43 characters after oaoc_e_) */
export const fxCode = () => 'oaoc_e_' + randomBytes(32).toString('base64url').slice(0, 43);
export const fxState = S;
export function fxReset() { S.keys.clear(); S.used.clear(); S.down = false; S.error = null; S.noPast = false; S.calls.length = 0; }
/** a key as the fixture's exchange would issue it (for tests that skip the exchange) */
export function fxKey() { const k = 'oaoc_p_fx_' + randomBytes(18).toString('base64url'); S.keys.add(k); return k; }

const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const page = (o) => ({ ...o, limit: 200, offset: 0, next_offset: null });
/** OneAOC's answer to one request (a WHATWG Request) */
export async function fxFetch(input, init) {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const u = new URL(req.url), p = u.pathname.replace(/^\/api\/v1\/integrations/, ''), m = req.method;
  S.calls.push({ m, p, q: u.search, key: req.headers.get('X-API-Key') ? 'yes' : '' });
  if (p === '/__fx/code') return J({ code: fxCode() });
  if (p === '/__fx/revoke' && m === 'POST') { S.keys.clear(); return J({ ok: true }); }
  if (p === '/__fx/down' && m === 'POST') { S.down = true; return J({ ok: true }); }
  if (p === '/__fx/up' && m === 'POST') { S.down = false; return J({ ok: true }); }
  if (S.down) return J({ detail: 'Service Unavailable' }, 503);
  if (p === '/auth/exchange' && m === 'POST') {
    let b = {}; try { b = await req.json(); } catch (e) { b = {}; }
    if (!/^oaoc_e_[A-Za-z0-9_-]{43}$/.test(String(b.code || ''))) return J({ detail: [{ loc: ['body', 'code'], msg: 'string does not match regex', type: 'value_error' }] }, 422);
    if (S.used.has(b.code)) return J({ error: { code: 'GRANT_USED', message: 'This code has been used' } }, 400);
    S.used.add(b.code);
    const k = fxKey();
    return J({ api_key: k, key_id: 'k-' + randomBytes(4).toString('hex'), expires_at: iso(Date.now() + 365 * 86400_000), scopes: ['read'] });
  }
  if (m !== 'GET') return J({ detail: 'Method Not Allowed' }, 405);
  const key = req.headers.get('X-API-Key');
  if (!key) return J({ error: { code: 'UNAUTHORIZED', message: 'Missing API key' } }, 401);
  if (!S.keys.has(key)) return J({ error: { code: 'API_KEY_INVALID', message: 'API 密钥无效、已过期或已撤销' } }, 401);
  if (S.error) return J({ error: { code: S.error.code, message: 'Fixture error' } }, S.error.status);
  const st = u.searchParams.getAll('status');
  switch (p) {
    case '/auth/me': case '/me/profile': return J(FX.me);
    case '/me/vatsim': return J(FX.vatsim);
    case '/flights': return J(page({ items: FX.flights.filter((f) => !st.length || st.includes(f.status)) }));
    case '/roster/current': return J(FX.roster);
    case '/map/live': return J(FX.live);
    case '/reports': return J(page({ items: FX.reports }));
    case '/aircraft': return J(FX.aircraft);
    case '/airports': return J(FX.airports);
    case '/brands': return J(FX.brands);
    case '/me/wallet': case '/points/me': return J(FX.wallet);
    case '/events':
      if (u.searchParams.get('scope') !== 'past') return J(FX.events);
      if (S.noPast) return J({ error: { code: 'INVALID_SCOPE', message: 'Unknown scope' } }, 400);
      return J({ items: [{ id: 'past', title: 'Previous flight', start_utc: iso(day0 - 86400_000) }, FX.events.items[0]] });
    case '/company/branding': return J(FX.branding);
    case '/schedules': return J([]);
  }
  let x;
  if ((x = p.match(/^\/flights\/([\w-]+)$/))) { const f = FX.flights.find((y) => y.id === x[1]); return f ? J(f) : J({ detail: 'Not Found' }, 404); }
  if ((x = p.match(/^\/reports\/([\w-]+)$/))) { const r = FX.reports.find((y) => y.id === x[1]); return r ? J(r) : J({ detail: 'Not Found' }, 404); }
  if ((x = p.match(/^\/reports\/([\w-]+)\/track$/))) return FX.reports.some((y) => y.id === x[1]) ? J({ ...FX.track, flight_id: FX.reports.find((y) => y.id === x[1]).flight_id }) : J({ detail: 'Not Found' }, 404);
  return J({ detail: 'Not Found' }, 404);
}

/* ---- as a server on this PC (never on 8793: that port is the owner's own site) ---- */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const i = process.argv.indexOf('--port'), port = i > 0 ? +process.argv[i + 1] : 8799;
  if (port === 8793) { console.error('Port 8793 is not for this'); process.exit(1); }
  createServer(async (rq, rs) => {
    const chunks = []; for await (const c of rq) chunks.push(c);
    const r = await fxFetch(new Request('http://127.0.0.1:' + port + rq.url, { method: rq.method, headers: rq.headers, body: rq.method === 'GET' || rq.method === 'HEAD' ? undefined : Buffer.concat(chunks) }));
    rs.writeHead(r.status, Object.fromEntries(r.headers)); rs.end(Buffer.from(await r.arrayBuffer()));
    console.log(rq.method, rq.url.split('?')[0], r.status);
  }).listen(port, '127.0.0.1', () => console.log('OneAOC fixture on http://127.0.0.1:' + port));
}

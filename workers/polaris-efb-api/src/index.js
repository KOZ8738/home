/**
 * Polaris EFB — vAMSYS bridge (Cloudflare Worker)
 *
 * Keeps the vAMSYS Operations API client secret on the server and gives the EFB a few small,
 * read-only endpoints. Field names follow the official spec at https://vamsys.io/docs/operations.
 *
 *   GET /api/efb/health                 -> { ok, configured }
 *   GET /api/health/navdata[?since=seq] -> Nav Data's incidents and events, for an ops puller (Authorization: Bearer
 *                                          HEALTH_TOKEN, a secret; 503 while it is not set; see navhealth.js)
 *   GET /api/efb/pilot?username=XXX     -> pilot, rank, statistics, recent PIREPs
 *   GET /api/efb/bookings?username=XXX  -> the pilot's current bookings
 *   GET /api/efb/fleet                  -> fleets with their aircraft registrations
 *   GET /api/efb/live                   -> Polaris flights in the air now (vAMSYS flight map)
 *   GET /api/efb/airport?icao=KSFO      -> airport info, METAR and TAF (aviationweather.gov)
 *   GET /api/efb/sigmets                -> international SIGMETs and US SIGMET/AIRMETs (aviationweather.gov)
 *   GET /api/efb/charts?icao=KSFO       -> FAA d-TPP chart list for the current AIRAC cycle
 *   GET /api/efb/chart-pdf?cycle=&file= -> one FAA chart PDF (passed through, cached)
 *                                          (airports RCxx: AIP ROC from the CAA eAIP, same shape, cycle "TW…")
 *   GET /api/efb/airport-layout?icao=   -> runways, taxiways, stands and holds from OpenStreetMap (&warm=1: build it ahead, small answer);
 *                                          any ICAO code, new maps limited per client (429), Polaris's airports kept ready hourly;
 *                                          warm=1 answers { ok, ready: true } 200 when kept, { ok, ready: false } 202 when just started
 *   GET /api/efb/fir                    -> FIR / ARTCC boundaries (VATSpy Data Project, CC BY-SA 4.0), simplified
 *   GET /api/efb/aero?set=nav|cell=     -> the Map's Aeronautical layer: navaids of the world, runway ends of an 8-degree cell
 *                                          (OurAirports, public domain; see aero.js)
 *   GET /api/efb/radar                  -> RainViewer radar frame list (tiles are loaded straight from RainViewer)
 *   GET /api/efb/vatsim                 -> every VATSIM pilot, slimmed (about a tenth of the network feed); ?cs= one pilot's route
 *   GET /api/efb/vatsim-atc             -> VATSIM controllers online and the areas they cover: centres, approaches, the airports'
 *                                          D/G/T/A (VATSpy Data Project and SimAware TRACON Project, CC BY-SA 4.0; see vatspy.js)
 *   GET/POST /api/efb/ovgeo             -> shared chart alignment (POST: a pilot's alignment, or {revert:true})
 *   GET /api/efb/mail, /api/efb/mail-att -> Polaris Mail for the EFB; staff write it on /admin (Cloudflare Access, see mail.js)
 *   GET /api/efb/docs, /api/efb/doc-file, /api/efb/doc-cover -> Polaris documents (manuals, SOPs) for the EFB's Documents;
 *                                          staff put them on /admin, Documents (see docs.js)
 *   POST /api/efb/docs/ack {id, v}      -> the signed-in pilot has read a document that asks for a confirmation (see docs.js)
 *   GET /api/efb/cal?cs=                -> the signed-in pilot's company calendar: Polaris entries for them and the vAMSYS events (see cal.js)
 *   GET /api/efb/aoc                    -> AOC messages from Polaris operations for the EFB's Messages (read only; staff send them
 *                                          on /admin, Messages or Flight Watch, see aoc.js)
 *   POST /api/efb/aoc/ack {id, cs}      -> the signed-in pilot accepted an AOC message (delivered/accepted show on /admin)
 *   POST /api/efb/hoppie {logon, cs}    -> the messages waiting for a callsign on Hoppie's ACARS, read with type=peek (never sends)
 *   GET/POST /api/efb/pm, /api/efb/pm/state -> pilots' messages to a department (see pm.js)
 *   /api/efb/push/(key|sub|unsub|state|test), /api/efb/crew, /api/efb/crew/(checkin|checkout|alarms) -> Web Push, check-in, Clock alarms (see crew.js)
 *   /api/efb/crew/sync, /api/efb/crew/sync/ofp -> the pilot's SimBrief ID and plan for their other devices (see crew.js)
 *   POST /api/efb/crew/ofp {bookingId, w, p, recheck} -> the plan's weights (final loadsheet) and its dispatch check (see dispatch.js)
 *   POST /api/efb/crew/release {bookingId, reason} -> the captain accepts what is below the dispatch policy (see dispatch.js)
 *   GET/POST /admin/api/dispatch        -> Automatic messages: the dispatch policy and the last checks (see dispatch.js)
 *   GET /api/efb/pirep?id=              -> one of the signed-in pilot's PIREPs with its flown track
 *   GET /api/efb/datalink               -> VATSIM stations whose info mentions DCL/PDC or CPDLC (Hoppie), with the logon code
 *   /admin (Nov 2026): Home, Flight Watch, Gates, Reports, Pilots, Calendar, Messages, Documents, Settings in a sidebar
 *   /admin/api/stands(/try|/change|/assign) -> Gates and Settings: the gate plan and the automatic AOC switches (see stands.js)
 *   /admin/api/ooo, /admin/api/ooo/reason -> Reports and Flight Watch: OOOI times, delay reasons, on-time performance (see ooo.js)
 *   GET /admin/api/watch                -> Flight Watch: alerts for the Polaris flights in the air (see watch.js)
 *   GET /admin/api/live, /admin/live.js -> Flight Watch: Polaris (PAW) flights on VATSIM and the globe (see live.js)
 *   GET /admin/api/navdata, POST /admin/api/navdata/check {id}|{ids} -> Nav Data: each region's navigation data and whether it is current (see navdata.js)
 *   POST /admin/api/navdata/cn, /cn/delete -> the China AIP data set, uploaded each AIRAC (see cnaip.js)
 *   GET /api/efb/aip/ifr?lv=&cell=, /cn/asp, /jp/asp, /cn/apt?icao= -> China and Japan airways, airspace, China's airports;
 *       signed-in pilots only. AIP Japan charts (RJxx, ROxx) come through /charts and /chart-pdf (see jpcharts.js)
 *   GET/POST /admin/api/settings        -> Settings: From names and AOC templates (see mail.js); GET /admin/api/checkins -> Pilots
 *   GET/POST /admin/api/tasks           -> Tasks: published to a department (a role), worked on by its people (see tasks.js)
 *   GET/POST /api/efb/wx                -> the signed-in pilot's Weather settings (saved airports, units)
 *   GET/POST /api/efb/navproc?icao=     -> the signed-in pilot's SIDs/STARs read from their own simulator (Polaris Navdata)
 *   GET/POST /api/efb/chartnotes?k=     -> the signed-in pilot's pen marks on a chart (ICAO|chart name|page)
 *   GET/POST /api/efb/mapnotes          -> the signed-in pilot's own drawing on the Map (lines, pins, words)
 *   POST/GET/DELETE /api/efb/share      -> Share my flight: the pilot's public link (see share.js); GET /s/<t> the page
 *   GET/POST /api/efb/photos, POST /api/efb/photos/del -> Photos: the pilots' shared album of simulator pictures, for
 *       signed-in pilots; GET /api/efb/photos/i/<id>/<f|t> a picture by signed link; /admin/api/photos(/down) (see photos.js)
 *   GET /api/site/live, /api/site/events -> the Polaris website's Network and Events pages, any origin (see site.js)
 *   GET /live/cabin/<code>[/state|/claim|/leave|/ws|/qr.svg] -> Cabin Window Seats 全民靠窗座: the viewers of a live
 *       broadcast take a window seat and watch a Polaris Cam camera through it; /admin/api/cabin on Broadcast (see cabin.js)
 *   POST /api/nav/reel/telemetry, /api/nav/reel/clip -> Black Box Theater: Polaris Navdata's 5 Hz flight recording, looked
 *       over with the FOQA rules (foqa.js), and Polaris Cam's clips of what it found; /admin/api/reels on Replays (see reel.js)
 *   GET /privacy                        -> the EFB privacy policy (shown on the Login with vAMSYS consent screen)
 *   /auth/start, /auth/callback, /auth/me, /auth/logout -> pilot sign-in with vAMSYS (see auth.js)
 *   POST /auth/m5/exchange {code}       -> MEDIUM5 pilots' sign-in with OneAOC's EFB one-time code (see oneaoc.js)
 *
 * MEDIUM5 pilots (Jan 2027; a sign-in whose token has src 'm5', see auth.js and oneaoc.js):
 *   /api/efb/pilot, /bookings, /pirep, /live, /fleet, /cal answer from OneAOC (the pilot's own key; the live map is
 *     MEDIUM5's flights only). Polaris pilots get vAMSYS as before: a request without a MEDIUM5 token is not touched.
 *   Polaris only, 403 { error: 'Polaris only' } to a MEDIUM5 sign-in (POLARIS_ONLY): check-in and the dispatch
 *     release (crew, crew/checkin|checkout|ofp|release|alarms), Mail, pilots' messages, AOC messages (Hoppie stays),
 *     Documents, Photos, Polaris Navdata (nav/pair|pairs|unpair|want, navproc) and push notifications.
 *   Everything else works for them as for anyone signed in: the SimBrief sync, Scratch Pad, the backup PFD, Share my
 *     flight, Weather settings, chart and map notes, shared chart alignment (ovgeo, writes too), the China and Japan
 *     AIP. Nothing of OneAOC's goes where /admin reads: no cron touches OneAOC, and MEDIUM5 records are not auth:p:.
 *
 * Secrets (wrangler secret put ...): VAMSYS_CLIENT_ID, VAMSYS_CLIENT_SECRET, ONEAOC_SEAL_KEY (MEDIUM5 sign-in)
 * Vars (wrangler.toml): VAMSYS_SCOPE (default "ops:read"), ALLOWED_ORIGINS (comma list, or "*"),
 *   ONEAOC_BASE (default https://fly.medium5va.org)
 */
import { liveFlights, PAW_APTS } from './live.js';
import { siteRoute, siteLive, siteEvents } from './site.js';
import { PRIVACY_HTML } from './privacy.js';
import { authRoute, sessionOf, privateSession, isM5, bearerInfo, linkSig, signedInPilots, signOutPilot, RecUnavailable } from './auth.js';
import { m5Exchange, m5Answer, m5Pilot, m5Bookings, m5Pirep, m5Live, m5Fleet, m5Cal } from './oneaoc.js';
import { mailPublic, mailAttachment, mailAdmin, taskStaff, staffOfPilot } from './mail.js';
import { board as taskBoard } from './tasks.js';
import { taskDueCron } from './taskmail.js';
import { docsPublic, docFile, docCover, docAckPublic } from './docs.js';
import { aocPublic, aocAckPublic, hoppiePeek, aocAutoSince } from './aoc.js';
import { standWatch, autoPlan, departureGate, arrivalGate } from './stands.js';
import { flightWatch } from './watch.js';
import { calPublic } from './cal.js';
import { oooWatch, oooRecord } from './ooo.js';
import { inrJob, jobsRun } from './jobs.js';
import { inReport } from './inreport.js';
import { sigRouteWatch } from './sigroute.js';
import { readPolicy } from './dispatch.js';
import { pmPublic } from './pm.js';
export { Mailbox } from './pm.js';
import { crewPublic, crewSoon, crew as crewCall, posrep, downsample as dsTrack, csMine } from './crew.js';
export { Crew } from './crew.js';
import { kbPublic, appsPublic, wxPrefsPublic } from './kb.js';
export { Kneeboard } from './kb.js';
export { PfdRelay } from './pfd.js';
export { Taskboard } from './tasks.js';
export { LiveDesk } from './desk.js';
import { deskPublic } from './desk.js';
export { CamRelay } from './cam.js';
export { OpsLedger } from './ledger.js';
export { PhotoAlbum } from './photos.js';
export { Cabin } from './cabin.js';
export { FlightReel } from './reel.js';
import { cabinPublic, CABIN_ROUTE } from './cabin.js';
import { photosPublic, photoImage, PHOTO_ROUTE } from './photos.js';
import { hasLedger, ledger } from './ledger.js';
import { camPublic } from './cam.js';
import { pfdRoute } from './pfd.js';
import { shareRoute } from './share.js';
import { navRoute } from './nav.js';
import { aeroRoute } from './aero.js';
import { officialFirs, trimShared } from './fir.js';
import { atcOnline, atcOpen } from './vatspy.js';
import { navdataAdmin, navCron } from './navdata.js';
import { navHealth, navHealthApi } from './navhealth.js';
import { airacRemind } from './airacmail.js';
import { cnPublic, aipPoints } from './cnaip.js';
import { jpChartsList, jpChartPdf, cnChartsList, cnChartPdf } from './jpcharts.js';
import { eaRegion, eaChartsList, eaChartPdf, eaWarm, eaFixes, eaPoints, eaArp, eaKm } from './eaip.js';
const API = 'https://vamsys.io/api/v3/operations';
const TOKEN_URL = 'https://vamsys.io/oauth/token';
const TTL = { pilot: 60_000, pireps: 60_000, bookings: 30_000, stats: 300_000, lookup: 3_600_000 };

let token = null; // { value, expires }
const cache = new Map(); // key -> { at, value }
/* Keeps finished results only. A promise must never be shared between requests: if the request that started it
   ends first, Workers refuses to settle it in another request ("This promise was created by a request that has since ended"). */
function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.value);
  return fn().then((value) => { cache.set(key, { at: Date.now(), value }); return value; });
}

async function getToken(env) {
  if (token && Date.now() < token.expires) return token.value;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.VAMSYS_CLIENT_ID || '',
    client_secret: env.VAMSYS_CLIENT_SECRET || '',
    scope: env.VAMSYS_SCOPE || 'ops:read',
  });
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
  if (!res.ok) throw new HttpError(502, `vAMSYS token request failed (HTTP ${res.status})`);
  const j = await res.json();
  token = { value: j.access_token, expires: Date.now() + Math.max(60, (j.expires_in || 3600) - 120) * 1000 };
  return token.value;
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function vget(env, path, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, String(v));
  let res = await fetch(url, { headers: { Authorization: `Bearer ${await getToken(env)}`, Accept: 'application/json' } });
  if (res.status === 401) { token = null; res = await fetch(url, { headers: { Authorization: `Bearer ${await getToken(env)}`, Accept: 'application/json' } }); }
  if (res.status === 429) throw new HttpError(503, 'vAMSYS rate limit reached, try again in a minute');
  if (!res.ok) throw new HttpError(502, `vAMSYS ${path} failed (HTTP ${res.status})`);
  return res.json();
}

/** Every item of a cursor-paginated list. */
async function all(env, path, params = {}, maxPages = 20) {
  const out = []; let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const j = await vget(env, path, { ...params, 'page[size]': 100, 'page[cursor]': cursor });
    out.push(...(j.data || []));
    cursor = j.meta?.next_cursor || null;
    if (!cursor) break;
  }
  return out;
}

const airports = (env) => cached('airports', TTL.lookup, async () => new Map((await all(env, '/airports')).map((a) => [a.id, { icao: a.icao || a.iata || '', name: a.name || '' }])));
const ranks = (env) => cached('ranks', TTL.lookup, async () => new Map((await all(env, '/ranks')).map((r) => [r.id, { name: r.name, abbr: r.abbreviation, level: r.level }])));
const fleets = (env) => cached('fleet', TTL.lookup, async () => {
  const list = await all(env, '/fleet');
  const out = [];
  for (const f of list) {
    const ac = await all(env, `/fleet/${f.id}/aircraft`);
    out.push({ id: f.id, code: f.code, name: f.name, maxPax: f.max_pax ?? null, aircraft: ac.map((a) => ({ id: a.id, registration: a.registration, name: a.name, selcal: a.selcal ?? null })) });
  }
  return out;
});
async function aircraftIndex(env) {
  const m = new Map();
  for (const f of await fleets(env)) for (const a of f.aircraft) m.set(a.id, { registration: a.registration, fleet: f.code });
  return m;
}

async function findPilot(env, username) {
  const u = String(username || '').trim();
  if (!u) throw new HttpError(400, 'username is required');
  return cached('pilot:' + u.toLowerCase(), TTL.pilot, async () => {
    const j = await vget(env, '/pilots', { 'filter[username]': u, 'page[size]': 1 });
    const p = (j.data || [])[0];
    if (!p) throw new HttpError(404, `No pilot with username ${u}`);
    return p;
  });
}

const iso = (s) => (s ? String(s) : null);

async function pilotRoute(env, username) {
  const p = await findPilot(env, username);
  const [rk, ap, ac, stats, pireps] = await Promise.all([
    ranks(env).catch(() => new Map()),
    airports(env).catch(() => new Map()),
    aircraftIndex(env).catch(() => new Map()),
    cached('stats:' + p.id, TTL.stats, () => vget(env, `/statistics/pilot/${p.id}`)).then((j) => j.data ?? j).catch(() => null),
    cached('pireps:' + p.id, TTL.pireps, () => vget(env, '/pireps', { 'filter[pilot_id]': p.id, sort: '-id', 'page[size]': 30 })).then((j) => j.data || []),
  ]);
  const rank = rk.get(p.rank_id) || null;
  return {
    pilot: { id: p.id, username: p.username, name: p.name ?? null, rank: rank && rank.name, rankAbbr: rank && rank.abbr, since: iso(p.created_at) },
    stats: stats && {
      pireps: stats.pireps?.total ?? null, accepted: stats.pireps?.accepted ?? null,
      avgLandingRate: stats.pireps?.averageLandingRate ?? null, avgLandingG: stats.pireps?.averageLandingG ?? null,
      flightSeconds: stats.flightTime?.seconds ?? null, flightTime: stats.flightTime?.formatted ?? null,
      points: stats.points?.total ?? null, distanceNm: stats.transport?.distanceFlown ?? null,
      passengers: stats.transport?.passengers ?? null, fuelUsed: stats.transport?.fuelUsed ?? null,
    },
    pireps: pireps.map((r) => {
      const a = ac.get(r.aircraft_id) || {};
      return {
        id: r.id, date: iso(r.on_blocks_time || r.landing_time || r.created_at),
        flight: r.flight_number || r.callsign || '', callsign: r.callsign || '',
        from: ap.get(r.departure_airport_id)?.icao || '', to: ap.get(r.arrival_airport_id)?.icao || '',
        registration: a.registration || '', type: a.fleet || '',
        blockMinutes: r.block_length != null ? Math.round(r.block_length / 60) : null,
        flightMinutes: r.flight_length != null ? Math.round(r.flight_length / 60) : null,
        landingRate: r.landing_rate ?? null, landingG: r.landing_g ?? null,
        fuelUsed: r.fuel_used ?? null, distanceNm: r.flight_distance ?? null,
        points: r.points ?? null, status: r.status || '', network: r.network || null,
      };
    }),
  };
}

/* The pilot's live bookings: booked or in progress, no PIREP yet, not cancelled (vAMSYS's "Live" view). The status
   filter vAMSYS takes is asked first; if it gives nothing, the pilot's latest bookings are read without it and the
   live ones picked here, so a filter value vAMSYS does not know never hides a booking. */
const BK_DONE = /cancel|complet|delet|expir|reject|accept|filed|pirep|used|invalid/i;
function bkLive(b, now) {
  if (!b || b.pirep_id || b.pirep || b.deleted_at || b.cancelled_at || b.completed_at) return false;
  if (b.status != null && BK_DONE.test(String(b.status))) return false;
  if (b.cancelled === true || b.is_cancelled === true) return false;
  const v = b.valid_to ? Date.parse(b.valid_to) : NaN; if (Number.isFinite(v) && v < now - 6 * 3600_000) return false;
  return true;
}
async function liveBookings(env, pilotId) {
  const now = Date.now();
  let first = [];
  try { first = ((await vget(env, '/bookings', { 'filter[pilot_id]': pilotId, 'filter[status]': 'current', sort: 'id', 'page[size]': 10 })).data || []).filter((b) => bkLive(b, now)); } catch (e) { first = []; }
  if (first.length) return first;
  const all = (await vget(env, '/bookings', { 'filter[pilot_id]': pilotId, sort: '-id', 'page[size]': 25 })).data || [];
  return all.filter((b) => b.pilot_id != null && String(b.pilot_id) === String(pilotId) && bkLive(b, now)).sort((a, b) => (a.id > b.id ? 1 : -1));
}
/* staff diagnostics: the shape of a pilot's latest bookings as vAMSYS returns them (fields and status only) */
async function bookingsProbe(env, username) {
  const p = await findPilot(env, username), out = {};
  for (const [k, q] of [['current', { 'filter[status]': 'current' }], ['any', {}]]) {
    try { const j = await vget(env, '/bookings', { 'filter[pilot_id]': p.id, sort: '-id', 'page[size]': 10, ...q });
      out[k] = (j.data || []).map((b) => ({ id: b.id, pilot_id: b.pilot_id, flight: b.flight_number || b.callsign, status: b.status ?? null, pirep_id: b.pirep_id ?? null, valid_to: b.valid_to ?? null, deleted_at: b.deleted_at ?? null, cancelled_at: b.cancelled_at ?? null, created_at: b.created_at ?? null, live: bkLive(b, Date.now()), keys: Object.keys(b) })); }
    catch (e) { out[k] = { error: e.message }; }
  }
  return { pilot: { id: p.id, username: p.username }, ...out };
}
async function bookingsRoute(env, username) {
  const p = await findPilot(env, username);
  const [ap, ac, list] = await Promise.all([
    airports(env).catch(() => new Map()),
    aircraftIndex(env).catch(() => new Map()),
    cached('bookings:' + p.id, TTL.bookings, () => liveBookings(env, p.id)),
  ]);
  return {
    bookings: list.map((b) => {
      const a = ac.get(b.aircraft_id) || {};
      return {
        id: b.id, flight: b.flight_number || '', callsign: b.callsign || '',
        from: ap.get(b.departure_id)?.icao || '', to: ap.get(b.arrival_id)?.icao || '',
        fromName: ap.get(b.departure_id)?.name || '', toName: ap.get(b.arrival_id)?.name || '',
        registration: a.registration || '', type: a.fleet || '',
        departureTime: iso(b.departure_time), arrivalTime: iso(b.estimated_arrival_time || b.arrival_time),
        altitude: b.altitude ?? null, costIndex: b.cost_index ?? null, route: b.user_route ?? null,
        passengers: b.passengers ?? null, cargo: b.cargo ?? null, network: b.network ?? null, validTo: iso(b.valid_to),
      };
    }),
  };
}

/* ---- one PIREP with its flown track (the signed-in pilot's own only) ----
   vAMSYS keeps position reports for each PIREP; the Operations API path for them is tried in a few spellings and the
   one that answers is remembered. If none has points, the track the EFB server recorded from the flight map while
   the flight was checked in is used (crew.js). A filed PIREP does not change, so a found track is kept for 30 days. */
const POSREP_PATHS = ['/pireps/{id}/position-reports', '/pireps/{id}/posreps', '/pireps/{id}/positions', '/pireps/{id}/position_reports'];
let posrepPath = null;
async function pirepPosreps(env, id) {
  const tryPath = async (p) => {
    const out = []; let cursor = null;
    for (let i = 0; i < 12; i++) {
      const j = await vget(env, p.replace('{id}', id), { 'page[size]': 500, 'page[cursor]': cursor });
      const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.data && j.data.posreps) ? j.data.posreps : Array.isArray(j.posreps) ? j.posreps : [];
      out.push(...arr);
      cursor = j && j.meta && j.meta.next_cursor; if (!cursor) break;
    }
    return out.map(posrep).filter(Boolean);
  };
  for (const p of posrepPath ? [posrepPath] : POSREP_PATHS) {
    try { const pts = await tryPath(p); posrepPath = p; return pts; } catch (e) { if (!/HTTP 404|HTTP 405/.test(e.message) && posrepPath) throw e; }
  }
  return [];
}
async function pirepRoute(env, me, idRaw) {
  /* a MEDIUM5 report's id ("m5:<OneAOC id>", Jan 2027) is never read as a vAMSYS one: its digits could be one */
  if (/^m5:/i.test(String(idRaw || '').trim())) throw new HttpError(404, 'That PIREP is not one of your recent flights');
  const id = String(idRaw || '').replace(/\D/g, ''); if (!id) throw new HttpError(400, 'Which PIREP?');
  const p = await findPilot(env, me.u);
  const [ap, ac, list] = await Promise.all([airports(env).catch(() => new Map()), aircraftIndex(env).catch(() => new Map()),
    cached('pireps100:' + p.id, TTL.pireps, () => vget(env, '/pireps', { 'filter[pilot_id]': p.id, sort: '-id', 'page[size]': 100 })).then((j) => j.data || [])]);
  const r = list.find((x) => String(x.id) === id);
  if (!r) throw new HttpError(404, 'That PIREP is not one of your recent flights');
  const a = ac.get(r.aircraft_id) || {}, from = ap.get(r.departure_airport_id)?.icao || '', to = ap.get(r.arrival_airport_id)?.icao || '';
  const pirep = { id: r.id, flight: r.flight_number || r.callsign || '', callsign: r.callsign || '', from, to, date: r.on_blocks_time || r.landing_time || r.created_at || null,
    registration: a.registration || '', type: a.fleet || '', blockMinutes: r.block_length != null ? Math.round(r.block_length / 60) : null, flightMinutes: r.flight_length != null ? Math.round(r.flight_length / 60) : null,
    landingRate: r.landing_rate ?? null, landingG: r.landing_g ?? null, fuelUsed: r.fuel_used ?? null, distanceNm: r.flight_distance ?? null, points: r.points ?? null, status: r.status || '', network: r.network || null,
    route: r.route || r.user_route || null, departedAt: r.departure_time || r.off_blocks_time || r.takeoff_time || null, landedAt: r.landing_time || null };
  let track = env.STORE ? await env.STORE.get('trk:v1:' + id, 'json').catch(() => null) : null;
  if (!track) {
    let pts = [];
    try { pts = await pirepPosreps(env, id); } catch (e) { console.warn('[pirep posreps]', e.message); }
    if (pts.length > 1) { if (pts.every((x) => x[4])) pts.sort((x, y) => x[4] - y[4]); track = { pts: dsTrack(pts, 1500), src: 'vAMSYS' }; }
    else { try { track = (await crewCall(env, { op: 'trkFind', bid: r.booking_id || '', u: me.u, dep: from, arr: to, t: Date.parse(pirep.date || '') || Date.now() })).track; } catch (e) { track = null; } }
    if (track && env.STORE) await env.STORE.put('trk:v1:' + id, JSON.stringify(track), { expirationTtl: 30 * 86400 }).catch(() => {});
  }
  return { pirep, track: track || null };
}
/* for staff: what vAMSYS answers for a PIREP's position reports (to see which path and field names it uses) */
/* staff diagnostics: the shape of the latest PIREPs, bookings and live flights as vAMSYS returns them (for OOOI / on-time) */
async function opsProbe(env) {
  const out = {};
  for (const [k, p, q] of [['pireps', '/pireps', { sort: '-id', 'page[size]': 2 }], ['bookings', '/bookings', { sort: '-id', 'page[size]': 2 }], ['flightMap', '/flight-map', {}]]) {
    try { const j = await vget(env, p, q), arr = Array.isArray(j) ? j : j.data; out[k] = { keys: Object.keys(j || {}), first: Array.isArray(arr) ? arr[0] : arr, n: Array.isArray(arr) ? arr.length : null }; }
    catch (e) { out[k] = { error: e.message }; }
  }
  return out;
}
async function pirepProbe(env, id) {
  id = String(id || '').replace(/\D/g, ''); const out = { id, paths: {} };
  for (const p of POSREP_PATHS) {
    try { const j = await vget(env, p.replace('{id}', id), { 'page[size]': 3 }); const arr = Array.isArray(j) ? j : j.data; out.paths[p] = { ok: true, keys: Object.keys(j || {}), first: Array.isArray(arr) ? arr[0] : arr, parsed: Array.isArray(arr) ? arr.map(posrep) : null }; }
    catch (e) { out.paths[p] = { ok: false, error: e.message }; }
  }
  return out;
}

async function liveRoute(env) {
  return cached('live', 15_000, async () => {
    const j = await vget(env, '/flight-map');
    const num = (v) => (v == null || v === '' || isNaN(+v) ? null : +v);
    const icao = (a) => (a && (a.icao || a.identifier || a.iata)) || '';
    const flights = (j.data || []).flatMap((f) => {
      const b = f.booking || {}, pr = f.progress || {}, ac = f.aircraft || {};
      const lat = num(pr.latitude ?? pr.location?.lat), lon = num(pr.longitude ?? pr.location?.lon);
      if (lat == null || lon == null) return [];
      return [{
        callsign: b.callsign || b.flightNumber || `#${f.bookingId ?? '?'}`, flight: b.flightNumber || '',
        bookingId: f.bookingId != null ? String(f.bookingId) : null,
        pilot: f.pilot?.username || '', network: b.network || null,
        type: ac.code || ac.type || ac.name || '', registration: ac.registration || '',
        from: icao(f.departureAirport), to: icao(f.arrivalAirport),
        lat, lon, altitude: num(pr.altitude) ?? num(b.altitude) ?? 0, groundspeed: num(pr.groundSpeed) ?? 0,
        heading: num(pr.magneticHeading) ?? num(pr.heading) ?? 0, phase: pr.currentPhase || '',
        distanceRemaining: num(pr.distanceRemaining),
      }];
    });
    return { flights };
  });
}

/* FIR / ARTCC boundaries from the VATSpy Data Project, with coordinates rounded to keep the payload small. */
/* FIR boundaries: v=2 the official FIRs (fir.js: openAIP, gaps filled from VATSpy for real ICAO FIRs only);
   without v=2 the VATSpy outlines as before (older EFB builds) */
async function firRoute(env, ctx, v2, v3) {
  if (v3) return cached('fir3', 6 * 3600_000, async () => trimShared(await firRoute(env, ctx, true)));
  if (v2) return cached('fir2b', 6 * 3600_000, () => kvStore(env, ctx, 'fir:v2b', 7 * 86400_000, () => officialFirs(env), (v) => v && !v.stat.err && v.stat.oaip > 50));
  return cached('fir', 24 * 3600_000, () => edgeCache('fir/v1', 7 * 86400, async () => {
    const r = await fetch('https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/Boundaries.geojson', { headers: { 'User-Agent': 'PolarisEFB/1.0' } });
    if (!r.ok) throw new Error('Boundary data unavailable (HTTP ' + r.status + ')');
    const j = await r.json();
    const round = (c) => (Array.isArray(c[0]) ? c.map(round) : [Math.round(c[0] * 1000) / 1000, Math.round(c[1] * 1000) / 1000]);
    return {
      type: 'FeatureCollection',
      features: (j.features || []).map((f) => ({ type: 'Feature', properties: { id: f.properties?.id, oceanic: f.properties?.oceanic, label_lon: f.properties?.label_lon, label_lat: f.properties?.label_lat }, geometry: f.geometry ? { type: f.geometry.type, coordinates: round(f.geometry.coordinates) } : null })),
    };
  }));
}

/* GET /api/efb/fir (Dec 2026): the FIRs as the very text sent, made once and kept at the edge for 6 hours (the colo's
   isolates share it) and in the isolate, with an ETag that is a hash of that text: the EFB may keep it for a day and
   then gets a 304 while it has not changed. An answer made while openAIP failed (v=2, v=3: VATSpy outlines only) is
   kept neither at the edge nor by the EFB for long, so the official FIRs come back as soon as openAIP does. */
const FIR_EDGE = 6 * 3600, firMem = {}; // v -> { at, body, etag, ok }
async function firAnswer(req, env, ctx, h, vq) {
  const v = vq === '3' ? 'v3' : vq === '2' ? 'v2' : 'v1', now = Date.now();
  let m = firMem[v];
  if (!m || now - m.at > FIR_EDGE * 1000) {
    const c = typeof caches !== 'undefined' && caches && caches.default, ck = new Request('https://cache.polaris.internal/fir/' + v);
    const hit = c ? await c.match(ck).catch(() => null) : null, he = hit && hit.headers.get('X-Fir-Etag');
    if (hit && he) m = { at: +hit.headers.get('X-Fir-At') || now, body: await hit.text(), etag: he, ok: true };
    else {
      const val = await firRoute(env, ctx, v === 'v2', v === 'v3'), body = JSON.stringify(val);
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
      const etag = '"fir-' + v + '-' + [...new Uint8Array(d)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('') + '"';
      const ok = v === 'v1' || !!(val && val.stat && !val.stat.err && val.stat.oaip > 50);
      m = { at: ok ? now : now - (FIR_EDGE - 600) * 1000, body, etag, ok };
      if (c && ok) {
        const p = c.put(ck, new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + FIR_EDGE, 'X-Fir-Etag': etag, 'X-Fir-At': String(now) } })).catch(() => {});
        if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
      }
    }
    firMem[v] = m;
  }
  const hd = { ...h, 'Cache-Control': 'public, max-age=' + (m.ok ? 86400 : 600), ETag: m.etag };
  if (etagIn(req).includes(m.etag)) return new Response(null, { status: 304, headers: hd });
  return new Response(m.body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...hd } });
}

/* RainViewer frame list (past radar). The EFB loads the tiles itself. */
async function radarRoute() {
  return cached('radar', 120_000, async () => {
    const r = await fetch('https://api.rainviewer.com/public/weather-maps.json', { headers: { 'User-Agent': 'PolarisEFB/1.0' } });
    if (!r.ok) throw new Error('Radar unavailable (HTTP ' + r.status + ')');
    const j = await r.json();
    return { host: j.host, radar: { past: (j.radar && j.radar.past) || [] }, generated: j.generated };
  });
}

async function sigmetRoute() {
  return cached('sigmets4', 300_000, async () => {
    const opt = { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } };
    const get = (u) => fetch(u, opt).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    const [intl, us, ga, cwa] = await Promise.all([get('https://aviationweather.gov/api/data/isigmet?format=json'), get('https://aviationweather.gov/api/data/airsigmet?format=json'),
      get('https://aviationweather.gov/api/data/gairmet?format=json'), get('https://aviationweather.gov/api/data/cwa?format=json')]);
    const coords = (c) => (Array.isArray(c) ? c : []).map((p) => [+p.lat, +p.lon]).filter((p) => isFinite(p[0]) && isFinite(p[1]));
    const out = [];
    for (const s of Array.isArray(intl) ? intl : []) {
      const c = coords(s.coords);
      if (c.length >= 3) out.push({ kind: 'SIGMET', fir: s.firId || s.icaoId || '', firName: s.firName || '', hazard: s.hazard || '', qualifier: s.qualifier || '', base: s.base ?? null, top: s.top ?? null, from: s.validTimeFrom ?? null, to: s.validTimeTo ?? null, mov: s.dir ? String(s.dir) + (s.spd ? ' ' + s.spd + 'KT' : '') : '', coords: c, raw: s.rawSigmet || '' });
    }
    for (const s of Array.isArray(us) ? us : []) {
      const c = coords(s.coords);
      if (c.length >= 3) out.push({ kind: s.airSigmetType || 'AIRMET', fir: s.icaoId || '', hazard: s.hazard || '', qualifier: s.severity != null ? String(s.severity) : '', base: s.altitudeLow1 ?? null, top: s.altitudeHi1 ?? null, from: s.validTimeFrom ?? null, to: s.validTimeTo ?? null, coords: c, raw: s.rawAirSigmet || '' });
    }
    /* G-AIRMETs come as snapshots every 3 hours: keep, for each product, the one valid closest to now */
    const hft = (v) => { if (v == null || v === '') return null; if (/SFC/i.test(v)) return 0; const n = +v; return isFinite(n) ? (n < 1000 ? n * 100 : n) : null; };
    const gaL = (Array.isArray(ga) ? ga : []).filter((g) => coords(g.coords).length >= 3 && !/LINE/i.test(g.geometryType || '') && !/FZLVL/i.test(g.hazard || ''));
    const tv = (g) => { const t = g.validTime != null ? (typeof g.validTime === 'number' ? g.validTime * 1000 : Date.parse(g.validTime)) : NaN; return isFinite(t) ? t : NaN; };
    const bestT = {}; gaL.forEach((g) => { const t = tv(g), k = g.product || g.hazard || ''; if (!isFinite(t)) return; if (bestT[k] == null || Math.abs(t - Date.now()) < Math.abs(bestT[k] - Date.now())) bestT[k] = t; });
    for (const g of gaL) {
      const t = tv(g), k = g.product || g.hazard || ''; if (isFinite(t) && bestT[k] != null && t !== bestT[k]) continue;
      const hz = String(g.hazard || '').toUpperCase();
      out.push({ kind: 'G-AIRMET', fir: (g.product || '') + (g.tag ? ' ' + g.tag : ''), hazard: hz.replace(/_/g, ' '), qualifier: [g.severity, g.due_to || g.dueTo].filter(Boolean).join(' · '), base: hft(g.base), top: hft(g.top), from: isFinite(t) ? Math.round(t / 1000) : null, to: g.expireTime ?? null, coords: coords(g.coords), raw: '' });
    }
    for (const c of Array.isArray(cwa) ? cwa : []) {
      const cc = coords(c.coords);
      if (cc.length >= 3) out.push({ kind: 'CWA', fir: c.cwsu || c.icaoId || '', hazard: c.hazard || '', qualifier: c.qualifier || '', base: c.base ?? null, top: c.top ?? null, from: c.validTimeFrom ?? null, to: c.validTimeTo ?? null, coords: cc, raw: c.cwaText || c.rawCwa || '' });
    }
    return { sigmets: out };
  });
}

/* ---------- airport info, METAR and TAF (aviationweather.gov) ---------- */
async function airportRoute(icaoIn, ctx) {
  const icao = String(icaoIn || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,4}$/.test(icao)) throw new HttpError(400, 'Enter a 4 letter ICAO code');
  const opt = { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } };
  /* null = not found (empty answer), throws = service trouble (so a failure is never cached as "not found") */
  const get = async (u, ms) => { const r = await fetchT(u, ms || 9000, opt); if (r.status === 204 || r.status === 404) return null; if (!r.ok) throw new Error('AWC ' + r.status); const t = await r.text(); if (!t.trim()) return null; return JSON.parse(t); };
  const edge = caches.default, ek = new Request('https://apt-cache.local/v2/' + icao);
  const infoP = cached('apt:' + icao, 12 * 3600_000, async () => {
    const hit = await edge.match(ek); if (hit) return await hit.json();
    let j; try { j = await get(`https://aviationweather.gov/api/data/airport?ids=${icao}&format=json`); } catch (e) { try { j = await get(`https://aviationweather.gov/api/data/airport?ids=${icao}&format=json`, 12000); } catch (e2) { throw new HttpError(504, 'The airport service is slow right now, try again'); } }
    const a = Array.isArray(j) ? j[0] : null;
    let out = null;
    if (a) {
      const freqs = Array.isArray(a.freqs) ? a.freqs.map((f) => ({ type: f.type || '', freq: String(f.freq || '') })) : typeof a.freqs === 'string' ? a.freqs.split(';').map((p) => { const [type, freq] = p.split(','); return { type: (type || '').trim(), freq: (freq || '').trim() }; }).filter((f) => f.freq) : [];
      out = { icao: a.icaoId || icao, iata: a.iataId || '', faa: a.faaId || '', name: a.name || '', state: a.state || '', country: a.country || '', lat: +a.lat, lon: +a.lon, elevM: a.elev != null ? +a.elev : null, magdec: a.magdec || '', owner: a.owner || '', tower: a.tower || '', freqs,
        runways: (Array.isArray(a.runways) ? a.runways : []).map((r) => { const [l, w] = String(r.dimension || '').split('x').map(Number); return { id: r.id || '', lengthFt: isFinite(l) ? l : null, widthFt: isFinite(w) ? w : null, surface: r.surface || '', alignment: r.alignment ?? null }; }) };
    }
    const res = new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + (out ? 43200 : 3600) } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(edge.put(ek, res)); else await edge.put(ek, res);
    return out;
  });
  const wxP = cached('aptwx:' + icao, 5 * 60_000, async () => {
    const [m, t] = await Promise.all([get(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`, 8000).catch(() => undefined), get(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=json`, 8000).catch(() => undefined)]);
    if (m === undefined && t === undefined) throw new Error('weather unavailable');
    const mm = Array.isArray(m) ? m[0] : null, tt = Array.isArray(t) ? t[0] : null;
    return { metar: mm ? { raw: mm.rawOb || '', time: mm.reportTime || mm.obsTime || null, cat: mm.fltCat || mm.fltcat || '' } : null, taf: tt ? { raw: tt.rawTAF || '', time: tt.issueTime || null } : null };
  });
  const [info, wx] = await Promise.all([infoP, wxP.catch(() => ({ metar: null, taf: null, wxErr: 'Weather service is slow right now' }))]);
  return { airport: info, notFound: !info, ...wx };
}

/* ---------- FAA d-TPP charts ---------- */
const DAY = 86_400_000;
/* what Nav Data on /admin reads (see navdata.js) */
const navDeps = (env, ctx) => ({ airac, twEdition, major: () => majorRoute(env), layouts: () => layoutStatus(env), ea: eaDeps(env, ctx) });
/** AIRAC cycle in effect at `t` (cycles start 0901Z every 28 days; 2401 began 25 Jan 2024). */
function airac(t = Date.now()) {
  const ref = Date.UTC(2024, 0, 25, 9, 1), period = 28 * DAY;
  const k = Math.floor((t - ref) / period), eff = ref + k * period;
  const y = new Date(eff).getUTCFullYear();
  const first = ref + Math.ceil((Date.UTC(y, 0, 1) - ref) / period) * period;
  const n = Math.round((eff - first) / period) + 1;
  return { cycle: String(y % 100).padStart(2, '0') + String(n).padStart(2, '0'), from: new Date(eff).toISOString(), to: new Date(eff + period).toISOString() };
}
const CHART_GROUP = { APD: 'Airport diagram', HOT: 'Hot spots', LAH: 'LAHSO', DP: 'Departures', ODP: 'Departures', STR: 'Arrivals', IAP: 'Approaches', MIN: 'Minimums', DAU: 'Other' };
const xmlField = (rec, k) => { const m = rec.match(new RegExp('<' + k + '>([^<]*)</' + k + '>')); return m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim() : ''; };
async function edgeCache(key, ttlSec, fn, keep) {
  const req = new Request('https://polaris-efb-cache/' + key);
  const c = caches.default;
  const hit = await c.match(req);
  if (hit) return hit.json();
  const val = await fn();
  if (keep && !keep(val)) return val;
  await c.put(req, new Response(JSON.stringify(val), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttlSec}` } }));
  return val;
}
async function chartsRoute(icaoIn, env, ctx) {
  const icao = String(icaoIn || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,4}$/.test(icao)) throw new HttpError(400, 'Enter a 3 or 4 letter airport code');
  if (/^RC[A-Z]{2}$/.test(icao)) return twChartsRoute(icao, env, ctx);
  const ac = airac();
  return cached('charts:' + ac.cycle + ':' + icao, 6 * 3600_000, () => kvStore(env, ctx, 'charts:' + ac.cycle + ':' + icao, 40 * 86400_000, () => edgeCache(`charts/${ac.cycle}/${icao}`, 86400, async () => {
    const res = await fetch(`https://aeronav.faa.gov/d-tpp/${ac.cycle}/xml_data/d-TPP_Metafile.xml`, { cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!res.ok || !res.body) throw new HttpError(502, `FAA chart index for cycle ${ac.cycle} is not available (HTTP ${res.status})`);
    const keys = [`icao_ident="${icao}"`]; if (icao.length === 3) keys.push(`apt_ident="${icao}"`); else if (icao[0] === 'K') keys.push(`apt_ident="${icao.slice(1)}"`);
    const reader = res.body.getReader(), dec = new TextDecoder();
    /* scan the multi-megabyte index chunk by chunk, keeping only a short tail, so CPU time stays small */
    let buf = '', block = null, found = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (!found) {
        let i = -1;
        for (const k of keys) { i = buf.indexOf(k); if (i >= 0) break; }
        if (i < 0) { if (buf.length > 4000) buf = buf.slice(-1500); continue; }
        const st = buf.lastIndexOf('<airport_name', i);
        buf = buf.slice(st >= 0 ? st : 0); found = true;
      }
      const e = buf.indexOf('</airport_name>');
      if (e >= 0) { block = buf.slice(0, e); try { await reader.cancel(); } catch (_) {} break; }
    }
    if (!block) return { cycle: ac.cycle, from: ac.from, to: ac.to, airport: { icao, name: '' }, charts: [], notFound: true };
    const name = (block.match(/ID="([^"]*)"/) || [])[1] || '';
    const charts = [...block.matchAll(/<record>([\s\S]*?)<\/record>/g)].map((m) => ({
      code: xmlField(m[1], 'chart_code'), name: xmlField(m[1], 'chart_name'), pdf: xmlField(m[1], 'pdf_name'), action: xmlField(m[1], 'useraction'),
    })).filter((c) => c.pdf && c.action !== 'D').map((c) => ({ code: c.code, group: CHART_GROUP[c.code] || 'Other', name: c.name, pdf: c.pdf, changed: c.action === 'C', url: `https://aeronav.faa.gov/d-tpp/${ac.cycle}/${c.pdf}` }));
    return { cycle: ac.cycle, from: ac.from, to: ac.to, airport: { icao, name }, charts };
  }), (v) => v && !v.notFound));
}
async function chartPdfRoute(url, h) {
  const cycle = url.searchParams.get('cycle') || '', file = url.searchParams.get('file') || '';
  if (/^TW/.test(cycle)) return twPdfRoute(cycle, file, h);
  if (!/^\d{4}$/.test(cycle) || !/^[A-Z0-9_-]{1,60}\.PDF$/i.test(file)) return json({ error: 'Invalid chart' }, 400, h);
  const res = await fetch(`https://aeronav.faa.gov/d-tpp/${cycle}/${file}`, { cf: { cacheTtl: 7 * 86400, cacheEverything: true } });
  if (!res.ok) return json({ error: `FAA returned HTTP ${res.status}` }, 502, h);
  return new Response(res.body, { status: 200, headers: { ...h, 'Content-Type': 'application/pdf', 'Cache-Control': 'public, max-age=86400' } });
}

/* ---------- AIP ROC charts (CAA eAIP) ----------
   The CAA publishes the AIP for the Taipei FIR at ais.caa.gov.tw/eaip/, free and without sign-in; its charts are not
   sold and are downloaded from there (GEN 3.2.3). Each AIRAC amendment is a folder ("AIRAC AIP AMDT 05-26_2026_10_29")
   with a menu of every page, and each airport's AD 2 page links its charts as separate PDFs under
   documents/Root/Taiwan_Rep/Charts/AD/AD 2 RCxx/. The list is built from those links, sorted the way the AIP orders
   them, and the PDFs are passed through from the CAA, cached. The ROC's amendments come about six times a year, so the
   edition in force is the latest one whose effective date has come. */
const TW_EAIP = 'https://ais.caa.gov.tw/eaip/';
const TW_UA = { 'User-Agent': 'Mozilla/5.0 (compatible; PolarisEFB/1.0; +https://koz8738.com/efb/)', Accept: 'text/html,application/pdf,*/*' };
const twEnc = (p) => p.split('/').map(encodeURIComponent).join('/');
const twEntities = (t) => t.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');
async function twEditions() {
  return edgeCache('tw/editions/v1', 3 * 3600, async () => {
    const r = await fetch(TW_EAIP, { headers: TW_UA, cf: { cacheTtl: 1800, cacheEverything: true } });
    if (!r.ok) throw new HttpError(502, `The CAA eAIP (ROC) is not answering (HTTP ${r.status})`);
    const t = await r.text(), out = [], seen = new Set();
    for (const m of t.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
      let href = twEntities(m[1]); try { href = decodeURIComponent(href); } catch (e) { /* keep as is */ }
      href = href.replace(/\\/g, '/');
      const q = href.match(/(?:^|\/)([^/]*?(\d{2})-(\d{2})_(\d{4})_(\d{2})_(\d{2}))\/index\.html$/i);
      if (!q || seen.has(q[1])) continue; seen.add(q[1]);
      out.push({ folder: q[1], amdt: q[2] + '/' + q[3], eff: `${q[4]}-${q[5]}-${q[6]}`, id: 'TW' + q[2] + q[3] + q[4] + q[5] + q[6] });
    }
    return out.sort((a, b) => a.eff.localeCompare(b.eff));
  }, (v) => Array.isArray(v) && v.length > 0);
}
async function twEdition(t = Date.now()) {
  const all = await twEditions(), today = new Date(t).toISOString().slice(0, 10);
  const live = all.filter((e) => e.eff <= today), cur = live[live.length - 1];
  if (!cur) throw new HttpError(502, 'No AIP ROC amendment is in force yet');
  return { cur, next: all.find((e) => e.eff > today) || null };
}
/* every airport's AD 2 page in this edition: RCTP -> "RC-AD 2 RCTP …-en-GB.html" and its English name */
async function twMenu(env, ctx, ed) {
  return kvStore(env, ctx, 'twmenu:' + ed.id, 30 * 86400_000, () => edgeCache('tw/menu/' + ed.id, 86400, async () => {
    const r = await fetch(TW_EAIP + twEnc(ed.folder) + '/eAIP/menu.html', { headers: TW_UA, cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!r.ok) throw new HttpError(502, `The AIP ROC contents did not load (HTTP ${r.status})`);
    const t = await r.text(), apts = {};
    for (const m of t.matchAll(/href\s*=\s*'(RC-AD 2 (RC[A-Z]{2}) ([^']*?)-(en-GB|zh-TW)\.html)/g)) {
      const ic = m[2], en = m[4] === 'en-GB';
      if (apts[ic] && !en) continue;
      apts[ic] = { file: twEntities(m[1]), name: m[3].replace(/[^\x20-\x7e]/g, '').replace(/^[\s-]+|[\s-]+$/g, '').replace(/\s+/g, ' ') };
    }
    return apts;
  }), (v) => v && Object.keys(v).length > 0);
}
function twGroup(n) {
  const u = n.toUpperCase();
  if (/^AERONAUTICAL DATA\b|\bDATA (OF|FOR)\b|\bWP TABLE\b|\bTABULAR\b|\bCODING\b/.test(u)) return ['DATA', 'Procedure data'];
  if (/AERODROME CHART|AIRPORT CHART|AIRPORT DIAGRAM/.test(u)) return ['APD', 'Airport diagram'];
  if (/PARKING|DOCKING|GROUND MOVEMENT|\bGMC\b|TAXI|\bTA?XI? RTE\b|\bTAX RTE\b|HOT ?SPOT|TWY CENT/.test(u)) return ['HOT', 'Hot spots'];
  if (/\b(DEP|SID)\b|DEPARTURE/.test(u)) return ['DP', 'Departures'];
  if (/\b(ARR|STAR)\b|ARRIVAL/.test(u)) return ['STR', 'Arrivals'];
  if (/^(ILS|LOC|RNP|RNAV|GNSS|GPS|VOR|NDB|TACAN|GLS|LDA|SDF|PAR|SRA|ASR|VISUAL|CIRCLING)\b/.test(u)) return ['IAP', 'Approaches'];
  if (/MINIMUM/.test(u)) return ['MIN', 'Minimums'];
  return ['DAU', 'Other'];
}
async function twChartsRoute(icao, env, ctx) {
  const { cur: ed, next } = await twEdition();
  return cached('twcharts:' + ed.id + ':' + icao, 6 * 3600_000, () => kvStore(env, ctx, 'twcharts:' + ed.id + ':' + icao, 7 * 86400_000, () => edgeCache(`twcharts/${ed.id}/${icao}`, 86400, async () => {
    const base = { cycle: ed.id, from: ed.eff + 'T00:00:00.000Z', to: next ? next.eff + 'T00:00:00.000Z' : null, src: 'tw', amdt: ed.amdt, eff: ed.eff,
      label: 'AIP ROC · AMDT ' + ed.amdt, aip: TW_EAIP + twEnc(ed.folder) + '/index.html', next: next ? { amdt: next.amdt, eff: next.eff } : null };
    const apts = await twMenu(env, ctx, ed), a = apts[icao];
    if (!a) return { ...base, airport: { icao, name: '' }, charts: [], notFound: true };
    const r = await fetch(TW_EAIP + twEnc(ed.folder) + '/eAIP/' + twEnc(a.file), { headers: TW_UA, cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!r.ok) throw new HttpError(502, `The AIP ROC page for ${icao} did not load (HTTP ${r.status})`);
    const t = await r.text(), seen = new Set(), charts = [];
    for (const m of t.matchAll(/href\s*=\s*["']([^"']+?\.pdf)["']/gi)) {
      let href = twEntities(m[1]); try { href = decodeURIComponent(href); } catch (e) { /* keep */ }
      href = href.replace(/\\/g, '/');
      const i = href.indexOf('Charts/AD/'); if (i < 0) continue;
      const pdf = href.slice(i + 10);
      if (!pdf.startsWith('AD 2 ' + icao + '/') || pdf.includes('..') || seen.has(pdf)) continue; seen.add(pdf);
      const file = pdf.split('/').pop().replace(/\.pdf$/i, ''), order = parseInt(file, 10);
      const name = file.replace(/^\d+\s*-\s*/, '').replace(/_/g, ' / ').replace(/\s+/g, ' ').trim();
      const [code, group] = twGroup(name);
      charts.push({ code, group, name, pdf, changed: false, order: isFinite(order) ? order : 9999, url: TW_EAIP + twEnc(ed.folder) + '/documents/Root/Taiwan_Rep/Charts/AD/' + twEnc(pdf) });
    }
    charts.sort((x, y) => x.order - y.order);
    return { ...base, airport: { icao, name: a.name }, charts: charts.map(({ order, ...c }) => c), notFound: !charts.length };
  }), (v) => v && !v.notFound)).then((v) => ({ ...v, label: 'AIP ROC · AMDT ' + ed.amdt }));
}
async function twPdfRoute(cycle, file, h) {
  if (!/^TW\d{12}$/.test(cycle) || !/^AD 2 RC[A-Z]{2}\/[^\\]{1,220}\.pdf$/i.test(file) || file.includes('..')) return json({ error: 'Invalid chart' }, 400, h);
  const ed = (await twEditions()).find((e) => e.id === cycle);
  if (!ed) return json({ error: 'That AIP ROC amendment is no longer listed' }, 404, h);
  const res = await fetch(TW_EAIP + twEnc(ed.folder) + '/documents/Root/Taiwan_Rep/Charts/AD/' + twEnc(file), { headers: TW_UA, cf: { cacheTtl: 7 * 86400, cacheEverything: true } });
  if (!res.ok) return json({ error: `The CAA eAIP returned HTTP ${res.status}` }, 502, h);
  return new Response(res.body, { status: 200, headers: { ...h, 'Content-Type': 'application/pdf', 'Cache-Control': 'public, max-age=86400' } });
}

/* Polaris's network outside the US first (they had no head start), then the big US airports */
const MAJOR = ['CYYZ','VHHH','RJTT','RCTP','ZBAA','ZSPD','WSSS','EGLL','LSZH','ENGM','KATL','KDFW','KDEN','KORD','KLAX','KJFK','KLAS','KMCO','KMIA','KCLT','KSEA','KPHX','KEWR','KSFO','KIAH','KBOS','KFLL','KMSP','KLGA','KDTW','KPHL','KSLC','KBWI','KIAD','KDCA','KSAN','KTPA','KBNA','KAUS','PHNL','PANC','KPDX','KMSY','KRDU','KSJC','KOAK','KSAT','KMCI','KSMF','KSTL'];
/* Permanent store (Workers KV): a value is served from the store, refreshed in the background once it is
   older than maxAge, and built on the spot only the first time. Without the binding it just builds. */
async function kvStore(env, ctx, key, maxAge, fn, keep) {
  const kv = env && env.STORE;
  if (!kv) return fn();
  let hit = null;
  try { hit = await kv.get(key, 'json'); } catch (e) { hit = null; }
  const build = async () => { const v = await fn(); if (!keep || keep(v)) { try { await kv.put(key, JSON.stringify({ t: Date.now(), v }), { expirationTtl: 120 * 86400 }); } catch (e) { /* store full or offline */ } } return v; };
  if (hit && hit.v) {
    if (Date.now() - (hit.t || 0) > maxAge && ctx && ctx.waitUntil) ctx.waitUntil(build().catch(() => {}));
    return hit.v;
  }
  return build();
}
/* ---------- airport layout from OpenStreetMap (Overpass) ---------- */
/* The public Overpass servers are often at capacity, so the query is kept cheap (a small
   bounding box, no area lookup) and is sent to several servers a few seconds apart; the
   first good answer wins. */
const OVERPASS = ['https://overpass.openstreetmap.fr/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
async function overpass(query, perTry = 20_000, stagger = 2_500) {
  let done = false, last = null; const ctrls = [];
  const one = async (ep) => {
    const ctrl = new AbortController(); ctrls.push(ctrl);
    const t = setTimeout(() => ctrl.abort(), perTry);
    try {
      const r = await fetch(ep, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' }, body: 'data=' + encodeURIComponent(query) });
      const txt = await r.text();
      if (!r.ok || txt[0] !== '{') throw new Error(`HTTP ${r.status}`);
      const j = JSON.parse(txt);
      if (j.remark && /timed out|out of memory|error/i.test(j.remark)) throw new Error('query ran out of time');
      return j;
    } catch (e) { if (!done) last = e.name === 'AbortError' ? new Error('no answer in time') : e; throw e; } finally { clearTimeout(t); }
  };
  /* start the next server as soon as one fails, or after `stagger` ms if it is just slow */
  return new Promise((resolve, reject) => {
    let i = 0, active = 0, timer = null;
    const next = () => {
      clearTimeout(timer); if (done) return;
      if (i >= OVERPASS.length) { if (!active) reject(new HttpError(503, 'OpenStreetMap is busy right now, try again in a minute' + (last ? ` (${last.message})` : ''))); return; }
      active++;
      one(OVERPASS[i++]).then((j) => { if (done) return; done = true; clearTimeout(timer); ctrls.forEach((c) => { try { c.abort(); } catch (e) { /* finished */ } }); resolve(j); }, () => { active--; next(); });
      timer = setTimeout(next, stagger);
    };
    next();
  });
}
/* Where is the airport? aviationweather.gov knows most ICAO airports; OpenStreetMap is the fallback. */
async function airportPos(icao) {
  try {
    const r = await fetch(`https://aviationweather.gov/api/data/airport?ids=${icao}&format=json`, { headers: { 'User-Agent': 'PolarisEFB/1.0' }, cf: { cacheTtl: 86400, cacheEverything: true } });
    if (r.ok) { const a = (await r.json())[0]; if (a && isFinite(a.lat) && isFinite(a.lon) && (a.lat || a.lon)) return { lat: +a.lat, lon: +a.lon, name: String(a.name || '').trim() }; }
  } catch (e) { /* fall through to OpenStreetMap */ }
  const j = await overpass(`[out:json][timeout:15];(way["aeroway"="aerodrome"]["icao"="${icao}"];relation["aeroway"="aerodrome"]["icao"="${icao}"];node["aeroway"="aerodrome"]["icao"="${icao}"];);out tags center 1;`);
  const e = (j.elements || [])[0]; if (!e) return null;
  const c = e.center || e; return isFinite(c.lat) ? { lat: c.lat, lon: c.lon, name: (e.tags || {}).name || '' } : null;
}
/* Join boundary pieces end to end into closed rings (a relation's outline usually comes in several ways). */
function stitchRings(ways) {
  const eq = (a, b) => a[0] === b[0] && a[1] === b[1], segs = ways.filter((w) => w.length > 1).map((w) => w.slice()), rings = [];
  while (segs.length) {
    let cur = segs.pop(), grew = true;
    while (grew && !eq(cur[0], cur[cur.length - 1])) {
      grew = false;
      for (let i = 0; i < segs.length; i++) {
        const sg = segs[i], head = cur[0], tail = cur[cur.length - 1];
        if (eq(sg[0], tail)) cur = cur.concat(sg.slice(1));
        else if (eq(sg[sg.length - 1], tail)) cur = cur.concat(sg.slice(0, -1).reverse());
        else if (eq(sg[sg.length - 1], head)) cur = sg.slice(0, -1).concat(cur);
        else if (eq(sg[0], head)) cur = sg.slice(1).reverse().concat(cur);
        else continue;
        segs.splice(i, 1); grew = true; break;
      }
    }
    if (cur.length > 3 && eq(cur[0], cur[cur.length - 1])) rings.push(cur);
  }
  return rings;
}
const CARGO = /cargo|freight|warehouse|logistic|fedex|\bups\b|dhl|usps|mail/i;
const mid = (pts) => { let x = 0, y = 0; pts.forEach((p) => { x += p[0]; y += p[1]; }); return [Math.round(x / pts.length * 1e6) / 1e6, Math.round(y / pts.length * 1e6) / 1e6]; };
const LAYOUT_KINDS = 'runway|taxiway|taxilane|apron|terminal|hangar|holding_position|parking_position|stopway|gate';
/* ---- which airports' maps are built, and when (Workers Paid, Nov 2026) ----
   GET /api/efb/airport-layout needs no sign-in, so what it may build is limited: a well-formed ICAO code only (ICAO
   gives no code a first letter I, J, Q or X); a code OpenStreetMap has no airport for is remembered for a few days
   (KV layout:nf:v1:<icao> with the airport's position if it is known, and in this isolate), so asking again costs
   nothing; and new maps are built at a limited rate for each client (by IP) and in each isolate (token buckets, no
   KV), counted only when a build really starts (a map already kept, or a code known to have none, costs nothing), so
   one client walking through codes cannot make endless Overpass requests or KV writes; it is told to try again in a
   minute (429, which the EFB shows and retries; for warm=1 the EFB then asks again in an hour instead of marking the
   airport done for three weeks). The rates fit the EFB's own use: its warm-up asks for one airport every 4 s or so
   (the flight's, the Weather favourites, its 24 network airports), the offline pack five at a time, the map the
   airports in view. The airports Polaris flies to are built ahead by the hourly cron (refreshMajor). */
export const ICAO_RE = /^[A-HK-PR-WYZ][A-Z0-9]{3}$/;
const NF_KEY = 'layout:nf:v1:', NF_TTL = 3 * 86400, TRY_KEY = 'layout:try:v1:', LAYOUT_TTL = 120 * 86400;
const nfMem = new Map(); // icao -> until (ms): codes known here to have no map
/* a token bucket per key: n at most, one back every `every` ms; take(key) -> false when none is left (nothing taken);
   take.has(key) -> whether one is there, without taking it */
export function bucket(n, every, max = 5000) {
  const m = new Map();
  const get = (key, now) => { let b = m.get(key); if (!b) { if (m.size >= max) m.clear(); b = { t: n, at: now }; m.set(key, b); } b.t = Math.min(n, b.t + (now - b.at) / every); b.at = now; return b; };
  const take = (key, now = Date.now()) => { const b = get(key, now); if (b.t < 1) return false; b.t -= 1; return true; };
  take.has = (key, now = Date.now()) => get(key, now).t >= 1;
  return take;
}
/* a client: 30 new maps at once, then one every 3 s (the EFB's warm-up fits), and no more than 300 at a stretch, then
   one every 30 s (120 an hour: someone walking through codes); an isolate: 60 at once, then one every 2 s, which
   keeps Overpass at no more than about one build query a second from it */
const layoutBurst = bucket(30, 3_000), layoutLong = bucket(300, 30_000), layoutPerIsolate = bucket(60, 2_000);
/* a token from all three, or none taken at all */
export function layoutTake(client, now = Date.now()) {
  const c = client || 'server';
  if (!layoutBurst.has(c, now) || !layoutLong.has(c, now) || !layoutPerIsolate.has('*', now)) return false;
  layoutBurst(c, now); layoutLong(c, now); layoutPerIsolate('*', now); return true;
}
const layoutNF = (icao, ap) => ({ airport: ap && ap.icao === icao ? ap : { icao, name: '', lat: null, lon: null }, runways: [], taxiways: [], aprons: [], buildings: [], stands: [], holds: [], notFound: true });
/* remember that a code has no map: here for 6 hours, in KV for NF_TTL */
async function layoutNotFound(env, icao, v) {
  nfMem.set(icao, Date.now() + 6 * 3600_000); if (nfMem.size > 5000) nfMem.delete(nfMem.keys().next().value);
  const kv = env && env.STORE; if (kv) await kv.put(NF_KEY + icao, JSON.stringify((v && v.airport) || { icao }), { expirationTtl: NF_TTL }).catch(() => {});
}
/* client: who is asking (their IP), for the throttle; started(): called once a new build has its token (warm=1
   answers then, without waiting for the build) */
async function layoutRoute(icaoIn, env, ctx, client, started) {
  const icao = String(icaoIn || '').trim().toUpperCase();
  if (!ICAO_RE.test(icao)) throw new HttpError(400, 'Enter a 4 letter ICAO code');
  return cached('layout11:' + icao, 6 * 3600_000, () => kvStore(env, ctx, 'layout:v11:' + icao, 30 * 86400_000, () => layoutNew(icao, env, client, started), (v) => v && !v.notFound));
}
/* a map not kept yet: a code known to have none is answered at once; otherwise it is built, if the throttle allows */
async function layoutNew(icao, env, client, started) {
  const kv = env && env.STORE, now = Date.now();
  if ((nfMem.get(icao) || 0) > now) return layoutNF(icao);
  const nf = kv ? await kv.get(NF_KEY + icao, 'json').catch(() => null) : null;
  if (nf) { nfMem.set(icao, now + 3600_000); return layoutNF(icao, nf); }
  return edgeCache(`layout/v11/${icao}`, 7 * 86400, async () => {
    if (!layoutTake(client)) throw new HttpError(429, 'Too many new airport maps at once; try again in a minute');
    if (started) started();
    const v = await layoutBuild(icao);
    if (v.notFound) await layoutNotFound(env, icao, v);
    return v;
  }, (v) => !v.notFound);
}
/* the map itself, from OpenStreetMap (Overpass), with no cache or limit (layoutRoute and the hourly cron have those) */
async function layoutBuild(icao) {
  const pos = await airportPos(icao);
  if (!pos) return { airport: { icao, name: '', lat: null, lon: null }, runways: [], taxiways: [], aprons: [], buildings: [], stands: [], holds: [], notFound: true };
  const dLat = 0.07, dLon = dLat / Math.max(0.2, Math.cos(pos.lat * Math.PI / 180));
  const bb = [pos.lat - dLat, pos.lon - dLon, pos.lat + dLat, pos.lon + dLon].map((v) => v.toFixed(5)).join(',');
  /* two small queries: the airport outline first, then everything inside its own box (named buildings in
     a wide box around a city airport made one big query too slow) */
  const j0 = await overpass(`[out:json][timeout:20][bbox:${bb}];(way["aeroway"="aerodrome"];relation["aeroway"="aerodrome"];);out body bb geom;`);
  /* keep only what lies inside this airport: its own outline if OSM has one, else a tight box */
  const fields = (j0.elements || []).filter((e) => (e.tags || {}).aeroway === 'aerodrome' && e.bounds);
  const mine = fields.find((e) => String(e.tags.icao || '').toUpperCase() === icao)
    || fields.filter((e) => !e.tags.icao && pos.lat >= e.bounds.minlat && pos.lat <= e.bounds.maxlat && pos.lon >= e.bounds.minlon && pos.lon <= e.bounds.maxlon)
      .sort((x, y) => (x.bounds.maxlat - x.bounds.minlat) - (y.bounds.maxlat - y.bounds.minlat))[0];
  const m = 0.003, box = mine ? { a: mine.bounds.minlat - m, b: mine.bounds.maxlat + m, c: mine.bounds.minlon - m, d: mine.bounds.maxlon + m }
    : { a: pos.lat - 0.04, b: pos.lat + 0.04, c: pos.lon - dLon * 4 / 7, d: pos.lon + dLon * 4 / 7 };
  const inBox = (e) => { const p = e.type === 'node' ? e : e.bounds ? { lat: (e.bounds.minlat + e.bounds.maxlat) / 2, lon: (e.bounds.minlon + e.bounds.maxlon) / 2 } : null; return !!p && p.lat >= box.a && p.lat <= box.b && p.lon >= box.c && p.lon <= box.d; };
  const bb2 = [box.a, box.c, box.b, box.d].map((v) => v.toFixed(5)).join(',');
  const j1 = await overpass(`[out:json][timeout:40][bbox:${bb2}];(way["aeroway"~"^(${LAYOUT_KINDS})$"];node["aeroway"~"^(gate|parking_position|holding_position)$"];way["building"]["name"];relation["aeroway"~"^(apron|terminal|hangar)$"];relation["building"]["name"];);out geom qt;`, 45_000, 6_000);
  const j = { elements: (j1.elements || []).filter((e) => (e.tags || {}).aeroway !== 'aerodrome' && inBox(e)) };

  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  const line = (e) => (e.geometry || []).filter((p) => p && isFinite(p.lat)).map((p) => [r6(p.lon), r6(p.lat)]);
  const out = { airport: { icao, name: (mine && mine.tags.name) || pos.name || '', lat: r6(pos.lat), lon: r6(pos.lon) }, runways: [], taxiways: [], aprons: [], apronHoles: [], buildings: [], stands: [], holds: [], places: [] };
  /* the airport boundary, so the app can paint the airfield ground under the pavement */
  if (mine) {
    const rings = mine.type === 'way' ? [mine.geometry] : (mine.members || []).filter((mb) => mb.type === 'way' && mb.role !== 'inner').map((mb) => mb.geometry);
    out.outline = stitchRings(rings.map((gm) => (gm || []).filter((p) => p && isFinite(p.lat)).map((p) => [r6(p.lon), r6(p.lat)])));
  }
  for (const e of j.elements || []) {
    const t = e.tags || {}, a = t.aeroway;
    if (e.type === 'relation') {
      /* multipolygon aprons: outer rings are pavement, inner rings are holes in it */
      if (a === 'apron') {
        const ring = (role) => stitchRings((e.members || []).filter((mb) => mb.type === 'way' && (role === 'inner' ? mb.role === 'inner' : mb.role !== 'inner')).map((mb) => (mb.geometry || []).filter((p) => p && isFinite(p.lat)).map((p) => [r6(p.lon), r6(p.lat)])));
        ring('outer').forEach((r) => out.aprons.push(r)); ring('inner').forEach((r) => out.apronHoles.push(r));
        if (t.name) { const o = ring('outer')[0]; if (o) out.places.push({ kind: 'apron', name: t.name, pt: mid(o) }); }
      }
      /* multipolygon buildings (a terminal ring around a garage, say): each outer ring with the courtyards inside it */
      else if (a === 'terminal' || a === 'hangar' || (!a && t.building && t.name)) {
        const ring = (inner) => stitchRings((e.members || []).filter((mb) => mb.type === 'way' && (inner ? mb.role === 'inner' : mb.role !== 'inner')).map((mb) => (mb.geometry || []).filter((p) => p && isFinite(p.lat)).map((p) => [r6(p.lon), r6(p.lat)])));
        const outs = ring(false), ins = ring(true);
        const inR = (p, r) => { let c = false; for (let i = 0, k = r.length - 1; i < r.length; k = i++) { const a1 = r[i], b1 = r[k]; if ((a1[1] > p[1]) !== (b1[1] > p[1]) && p[0] < (b1[0] - a1[0]) * (p[1] - a1[1]) / (b1[1] - a1[1]) + a1[0]) c = !c; } return c; };
        const kind = CARGO.test(t.name || '') ? 'cargo' : a || (t.building === 'hangar' ? 'hangar' : 'bldg');
        outs.forEach((o, k) => { const holes = ins.filter((r) => inR(r[0], o)); out.buildings.push({ kind, name: k ? '' : (t.name || ''), pts: o, ...(holes.length ? { holes } : {}), ...(a ? {} : { osmb: true }) }); });
      }
      continue;
    }
    if (e.type === 'node') {
      if (a === 'holding_position') out.holds.push({ ref: t.ref || '', pt: [r6(e.lon), r6(e.lat)] });
      else out.stands.push({ ref: t.ref || t.name || '', kind: a, pt: [r6(e.lon), r6(e.lat)] });
      continue;
    }
    const pts = line(e); if (pts.length < 2) continue;
    if (a === 'runway' || a === 'stopway') out.runways.push({ ref: t.ref || '', width: +t.width || null, stopway: a === 'stopway', area: t.area === 'yes', pts });
    else if (a === 'taxiway' || a === 'taxilane') { if (t.area === 'yes') out.aprons.push(pts); else out.taxiways.push({ ref: t.ref || '', kind: a, width: +t.width || null, pts }); }
    else if (a === 'apron') { out.aprons.push(pts); if (t.name) out.places.push({ kind: 'apron', name: t.name, pt: mid(pts) }); }
    else if (a === 'terminal' || a === 'hangar') out.buildings.push({ kind: CARGO.test(t.name || '') ? 'cargo' : a, name: t.name || '', pts });
    else if (!a && t.building && t.name && pts.length > 3) out.buildings.push({ kind: CARGO.test(t.name) ? 'cargo' : t.building === 'hangar' ? 'hangar' : 'bldg', name: t.name, pts, osmb: true });
    else if (a === 'holding_position') out.holds.push({ ref: t.ref || '', pts });
    else if (a === 'parking_position' || a === 'gate') out.stands.push({ ref: t.ref || t.name || '', kind: a, pt: pts[Math.floor(pts.length / 2)], line: pts.length > 1 && pts.length < 60 ? pts : undefined });
  }
  /* plain named buildings only count when they stand on the airport itself */
  {
    const inRing = (p, r) => { let c = false; for (let i = 0, k = r.length - 1; i < r.length; k = i++) { const a1 = r[i], b1 = r[k]; if ((a1[1] > p[1]) !== (b1[1] > p[1]) && p[0] < (b1[0] - a1[0]) * (p[1] - a1[1]) / (b1[1] - a1[1]) + a1[0]) c = !c; } return c; };
    const rings = out.outline || [], bb = mine && mine.bounds;
    const onAirport = (p) => rings.length ? rings.some((r) => inRing(p, r)) : bb ? p[1] >= bb.minlat && p[1] <= bb.maxlat && p[0] >= bb.minlon && p[0] <= bb.maxlon : true;
    out.buildings = out.buildings.filter((b) => !b.osmb || onAirport(mid(b.pts))).map((b) => { delete b.osmb; return b; });
    out.places = out.places.filter((p) => onAirport(p.pt));
  }
  if (out.airport.lat == null && out.runways.length) { const p = out.runways[0].pts[0]; out.airport.lon = p[0]; out.airport.lat = p[1]; }
  if (!out.runways.length && !out.taxiways.length) out.notFound = true;
  return out;
}

function cors(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes('*') || allowed.includes(origin);
  return { 'Access-Control-Allow-Origin': ok ? (allowed.includes('*') ? '*' : origin) : 'null', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Accept, If-None-Match, Authorization, Content-Type', 'Access-Control-Max-Age': '86400', 'Access-Control-Expose-Headers': 'ETag', Vary: 'Origin' };
}
const json = (body, status, headers) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
/* the routes a MEDIUM5 sign-in is refused (403 'Polaris only', Jan 2027): check-in and the dispatch release, Clock
   alarms (rung by push), push itself, Mail, pilots' messages, AOC messages (Hoppie is not here), Documents, Photos
   (the pictures by signed link carry no sign-in and are not refused), Polaris Navdata. See the top of this file. */
export const POLARIS_ONLY = /^\/api\/efb\/(crew(\/(checkin|checkout|ofp|release|alarms))?|push\/(sub|unsub|state|test|dnd)|mail|mail-att|pm(\/state)?|aoc(\/ack)?|docs(\/ack)?|doc-file|doc-cover|photos(\/(del|i\/[A-Za-z0-9_-]{16}\/[ft]))?|nav\/(pair|pairs|unpair|want)|navproc)\/?$/;

/* what is stored for the major airports (for the app list and for checking) */
async function majorRoute(env) {
  const kv = env && env.STORE, cyc = airac().cycle;
  const rows = await Promise.all(MAJOR.map(async (icao) => {
    if (!kv) return { icao };
    const [l, c] = await Promise.all([kv.get('layout:v11:' + icao, 'json').catch(() => null), kv.get('charts:' + cyc + ':' + icao, 'json').catch(() => null)]);
    const v = l && l.v, cv = c && c.v;
    return { icao, name: (v && v.airport && v.airport.name) || (cv && cv.airport && cv.airport.name) || '', layoutAt: l ? l.t : null, runways: v ? v.runways.length : 0, taxiways: v ? v.taxiways.length : 0, stands: v ? v.stands.length : 0, buildings: v ? v.buildings.length : 0, chartsAt: c ? c.t : null, charts: cv ? cv.charts.length : 0 };
  }));
  return { cycle: cyc, airports: rows };
}
/* every hour (the hourly cron): keep the airports Polaris flies to stored. A few layouts per run at most (missing or
   oldest first, LAYOUTS_PER_RUN) to go easy on the public Overpass servers, and every chart list of the current AIRAC
   cycle for the major airports. */
/* Destination weather for checked-in flights: every cron run (20 min) the METAR at each checked-in flight's
   destination and alternate is read (the same cached report the EFB shows), and the crew object pushes a notice to
   the pilot when it gets worse: IFR or LIFR, or thunderstorms, freezing precipitation, heavy snow, hail, squalls or a
   funnel cloud appear; and once when it is back to VFR or MVFR. From 3 h before departure to 1 h after arrival. */
async function wxWatch(env, ctx) {
  if (!env || !env.CREW) return;
  const { list } = await crewCall(env, { op: 'ciList' }), now = Date.now(), by = new Map();
  for (const c of list || []) {
    if ((c.std && now < c.std - 3 * 3600_000) || (c.sta && now > c.sta + 3600_000) || (!c.sta && c.std && now > c.std + 16 * 3600_000)) continue;
    for (const [role, icao] of [['dest', c.to], ['altn', c.altn]]) if (/^[A-Z0-9]{4}$/.test(icao || '')) { if (!by.has(icao)) by.set(icao, []); by.get(icao).push({ u: c.u, role, fl: c.fl }); }
  }
  for (const [icao, who] of by) {
    let j = null; try { j = await airportRoute(icao, ctx); } catch (e) { continue; }
    const raw = j && j.metar && j.metar.raw; if (!raw) continue;
    const body = raw.replace(/\s+(RMK|TEMPO|BECMG|NOSIG)\b.*$/, ''), all = body.split(/\s+/), t0 = all.findIndex((t) => /^\d{6}Z$/.test(t));
    /* the present-weather groups only (not the station, time, wind or cloud) */
    const toks = all.slice(t0 + 1).filter((t) => /^(-|\+|VC)?(TS|SH|FZ|MI|BC|PR|DR|BL)?(DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PO|SQ|FC|SS|DS)*$/.test(t) && /[A-Z]{2}/.test(t));
    const hz = [];
    if (toks.some((t) => /TS/.test(t))) hz.push('thunderstorms');
    if (toks.some((t) => /^[-+]?FZ(RA|DZ)/.test(t))) hz.push('freezing precipitation');
    if (toks.some((t) => /^\+[A-Z]*SN/.test(t))) hz.push('heavy snow');
    if (toks.some((t) => /GR|GS/.test(t))) hz.push('hail');
    if (toks.some((t) => /FC/.test(t))) hz.push('funnel cloud'); else if (toks.some((t) => /SQ/.test(t))) hz.push('squalls');
    for (const w of who) await crewCall(env, { op: 'wxSeen', u: w.u, icao, role: w.role, fl: w.fl, cat: (j.metar.cat || '').toUpperCase(), hz, raw: body });
  }
}
/* the airports whose maps the hourly cron keeps ready: the major ones (MAJOR), Polaris's own (live.js PAW_APTS) and
   every airport on vAMSYS, which are the ends of the airline's routes; well-formed ICAO codes only, in that order */
async function warmAirports(env) {
  const out = new Set([...MAJOR, ...Object.keys(PAW_APTS)]);
  if (env && env.VAMSYS_CLIENT_ID && env.VAMSYS_CLIENT_SECRET) {
    try { for (const a of (await airports(env)).values()) { const c = String(a.icao || '').toUpperCase(); if (ICAO_RE.test(c)) out.add(c); } }
    catch (e) { console.warn('[layouts] vAMSYS airports', e && e.message); }
  }
  return [...out];
}
/* what KV keeps, from its key list alone (no values read): when each map was built (each is kept LAYOUT_TTL from its
   build, so the key's expiry tells), the codes with no map (nf) and those whose build failed in the last hours (tried) */
async function layoutAges(kv) {
  const keys = async (prefix) => { const out = []; let cursor; for (let i = 0; i < 20; i++) { const r = await kv.list({ prefix, cursor }); out.push(...r.keys); if (r.list_complete || !r.cursor) break; cursor = r.cursor; } return out; };
  const [built, nf, tried] = await Promise.all([keys('layout:v11:'), keys(NF_KEY), keys(TRY_KEY)]);
  const code = (k) => k.name.slice(k.name.lastIndexOf(':') + 1);
  return { t: new Map(built.map((k) => [code(k), k.expiration ? k.expiration * 1000 - LAYOUT_TTL * 1000 : 1])), nf: new Set(nf.map(code)), tried: new Set(tried.map(code)) };
}
/* Nav Data's card: every warm-up airport with when its map was built (those with no map in OpenStreetMap left out) */
export async function layoutStatus(env) {
  const kv = env && env.STORE; if (!kv) return { airports: [] };
  const [list, a] = await Promise.all([warmAirports(env), layoutAges(kv)]);
  return { airports: list.filter((i) => !a.nf.has(i)).map((icao) => ({ icao, layoutAt: a.t.get(icao) || null })) };
}
/* one airport's map, built again and kept; a code with no map is remembered (layout:nf), a failure waits 6 hours */
async function layoutWarm(env, icao, had) {
  const kv = env.STORE;
  try {
    const v = await layoutBuild(icao);
    if (!v.notFound) { await kv.put('layout:v11:' + icao, JSON.stringify({ t: Date.now(), v }), { expirationTtl: LAYOUT_TTL }); return 'ok'; }
    /* a map kept before and none now: OpenStreetMap may be having a bad moment; keep the old one, ask again later */
    if (had) throw new Error('no map this time');
    await layoutNotFound(env, icao, v); return 'nf';
  } catch (e) { await kv.put(TRY_KEY + icao, '1', { expirationTtl: 6 * 3600 }).catch(() => {}); return 'err'; }
}
/* six maps a run, an hour apart: missing ones first, then those built longest ago (over 25 days); about 140 a day,
   which builds a few hundred airports in two or three days and then keeps each within its month */
const LAYOUTS_PER_RUN = 6;
async function refreshMajor(env, ctx) {
  const kv = env && env.STORE; if (!kv) return;
  const cyc = airac().cycle, now = Date.now(), [list, a] = await Promise.all([warmAirports(env), layoutAges(kv)]), at = (i) => a.t.get(i) || 0;
  const due = list.filter((i) => !a.nf.has(i) && !a.tried.has(i) && now - at(i) > 25 * 86400_000).sort((x, y) => at(x) - at(y)).slice(0, LAYOUTS_PER_RUN);
  for (const icao of due) await layoutWarm(env, icao, a.t.has(icao));
  for (const icao of MAJOR) { if (eaRegion(icao)) continue; const c = await kv.get('charts:' + cyc + ':' + icao).catch(() => null); if (!c) { try { await chartsRoute(icao, env, null); } catch (e) { /* next run */ } } }
  await eaWarm(MAJOR.filter((i) => eaRegion(i)), env, eaDeps(env, ctx));
}
/* what eaip.js uses of the caches here */
const eaDeps = (env, ctx) => ({ edgeCache, cached, kvStore: (key, maxAge, fn, keep) => kvStore(env, ctx, key, maxAge, fn, keep), waitUntil: ctx && ctx.waitUntil ? (p) => ctx.waitUntil(p) : null });


/* METARs for one 10x10 degree cell (SW corner lat,lon): flight category and wind for the map dots.
   Edge cache 5 minutes so many viewers share one aviationweather.gov request per cell. */
async function metarCellRoute(cellIn, sizeIn, ctx, h) {
  const sz = String(sizeIn) === '2' ? 2 : 10;
  const m = String(cellIn || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) throw new HttpError(400, 'cell=lat,lon');
  const la = +m[1], lo = +m[2];
  if (la % sz || lo % sz || la < -90 || la > 90 - sz || lo < -180 || lo > 180 - sz) throw new HttpError(400, 'cell must be on the grid');
  const cache = caches.default, ck = new Request('https://metar-cache.local/' + sz + '/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const up = await fetch(`https://aviationweather.gov/api/data/metar?bbox=${la},${lo},${la + sz},${lo + sz}&format=json`, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
    if (!up.ok && up.status !== 204) throw new HttpError(502, 'METAR service ' + up.status);
    let j = []; if (up.status !== 204) { try { j = await up.json(); } catch (e) { j = []; } }
    const seen = new Set(), st = [];
    (Array.isArray(j) ? j : []).sort((a, b) => (b.obsTime || 0) - (a.obsTime || 0)).forEach((x) => {
      const i = String(x.icaoId || ''); if (!/^[A-Z0-9]{4}$/.test(i) || seen.has(i) || !isFinite(x.lat) || !isFinite(x.lon)) return; seen.add(i);
      st.push({ i, la: Math.round(x.lat * 1e4) / 1e4, lo: Math.round(x.lon * 1e4) / 1e4, c: /^(VFR|MVFR|IFR|LIFR)$/.test(x.fltCat) ? x.fltCat : null, wd: x.wdir === 'VRB' ? 'VRB' : (isFinite(x.wdir) ? +x.wdir : null), ws: isFinite(x.wspd) ? +x.wspd : null, wg: isFinite(x.wgst) ? +x.wgst : null, t: x.obsTime || null });
    });
    r = new Response(JSON.stringify({ cell: [la, lo, sz], stations: st, updatedAt: new Date().toISOString() }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=120');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Winds and temperatures aloft from Open-Meteo (free for non-commercial use). One flight level, many 10x10 degree
   cells per request: the cells not already cached this hour go to Open-Meteo in ONE call (4 grid points per cell,
   5 degree spacing), so a whole map view costs a single upstream request. */
const WIND_LV = [700, 500, 400, 300, 250, 200];
async function windRoute(url, ctx, h) {
  const lv = +url.searchParams.get('lv'); if (!WIND_LV.includes(lv)) throw new HttpError(400, 'lv must be one of ' + WIND_LV.join(', '));
  const cells = String(url.searchParams.get('cells') || '').split(';').map((c) => c.match(/^(-?\d{1,2}),(-?\d{1,3})$/)).filter(Boolean)
    .map((m) => [+m[1], +m[2]]).filter(([la, lo]) => !(la % 10) && !(lo % 10) && la >= -90 && la <= 80 && lo >= -180 && lo <= 170);
  if (!cells.length) throw new HttpError(400, 'cells=lat,lon;lat,lon');
  /* cached in 30x30 degree blocks (36 grid points) so a view needs only a handful of cache reads:
     a Worker invocation may make at most 50 subrequests, cache reads and writes included */
  const blk = (v) => Math.floor(v / 30) * 30, blocks = [];
  cells.forEach(([la, lo]) => { const b = [blk(la), blk(lo)]; if (!blocks.some((x) => x[0] === b[0] && x[1] === b[1])) blocks.push(b); });
  blocks.splice(14);
  const hour = new Date().toISOString().slice(0, 13), cache = caches.default;
  const key = (b) => new Request('https://wind-cache.local/v3/' + hour + '/' + lv + '/' + b[0] + '/' + b[1]);
  const got = {}, miss = [];
  await Promise.all(blocks.map(async (b) => { const r = await cache.match(key(b)); if (r) got[b.join(',')] = await r.json(); else miss.push(b); }));
  let err = null;
  if (miss.length) {
    const lats = [], lons = [], owner = [];
    miss.forEach((b) => { for (let a = b[0] + 2.5; a < b[0] + 30; a += 5) for (let o = b[1] + 2.5; o < b[1] + 30; o += 5) if (Math.abs(a) <= 85) { lats.push(a); lons.push(o); owner.push(b.join(',')); } });
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${lats.join(',')}&longitude=${lons.join(',')}&hourly=wind_speed_${lv}hPa,wind_direction_${lv}hPa,temperature_${lv}hPa&wind_speed_unit=kn&forecast_hours=1&timezone=GMT`;
    let j = null;
    for (let tries = 0; tries < 2 && !j; tries++) {
      try {
        const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 15000);
        const up = await fetch(u, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' }, signal: ac.signal }).finally(() => clearTimeout(tm));
        if (up.ok) j = await up.json(); else { err = up.status === 429 ? 'Winds service is busy, try again shortly' : 'Winds service ' + up.status; if (up.status === 429 && tries === 0) await new Promise((r) => setTimeout(r, 1500)); }
      } catch (e) { err = (e && e.name === 'AbortError') ? 'Winds service is slow, try again' : 'Winds service: ' + ((e && e.message) || e); }
    }
    if (j) {
      if (!Array.isArray(j)) j = [j];
      const fresh = {};
      j.forEach((x, i) => { const hr = x.hourly || {}, sp = (hr['wind_speed_' + lv + 'hPa'] || [])[0], d = (hr['wind_direction_' + lv + 'hPa'] || [])[0], t = (hr['temperature_' + lv + 'hPa'] || [])[0];
        (fresh[owner[i]] = fresh[owner[i]] || []).push({ la: lats[i], lo: lons[i], d: d == null ? null : Math.round(d), s: sp == null ? null : Math.round(sp), t: t == null ? null : Math.round(t) }); });
      miss.forEach((b) => { const k = b.join(','), v = fresh[k] || []; got[k] = v; const p = cache.put(key(b), new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } })); if (ctx && ctx.waitUntil) ctx.waitUntil(p); });
      err = null;
    }
  }
  /* hand back per requested 10-degree cell, as the app asks */
  const out = {};
  cells.forEach(([la, lo]) => { const v = got[blk(la) + ',' + blk(lo)]; if (v) out[la + ',' + lo] = v.filter((q) => q.la >= la && q.la < la + 10 && q.lo >= lo && q.lo < lo + 10); });
  return json({ lv, hour: hour + ':00Z', cells: out, error: err }, 200, h);
}



/* Geostationary infrared cloud tiles, proxied and cached at the edge for 10 minutes so every pilot shares one fetch:
   GOES-East, GOES-West and Himawari from NASA GIBS, Meteosat 0 deg and Indian Ocean from EUMETSAT (its map server is
   slow, so the shared cache matters most there). The app turns the grey picture into cloud-only on the device. */
const SAT_SRC = { ge: ['gibs', 'GOES-East_ABI_Band13_Clean_Infrared'], gw: ['gibs', 'GOES-West_ABI_Band13_Clean_Infrared'], hi: ['gibs', 'Himawari_AHI_Band13_Clean_Infrared'], mf: ['eum', 'msg_fes:ir108'], mi: ['eum', 'msg_iodc:ir108'] };
async function satRoute(url, ctx, h) {
  const id = url.searchParams.get('l'), z = +url.searchParams.get('z'), x = +url.searchParams.get('x'), y = +url.searchParams.get('y'), S = Object.hasOwn(SAT_SRC, String(id)) ? SAT_SRC[id] : null;
  if (!S || !Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > (S[0] === 'eum' ? 7 : 6) || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) throw new HttpError(400, 'l, z, x, y');
  const slot = Math.floor(Date.now() / 600000), cache = caches.default, ck = new Request(`https://sat-cache.local/v1/${slot}/${id}/${z}/${x}/${y}.png`);
  let r = await cache.match(ck);
  if (!r) {
    const T = 40075016.686 / 2 ** z, x0 = -20037508.343 + x * T, y1 = 20037508.343 - y * T;
    const up = S[0] === 'eum' ? `https://view.eumetsat.int/geoserver/wms?service=WMS&version=1.3.0&request=GetMap&layers=${S[1]}&styles=&crs=EPSG:3857&bbox=${x0},${y1 - T},${x0 + T},${y1}&width=256&height=256&format=image/png&transparent=true`
      : `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${S[1]}/default/default/GoogleMapsCompatible_Level6/${z}/${y}/${x}.png`;
    let res = null; try { res = await fetchT(up, 25000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' } }); } catch (e) {}
    if (!res || !res.ok || !/image/.test(res.headers.get('content-type') || '')) return new Response(null, { status: 204, headers: { ...h, 'Cache-Control': 'no-store' } });
    r = new Response(await res.arrayBuffer(), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=600' } });
    const p = cache.put(ck, r.clone()); if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=600');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Gridded weather from Open-Meteo for map layers: jet streams, sea-level pressure, ISA deviation, cloud cover,
   visibility, vertical velocity, tropopause height. The globe is a 5-degree lattice, fetched and cached in 30-degree
   blocks (36 points) per field for 3 hours (Open-Meteo counts every point as a call), so a map view costs at most a few upstream calls. */
const GWX_LV = [700, 500, 400, 300, 250, 200];
const GWX_F = {
  mslp: () => ['pressure_msl'],
  jet: () => ['wind_speed_250hPa', 'wind_direction_250hPa'],
  isa: (lv) => ['temperature_' + lv + 'hPa'],
  cloud: () => ['cloud_cover'],
  vis: () => ['visibility'],
  vv: (lv) => ['vertical_velocity_' + lv + 'hPa'],
  trop: () => [400, 300, 250, 200, 150, 100].flatMap((p) => ['temperature_' + p + 'hPa', 'geopotential_height_' + p + 'hPa']),
};
/* standard-atmosphere temperature at a pressure level */
const isaT = (p) => { const h = 44330.77 * (1 - Math.pow(p / 1013.25, 0.190263)); return h <= 11000 ? 15 - 0.0065 * h : -56.5; };
function gwxValue(f, lv, hr) {
  const g = (k) => { const v = (hr[k] || [])[0]; return v == null ? null : +v; };
  if (f === 'mslp') { const v = g('pressure_msl'); return v == null ? null : Math.round(v * 10) / 10; }
  if (f === 'jet') { const s = g('wind_speed_250hPa'), d = g('wind_direction_250hPa'); return s == null ? null : [Math.round(s), d == null ? null : Math.round(d)]; }
  if (f === 'isa') { const t = g('temperature_' + lv + 'hPa'); return t == null ? null : Math.round((t - isaT(lv)) * 10) / 10; }
  if (f === 'cloud') { const v = g('cloud_cover'); return v == null ? null : Math.round(v); }
  if (f === 'vis') { const v = g('visibility'); return v == null ? null : Math.round(v); }
  if (f === 'vv') { const v = g('vertical_velocity_' + lv + 'hPa'); return v == null ? null : Math.round(v * 196.85); }
  if (f === 'trop') {
    /* WMO-style: the lowest level from 400 hPa up where the lapse rate drops to 2 K/km or less */
    const P = [400, 300, 250, 200, 150, 100].map((p) => ({ t: g('temperature_' + p + 'hPa'), z: g('geopotential_height_' + p + 'hPa') }));
    for (let i = 0; i < P.length - 1; i++) { const a = P[i], b = P[i + 1]; if (a.t == null || b.t == null || a.z == null || b.z == null || b.z <= a.z) continue; const lapse = (a.t - b.t) / ((b.z - a.z) / 1000); if (lapse <= 2) return Math.round(a.z * 3.28084 / 100); }
    return P[P.length - 1].z != null ? Math.round(P[P.length - 1].z * 3.28084 / 100) : null;
  }
  return null;
}
async function gwxRoute(url, ctx, h) {
  const f = String(url.searchParams.get('f') || ''); if (!Object.hasOwn(GWX_F, f)) throw new HttpError(400, 'f must be one of ' + Object.keys(GWX_F).join(', '));
  const lv = +(url.searchParams.get('lv') || 250); if ((f === 'isa' || f === 'vv') && !GWX_LV.includes(lv)) throw new HttpError(400, 'lv must be one of ' + GWX_LV.join(', '));
  const blocks = String(url.searchParams.get('blocks') || '').split(';').map((c) => c.match(/^(-?\d{1,2}),(-?\d{1,3})$/)).filter(Boolean)
    .map((m) => [+m[1], +m[2]]).filter(([la, lo]) => !(la % 30) && !(lo % 30) && la >= -90 && la <= 60 && lo >= -180 && lo <= 150).slice(0, 10);
  if (!blocks.length) throw new HttpError(400, 'blocks=lat,lon;lat,lon (30 degree grid)');
  const hour = (() => { const d = new Date(); d.setUTCHours(Math.floor(d.getUTCHours() / 3) * 3); return d.toISOString().slice(0, 13); })(), cache = caches.default, lvk = f === 'isa' || f === 'vv' ? lv : 0;
  const key = (b) => new Request('https://gwx-cache.local/v2/' + hour + '/' + f + '/' + lvk + '/' + b[0] + '/' + b[1]);
  const got = {}, miss = [];
  await Promise.all(blocks.map(async (b) => { const r = await cache.match(key(b)); if (r) got[b.join(',')] = await r.json(); else miss.push(b); }));
  let err = null;
  if (miss.length) {
    const pts = [];
    miss.forEach((b) => { for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) { const a = b[0] + i * 5, o = b[1] + j * 5; pts.push({ b: b.join(','), i, j, a: Math.max(-89.5, Math.min(89.5, a)), o }); } });
    const vars = GWX_F[f](lv).join(','), res = {};
    for (let c = 0; c < pts.length; c += 220) {
      const part = pts.slice(c, c + 220);
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${part.map((p) => p.a).join(',')}&longitude=${part.map((p) => p.o).join(',')}&hourly=${vars}&forecast_hours=1&timezone=GMT&wind_speed_unit=kn`;
      let j = null;
      for (let tries = 0; tries < 2 && !j; tries++) {
        try { const up = await fetchT(u, 20000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
          if (up.ok) j = await up.json(); else { let why = ''; try { why = String((await up.json()).reason || ''); } catch (e) {} err = up.status === 429 ? (/hour/i.test(why) ? 'Weather limit reached for this hour, try again later' : /day/i.test(why) ? 'Weather limit reached for today' : 'Weather service is busy, try again shortly') : 'Weather service ' + up.status; if (up.status === 429) break; }
        } catch (e) { err = 'Weather service is slow, try again'; }
      }
      if (!j) break;
      if (!Array.isArray(j)) j = [j];
      j.forEach((x, k) => { const p = part[k]; if (!p) return; (res[p.b] = res[p.b] || Array(36).fill(null))[p.i * 6 + p.j] = gwxValue(f, lv, x.hourly || {}); });
    }
    miss.forEach((b) => { const k = b.join(','); if (!res[k]) return; got[k] = res[k]; const pr = cache.put(key(b), new Response(JSON.stringify(res[k]), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10800' } })); if (ctx && ctx.waitUntil) ctx.waitUntil(pr); });
    if (Object.keys(res).length === miss.length) err = null;
  }
  return json({ f, lv: lvk || null, hour: hour + ':00Z', step: 5, blocks: got, error: err }, 200, h);
}

/* openAIP vector tiles (airspaces, navaids, reporting points, airports...), proxied so the key stays on the server; cached a week */
async function oaipVector(m, env, ctx, h) {
  const [, z, x, y] = m; if (+z < 0 || +z > 16) return new Response(null, { status: 404, headers: h });
  if (!env.OPENAIP_API_KEY) return json({ error: 'openAIP key is not set on the server' }, 503, h);
  const cache = caches.default, ck = new Request('https://oaip-cache.local/v/' + z + '/' + x + '/' + y + '.pbf');
  let r = await cache.match(ck);
  if (!r) {
    const up = await fetch('https://api.tiles.openaip.net/api/data/openaip/' + z + '/' + x + '/' + y + '.pbf?apiKey=' + encodeURIComponent(env.OPENAIP_API_KEY), { headers: { 'User-Agent': 'PolarisEFB/1.0' } });
    if (up.status === 404 || up.status === 204) r = new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=604800' } });
    else if (!up.ok) return json({ error: 'openAIP tiles ' + up.status }, up.status === 401 || up.status === 403 ? 503 : 502, h);
    else r = new Response(await up.arrayBuffer(), { status: 200, headers: { 'Content-Type': 'application/x-protobuf', 'Cache-Control': 'public, max-age=604800' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
  return new Response(r.body, { status: r.status, headers: hd });
}

/* PIREPs / AIREPs for one 10x10 degree cell, last 3 h, moderate or worse turbulence / icing only. Cached 10 min. */
const PR_LV = (v) => { const t = String(v || '').toUpperCase(); if (!t || /NEG|SMTH|NIL|NONE/.test(t) && !/LGT|MOD|SEV|EXT/.test(t)) return 0; if (/EXT/.test(t)) return 4; if (/SEV/.test(t)) return 3; if (/MOD/.test(t)) return 2; if (/LGT|LT/.test(t)) return 1; return 0; };
function prParse(raw) { const r = ' ' + String(raw || '') + ' ', tb = (r.match(/\/TB\s+([^/]+)/) || [])[1], ic = (r.match(/\/IC\s+([^/]+)/) || [])[1], fl = (r.match(/\/FL\s*(\d{3})/) || [])[1], tp = (r.match(/\/TP\s+([A-Z0-9]{2,5})/) || [])[1];
  return { tb: PR_LV(tb), ic: PR_LV(ic), tbTxt: tb ? tb.trim() : '', icTxt: ic ? ic.trim() : '', fl: fl ? +fl : null, tp: tp || '' }; }
async function pirepCellRoute(cellIn, ctx, h) {
  const m = String(cellIn || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) throw new HttpError(400, 'cell=lat,lon');
  const la = +m[1], lo = +m[2]; if (la % 10 || lo % 10 || la < -90 || la > 80 || lo < -180 || lo > 170) throw new HttpError(400, 'cell must be on the 10 degree grid');
  const cache = caches.default, ck = new Request('https://pirep-cache.local/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const up = await fetch(`https://aviationweather.gov/api/data/pirep?bbox=${la},${lo},${la + 10},${lo + 10}&age=3&format=json`, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
    if (!up.ok && up.status !== 204) throw new HttpError(502, 'PIREP service ' + up.status);
    let j = []; if (up.status !== 204) { try { j = await up.json(); } catch (e) { j = []; } }
    const out = [];
    (Array.isArray(j) ? j : []).forEach((x) => {
      const raw = String(x.rawOb || x.raw_text || ''), p = prParse(raw);
      const tb = Math.max(p.tb, PR_LV(x.tbInt1), PR_LV(x.tbInt2)), ic = Math.max(p.ic, PR_LV(x.icgInt1), PR_LV(x.icgInt2));
      const lat = +x.lat, lon = +x.lon; if (!isFinite(lat) || !isFinite(lon) || (tb < 2 && ic < 2)) return;
      const fl = isFinite(+x.fltLvl) && +x.fltLvl > 0 ? +x.fltLvl : p.fl;
      out.push({ la: Math.round(lat * 100) / 100, lo: Math.round(lon * 100) / 100, fl, ac: String(x.acType || p.tp || ''), t: x.obsTime || null, tb, ic, kind: String(x.pirepType || (/^\s*[A-Z]{3,4} UUA/.test(raw) ? 'UUA' : /AIREP|ARP/.test(raw) ? 'AIREP' : 'PIREP')), raw: raw.slice(0, 300) });
    });
    r = new Response(JSON.stringify({ cell: [la, lo], reps: out.slice(0, 300) }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=180');
  return new Response(r.body, { status: 200, headers: hd });
}

/* VATSIM traffic for the EFB map. The network feed (~2 MB, renewed about every 15 s) is cut down to what the map
   shows: rows of values instead of objects, no routes or remarks (one pilot's route comes with ?cs=). The copy is
   kept until just after the feed's next renewal (its own time stamp + 16 s), not for a fixed 15 s from when it was
   fetched, so it is never a whole cycle behind; if the network is late, it is asked again after 5 s. The answer
   carries an ETag, so an EFB that already has this update gets a 304. */
let vsMem = null; // { exp, d } in this isolate
const vsExp = (d) => { const now = Date.now(), t = (Date.parse(d.upd) || now) + 16000; return t > now ? Math.min(t, now + 20000) : now + 5000; };
/* the cron triggers (wrangler.toml), told apart by event.cron in scheduled(): the live work every minute; the heavy
   refreshes once an hour, at :07 so they never meet the :00/:20/:40 runs; anything else (the 20-minute trigger) is
   the destination weather, the task emails and the AIRAC reminders */
const LIVE_CRON = '* * * * *', HOURLY_CRON = '7 * * * *';
/* Flight Watch's tracks (crew.js ltrk): with each minute's cron, a point for every Polaris flight now and 30 s later
   (the run waits in between), so each flight's whole track is kept even while nobody has Flight Watch open: a point
   every 30 s, as the four a run of the 2-minute cron gave. The first point is the ops tick's own read of the flights
   (no second fetch); the one 30 s later reads them again, when VATSIM's feed (renewed every 15 s) has moved on, so
   the network is asked twice a minute, as before. */
const TRACK_SAMPLES = 2, TRACK_EVERY = 30_000;
const trackList = (l) => ((l && l.flights) || []).filter((f) => f.cs && isFinite(f.lat) && isFinite(f.lon))
  .map((f) => ({ cs: f.cs, dep: f.dep || '', arr: f.arr || '', lat: f.lat, lon: f.lon, alt: f.alt || 0, t: f.pt || Date.now(), seed: f.trail && f.trail.length > 1 ? f.trail : undefined }));
async function trackTick(env, ctx, live) {
  for (let i = 0; i < TRACK_SAMPLES; i++) {
    if (i) await new Promise((r) => setTimeout(r, TRACK_EVERY));
    try { const add = trackList(await (i || !live ? standDeps(env, ctx).live() : live())); if (add.length) await crewCall(env, { op: 'ltrk', add }); }
    catch (e) { console.warn('[tracks]', e && e.message); }
  }
}
/* the minute's live work: the ops tick and the tracks, from one read of the flights in the air */
function liveTick(env, ctx) {
  const d = standDeps(env, ctx); let lp = null; const live = () => (lp = lp || d.live());
  return [opsTick(env, ctx, live), trackTick(env, ctx, live)];
}
let trackAt = 0; // this isolate's last point from an open Flight Watch
/* Flight Watch's answer with each flight's track from the server (when longer than what vAMSYS gives) */
async function withTracks(env, l) {
  if (!l || !l.flights || !l.flights.length) return l;
  try {
    const now = Date.now(), add = now - trackAt > 25_000 ? trackList(l) : null;
    if (add) trackAt = now;
    const { tracks } = await crewCall(env, { op: 'ltrk', add, get: l.flights.map((f) => ({ cs: f.cs, dep: f.dep, arr: f.arr })) });
    for (const f of l.flights) { const t = tracks && tracks[f.cs]; if (t && t.length > (f.trail || []).length) f.trail = t; }
  } catch (e) { console.warn('[tracks]', e && e.message); }
  return l;
}
/* every minute: the gate assignment, the OOOI times (and arrival reports) and the SIGMETs on the routes (see
   sigroute.js), from one read of the flights in the air (shared: the read the tracks use too). The SIGMETs themselves
   are read through the edge cache (5 minutes), so runs in different isolates share one download from
   aviationweather.gov; a flight hears of a SIGMET once however often this runs (sigroute:v1:sent, and aocOnce below). One after
   another, never at once (P1, Nov 2026): each of them may send AOC messages, which all go into the one AOC index
   (aoc.js), and the arrival report reads the gate log the gate assignment has just written. A step that fails is
   logged and the next one still runs. */
export async function opsTick(env, ctx, shared) {
  const d = standDeps(env, ctx); let lp = null; const live = shared || (() => (lp = lp || d.live()));
  const plan = await autoPlan(env).catch(() => null);
  const step = async (tag, fn) => { try { await fn(); } catch (e) { console.warn('[' + tag + ']', e && e.message); } };
  const once = aocOnce(env);
  if (plan) await step('stands', () => standWatch(env, { ...d, live, plan, once }));
  await step('ooo', async () => oooWatch(env, await live(), { checkins: async () => ((await crewCall(env, { op: 'ciList' })) || {}).list || [],
    arrived: plan && plan.inr ? (r) => inrJob(env, r, jobDeps(env).inr) : null }));
  if (plan && plan.sig) await step('sigroute', async () => sigRouteWatch(env, await live(), { sigmets: () => edgeCache('sigmets/v4', 300, () => sigmetRoute(), (v) => v && Array.isArray(v.sigmets) && v.sigmets.length > 0), on: true, once }));
}
/* a strongly consistent "first time?" for the cron's automatic gate and SIGMET messages (the crew object's jobClaim):
   the KV logs they keep can be a minute behind in another location, and the cron runs every minute. A claim holds
   ONCE_LEASE (10 minutes, by when every location's copy of the KV gate log and SIGMET list has the send, so a done
   mark that could not be written still causes no second message); done writes the long mark (12 h / 24 h). A send
   that failed and could not give its claim up waits only the lease. A claim the crew object does not answer is
   'busy': the flight is skipped this minute and tried the next (never sent unclaimed). done and free are tried
   three times. */
const ONCE_LEASE = 10 * 60_000;
const retry3 = async (fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 2) throw e; await new Promise((r) => setTimeout(r, 250 * (i + 1))); } } };
const aocOnce = (env) => (env.CREW ? {
  claim: async (k) => { try { const r = (await crewCall(env, { op: 'jobClaim', k, lease: ONCE_LEASE })).r; return r === 'ok' || r === 'done' ? r : 'busy'; } catch (e) { console.warn('[once] claim', k, e && e.message); return 'busy'; } },
  done: (k, ttl) => retry3(() => crewCall(env, { op: 'jobSet', k, done: true, ttl })).catch((e) => console.warn('[once] done (the claim holds)', k, e && e.message)),
  free: (k) => retry3(() => crewCall(env, { op: 'jobSet', k })).catch((e) => console.warn('[once] free (waits for the lease)', k, e && e.message)),
} : null);
/* the arrival report itself (inreport.js), sent now or by the queue's consumer (jobs.js) */
const sendInr = (env, r) => inReport(env, r, { gate: (cs, arr, rec) => arrivalGate(env, cs, arr, rec) });
/* what the queue's consumer uses (jobs.js); its once-only marks are kept in the crew object */
const jobOnce = (env) => (env.CREW ? { claim: async (k) => (await crewCall(env, { op: 'jobClaim', k })).r, done: (k) => crewCall(env, { op: 'jobSet', k, done: true }), free: (k) => crewCall(env, { op: 'jobSet', k }) } : null);
const jobDeps = (env) => ({ inr: { once: jobOnce(env), plan: () => autoPlan(env), record: (k, first) => oooRecord(env, k, first), sentBefore: (cs, since) => aocAutoSince(env, 'inr', cs, since), send: (r) => sendInr(env, r) } });
/* what the automatic stand assignment reads (see stands.js): the Polaris flights in the air as the admin's Live tab
   shows them, the VATSIM pilots, and an airport's map (stands) as the EFB already keeps it; the map is never built here */
function standDeps(env, ctx) {
  const siteDeps = { vget: (p, q) => vget(env, p, q), all: (p) => all(env, p), cached, edgeCache, configured: Boolean(env.VAMSYS_CLIENT_ID && env.VAMSYS_CLIENT_SECRET) };
  return {
    live: async () => {
      const [vs, va] = await Promise.all([vatsimFeed(ctx).catch(() => null), siteDeps.configured ? siteLive(siteDeps).catch(() => null) : Promise.resolve(null)]);
      if (!vs && !va) throw new Error('neither vAMSYS nor VATSIM answered');
      return liveFlights(vs, va);
    },
    vatsim: () => vatsimFeed(ctx),
    layout: async (icao) => { const l = env.STORE ? await env.STORE.get('layout:v11:' + icao, 'json').catch(() => null) : null; return l && l.v; },
    /* the stands held in the ops ledger (ledger.js): read soft (none if it does not answer: the hold below decides),
       held strictly (throws when it does not answer) */
    holds: hasLedger(env) ? async (icao) => ((await ledger(env, { op: 'standHolds', apt: icao }).catch((e) => { console.warn('[holds]', e && e.message); return null; })) || {}).holds || [] : null,
    hold: hasLedger(env) ? async (a) => !!(await ledger(env, { op: 'standHold', ...a })).ok : null,
  };
}
/* One read of the network's feed (vatsimFeed and vatsimStations share it): the pilots, slimmed, for the traffic
   (kept as before under vatsim-feed-cache v1), and apart from them the controllers and ATIS stations (callsign,
   frequency, their info text) for the map's ATC layer, the airport ATIS and the datalink list, so those read a small
   copy instead of the pilots'. Both are kept until just after the feed's next renewal (see vsExp). */
let stMem = null; // { exp, s } in this isolate
const ST_KEY = 'https://vatsim-stations-cache.local/v1';
async function vatsimFetch(ctx) {
  const cache = caches.default;
  const up = await fetchT('https://data.vatsim.net/v3/vatsim-data.json', 10000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' } });
  if (!up.ok) throw new HttpError(502, 'VATSIM answered HTTP ' + up.status);
  const j = await up.json(), r4 = (v) => Math.round(+v * 1e4) / 1e4, rows = [], routes = {}, det = {};
  for (const p of j.pilots || []) {
    if (!p.callsign || !isFinite(p.latitude) || !isFinite(p.longitude)) continue;
    const f = p.flight_plan || {}, cs = String(p.callsign).toUpperCase(), t = Date.parse(p.logon_time || '');
    rows.push([cs, p.cid || 0, String(p.name || '').slice(0, 60), r4(p.latitude), r4(p.longitude), Math.round(+p.altitude || 0), Math.round(+p.groundspeed || 0), Math.round(+p.heading || 0), p.transponder || '', isFinite(t) ? Math.round(t / 1000) : 0,
      f.aircraft_short || '', f.departure || '', f.arrival || '', f.altitude || '', f.flight_rules || '']);
    if (f.route) routes[cs] = String(f.route).slice(0, 2000);
    /* the rest of the flight plan and pilot details, for the one aircraft the EFB opens */
    det[cs] = { rm: String(f.remarks || '').slice(0, 1200), altn: f.alternate || '', tas: f.cruise_tas || '', dt: f.deptime || '', ete: f.enroute_time || '', fob: f.fuel_time || '', faa: f.aircraft_faa || '', acl: f.aircraft || '', rev: f.revision_id || 0, pr: p.pilot_rating ?? null, mr: p.military_rating ?? null, sv: p.server || '', qnh: p.qnh_mb || null, ass: f.assigned_transponder || '' };
  }
  /* controllers (observers too: the datalink list reads every station's info) and ATIS; text lines kept as lines */
  const txt = (t) => (Array.isArray(t) ? t.join('\n') : String(t || '')).slice(0, 4000), ctl = [], atis = [];
  for (const c of j.controllers || []) {
    if (!c.callsign) continue;
    ctl.push({ cs: String(c.callsign).toUpperCase(), cid: c.cid || 0, n: String(c.name || '').slice(0, 60), f: String(c.frequency || ''), fac: +c.facility || 0, r: +c.rating || 0, on: c.logon_time || '', x: txt(c.text_atis) });
  }
  for (const a of j.atis || []) {
    if (!a.callsign) continue;
    atis.push({ cs: String(a.callsign).toUpperCase(), cid: a.cid || 0, n: String(a.name || '').slice(0, 60), f: String(a.frequency || ''), code: a.atis_code || '', on: a.logon_time || '', upd: a.last_updated || '', x: txt(a.text_atis) });
  }
  const upd = (j.general && j.general.update_timestamp) || new Date().toISOString();
  const d = { upd, rows, routes, det }, s = { upd, ctl, atis };
  const exp = vsExp(d), ttl = Math.max(1, Math.round((exp - Date.now()) / 1000)), hd = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + ttl };
  const puts = Promise.all([cache.put(new Request('https://vatsim-feed-cache.local/v1'), new Response(JSON.stringify(d), { headers: hd })), cache.put(new Request(ST_KEY), new Response(JSON.stringify(s), { headers: hd }))]);
  if (ctx && ctx.waitUntil) ctx.waitUntil(puts); else await puts;
  vsMem = { exp, d }; stMem = { exp, s };
  return { d, s };
}
async function vatsimFeed(ctx) {
  if (vsMem && Date.now() < vsMem.exp) return vsMem.d;
  const hit = await caches.default.match(new Request('https://vatsim-feed-cache.local/v1'));
  if (hit) { const d = await hit.json(), t = Date.parse(d.upd) || 0; if (Date.now() < t + 16000) { vsMem = { exp: t + 16000, d }; return d; } }
  return (await vatsimFetch(ctx)).d;
}
/** { upd, ctl, atis }: the controllers and ATIS of the feed's latest update */
async function vatsimStations(ctx) {
  if (stMem && Date.now() < stMem.exp) return stMem.s;
  const hit = await caches.default.match(new Request(ST_KEY));
  if (hit) { const s = await hit.json(), t = Date.parse(s.upd) || 0; if (Date.now() < t + 16000) { stMem = { exp: t + 16000, s }; return s; } }
  return (await vatsimFetch(ctx)).s;
}
/* a pilot's VATSIM flying hours (the network's member statistics), kept for 6 hours */
async function vatsimHours(cid, ctx) {
  const cache = caches.default, ck = new Request('https://vatsim-stats-cache.local/v1/' + cid);
  try {
    const hit = await cache.match(ck); if (hit) return (await hit.json()).h;
    const r = await fetchT('https://api.vatsim.net/v2/members/' + cid + '/stats', 6000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
    if (!r.ok) return null; const j = await r.json(), hrs = j && isFinite(+j.pilot) ? Math.round(+j.pilot) : null;
    const res = new Response(JSON.stringify({ h: hrs }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, res)); else await cache.put(ck, res);
    return hrs;
  } catch (e) { return null; }
}
const VS_FIELDS = ['c', 'cid', 'n', 'la', 'lo', 'a', 'g', 'h', 'sq', 't', 'ac', 'dep', 'arr', 'alt', 'rules'];
async function vatsimRoute(req, url, ctx, h) {
  const d = await vatsimFeed(ctx), cs = String(url.searchParams.get('cs') || '').toUpperCase();
  if (cs) {
    const row = d.rows.find((r) => r[0] === cs), cid = row ? row[1] : 0;
    return json({ cs, route: d.routes[cs] || '', det: (d.det && d.det[cs]) || null, hours: cid ? await vatsimHours(cid, ctx) : null, upd: d.upd }, 200, h);
  }
  const etag = '"vs-' + d.upd + '"';
  if (etagIn(req).includes(etag)) return new Response(null, { status: 304, headers: { ...h, ETag: etag, 'Cache-Control': 'no-cache' } });
  return new Response(JSON.stringify({ upd: d.upd, f: VS_FIELDS, p: d.rows }), { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag } });
}
/* VATSIM controllers on the map (see vatspy.js). The index (VATSpy's FIRs, UIRs and airports, the TRACON outlines) is
   built outside the Worker, by scripts/atc-index.mjs (the "VATSIM ATC index" GitHub Action runs it every week and when
   vatspy.js changes): building it takes about 200 ms of CPU, far past the Free plan's 10 ms. It is kept in KV as
   atc:v2:lk (the callsign tables and the build's id) and atc:v2:geo:<id> / atc:v2:apt:<id> (outlines and airports,
   read as text: only what comes online is parsed, see atcOpen). An isolate keeps it for 6 hours, then reads lk again
   and the other two only when the build has changed; if a new build can't be read whole, the one it has stays.
   The answer is worked out once per update of the feed and kept at the edge for a minute, so most requests read
   neither the index nor the pilots; its ETag is a hash of what it says, the same while nobody logs on or off, so an
   EFB that has it already gets a 304. */
let atcIx = null, atcMissAt = 0; // { at, v }
const ATC_LK = 'atc:v2:lk';
async function atcIdx(env) {
  const now = Date.now(), kv = env && env.STORE;
  if (atcIx && now - atcIx.at < 6 * 3600_000) return atcIx.v;
  if (!atcIx && now - atcMissAt < 60_000) throw new HttpError(503, 'VATSIM ATC areas aren’t ready on the EFB server yet');
  const keep = () => { if (atcIx) { atcIx.at = now; return atcIx.v; } atcMissAt = now; throw new HttpError(503, 'VATSIM ATC areas aren’t ready on the EFB server yet'); };
  let lk = null;
  try { lk = kv ? await kv.get(ATC_LK, { type: 'json', cacheTtl: 300 }) : null; } catch (e) { lk = null; }
  if (!lk || !lk.id || lk.v !== 2) return keep();
  if (atcIx && atcIx.v.id === lk.id) { atcIx.at = now; return atcIx.v; }
  let geo = null, apt = null;
  try { [geo, apt] = await Promise.all([kv.get('atc:v2:geo:' + lk.id, { type: 'text', cacheTtl: 3600 }), kv.get('atc:v2:apt:' + lk.id, { type: 'text', cacheTtl: 3600 })]); } catch (e) { geo = apt = null; }
  if (!geo || !apt) return keep();
  try { atcIx = { at: now, v: atcOpen(lk, geo, apt) }; } catch (e) { console.warn('[atc index]', e && e.message); return keep(); }
  return atcIx.v;
}
let atcMem = null; // { upd, body, etag }
const etagIn = (req) => String(req.headers.get('If-None-Match') || '').split(',').map((s) => s.trim().replace(/^W\//, ''));
async function atcRoute(req, env, ctx, h) {
  const s = await vatsimStations(ctx);
  if (!atcMem || atcMem.upd !== s.upd) {
    const ck = new Request('https://vatsim-atc-cache.local/v1/' + encodeURIComponent(s.upd));
    const hit = await caches.default.match(ck);
    if (hit) atcMem = { upd: s.upd, body: await hit.text(), etag: hit.headers.get('X-Atc-Etag') || '' };
    else {
      const out = atcOnline(s, await atcIdx(env));
      const body = '{"upd":' + JSON.stringify(s.upd) + ',"h":' + JSON.stringify(out.h) + ',' + out.json.slice(1);
      atcMem = { upd: s.upd, body, etag: '"atc-' + out.h + '"' };
      const res = new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Atc-Etag': atcMem.etag } });
      if (ctx && ctx.waitUntil) ctx.waitUntil(caches.default.put(ck, res)); else await caches.default.put(ck, res);
    }
  }
  if (atcMem.etag && etagIn(req).includes(atcMem.etag)) return new Response(null, { status: 304, headers: { ...h, ETag: atcMem.etag, 'Cache-Control': 'no-cache' } });
  return new Response(atcMem.body, { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ...(atcMem.etag ? { ETag: atcMem.etag } : {}) } });
}
/* ATIS for one airport: real-world D-ATIS (atis.info, FAA airports) and VATSIM ATIS (network data feed). Cached 60-120 s. */
/* VATSIM's own events (my.vatsim.net, public), for the EFB's Calendar ("VATSIM Events"): those not over yet, slimmed
   to what the Calendar shows, kept 30 minutes */
async function vatsimEvents() {
  return cached('vatsim:events2', 1800_000, () => edgeCache('vatsim/events/v2', 1800, async () => {
    const r = await fetchT('https://my.vatsim.net/api/v2/events/latest', 20000, { headers: { Accept: 'application/json', 'User-Agent': 'PolarisEFB/1.0 (+https://koz8738.com/efb/)' } });
    if (!r.ok) throw new HttpError(502, 'VATSIM events answered HTTP ' + r.status);
    const j = await r.json(), now = Date.now(), cut = (v, n) => String(v == null ? '' : v).replace(/\r/g, '').slice(0, n);
    const events = (Array.isArray(j && j.data) ? j.data : []).filter((e) => e && Date.parse(e.end_time || e.start_time) > now - 86400_000).slice(0, 400).map((e) => ({
      id: e.id, name: cut(e.name, 120), link: /^https:\/\/my\.vatsim\.net\//.test(e.link || '') ? e.link : '', start: e.start_time, end: e.end_time,
      airports: (e.airports || []).map((a) => String((a && a.icao) || '').toUpperCase()).filter((x) => /^[A-Z0-9]{3,4}$/.test(x)).slice(0, 20),
      routes: (e.routes || []).map((x) => ({ from: String(x.departure || '').toUpperCase().slice(0, 4), to: String(x.arrival || '').toUpperCase().slice(0, 4) })).slice(0, 10),
      short: cut(e.short_description, 300), desc: cut(e.description, 1200),
      org: (e.organisers || []).map((o) => [o.division, o.subdivision].filter(Boolean).join(' ') || o.region || '').filter(Boolean).slice(0, 3),
      reg: [...new Set((e.organisers || []).map((o) => String((o && o.region) || '').toUpperCase()).filter((x) => /^[A-Z]{2,6}$/.test(x)))] }));
    return { events, at: new Date().toISOString() };
  }, (v) => v && v.events && v.events.length));
}
async function fetchT(u, ms, init) { const ac = new AbortController(), tm = setTimeout(() => ac.abort(), ms); try { return await fetch(u, { ...(init || {}), signal: ac.signal }); } finally { clearTimeout(tm); } }
/* every VATSIM ATIS, from the same read of the feed as the traffic (vatsimStations) */
async function vatsimAtisAll(ctx) {
  const d = await vatsimStations(ctx);
  const list = (d.atis || []).map((a) => ({ cs: a.cs, f: a.f, code: a.code || '', text: String(a.x || '').replace(/\n/g, ' '), since: a.on || null, upd: a.upd || null }));
  return { at: d.upd, list };
}
/* ---- datalink (DCL/PDC and CPDLC) offered by VATSIM controllers ----
   VATSIM has no datalink of its own: controllers who offer it use Hoppie's ACARS network and say so in their
   controller info or ATIS ("DCL AVBL LOGON EDDF", "CPDLC LOGON EDYY"). Those lines are public; this reads them from
   the VATSIM feed (no Hoppie account involved) and returns each station that mentions datalink, what it offers and
   the logon code when one is given. */
const DL_STOP = new Set(['WITH', 'CODE', 'ONLY', 'FROM', 'THIS', 'OVER', 'VOICE', 'WHEN', 'HTTP', 'HTTPS', 'AVBL', 'AVAIL', 'USING', 'VIA', 'PLEASE', 'PLZ', 'THEN', 'INFO', 'FREQ', 'CTOT', 'TSAT', 'TOBT', 'CPDLC', 'HOPPIE', 'ACARS', 'LOGON', 'REQUEST', 'STATION', 'UNIT', 'FULL', 'OPEN', 'ALSO', 'INOP', 'TEXT', 'SEND', 'DATA', 'LINK', 'NONE', 'NOT', 'VATSIM', 'IVAO', 'EXPECT', 'ALL', 'FOR', 'AND', 'THE', 'DEP', 'ARR', 'GND', 'TWR', 'APP', 'CTR', 'DEL']);
export function datalinkOf(text) {
  const t = ' ' + String(text || '').toUpperCase().replace(/[^A-Z0-9:=\/\-\s.,()]/g, ' ').replace(/\s+/g, ' ') + ' ';
  const kind = [];
  if (/\b(DCL|PDC)\b|DATA ?LINK CLEARANCE|PRE ?-?DEP(ARTURE)? CLEARANCE|DEPARTURE CLEARANCE VIA|CLEARANCE VIA (HOPPIE|DATALINK|ACARS)/.test(t)) kind.push('DCL');
  if (/\bCPDLC\b/.test(t)) kind.push('CPDLC');
  if (!kind.length) return null;
  let code = '';
  const pats = [/\b(?:LOGON|LOG ON|LOGIN)\s*(?:CODE|TO|STATION|UNIT|WITH|AT)?\s*(?:IS|TO)?\s*[:=\-]?\s*([A-Z]{4})\b/g, /\b(?:STATION|UNIT)\s*(?:CODE|ID)?\s*(?:IS)?\s*[:=\-]?\s*([A-Z]{4})\b/g, /\b(?:DCL|PDC|CPDLC)\b[^.]{0,24}?\bUSE\s+([A-Z]{4})\b/g, /\b(?:DCL|PDC|CPDLC)\s*(?:AVBL|AVAILABLE|AVAIL)?\s*(?:VIA HOPPIE)?\s*[:=\-]\s*([A-Z]{4})\b/g, /\b([A-Z]{4})\s*(?:FOR\s*)?(?:DCL|PDC)\b/g];
  for (const re of pats) { let m; while ((m = re.exec(t))) { if (!DL_STOP.has(m[1])) { code = m[1]; break; } } if (code) break; }
  return { kind, code };
}
/* from the same read of the feed as the traffic (vatsimStations), worked out once per update in this isolate */
let dlMem = null; // { upd, res }
async function datalinkRoute(ctx) {
  const d = await vatsimStations(ctx);
  if (dlMem && dlMem.upd === d.upd) return dlMem.res;
  const out = [];
  const add = (c, isAtis) => {
    const text = String(c.x || '').replace(/\n/g, ' ');
    const dl = datalinkOf(text); if (!dl) return;
    const cs = c.cs, fac = cs.split('_').pop();
    out.push({ cs, f: c.f || '', fac: isAtis ? 'ATIS' : fac, kind: dl.kind, code: dl.code, text: text.replace(/\s+/g, ' ').slice(0, 400) });
  };
  for (const c of d.ctl || []) add(c, false);
  for (const a of d.atis || []) add(a, true);
  const res = { at: d.upd || null, stations: out };
  dlMem = { upd: d.upd, res };
  return res;
}
async function datisReal(icao, ctx) {
  const cache = caches.default, ck = new Request('https://datis-cache.local/' + icao);
  let r = await cache.match(ck); if (r) return await r.json();
  const up = await fetchT('https://atis.info/api/' + icao, 8000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
  let j = null; try { j = await up.json(); } catch (e) { j = null; }
  if (!up.ok && up.status !== 404 && !(j && j.error)) throw new Error('D-ATIS ' + up.status);
  const list = Array.isArray(j) ? j.map((a) => ({ type: a.type || 'combined', code: a.code || '', text: a.datis || '', time: a.time || '', upd: a.updatedAt || null })) : [];
  const res = new Response(JSON.stringify(list), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' } });
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, res)); else await cache.put(ck, res);
  return list;
}
async function atisRoute(icaoIn, ctx, h) {
  const icao = String(icaoIn || '').toUpperCase(); if (!/^[A-Z0-9]{3,4}$/.test(icao)) throw new HttpError(400, 'icao is required');
  const [re, va] = await Promise.allSettled([datisReal(icao, ctx), vatsimAtisAll(ctx)]);
  const vat = va.status === 'fulfilled' ? va.value.list.filter((a) => a.cs === icao + '_ATIS' || new RegExp('^' + icao + '_[A-Z0-9]+_ATIS$').test(a.cs)) : [];
  return json({ icao, real: re.status === 'fulfilled' ? re.value : [], realErr: re.status === 'rejected' ? String(re.reason && re.reason.message || re.reason) : null,
    vatsim: vat, vatsimErr: va.status === 'rejected' ? String(va.reason && va.reason.message || va.reason) : null }, 200, { ...h, 'Cache-Control': 'public, max-age=60' });
}

/* IANA time zone for a position (Open-Meteo timezone=auto), cached at the edge for 30 days. Used for local sun times. */
async function tzRoute(url, ctx, h) {
  const la = Math.round(+url.searchParams.get('lat') * 10) / 10, lo = Math.round(+url.searchParams.get('lon') * 10) / 10;
  if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) throw new HttpError(400, 'lat and lon are required');
  const cache = caches.default, ck = new Request('https://tz-cache.local/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const up = await fetchT(`https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&timezone=auto&forecast_days=1&daily=sunrise`, 10000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } });
    if (!up.ok) throw new HttpError(502, 'Time zone service ' + up.status);
    const j = await up.json();
    if (!j || !j.timezone) throw new HttpError(502, 'No time zone');
    r = new Response(JSON.stringify({ tz: j.timezone }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=2592000' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Model forecast for the Weather app (Open-Meteo, free for non-commercial use): 48 h hourly + 7 days, in the airport's local time. Cached 30 min. */
async function fcRoute(url, ctx, h) {
  const la = Math.round(+url.searchParams.get('lat') * 10) / 10, lo = Math.round(+url.searchParams.get('lon') * 10) / 10;
  if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) throw new HttpError(400, 'lat and lon are required');
  const slot = Math.floor(Date.now() / 1800000);
  const cache = caches.default, ck = new Request('https://fc2-cache.local/' + slot + '/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&timezone=auto&forecast_days=7&wind_speed_unit=kn`
      + '&hourly=temperature_2m,relative_humidity_2m,weather_code,precipitation_probability,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,cloud_cover_low,is_day'
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max';
    let up; try { up = await fetchT(u, 12000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } }); } catch (e) { throw new HttpError(504, 'Forecast service is slow right now'); }
    if (!up.ok) throw new HttpError(502, 'Forecast service ' + up.status);
    const j = await up.json(), H = j.hourly || {}, D = j.daily || {}, off = +j.utc_offset_seconds || 0;
    const now = Date.now(), hours = [];
    (H.time || []).forEach((t, i) => { const ms = Date.parse(t + 'Z') - off * 1000; if (ms < now - 3600000 || hours.length >= 48) return;
      hours.push({ t: new Date(ms).toISOString().slice(0, 13) + ':00Z', temp: H.temperature_2m[i], rh: H.relative_humidity_2m[i], code: H.weather_code[i], pop: H.precipitation_probability[i], wd: H.wind_direction_10m[i], ws: H.wind_speed_10m[i], wg: H.wind_gusts_10m[i], vis: H.visibility[i], low: H.cloud_cover_low[i], day: H.is_day[i] }); });
    const days = (D.time || []).map((d, i) => ({ d, code: D.weather_code[i], hi: D.temperature_2m_max[i], lo: D.temperature_2m_min[i], pop: D.precipitation_probability_max[i], ws: D.wind_speed_10m_max[i], wg: D.wind_gusts_10m_max[i] }));
    r = new Response(JSON.stringify({ tz: j.timezone || null, tzAbbr: j.timezone_abbreviation || '', off, hours, days }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=1800' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=600');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Vector IFR enroute data (FAA AIS open data, public domain;: ATS routes, designated points, NAVAIDs) for one cell.
   lv=L: 4-degree cells, low-altitude chart items; lv=H: 8-degree cells, high-altitude chart items. Cached 7 days at the edge. */
const AIS_FS = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/ArcGIS/rest/services/';
async function aisQuery(svc, where, fields, env4, maxPages, extra) {
  const out = [];
  for (let page = 0; page < (maxPages || 4); page++) {
    const q = new URLSearchParams({ where, outFields: fields, geometry: env4.join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outSR: '4326', geometryPrecision: '5', resultOffset: String(page * 2000), resultRecordCount: '2000', f: 'geojson', ...(extra || {}) });
    /* the FAA service rate-limits bursts: back off and try again a few times */
    let j = null;
    for (let tr = 0; tr < 4; tr++) {
      if (tr) await new Promise((res) => setTimeout(res, 900 * tr + Math.random() * 400));
      let r; try { r = await fetchT(AIS_FS + svc + '/FeatureServer/0/query?' + q.toString(), 15000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json' } }); } catch (e) { if (tr === 3) throw new Error('FAA AIS ' + svc + ' timed out'); continue; }
      if (r.status === 429 || r.status >= 500) { if (tr === 3) throw new Error('FAA AIS ' + svc + ' ' + r.status); continue; }
      if (!r.ok) throw new Error('FAA AIS ' + svc + ' ' + r.status);
      j = await r.json();
      if (j.error) { if (/too many|rate|busy/i.test(j.error.message || '') && tr < 3) { j = null; continue; } throw new Error('FAA AIS ' + svc + ': ' + (j.error.message || 'error')); }
      break;
    }
    if (!j) throw new Error('FAA AIS ' + svc + ' is busy, try again');
    (j.features || []).forEach((f) => out.push(f));
    if (!j.exceededTransferLimit && !(j.properties && j.properties.exceededTransferLimit)) break;
  }
  return out;
}
const aisV = (v) => (v == null || +v >= 99999 ? null : +v);
/* AIP ROC's named points around an airport (ENR 4.4 and 4.1 of the eAIP, and the airport's own AD 2 page), free
   like its charts: { icao, cycle, arp, pts: [[name, lat, lon]] } */
async function twFixes(icao, env, ctx) {
  const { cur: ed } = await twEdition(), base = TW_EAIP + twEnc(ed.folder) + '/eAIP/';
  const page = async (f) => { const r = await fetch(base + twEnc(f), { headers: TW_UA, cf: { cacheTtl: 86400, cacheEverything: true } }); return r.ok ? r.text() : ''; };
  const enr = await kvStore(env, ctx, 'twfix:v1:' + ed.id, 30 * 86400_000, async () => {
    const menu = await page('menu.html'), pts = [], files = [];
    for (const n of ['4\\.4', '4\\.1']) { const m = menu.match(new RegExp("href\\s*=\\s*'(RC-ENR " + n + "[^']*?-en-GB\\.html)")); if (m) files.push(twEntities(m[1])); }
    for (const f of files) { try { pts.push(...eaPoints(await page(f))); } catch (e) { /* the other page still counts */ } }
    return { pts, files };
  }, (v) => v && v.pts && v.pts.length > 20);
  const ad = await kvStore(env, ctx, 'twfixad:v1:' + ed.id + ':' + icao, 30 * 86400_000, async () => {
    const a = (await twMenu(env, ctx, ed))[icao]; if (!a) return { arp: null, pts: [] };
    const t = await page(a.file); return { arp: eaArp(t), pts: eaPoints(t) };
  }, (v) => v && v.arp);
  const arp = ad.arp, near = arp ? (enr.pts || []).filter((p) => eaKm(arp[0], arp[1], p[1], p[2]) <= 300) : [];
  return { icao, cycle: ed.id, arp, pts: [...(ad.pts || []), ...near] };
}

/* named points near an airport for lining its charts up: the eAIP's for Hong Kong, Singapore, the UK and Norway;
   AIP China's and Japan's around the airport; signed in, like the charts. Any airport gets its position (arp) */
async function chartFixes(ic, url, me, env, ctx) {
  if (/^RC[A-Z]{2}$/.test(ic)) return twFixes(ic, env, ctx);
  if (eaRegion(ic)) return eaFixes(ic, env, me, eaDeps(env, ctx));
  /* elsewhere the airport's own position is what the EFB sends, or the weather service's */
  let la = parseFloat(url.searchParams.get('lat')), lo = parseFloat(url.searchParams.get('lon'));
  if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
    const a = await airportRoute(ic, ctx).then((j) => j && j.airport).catch(() => null);
    la = a ? +a.lat : NaN; lo = a ? +a.lon : NaN;
  }
  const arp = isFinite(la) && isFinite(lo) && (la || lo) ? [+la.toFixed(5), +lo.toFixed(5)] : null;
  if (!/^(R[JO]|Z)[A-Z]{2,3}$/.test(ic)) return { icao: ic, arp, pts: [] };
  if (!me) return { icao: ic, arp, signin: true, pts: [] };
  return { icao: ic, arp, pts: arp ? await aipPoints(env, arp[0], arp[1], 300) : [] };
}

async function ifrRoute(url, ctx, h) {
  const lv = url.searchParams.get('lv') === 'H' ? 'H' : 'L', sz = lv === 'H' ? 8 : 4;
  const m = String(url.searchParams.get('cell') || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) throw new HttpError(400, 'cell=lat,lon');
  const la = +m[1], lo = +m[2]; if (la % sz || lo % sz || la < -90 || la >= 90 || lo < -180 || lo >= 180) throw new HttpError(400, 'cell must be on the ' + sz + ' degree grid');
  const cache = caches.default, ck = new Request('https://ifr-cache.local/v2/' + lv + '/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const env4 = [lo, la, lo + sz, la + sz], fl = lv === 'H' ? '(US_HIGH=1 OR AK_HIGH=1)' : '(US_LOW=1 OR AK_LOW=1)';
    /* one query at a time: the FAA service throttles parallel bursts */
    const rt = await aisQuery('ATS_Route', fl, 'OBJECTID,IDENT,TYPE_CODE,LEVEL_,MEA_E_VAL,MEA_W_VAL,MOCA_VAL,NMAGTRK,NREVMAGTRK,LENGTH_VAL', env4, 4);
    const pt = await aisQuery('DesignatedPoints', fl, 'OBJECTID,IDENT,TYPE_CODE,REPATC', env4, 4);
    const nv = await aisQuery('NAVAIDSystem', fl, 'OBJECTID,GLOBAL_ID,IDENT,NAME_TXT,CLASS_TXT,TYPE_CODE', env4, 1);
    /* frequencies live on the components (VOR, DME, TACAN, NDB), joined by NAVSYS_ID; prefer the VOR or NDB one */
    const fq = {};
    try { (await aisQuery('NavaidComponents', fl, 'NAVSYS_ID,FREQUENCY,NAV_TYPE', env4, 2)).forEach((f) => { const p = f.properties || {}; if (!p.NAVSYS_ID || p.FREQUENCY == null) return; const rank = p.NAV_TYPE === 3 || p.NAV_TYPE === 1 ? 2 : 1; const cur = fq[p.NAVSYS_ID];
      if (!cur || rank > cur.r) fq[p.NAVSYS_ID] = { r: rank, f: p.NAV_TYPE === 1 ? String(Math.round(+p.FREQUENCY)) : (+p.FREQUENCY).toFixed(Math.round(+p.FREQUENCY * 100) % 10 ? 2 : 1) }; }); } catch (e) {}
    const routes = rt.filter((f) => f.geometry && f.geometry.coordinates).map((f) => { const p = f.properties || {}; const g = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
      return [p.OBJECTID, p.IDENT || '', p.TYPE_CODE || '', aisV(p.MEA_E_VAL), aisV(p.MEA_W_VAL), aisV(p.MOCA_VAL), aisV(p.NMAGTRK), aisV(p.NREVMAGTRK), p.LENGTH_VAL != null ? Math.round(+p.LENGTH_VAL) : null, g]; });
    const fixes = pt.filter((f) => f.geometry && f.geometry.coordinates).map((f) => { const p = f.properties || {}, c = f.geometry.coordinates; return [p.OBJECTID, p.IDENT || '', +c[0].toFixed(5), +c[1].toFixed(5), p.REPATC === 'C' ? 1 : 0]; });
    const navs = nv.filter((f) => f.geometry && f.geometry.coordinates).map((f) => { const p = f.properties || {}, c = f.geometry.coordinates; return [p.OBJECTID, p.IDENT || '', p.NAME_TXT || '', p.CLASS_TXT || '', +c[0].toFixed(5), +c[1].toFixed(5), (fq[p.GLOBAL_ID] && fq[p.GLOBAL_ID].f) || '']; });
    r = new Response(JSON.stringify({ lv, cell: [la, lo], routes, fixes, navs }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Vector VFR sectional data (FAA AIS open data, US only) for one 4-degree cell: class B/C/D/E airspace, special use
   airspace, airports with their runways, VFR waypoints and obstacles 200 ft AGL and taller. Airspace comes generalised
   to about 40 m, which is far finer than a sectional draws it. Cached 7 days at the edge. */
function vfrPolys(g, q) {
  if (!g) return [];
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  const area = (r) => { let s = 0; for (let i = 0; i < r.length - 1; i++) s += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]; return s / 2; };
  const k = Math.pow(10, q);
  /* exterior rings counter-clockwise, holes clockwise: then the inside of the airspace is always on the left of a
     boundary line, which the app uses to put the shaded band of class E on the inside */
  return polys.map((rings) => rings.map((r, i) => { let rr = r.map((p) => [Math.round(p[0] * k) / k, Math.round(p[1] * k) / k]); const a = area(rr); if ((i === 0 && a < 0) || (i > 0 && a > 0)) rr = rr.reverse(); return rr; }));
}
/* a point well inside a polygon for its label: a coarse search for the spot farthest from every edge, refined twice */
function vfrLabelPt(polys) {
  if (!polys.length) return null;
  const areaOf = (r) => { let s = 0; for (let i = 0; i < r.length - 1; i++) s += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]; return Math.abs(s / 2); };
  const P = polys.slice().sort((a, b) => areaOf(b[0]) - areaOf(a[0]))[0]; if (!P || !P[0] || P[0].length < 4) return null;
  const c = Math.cos(P[0][0][1] * Math.PI / 180);
  const inside = (x, y) => { let n = false; for (const r of P) for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[i], b = r[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) n = !n; } return n; };
  const dist = (x, y) => { let m = 1e9; for (const r of P) for (let i = 1; i < r.length; i++) { const a = r[i - 1], b = r[i], vx = (b[0] - a[0]) * c, vy = b[1] - a[1], L = vx * vx + vy * vy; let t = L ? (((x - a[0]) * c) * vx + (y - a[1]) * vy) / L : 0; t = t < 0 ? 0 : t > 1 ? 1 : t; const dx = (a[0] - x) * c + t * vx, dy = a[1] - y + t * vy, d = dx * dx + dy * dy; if (d < m) m = d; } return Math.sqrt(m); };
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; P[0].forEach((p) => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; });
  let best = null, bd = -1, sx = (x1 - x0), sy = (y1 - y0), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  for (let it = 0; it < 3; it++) {
    const n = it ? 7 : 14;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) { const x = cx - sx / 2 + sx * i / n, y = cy - sy / 2 + sy * j / n; if (!inside(x, y)) continue; const d = dist(x, y); if (d > bd) { bd = d; best = [x, y]; } }
    if (!best) return null; cx = best[0]; cy = best[1]; sx /= 4; sy /= 4;
  }
  return [Math.round(best[0] * 1e4) / 1e4, Math.round(best[1] * 1e4) / 1e4];
}
async function vfrRoute(url, ctx, h) {
  const sz = 4, m = String(url.searchParams.get('cell') || '').match(/^(-?\d{1,2}),(-?\d{1,3})$/); if (!m) throw new HttpError(400, 'cell=lat,lon');
  const la = +m[1], lo = +m[2]; if (la % sz || lo % sz || la < -90 || la >= 90 || lo < -180 || lo >= 180) throw new HttpError(400, 'cell must be on the 4 degree grid');
  const cache = caches.default, ck = new Request('https://vfr-cache.local/v1/' + la + '/' + lo);
  let r = await cache.match(ck);
  if (!r) {
    const env4 = [lo, la, lo + sz, la + sz], gen = { maxAllowableOffset: '0.0004', geometryPrecision: '4' };
    const fv = (v) => (v == null || +v <= -9000 || +v >= 99999 ? null : +v);
    /* one query at a time: the FAA service throttles parallel bursts */
    const asF = await aisQuery('Class_Airspace', "CLASS IN ('B','C','D') OR LOCAL_TYPE IN ('CLASS_E2','CLASS_E3','CLASS_E4','MODE C') OR (LOCAL_TYPE IN ('CLASS_E5','CLASS_E6') AND LOWER_CODE='SFC' AND LOWER_VAL IN (700,1200))",
      'OBJECTID,IDENT,NAME,CLASS,LOCAL_TYPE,LOWER_VAL,LOWER_CODE,UPPER_VAL,UPPER_CODE', env4, 4, gen);
    const suF = await aisQuery('Special_Use_Airspace', '1=1', 'OBJECTID,NAME,TYPE_CODE,LOWER_VAL,LOWER_CODE,UPPER_VAL,UPPER_CODE', env4, 2, gen);
    const apF = await aisQuery('US_Airport', "OPERSTATUS='OPERATIONAL' AND TYPE_CODE IN ('AD','SP')", 'GLOBAL_ID,IDENT,ICAO_ID,NAME,ELEVATION,TYPE_CODE,PRIVATEUSE,MIL_CODE', env4, 3, { geometryPrecision: '5' });
    const rwF = await aisQuery('Runways', '1=1', 'AIRPORT_ID,DESIGNATOR,LENGTH,WIDTH,COMP_CODE,LIGHTACTV,LIGHTINTNS', env4, 4, { maxAllowableOffset: '0.00002', geometryPrecision: '5' });
    let vpF = [], obF = [];
    try { vpF = await aisQuery('DesignatedPoints', "IDENT LIKE 'VP%'", 'IDENT', env4, 1, { geometryPrecision: '5' }); } catch (e) {}
    try { obF = await aisQuery('Digital_Obstacle_File', 'AGL>=200', 'AGL,AMSL,Lighting', env4, 4, { geometryPrecision: '4' }); } catch (e) {}
    const lt = (p) => { const L = String(p.LOCAL_TYPE || ''); return L === 'MODE C' ? 'MC' : /^CLASS_E(\d)/.test(L) ? 'E' + L.slice(7) : String(p.CLASS || L.slice(6) || '?'); };
    const twr = new Set();
    const as = asF.filter((f) => f.geometry).map((f) => { const p = f.properties || {}, k = lt(p), polys = vfrPolys(f.geometry, 4); if (/^[BCD]$/.test(k) && p.IDENT) twr.add(p.IDENT);
      return [p.OBJECTID, k, fv(p.LOWER_VAL), p.LOWER_CODE || '', fv(p.UPPER_VAL), p.UPPER_CODE || '', p.NAME || '', p.IDENT || '', /^[BCD]$/.test(k) ? vfrLabelPt(polys) : null, polys]; });
    const sua = suF.filter((f) => f.geometry).map((f) => { const p = f.properties || {}, polys = vfrPolys(f.geometry, 4);
      return [p.OBJECTID, p.TYPE_CODE || '', p.NAME || '', fv(p.LOWER_VAL), p.LOWER_CODE || '', fv(p.UPPER_VAL), p.UPPER_CODE || '', vfrLabelPt(polys), polys]; });
    /* runways, grouped by airport: longest length, hard surface, lighting and the heading of the longest one */
    const byApt = {}, rwys = [];
    const brg = (a, b) => { const r = Math.PI / 180, y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r), x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r); return (Math.atan2(y, x) / r + 360) % 180; };
    rwF.forEach((f) => { const p = f.properties || {}; if (!p.AIRPORT_ID || /^H/i.test(p.DESIGNATOR || '')) return; const comp = String(p.COMP_CODE || '').toUpperCase(); if (/WATER/.test(comp)) return;
      const polys = vfrPolys(f.geometry, 5), ring = polys[0] && polys[0][0]; const len = +p.LENGTH || 0;
      const A = byApt[p.AIRPORT_ID] || (byApt[p.AIRPORT_ID] = { len: 0, hard: 0, lit: 0, brg: null, rw: [] });
      const hard = /ASPH|CONC|PEM|BIT|BRICK|TRTD/.test(comp) ? 1 : 0, lit = p.LIGHTINTNS && !/NONE/i.test(p.LIGHTINTNS) ? 1 : 0;
      if (lit) A.lit = 1; if (hard && len >= 1500) A.hard = 1;
      if (ring && len > A.len) { let a = ring[0], b = ring[1], best = -1; for (let i = 0; i < ring.length; i++) for (let j = i + 1; j < ring.length; j++) { const d = (ring[i][0] - ring[j][0]) ** 2 + (ring[i][1] - ring[j][1]) ** 2; if (d > best) { best = d; a = ring[i]; b = ring[j]; } } A.brg = Math.round(brg(a, b)); }
      if (len > A.len) A.len = len; if (ring) A.rw.push(ring); });
    const apts = apF.filter((f) => f.geometry && f.geometry.coordinates).map((f) => { const p = f.properties || {}, c = f.geometry.coordinates, A = byApt[p.GLOBAL_ID] || { len: 0, hard: 0, lit: 0, brg: null, rw: [] };
      const id = p.IDENT || ''; A.rw.forEach((rg) => rwys.push([id, rg]));
      return [id, p.ICAO_ID || '', p.NAME || '', +c[0].toFixed(5), +c[1].toFixed(5), p.ELEVATION != null ? Math.round(+p.ELEVATION) : null, p.TYPE_CODE || 'AD', +p.PRIVATEUSE ? 1 : 0, /MIL/.test(p.MIL_CODE || '') ? 1 : 0, twr.has(id) ? 1 : 0, A.len, A.hard, A.lit, A.brg]; });
    const vps = vpF.filter((f) => f.geometry && f.geometry.coordinates).map((f) => [(f.properties || {}).IDENT || '', +f.geometry.coordinates[0].toFixed(5), +f.geometry.coordinates[1].toFixed(5)]);
    const obs = obF.filter((f) => f.geometry && f.geometry.coordinates).map((f) => { const p = f.properties || {}; return [+f.geometry.coordinates[0].toFixed(4), +f.geometry.coordinates[1].toFixed(4), Math.round(+p.AGL || 0), Math.round(+p.AMSL || 0), /^[NU]?$/.test(String(p.Lighting || '').trim()) ? 0 : 1]; });
    r = new Response(JSON.stringify({ cell: [la, lo], as, sua, apts, rwys, vps, obs }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Airways for the route editor (FAA AIS, US only).
   ?at=lat,lon  -> the airways that pass through that point
   ?id=J84      -> the whole airway as ordered chains of named points, with each leg's MEA. Cached 7 days. */
async function aisPost(svc, params) {
  for (let tr = 0; tr < 4; tr++) {
    if (tr) await new Promise((res) => setTimeout(res, 900 * tr + Math.random() * 400));
    let r; try { r = await fetchT(AIS_FS + svc + '/FeatureServer/0/query', 15000, { method: 'POST', headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)', Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() }); } catch (e) { if (tr === 3) throw new Error('FAA AIS ' + svc + ' timed out'); continue; }
    if (r.status === 429 || r.status >= 500) { if (tr === 3) throw new Error('FAA AIS ' + svc + ' ' + r.status); continue; }
    if (!r.ok) throw new Error('FAA AIS ' + svc + ' ' + r.status);
    const j = await r.json();
    if (j.error) { if (/too many|rate|busy/i.test(j.error.message || '') && tr < 3) continue; throw new Error('FAA AIS ' + svc + ': ' + (j.error.message || 'error')); }
    return j;
  }
  throw new Error('FAA AIS ' + svc + ' is busy, try again');
}
async function awyRoute(url, ctx, h) {
  const at = url.searchParams.get('at'), id = String(url.searchParams.get('id') || '').toUpperCase();
  const cache = caches.default;
  if (at) {
    const m = at.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/); if (!m) throw new HttpError(400, 'at=lat,lon');
    const la = Math.round(+m[1] * 1000) / 1000, lo = Math.round(+m[2] * 1000) / 1000, e = 0.004;
    const ck = new Request('https://awy-at.local/v1/' + la + '/' + lo);
    let r = await cache.match(ck);
    if (!r) {
      const j = await aisPost('ATS_Route', { where: '1=1', outFields: 'IDENT,LEVEL_', geometry: [lo - e, la - e, lo + e, la + e].join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', returnGeometry: 'false', returnDistinctValues: 'true', f: 'json' });
      const seen = {}, list = [];
      (j.features || []).forEach((f) => { const a = f.attributes || {}; if (!a.IDENT) return; const k = a.IDENT; if (!seen[k]) { seen[k] = { id: k, lv: a.LEVEL_ || '' }; list.push(seen[k]); } else if (seen[k].lv !== a.LEVEL_) seen[k].lv = 'B'; });
      list.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
      r = new Response(JSON.stringify({ at: [la, lo], airways: list }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
      if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
    }
    const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
    return new Response(r.body, { status: 200, headers: hd });
  }
  if (!/^[A-Z]{1,2}\d{1,4}[A-Z]?$/.test(id)) throw new HttpError(400, 'id=airway, for example J84');
  const ck = new Request('https://awy-id.local/v1/' + id);
  let r = await cache.match(ck);
  if (!r) {
    const segs = [];
    for (let page = 0; page < 5; page++) {
      const j = await aisPost('ATS_Route', { where: "IDENT='" + id + "'", outFields: 'OBJECTID,STARTPT_ID,ENDPT_ID,MEA_E_VAL,MEA_W_VAL,LEVEL_', returnGeometry: 'true', outSR: '4326', geometryPrecision: '6', resultOffset: String(page * 2000), resultRecordCount: '2000', f: 'json' });
      (j.features || []).forEach((f) => { const a = f.attributes || {}, g = f.geometry && f.geometry.paths; if (!g || !g.length || !a.STARTPT_ID || !a.ENDPT_ID) return; const p0 = g[0][0], pl = g[g.length - 1][g[g.length - 1].length - 1];
        segs.push({ s: a.STARTPT_ID, e: a.ENDPT_ID, ps: [p0[1], p0[0]], pe: [pl[1], pl[0]], mea: [aisV(a.MEA_E_VAL), aisV(a.MEA_W_VAL)].filter((v) => v != null).join('/'), lv: a.LEVEL_ || '' }); });
      if (!j.exceededTransferLimit) break;
    }
    /* names for the points: designated points first, then NAVAIDs */
    const ids = [...new Set(segs.flatMap((x) => [x.s, x.e]))], names = {};
    for (const [svc, fld] of [['DesignatedPoints', 'IDENT'], ['NAVAIDSystem', 'IDENT']]) {
      const left = ids.filter((x) => !names[x]);
      for (let i = 0; i < left.length; i += 150) {
        const part = left.slice(i, i + 150);
        const j = await aisPost(svc, { where: 'GLOBAL_ID IN (' + part.map((x) => "'" + x.replace(/'/g, '') + "'").join(',') + ')', outFields: 'GLOBAL_ID,' + fld, returnGeometry: 'false', f: 'json' });
        (j.features || []).forEach((f) => { const a = f.attributes || {}; if (a.GLOBAL_ID) names[a.GLOBAL_ID] = { n: a[fld], k: svc === 'NAVAIDSystem' ? 'nav' : 'fix' }; });
      }
    }
    /* walk the segments into chains (an airway can have gaps) */
    const pos = {}, adj = {};
    segs.forEach((x, i) => { pos[x.s] = x.ps; pos[x.e] = x.pe; (adj[x.s] = adj[x.s] || []).push(i); (adj[x.e] = adj[x.e] || []).push(i); });
    const used = new Set(), chains = [];
    const ends = Object.keys(adj).filter((k) => adj[k].length === 1);
    const walk = (start) => { const ch = [start], legs = []; let cur = start;
      for (;;) { const nx = (adj[cur] || []).find((i) => !used.has(i)); if (nx == null) break; used.add(nx); const x = segs[nx]; cur = x.s === cur ? x.e : x.s; ch.push(cur); legs.push(x.mea); }
      return { ch, legs }; };
    ends.forEach((k) => { if ((adj[k] || []).some((i) => !used.has(i))) chains.push(walk(k)); });
    Object.keys(adj).forEach((k) => { if ((adj[k] || []).some((i) => !used.has(i))) chains.push(walk(k)); });
    const out = chains.filter((c) => c.ch.length > 1).map((c) => ({ pts: c.ch.map((k) => { const p = pos[k], nm = names[k]; return [nm ? nm.n : '', +p[0].toFixed(6), +p[1].toFixed(6), nm ? nm.k : '']; }), mea: c.legs }));
    r = new Response(JSON.stringify({ id, chains: out }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(ck, r.clone())); else await cache.put(ck, r.clone());
  }
  const hd = new Headers(r.headers); for (const [k, v] of Object.entries(h)) hd.set(k, v); hd.set('Cache-Control', 'public, max-age=86400');
  return new Response(r.body, { status: 200, headers: hd });
}

/* Shared chart alignment: when a pilot lines a chart up on the map, everyone gets it. Kept in KV per airport,
   chart name and page. Writes come only from the EFB's own site, carry the pilot's vAMSYS username (checked once the
   vAMSYS keys are set), are range-checked, must sit near the airport, and keep the five before them for undo. */
async function ovgeoRoute(req, url, env, h) {
  const kv = env && env.STORE; if (!kv) throw new HttpError(503, 'Storage is not set up');
  const keyOf = (icao, name, page) => 'ovgeo:v1:' + icao + ':' + String(name).toUpperCase().replace(/\s+/g, ' ').trim().slice(0, 80) + ':' + page;
  if (req.method === 'GET') {
    const icao = String(url.searchParams.get('icao') || '').toUpperCase(), name = url.searchParams.get('name') || '', page = +url.searchParams.get('page') || 1;
    if (!/^[A-Z0-9]{3,4}$/.test(icao) || !name) throw new HttpError(400, 'icao and name are required');
    const v = await kv.get(keyOf(icao, name, page), 'json').catch(() => null);
    /* The session only decides how to credit the editor. A public chart still loads during a KV outage. */
    let viewer = null;
    try { viewer = await sessionOf(req, env); } catch (e) { if (!(e instanceof RecUnavailable)) throw e; }
    return json({ geo: ovgeoPub(v, viewer) }, 200, { ...h, Vary: 'Origin, Authorization' });
  }
  const origin = req.headers.get('Origin') || '', allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim());
  if (!allowed.includes(origin)) throw new HttpError(403, 'Not allowed');
  let b; try { b = JSON.parse(await req.text()); } catch (e) { throw new HttpError(400, 'Bad body'); }
  const icao = String(b.icao || '').toUpperCase(), name = String(b.name || ''), page = Math.max(1, Math.min(20, +b.page || 1)), g = b.geo || {};
  if (!/^[A-Z0-9]{3,4}$/.test(icao) || !name || name.length > 120) throw new HttpError(400, 'icao and name are required');
  /* who is writing: the pilot signed in on this EFB (Login with vAMSYS); the history below lets a bad change be undone */
  const sess = await sessionOf(req, env);
  if (!sess) throw new HttpError(401, 'Sign in to share chart alignments');
  const user = sess.u;
  const k = keyOf(icao, name, page), old = await kv.get(k, 'json').catch(() => null);
  const snap = (o) => ({ lat: o.lat, lon: o.lon, h: o.h, rot: o.rot, t: o.t || 0, by: o.by || '', ...(o.cy ? { cy: o.cy } : {}), ...(o.fp ? { fp: o.fp } : {}) });
  /* the AIRAC cycle the chart was lined up in, and a print of the page then (where its symbols, strips and words sat),
     so the EFB can tell in a later cycle whether the chart has been redrawn */
  const cy = /^[A-Za-z0-9._-]{1,24}$/.test(String(b.cy || '')) ? String(b.cy) : '', fp = ovFp(b.fp);
  /* undo: the alignment before the last change comes back (five earlier ones are kept) */
  if (b.revert) {
    if (!old || !Array.isArray(old.prev) || !old.prev.length) throw new HttpError(409, 'There is no earlier alignment to go back to');
    const [back, ...rest] = old.prev;
    const v = { ...back, t: Date.now(), n: (old.n || 0) + 1, undoneBy: user, prev: rest };
    await kv.put(k, JSON.stringify(v));
    return json({ ok: true, geo: ovgeoPub(v, sess) }, 200, h);
  }
  const num = (v) => typeof v === 'number' && isFinite(v);
  /* a line-up shared before prints were kept gets one, from a pilot who has the same chart open: nothing else changes */
  if (b.stamp) {
    if (old && !old.fp && fp && cy && num(g.lat) && num(g.lon) && Math.abs(old.lat - g.lat) < 1e-6 && Math.abs(old.lon - g.lon) < 1e-6) { old.fp = fp; old.cy = cy; await kv.put(k, JSON.stringify(old)); }
    return json({ ok: true, geo: ovgeoPub(old, sess) }, 200, h);
  }
  if (!num(g.lat) || !num(g.lon) || !num(g.h) || !num(g.rot) || Math.abs(g.lat) > 85 || Math.abs(g.lon) > 180 || g.h < 300 || g.h > 800000) throw new HttpError(400, 'Alignment out of range');
  /* must be near the airport (a chart centre can sit off the field, but not far) */
  try { const a = await airportRoute(icao); const ap = a && a.airport; if (ap && isFinite(ap.lat)) { const d = Math.hypot(g.lat - ap.lat, (g.lon - ap.lon) * Math.cos(ap.lat * Math.PI / 180)) * 60; if (d > Math.max(60, g.h / 1852 * 1.5)) throw new HttpError(400, 'Alignment is too far from the airport'); } } catch (e) { if (e instanceof HttpError) throw e; }
  if (old && Date.now() - (old.t || 0) < 5000 && old.by === user) return json({ ok: true, geo: ovgeoPub(old, sess) }, 200, h);
  const prev = old ? [snap(old), ...(Array.isArray(old.prev) ? old.prev : [])].slice(0, 5) : [];
  const v = { lat: +g.lat.toFixed(7), lon: +g.lon.toFixed(7), h: Math.round(g.h * 10) / 10, rot: Math.round((((g.rot % 360) + 360) % 360) * 100) / 100, t: Date.now(), n: ((old && old.n) || 0) + 1, by: user, prev, ...(cy ? { cy } : {}), ...(fp ? { fp } : {}) };
  await kv.put(k, JSON.stringify(v));
  return json({ ok: true, geo: ovgeoPub(v, sess) }, 200, h);
}
/* what the EFB sees of a stored alignment: only the editor's airline across airlines, no history beyond the undo count */
function ovgeoPub(v, viewer) {
  if (!v) return null;
  const m5 = isM5(v.by);
  const by = !v.by ? '' : viewer && m5 === (viewer.src === 'm5') ? v.by : m5 ? 'MEDIUM5 pilot' : 'Polaris pilot';
  return { lat: v.lat, lon: v.lon, h: v.h, rot: v.rot, t: v.t || 0, n: v.n || 0, by, undo: Array.isArray(v.prev) ? v.prev.length : 0, cy: v.cy || '', fp: v.fp || null };
}
/* a page print as the EFB sends it, checked and trimmed: page size, up to 80 symbols [x, y], 30 strips [x, y, length]
   and 80 words [text, x, y], in points */
function ovFp(fp) {
  if (!fp || typeof fp !== 'object') return null;
  const num = (v) => typeof v === 'number' && isFinite(v) && Math.abs(v) < 1e5, r = (v) => Math.round(v * 10) / 10;
  if (!num(fp.w) || !num(fp.h) || fp.w <= 0 || fp.h <= 0) return null;
  const pts = (A, k, n) => (Array.isArray(A) ? A : []).slice(0, n).filter((p) => Array.isArray(p) && p.length === k && p.every(num)).map((p) => p.map(r));
  const t = (Array.isArray(fp.t) ? fp.t : []).slice(0, 80).filter((p) => Array.isArray(p) && p.length === 3 && typeof p[0] === 'string' && p[0].length <= 12 && num(p[1]) && num(p[2])).map((p) => [p[0], r(p[1]), r(p[2])]);
  const o = { w: Math.round(fp.w), h: Math.round(fp.h), s: pts(fp.s, 2, 80), l: pts(fp.l, 3, 30), t };
  return o.s.length + o.l.length + o.t.length ? o : null;
}

/* Airports for the map, from OurAirports (public domain), rebuilt every 14 days and kept in KV.
   set=a: large and medium airports with a rank (1 large, 2 medium with airline service, 3 other medium);
   set=b: small airports that have an ICAO-style code (shown only zoomed in). */
async function aptsBuild(kv) {
  const r = await fetchT('https://davidmegginson.github.io/ourairports-data/airports.csv', 25000, { headers: { 'User-Agent': 'PolarisEFB/1.0 (virtual airline EFB)' } });
  if (!r.ok) throw new HttpError(502, 'OurAirports ' + r.status);
  const t = await r.text();
  const lines = t.split('\n'), split = (ln) => { const out = []; let f = '', q = false; for (let i = 0; i < ln.length; i++) { const c = ln[i]; if (q) { if (c === '"') { if (ln[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; } else if (c === '"') q = true; else if (c === ',') { out.push(f); f = ''; } else if (c !== '\r') f += c; } out.push(f); return out; };
  const head = split(lines[0]), col = (n) => head.indexOf(n);
  const C = { ident: col('ident'), type: col('type'), name: col('name'), lat: col('latitude_deg'), lon: col('longitude_deg'), ctry: col('iso_country'), muni: col('municipality'), sched: col('scheduled_service'), icao: col('icao_code'), iata: col('iata_code'), gps: col('gps_code') };
  const four = (x) => /^[A-Z]{4}$/.test(x || ''), A = [], B = [];
  for (let k = 1; k < lines.length; k++) {
    const ln = lines[k]; if (!ln || !/(large_airport|medium_airport|small_airport)/.test(ln)) continue;
    const f = split(ln), type = f[C.type], lat = +f[C.lat], lon = +f[C.lon]; if (!isFinite(lat) || !isFinite(lon)) continue;
    const code = (C.icao >= 0 && four(f[C.icao]) && f[C.icao]) || (four(f[C.gps]) && f[C.gps]) || (four(f[C.ident]) && f[C.ident]) || '';
    const name = String(f[C.name] || '').replace(/\s+(International|Intl\.?)\s+Airport$/i, ' Intl').replace(/\s+Airport$/i, '').slice(0, 44), L = Math.round(lat * 1e4) / 1e4, O = Math.round(lon * 1e4) / 1e4;
    if (type === 'large_airport') A.push([code || f[C.ident], f[C.iata] || '', name, L, O, 1, f[C.ctry] || '', String(f[C.muni] || '').slice(0, 30)]);
    else if (type === 'medium_airport') A.push([code || f[C.ident], f[C.iata] || '', name, L, O, f[C.sched] === 'yes' ? 2 : 3, f[C.ctry] || '', String(f[C.muni] || '').slice(0, 30)]);
    else if (type === 'small_airport' && code) B.push([code, name, L, O]);
  }
  A.sort((x, y) => x[5] - y[5]);
  const v = new Date().toISOString().slice(0, 10), a = JSON.stringify({ v, a: A }), b = JSON.stringify({ v, a: B });
  if (kv) { await kv.put('apts:v1:a', a, { expirationTtl: 30 * 86400 }); await kv.put('apts:v1:b', b, { expirationTtl: 30 * 86400 }); await kv.put('apts:v1:t', String(Date.now()), { expirationTtl: 30 * 86400 }); }
  return { a, b };
}
async function aptsRoute(url, env, ctx, h) {
  const set = url.searchParams.get('set') === 'b' ? 'b' : 'a', kv = env && env.STORE;
  let body = kv ? await kv.get('apts:v1:' + set) : null;
  const t = kv ? +(await kv.get('apts:v1:t')) || 0 : 0;
  if (!body) body = (await aptsBuild(kv))[set];
  else if (Date.now() - t > 14 * 86400000 && ctx && ctx.waitUntil) ctx.waitUntil(aptsBuild(kv).catch(() => {}));
  return new Response(body, { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
}
export default {
  async scheduled(event, env, ctx) {
    /* every minute: the gates, the OOOI times and arrival reports, the SIGMETs on the routes and Flight Watch's tracks */
    if (event.cron === LIVE_CRON) { for (const p of liveTick(env, ctx)) ctx.waitUntil(p); return; }
    /* every hour: the airport maps, FAA chart lists and eAIP lists (refreshMajor), and the Nav Data checks (each source
       about every 6 hours, a few each run: navdata.js), then the Nav Data health check on what they found (navhealth.js;
       it runs whether the checks worked or not, and neither touches refreshMajor) */
    if (event.cron === HOURLY_CRON) {
      ctx.waitUntil(refreshMajor(env, ctx).catch((e) => console.warn('[refresh]', e && e.message)));
      ctx.waitUntil(navCron(env, navDeps(env, ctx)).catch((e) => console.warn('[navdata]', e && e.message))
        .then(() => navHealth(env, navDeps(env, ctx))).catch((e) => console.warn('[navhealth]', e && e.message)));
      return;
    }
    /* every 20 minutes: destination weather for the checked-in flights, then the emails that go out at a time of day:
       staff tasks due within a day (taskmail.js) and the AIRAC reminders (airacmail.js) */
    ctx.waitUntil(wxWatch(env, ctx).catch((e) => console.warn('[wxWatch]', e && e.message)));
    ctx.waitUntil(taskDueCron(env, taskBoard, taskStaff).catch((e) => console.warn('[task due]', e && e.message)));
    ctx.waitUntil(airacRemind(env, navDeps(env, ctx)).catch((e) => console.warn('[airac remind]', e && e.message)));
  },
  /* the background jobs on the queue (jobs.js): the arrival reports, tried again until they are sent */
  async queue(batch, env, ctx) { await jobsRun(batch, env, jobDeps(env)); },
  /* A pilot's sign-in that cannot be checked just now, the store failing (auth.js RecUnavailable, from sessionOf and the
     pilot record), is 503 wherever it comes from (P1, Dec 2026), never a 401 (the EFB takes a 401 for a sign-in that
     has ended: the pilot is signed out and what the device keeps for them dropped) nor the Worker's own error page. */
  async fetch(req, env, ctx) {
    try { return await fetchAll(req, env, ctx); }
    catch (e) { if (e instanceof RecUnavailable) return signInUnavailable(req, env, e); throw e; }
  },
};
export function signInUnavailable(req, env, e) {
  console.warn('[auth] sign-in not checked:', e && e.message);
  return json({ error: 'The EFB server could not check your sign-in just now. Please try again in a moment.', retry: true }, 503, { ...cors(req, env), 'Cache-Control': 'no-store', 'Retry-After': '10' });
}
async function fetchAll(req, env, ctx) {
    /* the EFB privacy policy (linked from the "Login with vAMSYS" consent screen) */
    if (/^\/privacy\/?$/.test(new URL(req.url).pathname)) return new Response(PRIVACY_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
    /* Nav Data's health, for an ops puller with the token (see navhealth.js): no CORS, never cached */
    if (/^\/api\/health\/navdata\/?$/.test(new URL(req.url).pathname)) return navHealthApi(req, env);
    /* the Polaris website's live flights and events: public, any origin (see site.js) */
    const siteDeps = { vget: (p, q) => vget(env, p, q), all: (p) => all(env, p), cached, edgeCache, configured: Boolean(env.VAMSYS_CLIENT_ID && env.VAMSYS_CLIENT_SECRET) };
    if (new URL(req.url).pathname.startsWith('/api/site/')) return siteRoute(req, new URL(req.url), siteDeps);
    /* pilot sign-in with vAMSYS (see auth.js) */
    if (new URL(req.url).pathname.startsWith('/auth/')) {
      /* MEDIUM5: OneAOC's EFB one-time code for the EFB's sign-in (see oneaoc.js; its CORS preflight is authRoute's) */
      if (new URL(req.url).pathname.replace(/\/+$/, '') === '/auth/m5/exchange' && req.method === 'POST') return m5Exchange(req, env, { cors, json });
      const display = async (e, u) => { const p = await findPilot(e, u), rk = await ranks(e).catch(() => new Map()), k = rk.get(p.rank_id); return { name: p.name || '', rank: (k && k.name) || '' }; };
      /* signing out takes that device's push subscription off too, when the EFB names it (only one of this pilot's) */
      const unsub = (u, endpoint) => crewCall(env, { op: 'unsub', u, endpoint });
      try { return await authRoute(req, new URL(req.url), env, { cors, json, display: siteDeps.configured ? display : async () => null, unsub }); }
      catch (e) { if (e instanceof RecUnavailable) throw e; console.warn('[auth]', e && e.message); return json({ error: 'Sign-in is not available right now' }, 500, cors(req, env)); }
    }
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    /* Polaris's own features are not for MEDIUM5 pilots (Jan 2027): 403 before any of them is reached, so nothing of a
       MEDIUM5 pilot's goes into check-ins, Mail, messages, AOC, Documents, Photos, Navdata or push */
    if (POLARIS_ONLY.test(new URL(req.url).pathname) && req.headers.has('Authorization')) {
      const bi = await bearerInfo(req, env);
      if (bi && bi.src === 'm5') return json({ error: 'Polaris only' }, 403, h);
    }
    if (new URL(req.url).pathname.replace(/\/+$/, '') === '/api/efb/ovgeo' && (req.method === 'GET' || req.method === 'POST')) { try { return await ovgeoRoute(req, new URL(req.url), env, h); } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, e.status || 500, h); } }
    /* Polaris flights online now: vAMSYS (ACARS) first, then PAW flights seen only on VATSIM; either source may be down */
    const pawLive = async () => {
      const [vs, va] = await Promise.all([vatsimFeed(ctx).catch(() => null), siteDeps.configured ? siteLive(siteDeps).catch(() => null) : Promise.resolve(null)]);
      if (!vs && !va) throw new Error('neither vAMSYS nor VATSIM answered');
      return liveFlights(vs, va);
    };
    /* pilots' messages (see pm.js) */
    if (/^\/api\/efb\/pm(\/state)?\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await sessionOf(req, env);
      return pmPublic(req, new URL(req.url), env, h, me, { live: pawLive, fresh: () => sessionOf(req, env, true) });
    }
    /* official AIP data (China, Japan): airways, airspace and airports for signed-in pilots (see cnaip.js) */
    if (/^\/api\/efb\/(cn\/(ifr|asp|apt)|jp\/asp|aip\/ifr)\/?$/.test(new URL(req.url).pathname)) { const me = await sessionOf(req, env); return await cnPublic(req, new URL(req.url), env, h, me, ctx); }
    /* Messages: what reaches the flight deck on Hoppie's ACARS, read only (see aoc.js) */
    if (/^\/api\/efb\/hoppie\/?$/.test(new URL(req.url).pathname)) return await hoppiePeek(req, env, h, await sessionOf(req, env));
    /* the apps each pilot installed from the EFB's App Store (see kb.js) */
    if (/^\/api\/efb\/apps\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await privateSession(req, env);
      return appsPublic(req, env, h, me);
    }
    /* each pilot's SIDs and STARs, read from their own simulator by Polaris Navdata on the simulator PC and kept here
       for their other devices (an iPad): per pilot only, never shared, gone after 90 days */
    if (/^\/api\/efb\/navproc\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await sessionOf(req, env), u = new URL(req.url);
      const res = (b, st = 200) => new Response(JSON.stringify(b), { status: st, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (!me) return res({ error: 'Sign in first' }, 401);
      if (!env.STORE) return res({ error: 'Not set up on the server' }, 503);
      if (req.method === 'GET') {
        const ic = String(u.searchParams.get('icao') || '').toUpperCase();
        if (!/^[A-Z0-9]{3,4}$/.test(ic)) return res({ error: 'icao is required' }, 400);
        const v = await env.STORE.get('np:' + me.u + ':' + ic);
        return v ? new Response(v, { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }) : res({ error: 'Not read from your simulator yet' }, 404);
      }
      if (req.method !== 'POST') return res({ error: 'Method not allowed' }, 405);
      const t = await req.text(); if (t.length > 3_000_000) return res({ error: 'Too large' }, 413);
      let b; try { b = JSON.parse(t); } catch (e) { return res({ error: 'Bad body' }, 400); }
      const d = b && b.data, ic = String((d && d.icao) || '').toUpperCase();
      if (!d || !/^[A-Z0-9]{3,4}$/.test(ic) || !Array.isArray(d.dep) || !Array.isArray(d.arr) || !Array.isArray(d.rw)) return res({ error: 'Not procedure data' }, 400);
      await env.STORE.put('np:' + me.u + ':' + ic, JSON.stringify({ ...d, icao: ic, up: Date.now() }), { expirationTtl: 90 * 86400 });
      return res({ ok: true, icao: ic });
    }
    /* each pilot's pen marks on charts (see chartsx.js), one record per chart page "ICAO|CHART NAME|page": per pilot
       only, never shared, gone a year after the last change. An empty set of strokes deletes the record. */
    if (/^\/api\/efb\/chartnotes\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await privateSession(req, env), u = new URL(req.url);
      const res = (b, st = 200) => new Response(JSON.stringify(b), { status: st, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (!me) return res({ error: 'Sign in first' }, 401);
      if (!env.STORE) return res({ error: 'Not set up on the server' }, 503);
      const okK = k => typeof k === 'string' && k.length <= 160 && /^[A-Z0-9]{3,4}\|[^|\n]{1,120}\|\d{1,3}$/.test(k);
      if (req.method === 'GET') {
        const k = String(u.searchParams.get('k') || '');
        if (!okK(k)) return res({ error: 'k is required' }, 400);
        const v = await env.STORE.get('cn:' + me.u + ':' + k);
        return v ? new Response(v, { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }) : res({ error: 'No marks on this chart' }, 404);
      }
      if (req.method !== 'POST') return res({ error: 'Method not allowed' }, 405);
      const t = await req.text(); if (t.length > 600_000) return res({ error: 'Too large' }, 413);
      let b; try { b = JSON.parse(t); } catch (e) { return res({ error: 'Bad body' }, 400); }
      const k = b && b.k, n = b && b.n;
      if (!okK(k)) return res({ error: 'Bad chart key' }, 400);
      if (!n || !Array.isArray(n.s) || !n.s.length) { await env.STORE.delete('cn:' + me.u + ':' + k); return res({ ok: true, k, gone: true }); }
      if (n.s.length > 500 || !(+n.pw > 0) || !(+n.ph > 0)) return res({ error: 'Not chart marks' }, 400);
      const clean = { pw: +n.pw, ph: +n.ph, t: Number.isFinite(+n.t) && +n.t > 0 ? +n.t : Date.now(),
        s: n.s.map(x => ({ c: /^#[0-9A-Fa-f]{6}$/.test(String(x && x.c)) ? x.c : '#E5197E', w: Math.max(.02, Math.min(60, +(x && x.w) || 2)), h: x && x.h ? 1 : 0,
          p: (Array.isArray(x && x.p) ? x.p.slice(0, 6000) : []).map(Number).filter(Number.isFinite).map(v => Math.round(v * 10) / 10) })).filter(x => x.p.length >= 2 && x.p.length % 2 === 0) };
      await env.STORE.put('cn:' + me.u + ':' + k, JSON.stringify({ k, n: clean, t: clean.t }), { expirationTtl: 365 * 86400 });
      return res({ ok: true, k, t: clean.t });
    }
    /* each pilot's own drawing on the Map (lines, pins, words; EFB Map › Draw): one record per pilot, only theirs,
       gone a year after the last change; an empty drawing deletes it */
    if (/^\/api\/efb\/mapnotes\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await privateSession(req, env);
      const res = (b, st = 200) => new Response(JSON.stringify(b), { status: st, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (!me) return res({ error: 'Sign in first' }, 401);
      if (!env.STORE) return res({ error: 'Not set up on the server' }, 503);
      const key = 'mn:' + me.u;
      if (req.method === 'GET') {
        const v = await env.STORE.get(key);
        return v ? new Response(v, { status: 200, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }) : res({ error: 'Nothing drawn' }, 404);
      }
      if (req.method !== 'POST') return res({ error: 'Method not allowed' }, 405);
      const t = await req.text(); if (t.length > 400_000) return res({ error: 'Too large' }, 413);
      let b; try { b = JSON.parse(t); } catch (e) { return res({ error: 'Bad body' }, 400); }
      const a = b && Array.isArray(b.a) ? b.a : null;
      if (!a) return res({ error: 'Not a drawing' }, 400);
      if (!a.length) { await env.STORE.delete(key); return res({ ok: true, gone: true }); }
      if (a.length > 400) return res({ error: 'Too many items' }, 400);
      const clean = a.map(x => {
        const k = ['line', 'pin', 'text'].includes(x && x.k) ? x.k : null;
        const p = (Array.isArray(x && x.p) ? x.p.slice(0, k === 'line' ? 2000 : 2) : []).map(Number);
        const ok = p.length >= 2 && p.length % 2 === 0 && p.every((v, i) => Number.isFinite(v) && Math.abs(v) <= (i % 2 ? 180 : 90));
        if (!k || !ok || (k === 'line' && p.length < 4)) return null;
        return { k, c: /^#[0-9A-Fa-f]{6}$/.test(String(x.c)) ? x.c : '#E5197E', p: p.map(v => Math.round(v * 1e5) / 1e5), l: String(x.l || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) };
      }).filter(Boolean);
      const tt = Number.isFinite(+b.t) && +b.t > 0 ? +b.t : Date.now();
      await env.STORE.put(key, JSON.stringify({ t: tt, a: clean }), { expirationTtl: 365 * 86400 });
      return res({ ok: true, t: tt, n: clean.length });
    }
    /* each pilot's Weather settings (see kb.js): saved airports and units, on every device */
    if (/^\/api\/efb\/wx\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await privateSession(req, env);
      return wxPrefsPublic(req, env, h, me);
    }
    /* Photos: the pilots' shared album of simulator pictures (see photos.js). The list, uploads and deleting one's own
       for signed-in pilots; the pictures by signed link, without the sign-in header (an <img>) */
    if (PHOTO_ROUTE.test(new URL(req.url).pathname)) {
      const u = new URL(req.url);
      try {
        if (u.pathname.startsWith('/api/efb/photos/i/')) return await photoImage(req, u, env, h);
        return await photosPublic(req, u, env, h, await sessionOf(req, env));
      } catch (e) {
        /* the sign-in not checked (KV failing): 503 no-store with Retry-After and retry: true, as everywhere (P2) */
        if (e instanceof RecUnavailable) throw e;
        console.warn('[photos]', e && e.message); return json({ error: e && e.unavailable ? 'Please try again in a moment' : 'Photos are not available right now', ...(e && e.unavailable ? { retry: true } : {}) }, e && e.unavailable ? 503 : 500, { ...h, ...(e && e.unavailable ? { 'Retry-After': '10' } : {}) });
      }
    }
    /* each pilot's kneeboard pages (see kb.js); only the pilot can read them */
    if (/^\/api\/efb\/kb\/?$/.test(new URL(req.url).pathname) && req.method !== 'OPTIONS') {
      const me = await privateSession(req, env);
      return kbPublic(req, new URL(req.url), env, h, me);
    }
    /* Polaris Navdata on the pilot's simulator PC, sending without an EFB open there (see nav.js) */
    if (/^\/api\/(efb\/nav\/(pair|pairs|unpair|want)|nav\/(ticket|flight|gsx|navproc|desk\/ws|reel\/(telemetry|clip)))\/?$/.test(new URL(req.url).pathname)) { try { return await navRoute(req, new URL(req.url), env, h); } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, e.status || 500, h); } }
    /* the broadcast desk's overlay page, for OBS on the streaming pilot's PC (see desk.js) */
    if (/^\/live\/o\/[A-Za-z0-9_-]{24,40}(\/ws)?\/?$/.test(new URL(req.url).pathname)) { try { const r = await deskPublic(req, new URL(req.url), env); if (r) return r; } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, 500, h); } }
    /* Polaris Cam on a pilot's simulator PC, sending its cockpit cameras to Flight Watch and Broadcast (see cam.js):
       signed in by Polaris Navdata (/live/cam/pilot/ws), a pilot's own link (/live/cam/p/<ID>/<token>/ws) or
       Broadcast's link (/live/cam/<token>/ws) */
    if (/^\/live\/cam\/(pilot\/ws|p\/[^/]{1,40}\/[^/]{1,200}\/ws|[^/]{1,200}\/ws)\/?$/.test(new URL(req.url).pathname)) { try { return await camPublic(req, new URL(req.url), env); } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, 500, h); } }
    /* Cabin Window Seats: the viewers' boarding pass and window page, its state, claiming and leaving a seat, and the
       window's picture (a read-only socket to Polaris Cam's relay; see cabin.js) */
    if (CABIN_ROUTE.test(new URL(req.url).pathname)) { try { return await cabinPublic(req, new URL(req.url), env); } catch (e) { if (e instanceof RecUnavailable) throw e; console.warn('[cabin]', e && e.message); return json({ error: 'Window seats are not available right now' }, 500, h); } }
    /* Share my flight: the pilot's link and the public page (see share.js) */
    if (/^\/(api\/efb\/share|s\/[A-Za-z0-9_-]+(\/data)?)\/?$/.test(new URL(req.url).pathname)) { try { const r = await shareRoute(req, new URL(req.url), env, h, { pawLive }); if (r) return r; } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, 500, h); } }
    /* backup PFD: the simulator PC's attitude and speeds relayed to the pilot's devices (see pfd.js) */
    if (/^\/api\/efb\/pfd\/(ticket|ws)\/?$/.test(new URL(req.url).pathname)) { try { return await pfdRoute(req, new URL(req.url), env, h); } catch (e) { if (e instanceof RecUnavailable) throw e; return json({ error: e.message || 'Error' }, 500, h); } }
    /* Web Push and check-in (see crew.js) */
    if (/^\/api\/efb\/(push\/(key|sub|unsub|state|test|dnd)|crew(\/(checkin|checkout|alarms|ofp|release|sync|sync\/ofp))?|gsx)\/?$/.test(new URL(req.url).pathname)) {
      const me = await privateSession(req, env, req.method === 'POST');
      return crewPublic(req, new URL(req.url), env, h, me, { bookings: (u) => bookingsRoute(env, u),
        /* the departure gate, sent after the answer (see stands.js) */
        checkedIn: (who, bk) => ctx.waitUntil(departureGate(env, { cs: bk.callsign || bk.flight, dep: bk.from, arr: bk.to, ac: bk.type, std: Date.parse(bk.departureTime || '') || 0, bid: bk.id, pilot: who.u, cid: who.c || '', name: who.n || '' }, standDeps(env, ctx)).catch((e) => console.warn('[depgate]', e && e.message))) });
    }
    /* a pilot confirms reading a Polaris document that asks for it (see docs.js) */
    if (/^\/api\/efb\/docs\/ack\/?$/.test(new URL(req.url).pathname) && req.method === 'POST') return await docAckPublic(req, env, h, await sessionOf(req, env, true));
    /* a pilot pressed ACCEPT on an AOC message (see aoc.js) */
    /* a crew's mail, AOC and calendar reach the pilot whose callsign it is: their check-in, or their flight on vAMSYS's live map */
    const csOk = (sess, cs) => csMine(env, sess, cs, () => (siteDeps.configured ? siteLive(siteDeps) : Promise.resolve(null)));
    if (/^\/api\/efb\/aoc\/ack\/?$/.test(new URL(req.url).pathname) && req.method === 'POST') return await aocAckPublic(req, env, h, await sessionOf(req, env, true), csOk);
    /* staff admin: behind Cloudflare Access, checked again in mailAdmin */
    { const pth = new URL(req.url).pathname; if (pth === '/admin' || pth === '/admin/' || pth.startsWith('/admin/')) return await mailAdmin(req, new URL(req.url), env, { live: async () => withTracks(env, await pawLive()), pilots: async () => {
      /* the vAMSYS roster with who has signed in to the EFB */
      const [inEfb, roster, rk] = await Promise.all([signedInPilots(env), siteDeps.configured ? cached('roster', 300_000, () => all(env, '/pilots')).catch(() => null) : null, siteDeps.configured ? ranks(env).catch(() => new Map()) : new Map()]);
      const by = new Map(inEfb.map((p) => [p.u, p])), out = [];
      for (const p of roster || []) { const u = String(p.username || '').toUpperCase(); if (!u) continue; const e = by.get(u); by.delete(u); const k = rk.get(p.rank_id); out.push({ u, name: p.name || (e && e.name) || '', rank: (k && k.name) || (e && e.rank) || '', cid: (e && e.cid) || '', first: (e && e.first) || 0, last: (e && e.last) || 0, devices: (e && e.devices) || 0, roster: true }); }
      for (const e of by.values()) out.push({ ...e, roster: !roster });
      return { pilots: out.sort((a, b) => (b.last - a.last) || a.u.localeCompare(b.u)), roster: !!roster };
    }, events: () => siteEvents(siteDeps), stands: standDeps(env, ctx),
      /* staff: any chart PDF and an airport's named points, as a signed-in pilot gets them (to test lining charts up); for
         AIP Japan and China also a version uploaded ahead ({ any }), to check it before it takes over */
      chartPdf: async (u) => { const cy = u.searchParams.get('cycle') || '', st = { u: 'staff' };
        if (/^JP\d{8}$/.test(cy)) return jpChartPdf(u, env, {}, st, { any: true });
        if (/^CN\d{8}$/.test(cy)) return cnChartPdf(u, env, {}, st, { any: true });
        if (/^(HK|SG|UK|NO|MY|SE|FI|NL|DK|KR|EE|IS|LV|ES|IE|CZ|BE|HU|RS|PL|FR|PT|BA|AT|AL|XK|SK|RO|MK|GE|AM)\d{8}$/.test(cy)) return eaChartPdf(u, env, {}, st, eaDeps(env, ctx));
        return chartPdfRoute(u, {}); },
      chartFixes: async (icao, u) => (await chartFixes(icao, u, { u: 'staff' }, env, ctx)) || { icao, pts: [] },
      chartList: async (icao) => { const st = { u: 'staff' };
        if (/^R[JO][A-Z]{2}$/.test(icao)) return jpChartsList(icao, env, st);
        if (/^Z[A-Z]{3}$/.test(icao)) return cnChartsList(icao, env, st);
        if (eaRegion(icao)) return eaChartsList(icao, env, st, eaDeps(env, ctx));
        return chartsRoute(icao, env, ctx); },
      eaProbe: async (icao, pdf) => {
        const d = eaDeps(env, ctx), l = await eaChartsList(String(icao || '').toUpperCase(), env, { u: 'staff' }, d);
        if (l && pdf && l.charts && l.charts.length) {
          const c = l.charts[Math.min(l.charts.length - 1, Math.max(0, +pdf - 1 || 0))];
          const r = await eaChartPdf(new URL('https://x/?cycle=' + l.cycle + '&file=' + encodeURIComponent(c.pdf)), env, {}, { u: 'staff' }, d);
          const b = await r.arrayBuffer();
          l.pdfTest = { name: c.name, file: c.pdf, status: r.status, type: r.headers.get('content-type'), bytes: b.byteLength, head: new TextDecoder().decode(new Uint8Array(b, 0, Math.min(120, b.byteLength))) };
        }
        return l;
      }, watch: () => flightWatch({ vatsim: () => vatsimFeed(ctx), vamsys: () => (siteDeps.configured ? siteLive(siteDeps) : Promise.resolve(null)), airport: (i) => airportRoute(i, ctx), sigmets: () => sigmetRoute(),
        /* the dispatch release (watch.js): KV's copy of the policy is enough here (a minute behind does no harm) */
        dispOn: () => readPolicy(env, { copy: true }).then((p) => p.on), checkins: () => crewCall(env, { op: 'ciList' }).then((r) => r.list) }), signOut: async (u) => { const ok = await signOutPilot(env, u); crewSoon(env, ctx, { op: 'unsubAll', u }); return ok; }, probe: (id) => pirepProbe(env, id), bkProbe: (u) => bookingsProbe(env, u), opsProbe: () => opsProbe(env), navdata: (rq, p, who) => navdataAdmin(rq, p, env, navDeps(env, ctx), who), ctx }); }
    if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405, h);
    const url = new URL(req.url);
    const configured = Boolean(env.VAMSYS_CLIENT_ID && env.VAMSYS_CLIENT_SECRET);
    try {
      const ov = url.pathname.match(/^\/api\/efb\/oaip\/v\/(\d+)\/(\d+)\/(\d+)\.pbf$/);
      if (ov) return await oaipVector(ov, env, ctx, h);
      /* a MEDIUM5 sign-in (Jan 2027): the pilot's own data, the live map, the fleet and the calendar come from OneAOC
         (see oneaoc.js). Only a request that carries a MEDIUM5 token is looked at here: a Polaris pilot's (and one with
         no token at all) goes on to vAMSYS below, exactly as before */
      { const M5R = { '/api/efb/pilot': m5Pilot, '/api/efb/bookings': m5Bookings, '/api/efb/pirep': m5Pirep, '/api/efb/live': m5Live, '/api/efb/fleet': m5Fleet, '/api/efb/cal': m5Cal }, p = url.pathname.replace(/\/+$/, '');
        if (M5R[p] && req.headers.has('Authorization')) {
          const bi = await bearerInfo(req, env);
          if (bi && bi.src === 'm5') {
            const me = await sessionOf(req, env);
            if (!me) return json({ error: 'Your MEDIUM5 sign-in has ended. Please sign in again.', source: 'oneaoc' }, 401, h);
            return await m5Answer(env, me, () => M5R[p](env, me, url.searchParams.get('id')), { ...h, Vary: 'Origin, Authorization' }, json);
          }
        } }
      switch (url.pathname.replace(/\/+$/, '')) {
        case '/api/efb/health': return json({ ok: true, configured, openaip: Boolean(env.OPENAIP_API_KEY), updatedAt: new Date().toISOString() }, 200, h);
        /* a pilot's own profile, logbook and bookings: the signed-in pilot only */
        case '/api/efb/pilot': { if (!configured) break; const me = await sessionOf(req, env); if (!me) return json({ error: 'Sign in to see your vAMSYS profile' }, 401, h); return json({ ...(await pilotRoute(env, me.u)), updatedAt: new Date().toISOString() }, 200, h); }
        case '/api/efb/bookings': { if (!configured) break; const me = await sessionOf(req, env); if (!me) return json({ error: 'Sign in to see your bookings' }, 401, h); return json({ ...(await bookingsRoute(env, me.u)), updatedAt: new Date().toISOString() }, 200, h); }
        case '/api/efb/charts': { const ic = String(url.searchParams.get('icao') || '').trim().toUpperCase();
          /* Japan: AIP Japan's charts uploaded on Nav Data, for signed-in pilots (see jpcharts.js) */
          if (/^R[JO][A-Z]{2}$/.test(ic)) { const j = await jpChartsList(ic, env, await sessionOf(req, env)); if (j) return json({ ...j, updatedAt: new Date().toISOString() }, 200, h); }
          /* China: AIP China's charts (the eAIP's Full Package, uploaded on Nav Data), the same way */
          if (/^Z[A-Z]{3}$/.test(ic)) { const j = await cnChartsList(ic, env, await sessionOf(req, env)); if (j) return json({ ...j, updatedAt: new Date().toISOString() }, 200, h); }
          /* Hong Kong, Singapore, the UK and Norway: their eAIPs' own charts, the same way (see eaip.js) */
          if (eaRegion(ic)) { const j = await eaChartsList(ic, env, await sessionOf(req, env), eaDeps(env, ctx)); if (j) return json({ ...j, updatedAt: new Date().toISOString() }, 200, h); }
          return json({ ...(await chartsRoute(url.searchParams.get('icao'), env, ctx)), updatedAt: new Date().toISOString() }, 200, h); }
        /* named points near an airport with their coordinates, from its eAIP, for lining its charts up on the Map (see eaip.js) */
        case '/api/efb/chart-fixes': { const ic = String(url.searchParams.get('icao') || '').trim().toUpperCase();
          if (!/^[A-Z]{4}$/.test(ic)) return json({ error: 'Enter a 4 letter ICAO code' }, 400, h);
          const j = await chartFixes(ic, url, await sessionOf(req, env), env, ctx);
          return json(j || { icao: ic, pts: [] }, 200, { ...h, 'Cache-Control': 'private, max-age=3600', Vary: 'Authorization' }); }
        /* the OFP's own PDF from SimBrief, for the EFB's PDF view (SimBrief's files don't allow other sites to read them) */
        case '/api/efb/ofp-pdf': {
          const u = String(url.searchParams.get('u') || '');
          if (!/^https:\/\/(www\.)?simbrief\.com\/ofp\/flightplans\/[A-Za-z0-9_.\-]{1,120}\.pdf$/i.test(u)) return json({ error: 'Not a SimBrief OFP PDF' }, 400, h);
          const r = await fetch(u, { cf: { cacheTtl: 86400, cacheEverything: true } });
          if (!r.ok || !r.body) return json({ error: 'SimBrief answered HTTP ' + r.status }, 502, h);
          return new Response(r.body, { status: 200, headers: { ...h, 'Content-Type': 'application/pdf', 'Cache-Control': 'public, max-age=86400' } });
        }
        case '/api/efb/chart-pdf': if (/^JP\d{8}$/.test(url.searchParams.get('cycle') || '')) return await jpChartPdf(url, env, h, await sessionOf(req, env));
          if (/^CN\d{8}$/.test(url.searchParams.get('cycle') || '')) return await cnChartPdf(url, env, h, await sessionOf(req, env));
          if (/^(HK|SG|UK|NO|MY|SE|FI|NL|DK|KR|EE|IS|LV|ES|IE|CZ|BE|HU|RS|PL|FR|PT|BA|AT|AL|XK|SK|RO|MK|GE|AM)\d{8}$/.test(url.searchParams.get('cycle') || '')) return await eaChartPdf(url, env, h, await sessionOf(req, env), eaDeps(env, ctx)); return await chartPdfRoute(url, h);
        case '/api/efb/airport-layout': { let started; const go = new Promise((r) => { started = r; });
          const p = layoutRoute(url.searchParams.get('icao'), env, ctx, req.headers.get('CF-Connecting-IP') || 'unknown', started); if (ctx && ctx.waitUntil) ctx.waitUntil(p.catch(() => {}));
          /* warm=1: the EFB only asks the server to have it ready: answered as soon as the map is there or its build has
             started, without the diagram; refused by the throttle (429), so the EFB asks again later. ready (P2, Dec
             2026): true (200) when the map was already there (or OpenStreetMap is known to have none: notFound), false
             (202) when its build has only just started, so the EFB marks the airport done for three weeks only once ready
             (an EFB from before reads only r.ok, as before) */
          if (url.searchParams.get('warm') === '1') {
            const won = await Promise.race([go.then(() => null), p.then((v) => ({ v }))]);
            if (!won) return json({ ok: true, warm: true, ready: false }, 202, h);
            return json({ ok: true, warm: true, ready: true, ...(won.v && won.v.notFound ? { notFound: true } : {}) }, 200, h);
          }
          return json({ ...(await p), updatedAt: new Date().toISOString() }, 200, h); }
        case '/api/efb/airport': return json({ ...(await airportRoute(url.searchParams.get('icao'), ctx)), updatedAt: new Date().toISOString() }, 200, h);
        case '/api/efb/major': return json({ ...(await majorRoute(env)), updatedAt: new Date().toISOString() }, 200, h);
        case '/api/efb/metars': return await metarCellRoute(url.searchParams.get('cell'), url.searchParams.get('size'), ctx, h);
        case '/api/efb/winds': return await windRoute(url, ctx, h);
        case '/api/efb/gwx': return await gwxRoute(url, ctx, h);
        case '/api/efb/sat': return await satRoute(url, ctx, h);
        case '/api/efb/apts': return await aptsRoute(url, env, ctx, h);
        case '/api/efb/awy': return await awyRoute(url, ctx, h);
        case '/api/efb/ifr': return await ifrRoute(url, ctx, h);
        case '/api/efb/aero': return await aeroRoute(url, env, ctx, h, { fetchT, HttpError });
        case '/api/efb/vfr': return await vfrRoute(url, ctx, h);
        case '/api/efb/fc': return await fcRoute(url, ctx, h);
        case '/api/efb/tz': return await tzRoute(url, ctx, h);
        case '/api/efb/atis': return await atisRoute(url.searchParams.get('icao'), ctx, h);
        case '/api/efb/pireps': return await pirepCellRoute(url.searchParams.get('cell'), ctx, h);
        case '/api/efb/fir': return await firAnswer(req, env, ctx, h, url.searchParams.get('v'));
        case '/api/efb/radar': return json(await radarRoute(), 200, h);
        case '/api/efb/vatsim': return await vatsimRoute(req, url, ctx, h);
        case '/api/efb/vatsim-atc': return await atcRoute(req, env, ctx, h);
        case '/api/efb/mail': return await mailPublic(req, env, h, await sessionOf(req, env), linkSig, csOk);
        case '/api/efb/mail-att': return await mailAttachment(url, env, h, linkSig);
        case '/api/efb/vatsim-events': return json(await vatsimEvents(), 200, { ...h, 'Cache-Control': 'public, max-age=900' });
        case '/api/efb/cal': return await calPublic(req, env, h, await sessionOf(req, env), () => siteEvents(siteDeps), async (sess) => {
          /* a pilot who is also on the staff: their tasks (Settings › People links the two) */
          const st = await staffOfPilot(env, sess && sess.u); if (!st) return null;
          const j = await taskBoard(env, { op: 'mine', email: st.email, dept: st.role });
          return { dept: st.roleName, tasks: (j.tasks || []).map((t) => ({ ...t, deptName: st.names[t.dept] || t.dept })) };
        }, csOk);
        case '/api/efb/aoc': return await aocPublic(req, env, h, await sessionOf(req, env), csOk);
        case '/api/efb/docs': return await docsPublic(req, env, h, await sessionOf(req, env), linkSig);
        case '/api/efb/doc-file': return await docFile(url, env, h, linkSig);
        case '/api/efb/doc-cover': return await docCover(url, env, h, linkSig);
        case '/api/efb/sigmets': return json({ ...(await sigmetRoute()), updatedAt: new Date().toISOString() }, 200, h);
        case '/api/efb/pirep': { if (!configured) break; const me = await sessionOf(req, env); if (!me) return json({ error: 'Sign in to see your PIREPs' }, 401, h); return json({ ...(await pirepRoute(env, me, url.searchParams.get('id'))), updatedAt: new Date().toISOString() }, 200, h); }
        case '/api/efb/datalink': return json({ ...(await datalinkRoute(ctx)), updatedAt: new Date().toISOString() }, 200, h);
        case '/api/efb/live': if (!configured) break; return json({ ...(await liveRoute(env)), updatedAt: new Date().toISOString() }, 200, h);
        case '/api/efb/fleet': if (!configured) break; return json({ fleet: await fleets(env), updatedAt: new Date().toISOString() }, 200, h);
        default: return json({ error: 'Not found' }, 404, h);
      }
      return json({ error: 'vAMSYS keys are not set on the server' }, 503, h);
    } catch (e) {
      if (e instanceof RecUnavailable) throw e;
      return json({ error: e.message || 'Server error' }, e.status || 500, h);
    }
}

/* Polaris Navdata on the pilot's simulator PC, sending straight here (no EFB open on that PC).
   Simulator -> Polaris Navdata -> this server -> the pilot's iPad: the Backup PFD's frames through the PFD relay
   (pfd.js), Ground's values, the OOOI times and the last touchdown into the pilot's Ground record (crew.js, gsxSet), and
   the procedures of the flight's airports into the pilot's own procedure store (np:<pilot>:<ICAO>, as the EFB's
   /api/efb/navproc keeps them).

   The pilot's EFB, signed in (Ground > Simulator PC, on that PC):
     POST /api/efb/nav/pair    { name }  -> { key, kid }   a key for Navdata on that PC (auth.js, navPair)
     GET  /api/efb/nav/pairs             -> { pairs: [{ kid, name, t, last }] }
     POST /api/efb/nav/unpair  { kid }   -> { ok }
   The pilot's other devices (an iPad), for an airport whose procedures are not here yet:
     POST /api/efb/nav/want    { icao }  -> { ok, paired }  asks the paired simulator PCs to read it (10 minutes)
     GET  /api/efb/nav/want?icao=        -> { want: { st: 'ask' | 'done' | 'error', err, t } | null }
   Polaris Navdata, with that key (Authorization: Bearer); it is good for nothing else. A key that is no good for good
   is answered 401 { unpaired: true } (Navdata then unpairs itself); the pilot's record not readable just now, 503:
     POST /api/nav/ticket                -> { ticket }     for /api/efb/pfd/ws?nav=1&ticket= (it only ever sends)
     GET  /api/nav/flight[?desk=1]       -> { flight: { fid, flight, from, to, at } | null, oo: { OUT, OFF, ON, IN },
                                              want: [ICAO], desk: bool }
                                            the plan the pilot has loaded (kept by the EFB's plan sync), the times
                                            already kept for it, the airports a device asked for, and whether the
                                            broadcast desk is set to this pilot's flight (desk.js; asked only by a
                                            Navdata with OBS set up: desk=1)
     GET  /api/nav/desk/ws?ticket=       (WebSocket, a ticket as above) the broadcast desk, for OBS on that PC
     POST /api/nav/gsx     { v, ac, fid, oo, land }        Ground's values (as the EFB's /api/efb/gsx), the times it
                                            stamped (only empty ones are filled) and the last touchdown
     POST /api/nav/navproc { data }      an airport's procedures read from the simulator
                           { icao, error }  or why they could not be (the airport is not in its data)
     POST /api/nav/reel/telemetry        a flight's 5 Hz recording (Black Box Theater, phase 2): looked over with the
                                         FOQA rules and kept; POST /api/nav/reel/clip?id=&ev=&cam= Polaris Cam's video
                                         of a moment it found (see reel.js) */
import { sessionOf, navPair, navList, navUnpair, navUser, navWsTicket } from './auth.js';
import { crew } from './crew.js';
import { deskOn, deskNav } from './desk.js';
import { reelNav } from './reel.js';

/* The pilot's record could not be read just now (auth.js, RecUnavailable): 503, so Navdata keeps its key and asks
   again, instead of taking a 401 for a key removed on the EFB. A 401 to Navdata carries unpaired: true only when its
   key is no good for good (Navdata unpairs itself on that alone). */
export async function navRoute(req, url, env, h) {
  try { return await navRoute1(req, url, env, h); }
  catch (e) {
    if (!(e && e.unavailable)) throw e;
    console.warn('[nav]', e.message);
    return new Response(JSON.stringify({ error: 'The EFB server could not check this just now: try again in a moment', retry: true }), { status: 503, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '30' } });
  }
}
async function navRoute1(req, url, env, h) {
  const res = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  const path = url.pathname.replace(/\/+$/, '');
  const body = async (max) => { const t = await req.text(); if (t.length > max) return null; try { return JSON.parse(t) || {}; } catch (e) { return null; } };
  /* ---- the EFB ---- */
  if (path.startsWith('/api/efb/nav/')) {
    const me = await sessionOf(req, env, true);
    if (!me) return res({ error: 'Sign in first' }, 401);
    if (path === '/api/efb/nav/pairs' && req.method === 'GET') return res({ pairs: await navList(env, me.u) });
    if (path === '/api/efb/nav/want' && req.method === 'GET') return res(await crew(env, { op: 'navWant', u: me.u, one: true, icao: url.searchParams.get('icao') || '' }));
    if (req.method !== 'POST') return res({ error: 'Method not allowed' }, 405);
    const b = await body(2000); if (!b) return res({ error: 'Bad body' }, 400);
    if (path === '/api/efb/nav/pair') { const k = await navPair(env, me.u, b.name); return k ? res(k) : res({ error: 'Sign in again' }, 401); }
    if (path === '/api/efb/nav/unpair') return res({ ok: await navUnpair(env, me.u, String(b.kid || '')) });
    if (path === '/api/efb/nav/want') {
      const ic = String(b.icao || '').toUpperCase(); if (!/^[A-Z0-9]{3,4}$/.test(ic)) return res({ error: 'icao is required' }, 400);
      const pairs = await navList(env, me.u); if (!pairs.length) return res({ ok: false, paired: false });
      return res({ ...(await crew(env, { op: 'navWant', u: me.u, icao: ic })), paired: true });
    }
    return res({ error: 'Not found' }, 404);
  }
  /* ---- Polaris Navdata ---- */
  /* the broadcast desk: a WebSocket, with a ticket (from /api/nav/ticket) as the PFD relay's */
  if (path === '/api/nav/desk/ws') return deskNav(req, url, env);
  const nav = await navUser(req, env);
  if (!nav) return res({ error: 'Not paired (pair Polaris Navdata again on the EFB, Ground > Simulator PC)', unpaired: true }, 401);
  const u = nav.u;
  if (path === '/api/nav/ticket' && req.method === 'POST') return res({ ticket: await navWsTicket(env, u, nav.kid) });
  /* Black Box Theater: the flight's recording and its clips (reel.js reads the body itself: up to 4 MB, 25 MB) */
  if (path === '/api/nav/reel/telemetry' || path === '/api/nav/reel/clip') return reelNav(req, url, path, env, nav, h);
  if (path === '/api/nav/flight' && req.method === 'GET') {
    const [s, g, w, desk] = await Promise.all([crew(env, { op: 'syncGet', u }), crew(env, { op: 'gsxGet', u }), crew(env, { op: 'navWant', u, get: true }), url.searchParams.get('desk') === '1' ? deskOn(env, u) : false]);
    const o = s && s.sync && s.sync.ofp, fl = o && !o.cleared && o.id ? { fid: String(o.id), flight: o.flight || '', from: o.from || '', to: o.to || '', at: o.at || 0 } : null;
    return res({ flight: fl, oo: fl && g && g.gsx && g.gsx.fid === fl.fid ? g.gsx.oo || {} : {}, want: (w && w.want) || [], desk });
  }
  if (path === '/api/nav/gsx' && req.method === 'POST') {
    const b = await body(20000); if (!b) return res({ error: 'Bad body' }, 400);
    return res(await crew(env, { op: 'gsxSet', u, nav: true, v: b.v && typeof b.v === 'object' ? b.v : {}, ac: b.ac, fid: b.fid, oo: b.oo, land: b.land }));
  }
  if (path === '/api/nav/navproc' && req.method === 'POST') {
    const b = await body(3_000_000); if (!b) return res({ error: 'Bad body' }, 400);
    /* an airport a device asked for that the simulator has no procedures for: the device is told why */
    if (!b.data && b.error) {
      const ic = String(b.icao || '').toUpperCase(); if (!/^[A-Z0-9]{3,4}$/.test(ic)) return res({ error: 'icao is required' }, 400);
      await crew(env, { op: 'navWant', u, icao: ic, st: 'error', err: String(b.error) }); return res({ ok: true, icao: ic });
    }
    const d = b.data, ic = String((d && d.icao) || '').toUpperCase();
    if (!d || !/^[A-Z0-9]{3,4}$/.test(ic) || !Array.isArray(d.dep) || !Array.isArray(d.arr) || !Array.isArray(d.rw)) return res({ error: 'Not procedure data' }, 400);
    await env.STORE.put('np:' + u + ':' + ic, JSON.stringify({ ...d, icao: ic, up: Date.now() }), { expirationTtl: 90 * 86400 });
    await crew(env, { op: 'navWant', u, icao: ic, st: 'done' });
    return res({ ok: true, icao: ic });
  }
  return res({ error: 'Not found' }, 404);
}

/* Backup PFD relay (the EFB's PFD app, pfd.js in the EFB).
   The EFB on the simulator PC reads the aircraft's attitude, speeds and altitude from FSUIPC 15 times a second and sends
   them here over a WebSocket ("pub"); the pilot's iPad or phone receives them over another ("sub"). One relay (a Durable
   Object) per pilot, so only the pilot's own devices see the pilot's aircraft. Nothing is stored.
     POST /api/efb/pfd/ticket            (signed in)  -> { ticket }   valid 60 s, for one WebSocket connection
     GET  /api/efb/pfd/ws?role=pub|sub&ticket=...    (WebSocket)
   Messages: the PC's frames are passed on as they are (the last one goes to a device that joins); {"ping":n} is answered
   {"pong":n} (for the latency shown); the relay tells the PC how many devices watch ({"subs":n}, so it reads and sends
   only while someone does) and the devices whether the PC is there ({"pub":true|false}).
   A diversion (Nearest › Direct, Dec 2026): {"dv":{icao,name,la,lo,from,at,fid}|null,"dvAt":ms} from any of the pilot's
   devices; the newest is kept (stored, small) and passed to the others, and given to a device that joins, so Cabin on a
   second screen and the PFD on the iPad steer to the same airport. An older one than the relay has is answered with it.
   Share my flight (src/share.js): while the pilot shares the flight, a viewer of the shared page counts as one more
   device for 30 s after each look (/last), and a point every 30 s is kept for the track (deleted when sharing stops).
   Signing out (P1, Dec 2026): each socket remembers the sign-in its ticket was bought with (sid, and when that sign-in
   runs out: sx), or the Polaris Navdata key (kid). auth.js tells the relay when one ends (POST /revoke: { sid } a
   device signed out, { kid } a key removed, { all } staff signed the pilot out) and its sockets are closed 4401. The
   relay also checks for itself, on the messages it gets: a socket whose sign-in has run out is closed at once, and once
   a minute the pilot's record is read (auth.js pilotLive) and a socket whose sign-in or key is no longer in it is
   closed (one opened in the last 2 minutes is given time, as KV may not show its sign-in here yet; the store failing
   closes nothing).
   One connection per ticket (P2, Dec 2026): a browser's ticket (wt) is let in once. The Worker passes its id (wt) to
   the pilot's relay, which keeps the ids it has let in for 90 s (longer than a ticket's 60 s) in memory and answers
   one seen again 401 before any socket is made. No KV write: an object that has been out of memory since forgets
   them, and the ticket's 60 s still hold. Polaris Navdata's tickets (wn) are used up in auth.js as before. */
/* MEDIUM5 relays and shares are private to the pilot id even if the displayed number changes hands. */
import { privateSession, wsTicket, wsTicketOnce, navWsTicketInfo, pilotLive } from './auth.js';
const CHECK_MS = 60_000, FRESH_MS = 120_000, SIGNED_OUT = 4401, WT_KEEP_MS = 90_000, WT_MAX = 2000;

export async function pfdRoute(req, url, env, h) {
  const res = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...h, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/api/efb/pfd/ticket') {
    if (req.method !== 'POST') return res({ error: 'Method not allowed' }, 405);
    const me = await privateSession(req, env);
    if (!me) return res({ error: 'Sign in first' }, 401);
    return res({ ticket: await wsTicket(env, me.u, me) });
  }
  if (path === '/api/efb/pfd/ws') {
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return res({ error: 'WebSocket only' }, 426);
    /* Polaris Navdata on the simulator PC (nav=1, with its own kind of ticket: see nav.js) only ever sends */
    const nav = url.searchParams.get('nav') === '1';
    const origin = req.headers.get('Origin') || '', allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim());
    if (!nav && !allowed.includes(origin)) return new Response('Not allowed', { status: 403 });
    const t = nav ? await navWsTicketInfo(env, url.searchParams.get('ticket')) : await wsTicketOnce(env, url.searchParams.get('ticket'));
    if (!t) return new Response('Sign in first', { status: 401 });
    const u = t.u, role = nav || url.searchParams.get('role') === 'pub' ? 'pub' : 'sub';
    const stub = env.PFD.get(env.PFD.idFromName(u));
    /* who the socket is: the pilot, and the sign-in (sid, sx) or Navdata key (kid) it came with */
    const q = new URLSearchParams({ role, u, ...(t.sid ? { sid: t.sid, sx: String(t.sx || 0) } : {}), ...(t.kid ? { kid: t.kid } : {}), ...(t.id ? { wt: t.id } : {}) });
    return stub.fetch(new Request('https://pfd/ws?' + q, req));
  }
  return res({ error: 'Not found' }, 404);
}

export class PfdRelay {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.last = null; this.lastAt = 0; this.watchUntil = 0; this.trkAt = 0; this.sh = undefined; this.chkAt = 0; this.usedWt = new Map(); }
  /* a browser ticket's id (see the top): true the first time, false when it has been let in before (kept 90 s) */
  takeWt(id, now = Date.now()) {
    for (const [k, until] of this.usedWt) if (until <= now) this.usedWt.delete(k);
    if (this.usedWt.has(id)) return false;
    if (this.usedWt.size >= WT_MAX) this.usedWt.delete(this.usedWt.keys().next().value);
    this.usedWt.set(id, now + WT_KEEP_MS);
    return true;
  }
  socks(tag, except) { return this.ctx.getWebSockets(tag).filter((w) => w !== except && w.readyState !== 3 && w.readyState !== 2); }
  send(w, m) { try { w.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch (e) {} }
  tellPub(except) { const n = this.socks('sub', except).length + (Date.now() < this.watchUntil ? 1 : 0); for (const w of this.socks('pub', except)) this.send(w, { subs: n }); }
  tellSubs(on, except) { for (const w of this.socks('sub', except)) this.send(w, { pub: on }); }
  async shareOn() { if (this.sh === undefined) this.sh = (await this.ctx.storage.get('sh')) || null; return this.sh && this.sh.exp > Date.now(); }
  async alarm() { this.tellPub(); }
  /* a socket's { u, sid, sx, kid, at } (see fetch); {} for one without */
  who(w) { try { return w.deserializeAttachment() || {}; } catch (e) { return {}; } }
  /* a socket whose sign-in or key has ended: closed, and the others told at once (as when it goes by itself) */
  drop(w, why) { try { w.close(SIGNED_OUT, why || 'Signed out'); } catch (e) {} this.gone(w); }
  /* once a minute, as messages come (webSocketMessage): the sockets whose sign-in has run out closed, then the pilot's
     record read and the sockets whose sign-in or Navdata key is no longer in it closed (see the top) */
  async recheck(now = Date.now()) {
    this.chkAt = now;
    let u = '';
    for (const w of this.ctx.getWebSockets()) {
      const a = this.who(w); if (a.u) u = a.u;
      if (a.sx && a.sx <= now && w.readyState === 1) this.drop(w, 'Your sign-in has ended');
    }
    if (!u) return;
    let live; try { live = await pilotLive(this.env, u); } catch (e) { console.warn('[pfd] sign-in check', e && e.message); return; }
    for (const w of this.ctx.getWebSockets()) {
      const a = this.who(w); if (w.readyState !== 1 || !(now - (a.at || 0) > FRESH_MS)) continue;
      if ((a.sid && !live.sids.has(a.sid)) || (a.kid && !live.kids.has(a.kid))) this.drop(w, 'Signed out');
    }
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    /* from auth.js: a sign-in or Navdata key that has ended (see the top) */
    if (path === '/revoke') {
      const b = await req.json().catch(() => ({})); let n = 0;
      for (const w of this.ctx.getWebSockets()) {
        const a = this.who(w); if (w.readyState !== 1) continue;
        if (b.all || (b.sid && a.sid === String(b.sid)) || (b.kid && a.kid === String(b.kid))) { this.drop(w, 'Signed out'); n++; }
      }
      return new Response(JSON.stringify({ ok: true, closed: n }));
    }
    if (path === '/share') {
      const b = await req.json().catch(() => ({}));
      this.sh = b.on ? { exp: +b.exp || Date.now() + 86400e3 } : null;
      if (this.sh) await this.ctx.storage.put('sh', this.sh); else await this.ctx.storage.delete('sh');
      await this.ctx.storage.put('trk', []);
      return new Response('{"ok":true}');
    }
    if (path === '/last') {
      if (!(await this.shareOn())) return new Response(JSON.stringify({ f: null, trk: [] }));
      const was = Date.now() < this.watchUntil;
      this.watchUntil = Date.now() + 30_000;
      if (!was) this.tellPub();
      await this.ctx.storage.setAlarm(Date.now() + 32_000);
      const trk = (await this.ctx.storage.get('trk')) || [];
      return new Response(JSON.stringify({ f: this.last, at: this.lastAt, trk }));
    }
    const q = new URL(req.url).searchParams, role = q.get('role') === 'pub' ? 'pub' : 'sub';
    /* a browser's ticket used before: refused before anything is made or closed (a PC's socket is not replaced) */
    const wt = q.get('wt'); if (wt && !this.takeWt(wt)) return new Response('This ticket has been used', { status: 401 });
    const [client, server] = Object.values(new WebSocketPair());
    /* one PC at a time: a new one replaces the old */
    if (role === 'pub') for (const w of this.socks('pub')) { try { w.close(4000, 'Another simulator PC took over'); } catch (e) {} }
    this.ctx.acceptWebSocket(server, [role]);
    try { server.serializeAttachment({ u: q.get('u') || '', sid: q.get('sid') || '', sx: +q.get('sx') || 0, kid: q.get('kid') || '', at: Date.now() }); } catch (e) {}
    if (role === 'pub') { this.send(server, { hello: 1, subs: this.socks('sub').length }); this.tellSubs(true); }
    else { this.send(server, { hello: 1, pub: this.socks('pub').length > 0 }); if (this.last) this.send(server, this.last); this.tellPub(); }
    const dv = await this.getDv(); if (dv && dv.at) this.send(server, { dv: dv.d, dvAt: dv.at });
    return new Response(null, { status: 101, webSocket: client });
  }
  async getDv() { if (this.dv === undefined) this.dv = (await this.ctx.storage.get('dv')) || null; return this.dv; }
  async onDv(ws, msg) {
    let j; try { j = JSON.parse(msg); } catch (e) { return; }
    const at = Math.round(+j.dvAt || 0); if (!(at > 0) || at > Date.now() + 600_000) return;
    const cur = await this.getDv();
    if (cur && cur.at >= at) { if (cur.at > at) this.send(ws, { dv: cur.d, dvAt: cur.at }); return; }
    const s = (v, n) => String(v == null ? '' : v).slice(0, n), num = (v) => (isFinite(+v) ? +v : null), x = j.dv;
    let d = null;
    if (x && typeof x === 'object') {
      if (num(x.la) == null || num(x.lo) == null || !s(x.icao, 8)) return;
      d = { icao: s(x.icao, 8), name: s(x.name, 80), la: num(x.la), lo: num(x.lo), at: num(x.at) || at, fid: s(x.fid, 64) };
      if (x.from && num(x.from.la) != null && num(x.from.lo) != null) d.from = { la: num(x.from.la), lo: num(x.from.lo) };
    }
    this.dv = { d, at }; await this.ctx.storage.put('dv', this.dv);
    for (const w of this.ctx.getWebSockets()) if (w !== ws && w.readyState === 1) this.send(w, { dv: d, dvAt: at });
  }
  async webSocketMessage(ws, msg) {
    /* a socket whose sign-in has run out says nothing more (see recheck) */
    const sx = this.who(ws).sx; if (sx && sx <= Date.now()) { this.drop(ws, 'Your sign-in has ended'); return; }
    try { await this.relay(ws, msg); } finally { if (Date.now() - this.chkAt >= CHECK_MS) await this.recheck(); }
  }
  async relay(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 4000) return;
    if (msg.startsWith('{"ping"')) { this.send(ws, '{"pong"' + msg.slice(7)); return; }
    if (msg.startsWith('{"dv"')) { await this.onDv(ws, msg); return; }
    if (this.ctx.getTags(ws)[0] !== 'pub') return;
    this.last = msg; this.lastAt = Date.now();
    for (const w of this.socks('sub')) this.send(w, msg);
    if (Date.now() - this.trkAt > 30_000) { this.trkAt = Date.now(); this.keepTrack(msg); }
  }
  async keepTrack(msg) {
    try {
      if (!(await this.shareOn())) return;
      const f = JSON.parse(msg); if (!isFinite(f.la) || !isFinite(f.lo)) return;
      const trk = (await this.ctx.storage.get('trk')) || [];
      trk.push([Math.round(f.la * 1e4) / 1e4, Math.round(f.lo * 1e4) / 1e4, Math.round(f.alt || 0)]);
      await this.ctx.storage.put('trk', trk.slice(-2880));
    } catch (e) {}
  }
  gone(ws) {
    const role = this.ctx.getTags(ws)[0];
    if (role === 'sub') this.tellPub(ws);
    else if (!this.socks('pub', ws).length) { this.last = null; this.tellSubs(false, ws); }
  }
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, ''); } catch (e) {} this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
}

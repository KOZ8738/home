/* Polaris Navdata for MSFS 2020 and 2024: the live values for the EFB's Backup PFD and its landing rate, for Ground
   (GSX Pro) and for the OOOI times, read through SimConnect, so FSUIPC is not needed for them. Two data definitions on
   the user aircraft, each asked for only while an EFB wants it:
   - the PFD's, every third simulator frame (sent on at most 15 times a second), as frames in the units the EFB reads
     from FSUIPC (bpDecode in the EFB; the same fields as frameOf in xplane.js);
   - Ground's, once a second: GSX Pro's L:vars (an external SimConnect client can read L:vars since MSFS 2020 SU12, and
     in MSFS 2024) and what the OOOI times need (on the ground, ground speed, parking brake, engines, fuel, aircraft).
   Both come in tagged form (each value with its id): a variable the simulator does not know is left out instead of
   shifting the others.
   GSX Pro makes its L:vars when it starts (Couatl, after the flight has loaded): until then they read 0, and a
   definition made before may not pick them up, so while GSX does not say it is running (FSDT_GSX_COUATL_STARTED),
   Ground's definition is made afresh once a minute.
   Ground's GSX controls (the EFB's gsx_act, triggerGsx below): GSX Pro has no variable that starts a service, only its
   menu, worked by two L:vars that an external SimConnect client can write since MSFS 2020 SU12, and in MSFS 2024 (a
   data definition on the L:var, set with SetDataOnSimObject on the user aircraft):
   - FSDT_GSX_MENU_OPEN: 0 and then 1 opens the menu (GSX acts on the change, so 0 first, as its own panel does), with
     FSDT_GSX_MENU_CHOICE -2 asking GSX to build it;
   - FSDT_GSX_MENU_CHOICE: 0-9 picks that entry of the menu shown.
   GSX builds its menu from what the stand offers, so a service's entry has no fixed number. GSX also writes the menu
   it shows to a file, for programs like this one (its first line the prompt, then one entry a line), and a service is
   chosen by its words in that file, never by a guessed number. Without the file (GSX Pro not found on this PC), only
   the menu itself and an entry the pilot picks from it are sent.
   Sent only with the aircraft on the ground and under 5 kt by MSFS's own values (at most 5 s old), checked again before
   every write; one request at a time, and the same one not again within 1.5 s. */
'use strict';
const fs = require('fs');

const DEF = { PFD: 501, GND: 502, GSX_OPEN: 503, GSX_CHOICE: 504 }, REQ = { PFD: 601, GND: 602 };
/* [key, simulation variable, units] (all as FLOAT64) */
const PFD = [
  ['pitch', 'PLANE PITCH DEGREES', 'degrees'], ['bank', 'PLANE BANK DEGREES', 'degrees'],
  ['hm', 'PLANE HEADING DEGREES MAGNETIC', 'degrees'], ['ht', 'PLANE HEADING DEGREES TRUE', 'degrees'], ['trk', 'GPS GROUND TRUE TRACK', 'degrees'],
  ['ias', 'AIRSPEED INDICATED', 'knots'], ['tas', 'AIRSPEED TRUE', 'knots'], ['gs', 'GROUND VELOCITY', 'knots'], ['vs', 'VERTICAL SPEED', 'feet per minute'],
  ['alt', 'INDICATED ALTITUDE', 'feet'], ['qnh', 'KOHLSMAN SETTING MB', 'millibars'], ['ra', 'RADIO HEIGHT', 'feet'],
  ['ball', 'TURN COORDINATOR BALL', 'position 128'], ['mach', 'AIRSPEED MACH', 'mach'], ['gnd', 'SIM ON GROUND', 'bool'],
  ['la', 'PLANE LATITUDE', 'degrees'], ['lo', 'PLANE LONGITUDE', 'degrees'], ['oat', 'AMBIENT TEMPERATURE', 'celsius'],
  ['wsp', 'AMBIENT WIND VELOCITY', 'knots'], ['wd', 'AMBIENT WIND DIRECTION', 'degrees'], ['gf', 'G FORCE', 'gforce'],
  ['td', 'PLANE TOUCHDOWN NORMAL VELOCITY', 'feet per minute'],
  /* for the black box (blackbox.js): the gear lever, the flap and spoiler levers (0-1), the autopilot */
  ['gear', 'GEAR HANDLE POSITION', 'bool'], ['flaps', 'FLAPS HANDLE PERCENT', 'percent over 100'], ['sp', 'SPOILERS HANDLE POSITION', 'percent over 100'],
  ['ap', 'AUTOPILOT MASTER', 'bool'],
];
/* GSX Pro's L:vars, by the keys the EFB uses for them (GX_L in the EFB) */
const GSX = [['coua', 'FSDT_GSX_COUATL_STARTED'], ['board', 'FSDT_GSX_BOARDING_STATE'], ['deboard', 'FSDT_GSX_DEBOARDING_STATE'], ['cater', 'FSDT_GSX_CATERING_STATE'],
  ['fuel', 'FSDT_GSX_REFUELING_STATE'], ['dep', 'FSDT_GSX_DEPARTURE_STATE'], ['deice', 'FSDT_GSX_DEICING_STATE'], ['cargoB', 'FSDT_GSX_BOARDING_CARGO_PERCENT'],
  ['cargoD', 'FSDT_GSX_DEBOARDING_CARGO_PERCENT'], ['hose', 'FSDT_GSX_FUELHOSE_CONNECTED'], ['deice2', 'FSDT_GSX_DEICE_STATE'],
  ['paxB', 'FSDT_GSX_NUMPASSENGERS_BOARDING_TOTAL'], ['paxD', 'FSDT_GSX_NUMPASSENGERS_DEBOARDING_TOTAL'], ['pax', 'FSDT_GSX_NUMPASSENGERS']];
const GND = [['gnd', 'SIM ON GROUND', 'bool'], ['kt', 'GROUND VELOCITY', 'knots'], ['la', 'PLANE LATITUDE', 'degrees'], ['lo', 'PLANE LONGITUDE', 'degrees'], ['pbrk', 'BRAKE PARKING POSITION', 'bool'], ['fob', 'FUEL TOTAL QUANTITY WEIGHT', 'pounds'],
  ['e1', 'GENERAL ENG COMBUSTION:1', 'bool'], ['e2', 'GENERAL ENG COMBUSTION:2', 'bool'], ['e3', 'GENERAL ENG COMBUSTION:3', 'bool'], ['e4', 'GENERAL ENG COMBUSTION:4', 'bool'],
  ...GSX.map(([k, l]) => ['x.' + k, 'L:' + l, 'number'])];
/* GSX's menu L:vars, written for Ground's controls */
const GSX_LVAR = { open: 'L:FSDT_GSX_MENU_OPEN', choice: 'L:FSDT_GSX_MENU_CHOICE' };
/* the EFB's GSX actions: menu (open it), choice (entry 0-9 of the menu shown), and the services, each found in GSX's
   menu by its words (want), never by an entry that stops or no longer offers it (NOT, avoid) */
const GSX_NOT = ['cancel', 'stop', 'abort', 'no longer', 'not available', 'unavailable', 'completed'];
const GSX_SVC = {
  boarding: { label: 'boarding', want: ['boarding'], avoid: ['deboard', 'de-board', 'bridge', 'jetway'] },
  deboarding: { label: 'deboarding', want: ['deboard', 'de-board', 'disembark'] },
  refueling: { label: 'refueling', want: ['refuel'] },
  catering: { label: 'catering', want: ['catering'] },
  pushback: { label: 'pushback', want: ['pushback', 'push back', 'push-back'] },
  deice: { label: 'de-icing', want: ['de-ic', 'deic', 'de ic'] },
  jetway: { label: 'the jetway', want: ['jetway', 'jet bridge', 'jetbridge', 'boarding bridge'] },
  gpu: { label: 'the GPU', want: ['gpu', 'ground power', 'external power'] },
};
const GSX_ACTIONS = ['menu', 'choice', ...Object.keys(GSX_SVC)];
/* the entries that only lead to more of the menu (looked into once, when a service is not on the first page) */
const GSX_MORE = { want: ['additional services', 'next page'] };
/* waits (ms): MENU_OPEN's 0 before its 1 (GSX's panel: 150), looking at the menu file, for the menu to come up, for
   what follows an entry, the same request again, the aircraft's values at most this old */
const GSX_T = { pulse: 200, poll: 250, open: 5000, next: 2000, again: 1500, stale: 5000 };
/* GSX's menu file: { boot } while GSX is not running (its #BOOT# messages), else { title, items } (an entry's number
   is its line, so a blank one keeps its place; at most 10 can be chosen) */
function parseGsxMenu(text) {
  const lines = String(text || '').replace(/\r/g, '').replace(/<br\s*\/?>/gi, '\n').split('\n');
  const clean = (s) => s.replace(/<[^>]+>/g, '').trim();
  if (/^#BOOT#/.test(lines[0] || '')) return { boot: clean(lines[0].replace(/^#BOOT#/, '')).slice(0, 200), title: '', items: [] };
  const items = lines.slice(1).map((s) => clean(s).replace(/^(\[\d+\]\s*|\d+[.):-]\s+)/, '').slice(0, 120));
  while (items.length && !items[items.length - 1]) items.pop();
  return { title: clean(lines[0] || '').slice(0, 200), items: items.slice(0, 10) };
}
/* the first entry with the words wanted and none of those not, or -1 */
function gsxEntry(page, s) {
  const no = s === GSX_MORE ? [] : GSX_NOT.concat(s.avoid || []);
  return page.items.findIndex((e) => { const l = e.toLowerCase(); return s.want.some((w) => l.includes(w)) && !no.some((w) => l.includes(w)); });
}
/* GSX's menu file as it is now ({ text, at: when written }), or null */
function readGsxMenu(file) {
  if (!file) return null;
  try { const st = fs.statSync(file); return { text: fs.readFileSync(file, 'utf8'), at: st.mtimeMs }; } catch (e) { return null; }
}
const wrap = (a) => ((a % 360) + 360) % 360;
const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const fx = (v, d) => +v.toFixed(d);

/* one PFD frame from the last values (td: the touchdown vertical speed, given as tdv for 5 s after it) */
function frameOf(v, now, td) {
  const ht = n(v.ht), hm = n(v.hm), mv = ht != null && hm != null ? wrap180(ht - hm) : 0, gs = n(v.gs) || 0;
  const la = n(v.la), lo = n(v.lo), pos = la != null && lo != null && (la || lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
  return {
    /* MSFS's pitch is positive nose down and its bank positive to the left (as FSUIPC's, and as FlyByWire's A32NX turns
       round "to conform to standard aeronautical norms"): the EFB's are the other way */
    t: now, p: fx(-(n(v.pitch) || 0), 2), b: fx(-(n(v.bank) || 0), 2), h: fx(wrap(hm != null ? hm : (ht || 0) - mv), 2),
    k: gs > 1 && n(v.trk) != null ? fx(wrap(v.trk - mv), 1) : null,
    ias: fx(n(v.ias) || 0, 1), tas: Math.round(n(v.tas) || 0), gs: Math.round(gs), vs: Math.round(n(v.vs) || 0),
    alt: Math.round(n(v.alt) || 0), qnh: fx(n(v.qnh) || 1013.25, 1), ra: Math.round(n(v.ra) || 0),
    ball: fx(Math.max(-1, Math.min(1, (n(v.ball) || 0) / 127)), 2), m: fx(n(v.mach) || 0, 3), g: Number(v.gnd) ? 1 : 0,
    la: pos ? fx(la, 5) : null, lo: pos ? fx(lo, 5) : null, mv: fx(mv, 1), oat: fx(n(v.oat) || 0, 1),
    wsp: Math.round(n(v.wsp) || 0), wd: Math.round(wrap(n(v.wd) || 0)), gf: fx(n(v.gf) != null ? v.gf : 1, 2),
    tdv: td && now - td.at < 5000 ? td.v : 0,
    gear: n(v.gear) == null ? null : v.gear ? 1 : 0, flaps: n(v.flaps) == null ? null : fx(v.flaps, 2), sp: n(v.sp) == null ? null : fx(v.sp, 2), ap: n(v.ap) == null ? null : v.ap ? 1 : 0,
  };
}

class MsfsLive {
  /* handle: node-simconnect's connection; SC: the node-simconnect module (its enums and constants);
     o = { onFrame(frame), onGsx({ v, g }), log(), now(), gsxMenu() (GSX's menu file: readGsxMenu's), sleep(ms) } */
  constructor(handle, SC, o = {}) {
    this.h = handle; this.SC = SC; this.onFrame = o.onFrame || (() => {}); this.onGsx = o.onGsx || (() => {}); this.log = o.log || (() => {});
    this.now = o.now || Date.now; this.fast = false; this.gsx = false; this.vals = {}; this.td = null; this.prevGnd = null; this.prevTd = null; this.airVs = 0; this.sentAt = 0;
    this.keys = { [DEF.PFD]: PFD, [DEF.GND]: GND }; this.sent = new Map(); this.bad = new Set(); this.gndIds = []; this.gndAt = 0; this.gsxTold = false;
    /* Ground's controls: the aircraft on the ground and its speed, as last given ({ gnd, kt, at }); GSX's menu file;
       the request under way, when each was last asked for, the writes sent (by sendId) and one MSFS refused */
    this.ground = null; this.gsxMenu = o.gsxMenu || null; this.sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gsxBusy = false; this.gsxLast = new Map(); this.wSent = new Map(); this.wFail = ''; this.wDefined = false; this.closed = false;
    this.define();
    handle.on('simObjectData', (r) => { try { this.onData(r); } catch (e) { this.log('MSFS values: ' + e.message); } });
    handle.on('exception', (x) => {
      const w = this.wSent.get(x && x.sendId);
      if (w) { this.wFail = w + ' (SimConnect exception ' + x.exception + ')'; this.log('MSFS did not take ' + this.wFail); return; }
      const nm = this.sent.get(x && x.sendId); if (nm && !this.bad.has(nm)) { this.bad.add(nm); this.log('MSFS does not give ' + nm + ' (SimConnect exception ' + x.exception + '): left out'); }
    });
  }
  define() {
    const T = this.SC.SimConnectDataType;
    PFD.forEach(([, name, unit], i) => { const id = this.h.addToDataDefinition(DEF.PFD, name, unit, T.FLOAT64, 0, i); this.sent.set(id, name); });
    this.defineGnd();
  }
  defineGnd() {
    const T = this.SC.SimConnectDataType, add = (name, unit, type, i) => { const id = this.h.addToDataDefinition(DEF.GND, name, unit, type, 0, i); this.sent.set(id, name); this.gndIds.push(id); };
    GND.forEach(([, name, unit], i) => add(name, unit, T.FLOAT64, i));
    /* the aircraft's title last (index after the numbers) */
    add('TITLE', null, T.STRING256, GND.length);
  }
  /* Ground's definition made afresh (and asked for again), its L:vars looked up anew */
  redefineGnd() {
    const P = this.SC.SimConnectPeriod, F = this.SC.DataRequestFlag.DATA_REQUEST_FLAG_TAGGED, U = this.SC.SimConnectConstants.OBJECT_ID_USER;
    this.h.requestDataOnSimObject(REQ.GND, DEF.GND, U, P.NEVER, F, 0, 0, 0);
    if (typeof this.h.clearDataDefinition === 'function') this.h.clearDataDefinition(DEF.GND);
    for (const id of this.gndIds) this.sent.delete(id);
    this.gndIds = []; for (const nm of [...this.bad]) if (/^L:/.test(nm)) this.bad.delete(nm);
    this.defineGnd();
    this.h.requestDataOnSimObject(REQ.GND, DEF.GND, U, P.SECOND, F, 0, 0, 0);
  }
  /* fast: the PFD's values; gsx: Ground's. Asked for, or stopped, only when that changes */
  want(fast, gsx) {
    const P = this.SC.SimConnectPeriod, F = this.SC.DataRequestFlag.DATA_REQUEST_FLAG_TAGGED, U = this.SC.SimConnectConstants.OBJECT_ID_USER;
    if (!!fast !== this.fast) {
      this.fast = !!fast; this.vals = {}; this.td = null; this.prevGnd = null;
      this.h.requestDataOnSimObject(REQ.PFD, DEF.PFD, U, fast ? P.SIM_FRAME : P.NEVER, F, 0, fast ? 2 : 0, 0);
    }
    if (!!gsx !== this.gsx) { this.gsx = !!gsx; this.gndAt = this.now(); this.h.requestDataOnSimObject(REQ.GND, DEF.GND, U, gsx ? P.SECOND : P.NEVER, F, 0, 0, 0); }
  }
  stop() { try { this.want(false, false); } catch (e) { /* closed */ } }
  /* the connection is gone: a GSX request under way stops before its next write */
  close() { this.closed = true; }
  /* why GSX may not be worked now ('' when it may): MSFS gone, a write MSFS refused, or the aircraft not stationary on
     the ground (or its values not known lately: never assumed) */
  gsxStop() {
    if (this.closed) return 'MSFS is not connected';
    if (this.wFail) return 'MSFS did not take ' + this.wFail;
    const s = this.ground;
    if (!s || this.now() - s.at > GSX_T.stale) return 'The aircraft’s state is not known yet (keep Ground open on the EFB)';
    if (s.gnd !== 1 || s.kt == null || !(Math.abs(s.kt) < 5)) return 'Aircraft must be stationary on the ground';
    return '';
  }
  /* GSX's menu L:vars, defined afresh for each request (GSX makes its L:vars when it starts: one defined before may not
     be the one GSX reads) */
  defineGsxWrites() {
    const T = this.SC.SimConnectDataType;
    this.wSent.clear(); this.wFail = '';
    for (const [k, def] of [['open', DEF.GSX_OPEN], ['choice', DEF.GSX_CHOICE]]) {
      if (this.wDefined && typeof this.h.clearDataDefinition === 'function') this.h.clearDataDefinition(def);
      this.wSent.set(this.h.addToDataDefinition(def, GSX_LVAR[k], 'number', T.FLOAT64, 0, 0), GSX_LVAR[k]);
    }
    this.wDefined = true;
  }
  /* one write (k: open or choice), only while GSX may be worked */
  writeGsx(k, v) {
    const why = this.gsxStop(); if (why) throw Object.assign(new Error(why), { gsx: true });
    if (typeof this.h.setDataOnSimObject !== 'function') throw Object.assign(new Error('This SimConnect cannot write L:vars'), { gsx: true });
    const b = new this.SC.RawBuffer(8); b.writeFloat64(v);
    this.wSent.set(this.h.setDataOnSimObject(k === 'open' ? DEF.GSX_OPEN : DEF.GSX_CHOICE, this.SC.SimConnectConstants.OBJECT_ID_USER, { buffer: b, arrayCount: 0, tagged: false }), GSX_LVAR[k]);
  }
  readMenu() { try { return this.gsxMenu ? this.gsxMenu() : null; } catch (e) { return null; } }
  /* the menu GSX shows once its file has changed from `before` (null if it has not within ms); { boot } while GSX does
     not run */
  async nextMenu(before, ms) {
    if (!this.gsxMenu) return null;
    for (let t = 0; ; t += GSX_T.poll) {
      const m = this.readMenu();
      if (m && (!before || m.at !== before.at || m.text !== before.text)) { const p = parseGsxMenu(m.text); if (p.boot || p.items.length) return p; }
      if (t >= ms || this.closed) return null;
      await this.sleep(GSX_T.poll);
    }
  }
  /* Ground's GSX controls, from the EFB: resolves to { ok, error } and, when GSX's menu file is read, item (the entry
     chosen) and menu ({ title, items }: what GSX shows after, for the pilot to answer with choice) */
  async triggerGsx(action, index) {
    const a = typeof action === 'string' && GSX_ACTIONS.includes(action) ? action : '';
    if (!a) return { ok: false, error: 'Unknown GSX action' };
    if (a === 'choice' && !(Number.isInteger(index) && index >= 0 && index <= 9)) return { ok: false, error: 'GSX menu choice must be 0 to 9' };
    if (this.closed) return { ok: false, error: 'MSFS is not connected' };
    if (this.gsxBusy) return { ok: false, error: 'GSX is still busy with the last request' };
    /* (a write MSFS refused was the last request's) */
    this.wFail = '';
    const why = this.gsxStop(); if (why) return { ok: false, error: why };
    const now = this.now(), last = this.gsxLast.get(a);
    if (last != null && now - last < GSX_T.again) return { ok: false, error: 'Asked a moment ago: wait before asking again' };
    if (GSX_SVC[a] && !this.readMenu()) return { ok: false, error: 'GSX’s menu cannot be read on this PC (is GSX Pro installed here?), so no entry is guessed' };
    /* (the wait for the same again runs from when it is done: a second tap just after a slow one is still a double tap) */
    this.gsxLast.set(a, now); this.gsxBusy = true;
    try { return await this.gsxRun(a, index); }
    catch (e) { return { ok: false, error: e && e.gsx ? e.message : 'MSFS did not take it: ' + ((e && e.message) || e) }; }
    finally { this.gsxBusy = false; this.gsxLast.set(a, this.now()); }
  }
  async gsxRun(a, index) {
    this.defineGsxWrites();
    if (a === 'choice') {
      const before = this.readMenu(), page = before && parseGsxMenu(before.text);
      if (page && !page.boot && page.items.length && index >= page.items.length) return { ok: false, error: 'GSX’s menu has no entry ' + (index + 1) };
      this.writeGsx('choice', index);
      return { ok: true, menu: await this.nextMenu(before, GSX_T.next) };
    }
    /* the menu opened: 0 and then 1, and asked to be built */
    const before = this.readMenu();
    this.writeGsx('open', 0); await this.sleep(GSX_T.pulse);
    this.writeGsx('open', 1); this.writeGsx('choice', -2);
    if (!before) return { ok: true, menu: null };
    let page = await this.nextMenu(before, GSX_T.open);
    if (page && page.boot) return { ok: false, error: 'GSX Pro is not running: ' + page.boot };
    if (a === 'menu') return { ok: true, menu: page };
    if (!page) return { ok: false, error: 'GSX’s menu did not come up' };
    const svc = GSX_SVC[a];
    let i = gsxEntry(page, svc);
    if (i < 0) {
      const more = gsxEntry(page, GSX_MORE);
      if (more >= 0) {
        const b2 = this.readMenu(); this.writeGsx('choice', more);
        const sub = await this.nextMenu(b2, GSX_T.open);
        if (!sub || sub.boot) return { ok: false, error: 'GSX’s menu did not come up' };
        page = sub; i = gsxEntry(page, svc);
      }
    }
    if (i < 0) return { ok: false, error: 'GSX does not offer ' + svc.label + ' here now', menu: page };
    const b3 = this.readMenu(); this.writeGsx('choice', i);
    return { ok: true, item: page.items[i], menu: await this.nextMenu(b3, GSX_T.next) };
  }
  /* tagged data: datum id, then its value, for each value the simulator gave */
  read(r) {
    const L = this.keys[r.defineID], out = {};
    for (let i = 0; i < r.defineCount; i++) {
      const id = r.data.readUint32();
      if (id === L.length) out.title = r.data.readString256().trim();
      else { const v = r.data.readFloat64(); if (L[id]) out[L[id][0]] = v; }
    }
    return out;
  }
  onData(r) {
    if (r.requestID === REQ.PFD && this.fast) {
      const v = Object.assign(this.vals, this.read(r)), now = this.now(), g = Number(v.gnd) ? 1 : 0;
      /* touchdown: the vertical speed the simulator gives for it (PLANE TOUCHDOWN NORMAL VELOCITY: ft/s, positive
         downwards, kept until the next touchdown; its size, once it differs from the last landing's), or else the
         last vertical speed in the air */
      if (this.prevGnd === 0 && g === 1) this.td = { v: Math.round(this.airVs), at: now, td0: this.prevTd };
      if (this.td && now - this.td.at < 1000 && n(v.td) && v.td !== this.td.td0) { this.td.v = -Math.round(Math.abs(v.td)); this.td.td0 = v.td; }
      if (!g) this.airVs = n(v.vs) || 0;
      this.prevGnd = g; this.prevTd = n(v.td);
      /* (for Ground's controls: a missing on-the-ground or speed is not taken as stationary) */
      this.ground = { gnd: v.gnd == null ? null : g, kt: n(v.gs), at: now };
      if (now - this.sentAt < 60 && !(this.td && this.td.at === now)) return;
      this.sentAt = now; this.onFrame(frameOf(v, now, this.td));
    } else if (r.requestID === REQ.GND && this.gsx) {
      const v = this.read(r), x = {};
      for (const [k] of GSX) x[k] = Math.round(n(v['x.' + k]) || 0);
      const now = this.now();
      this.ground = { gnd: v.gnd == null ? null : Number(v.gnd) ? 1 : 0, kt: n(v.kt), at: now };
      if (x.coua === 1) this.gsxTold = false;
      else if (now - this.gndAt >= 60000) {
        this.gndAt = now;
        if (!this.gsxTold) { this.gsxTold = true; this.log('GSX Pro not running (yet): its values looked up afresh once a minute'); }
        try { this.redefineGnd(); } catch (e) { this.log('MSFS Ground values: ' + e.message); }
      }
      this.onGsx({ v: x, g: { title: v.title || '', gnd: Number(v.gnd) ? 1 : 0, kt: fx(n(v.kt) || 0, 1), pbrk: Number(v.pbrk) ? 1 : 0,
        eng: ['e1', 'e2', 'e3', 'e4'].filter((k) => Number(v[k]) > 0).length, fob: Math.round((n(v.fob) || 0) * 0.45359237), la: n(v.la), lo: n(v.lo) } });
    }
  }
}

module.exports = { MsfsLive, frameOf, PFD, GND, GSX, DEF, REQ, GSX_ACTIONS, GSX_LVAR, GSX_T, parseGsxMenu, readGsxMenu };

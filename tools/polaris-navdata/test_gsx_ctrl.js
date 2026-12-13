/* Ground's GSX controls (msfs.js, triggerGsx; main.js, gsx_act), without MSFS or GSX: a stand-in SimConnect connection
   takes the L:var writes, a stand-in GSX answers them by writing its menu file as GSX Pro does (the prompt, then one
   entry a line), on a stand-in clock. Then Polaris Navdata itself, started with --no-msfs (so never connected to an
   MSFS running on this PC): hello says gsxControl, and gsx_act is answered. node test_gsx_ctrl.js */
'use strict';
const EventEmitter = require('events'), fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process');
const { MsfsLive, GND, PFD, DEF, REQ, GSX_ACTIONS, GSX_LVAR, GSX_T, parseGsxMenu, readGsxMenu } = require('./msfs');
let ok = true, nOk = 0, nFail = 0;
const ck = (name, cond, extra) => { ok = ok && !!cond; if (cond) nOk++; else nFail++; console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? ' ' + JSON.stringify(extra) : '')); };

/* node-simconnect when installed; a stand-in with the same enums and buffer calls otherwise (as test_msfs.js) */
let SC = null, real = false;
try { SC = require('node-simconnect'); real = true; } catch (e) {
  class RawBuffer {
    constructor(n) { this.b = Buffer.alloc(typeof n === 'number' ? n : n.length); if (typeof n !== 'number') n.copy(this.b); this.o = 0; }
    writeInt32(v) { this.b.writeInt32LE(v, this.o); this.o += 4; } writeFloat64(v) { this.b.writeDoubleLE(v, this.o); this.o += 8; }
    writeString256(v) { const x = Buffer.alloc(256); x.write(v || '', 'latin1'); x.copy(this.b, this.o); this.o += 256; }
    getBuffer() { return this.b.subarray(0, this.o); } setOffset(o) { this.o = o; }
    readUint32() { const v = this.b.readUInt32LE(this.o); this.o += 4; return v; } readFloat64() { const v = this.b.readDoubleLE(this.o); this.o += 8; return v; }
    readString256() { const x = this.b.subarray(this.o, this.o + 256); this.o += 256; const i = x.indexOf(0); return (i < 0 ? x : x.subarray(0, i)).toString('latin1'); }
  }
  SC = { RawBuffer, SimConnectDataType: { FLOAT64: 4, STRING256: 9 }, SimConnectPeriod: { NEVER: 0, ONCE: 1, VISUAL_FRAME: 2, SIM_FRAME: 3, SECOND: 4 },
    DataRequestFlag: { DATA_REQUEST_FLAG_DEFAULT: 0, DATA_REQUEST_FLAG_CHANGED: 1, DATA_REQUEST_FLAG_TAGGED: 2 }, SimConnectConstants: { OBJECT_ID_USER: 0 } };
}
console.log('with ' + (real ? 'node-simconnect' : 'a stand-in for node-simconnect'));

/* the stand-in connection: data definitions, requests, and the L:var writes (each with its value) */
class FakeSim extends EventEmitter {
  constructor() { super(); this.defs = {}; this.reqs = []; this.n = 100; this.cleared = []; this.writes = []; this.down = false; this.onWrite = null; }
  addToDataDefinition(def, name, unit, type, eps, id) { if (this.down) throw new Error('socket closed'); (this.defs[def] = this.defs[def] || []).push({ name, unit, type, id }); return ++this.n; }
  clearDataDefinition(def) { this.cleared.push(def); delete this.defs[def]; return ++this.n; }
  requestDataOnSimObject(req, def, obj, period, flags, origin, interval) { this.reqs.push({ req, def, obj, period, flags, interval }); return ++this.n; }
  setDataOnSimObject(def, obj, data) {
    if (this.down) throw new Error('This socket has been ended by the other party');
    const d = this.defs[def] || [], b = data.buffer.getBuffer();
    const w = { def, obj, name: d.length === 1 ? d[0].name : '?', unit: d[0] && d[0].unit, type: d[0] && d[0].type, v: b.length === 8 ? b.readDoubleLE(0) : NaN, tagged: data.tagged, sendId: ++this.n };
    this.writes.push(w); if (this.onWrite) this.onWrite(w); return w.sendId;
  }
  send(req, def, pairs) {
    const b = new SC.RawBuffer(8192);
    for (const [id, v] of pairs) { b.writeInt32(id); if (typeof v === 'string') b.writeString256(v); else b.writeFloat64(v); }
    const r = new SC.RawBuffer(b.getBuffer()); r.setOffset(0);
    this.emit('simObjectData', { requestID: req, defineID: def, objectID: 0, flags: 2, entryNumber: 1, outOf: 1, defineCount: pairs.length, data: r });
  }
}
const idx = (list, k) => list.findIndex((x) => x[0] === k);
const OPEN = GSX_LVAR.open, CHOICE = GSX_LVAR.choice;
/* what was written, as "OPEN=1" etc. */
const said = (ws) => ws.map((w) => (w.name === OPEN ? 'OPEN' : w.name === CHOICE ? 'CHOICE' : w.name) + '=' + w.v);

/* GSX's menus at a gate, as GSX Pro writes them to its menu file */
const MAIN = ['Ramp services at A5', 'Request Deboarding', 'Request Catering service', 'Request Refueling', 'Request Boarding', 'Request Pushback', 'Operate jetways', 'Operate stairs', 'Additional services ▶'].join('\n') + '\n';
const MORE = ['Additional services', 'GPU: connect ground power', 'Request De-Icing', 'Request Lavatory service', 'Request Water service', '↑ Back'].join('\n') + '\n';
const OPERATOR = ['Select handling operator', 'GSX choice', 'Menzies', 'Swissport'].join('\n') + '\n';

/* one setup: the connection, Ground's values, the stand-in GSX (menu file, answering writes after `lag` ms) and clock */
function setup(o = {}) {
  const sim = new FakeSim(), logs = [], st = { T: 1_000_000, file: o.file === undefined ? { text: 'Old prompt\nOld entry\n', at: 1 } : o.file, lag: o.lag == null ? 300 : o.lag, due: [], gsx: o.gsx !== false };
  const L = new MsfsLive(sim, SC, { log: (m) => logs.push(m), now: () => st.T, gsxMenu: o.noMenu ? null : () => (st.file ? { ...st.file } : null),
    sleep: async (ms) => { st.T += ms; for (const e of st.due.filter((x) => x.at <= st.T)) { st.due.splice(st.due.indexOf(e), 1); e.f(); } if (st.g) ground(...st.g); if (o.onSleep) o.onSleep(st, L); } });
  const show = (text) => { st.file = { text, at: (st.file ? st.file.at : 0) + 1 }; };
  const later = (f) => st.due.push({ at: st.T + st.lag, f });
  /* the stand-in GSX: OPEN 0 then 1 with CHOICE -2 shows the first page; an entry leads to what o.pages gives for it */
  let page = null, wasOpen = 0;
  sim.onWrite = (w) => {
    if (!st.gsx) return;
    if (w.name === OPEN) { if (w.v === 1 && wasOpen === 0) page = 'opening'; wasOpen = w.v; return; }
    if (w.name !== CHOICE) return;
    if (w.v === -2 && page === 'opening') { page = o.first || MAIN; const p = page; later(() => show(p)); return; }
    if (w.v >= 0) { const next = (o.pages || {})[page + '#' + w.v]; if (next) { page = next; later(() => show(next)); } }
  };
  /* Ground's values (as MSFS gives them once a second while the EFB wants Ground's: the last ones again as the clock goes) */
  L.want(false, true);
  const ground = (gnd, kt) => (st.g = [gnd, kt]) && sim.send(REQ.GND, DEF.GND, [[idx(GND, 'gnd'), gnd], [idx(GND, 'kt'), kt], [idx(GND, 'x.coua'), 1]].filter((p) => p[1] !== undefined));
  if (o.ground !== false) ground(1, 0);
  return { sim, L, st, logs, ground, show };
}
const pages = { [MAIN + '#7']: MORE, [MAIN + '#2']: OPERATOR, [MAIN + '#3']: OPERATOR };

(async () => {
  /* the actions: exactly these */
  ck('the actions: menu, choice and the eight services', GSX_ACTIONS.slice().sort().join() === ['menu', 'choice', 'boarding', 'deboarding', 'refueling', 'catering', 'pushback', 'deice', 'jetway', 'gpu'].sort().join(), GSX_ACTIONS);
  ck('GSX’s menu L:vars', OPEN === 'L:FSDT_GSX_MENU_OPEN' && CHOICE === 'L:FSDT_GSX_MENU_CHOICE');

  /* GSX's menu file */
  const pm = parseGsxMenu(MAIN);
  ck('menu file: the prompt, then one entry a line', pm.title === 'Ramp services at A5' && pm.items.length === 8 && pm.items[0] === 'Request Deboarding' && pm.items[7] === 'Additional services ▶', pm);
  const pm2 = parseGsxMenu('Title\r\n1. First\r\n\r\n[3] Third\r\n\r\n\r\n');
  ck('menu file: CRLF, numbering left out, a blank entry keeps its place, blank ones at the end dropped', pm2.items.length === 3 && pm2.items[0] === 'First' && pm2.items[1] === '' && pm2.items[2] === 'Third', pm2);
  const pm3 = parseGsxMenu('<b>Ramp</b><br>A<br/>B');
  ck('menu file: HTML breaks and tags', pm3.title === 'Ramp' && pm3.items.join() === 'A,B', pm3);
  const pb = parseGsxMenu("#BOOT# GSX has been closed from the Tray icon. Use 'Start Couatl for GSX MSFS' to restart it.\n");
  ck('menu file: GSX not running (#BOOT#)', /closed from the Tray icon/.test(pb.boot) && pb.items.length === 0, pb);
  ck('menu file: at most 10 entries (0-9)', parseGsxMenu('T\n' + Array.from({ length: 14 }, (_, i) => 'E' + i).join('\n')).items.length === 10);
  ck('menu file: nothing', parseGsxMenu('').items.length === 0 && parseGsxMenu(null).items.length === 0);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pn-gsx-')), 'menu');
  fs.writeFileSync(tmp, MAIN);
  const rf = readGsxMenu(tmp);
  ck('menu file read, with when it was written', rf && rf.text === MAIN && typeof rf.at === 'number' && rf.at > 0);
  ck('no menu file: null (and no file named: null)', readGsxMenu(tmp + '-none') === null && readGsxMenu('') === null && readGsxMenu(undefined) === null);

  /* unknown actions: refused, nothing written */
  {
    const { sim, L } = setup();
    const bad = ['foo', '', null, undefined, 123, {}, ['boarding'], '__proto__', 'constructor', 'toString', 'BOARDING', 'boarding ', 'menu_open', 'close'];
    const rs = []; for (const b of bad) rs.push(await L.triggerGsx(b, 0));
    ck('unknown actions (other words, case, objects, prototype names): refused', rs.every((r) => r.ok === false && r.error === 'Unknown GSX action'), rs.map((r) => r.error));
    ck('and nothing written to MSFS', sim.writes.length === 0 && !sim.defs[DEF.GSX_OPEN], sim.writes.length);
  }

  /* choice: 0 to 9 only */
  {
    const { sim, L, st } = setup({ file: { text: 'Prompt\n' + Array.from({ length: 10 }, (_, i) => 'Entry ' + i).join('\n') + '\n', at: 5 } });
    const bad = [-1, 10, 1.5, '3', null, undefined, NaN, Infinity, -0.5, 99];
    const rs = []; for (const b of bad) rs.push(await L.triggerGsx('choice', b));
    ck('choice outside 0-9 (or not a whole number): refused', rs.every((r) => r.ok === false && r.error === 'GSX menu choice must be 0 to 9'), rs.map((r) => r.error));
    ck('and nothing written', sim.writes.length === 0);
    const r0 = await L.triggerGsx('choice', 0);
    ck('choice 0: written (MENU_CHOICE 0)', r0.ok === true && sim.writes.length === 1 && sim.writes[0].name === CHOICE && sim.writes[0].v === 0, { r0, w: said(sim.writes) });
    st.T += GSX_T.again;
    const r9 = await L.triggerGsx('choice', 9);
    ck('choice 9: written (MENU_CHOICE 9)', r9.ok === true && sim.writes.length === 2 && sim.writes[1].v === 9, said(sim.writes));
    ck('written as a FLOAT64 "number" on the user aircraft, untagged', sim.writes.every((w) => w.obj === SC.SimConnectConstants.OBJECT_ID_USER && w.unit === 'number' && w.type === SC.SimConnectDataType.FLOAT64 && w.tagged === false), sim.writes);
  }
  {
    const { sim, L } = setup({ file: { text: 'Select operator\nGSX choice\nMenzies\n', at: 5 } });
    const r = await L.triggerGsx('choice', 2);
    ck('choice past the menu GSX shows: refused, nothing written', r.ok === false && /no entry 3/.test(r.error) && sim.writes.length === 0, r);
  }

  /* safety: only stationary on the ground */
  {
    const { sim, L, st, ground } = setup({ ground: false });
    const r0 = await L.triggerGsx('boarding');
    ck('no values from MSFS yet: refused (not taken as on the ground)', r0.ok === false && /not known/.test(r0.error), r0);
    ground(0, 0);
    const air = []; for (const a of GSX_ACTIONS) air.push(await L.triggerGsx(a, 1));
    ck('in the air: every action refused', air.every((r) => r.ok === false && r.error === 'Aircraft must be stationary on the ground'), air.map((r) => r.error));
    ground(0, 250);
    ck('in the air at 250 kt: refused', (await L.triggerGsx('pushback')).error === 'Aircraft must be stationary on the ground');
    ground(1, 5);
    const mv = []; for (const a of GSX_ACTIONS) mv.push(await L.triggerGsx(a, 1));
    ck('on the ground at 5 kt: every action refused', mv.every((r) => r.ok === false && r.error === 'Aircraft must be stationary on the ground'), mv.map((r) => r.error));
    ground(1, 30);
    ck('taxiing at 30 kt: refused', (await L.triggerGsx('menu')).error === 'Aircraft must be stationary on the ground');
    ground(1, -6);
    ck('moving backwards at 6 kt: refused', (await L.triggerGsx('menu')).error === 'Aircraft must be stationary on the ground');
    ground(1, undefined);
    ck('the ground speed not given: refused', (await L.triggerGsx('menu')).error === 'Aircraft must be stationary on the ground');
    sim.send(REQ.GND, DEF.GND, [[idx(GND, 'kt'), 0]]);
    ck('on the ground not given: refused', (await L.triggerGsx('menu')).error === 'Aircraft must be stationary on the ground');
    ck('and nothing written for any of these', sim.writes.length === 0, said(sim.writes));
    ground(1, 4.9);
    const okSlow = await L.triggerGsx('menu');
    ck('on the ground at 4.9 kt: sent', okSlow.ok === true && sim.writes.length > 0, okSlow);
    st.T += GSX_T.stale + 1000; const n = sim.writes.length;
    const stale = await L.triggerGsx('boarding');
    ck('values more than 5 s old: refused, nothing written', stale.ok === false && /not known/.test(stale.error) && sim.writes.length === n, stale);
  }
  {
    /* the PFD's values (while the Backup PFD is open) count too */
    const { sim, L } = setup({ ground: false });
    L.want(true, true);
    const pfd = (o) => Object.entries(o).map(([k, v]) => [idx(PFD, k), v]);
    sim.send(REQ.PFD, DEF.PFD, pfd({ gnd: 0, gs: 140, vs: -700 }));
    ck('PFD values in the air: refused', (await L.triggerGsx('menu')).error === 'Aircraft must be stationary on the ground');
    sim.send(REQ.PFD, DEF.PFD, pfd({ gnd: 1, gs: 0.4 }));
    ck('PFD values parked: sent', (await L.triggerGsx('menu')).ok === true);
  }

  /* every service, found in GSX's menu by its words */
  {
    const { sim, L, st } = setup({ pages });
    const want = { deboarding: [0, 'Request Deboarding'], catering: [1, 'Request Catering service'], refueling: [2, 'Request Refueling'], boarding: [3, 'Request Boarding'],
      pushback: [4, 'Request Pushback'], jetway: [5, 'Operate jetways'] };
    for (const [a, [i, item]] of Object.entries(want)) {
      st.T += GSX_T.again; const from = sim.writes.length;
      const r = await L.triggerGsx(a);
      ck(a + ': MENU_OPEN 0 then 1, MENU_CHOICE -2 (menu built), then entry ' + i + ' (' + item + ')', r.ok === true && r.item === item && said(sim.writes.slice(from)).join() === ['OPEN=0', 'OPEN=1', 'CHOICE=-2', 'CHOICE=' + i].join(), { r, w: said(sim.writes.slice(from)) });
    }
    for (const [a, i, item] of [['gpu', 0, 'GPU: connect ground power'], ['deice', 1, 'Request De-Icing']]) {
      st.T += GSX_T.again; const from = sim.writes.length;
      const r = await L.triggerGsx(a);
      ck(a + ': not on the first page, so into Additional services (entry 7), then ' + item, r.ok === true && r.item === item && said(sim.writes.slice(from)).join() === ['OPEN=0', 'OPEN=1', 'CHOICE=-2', 'CHOICE=7', 'CHOICE=' + i].join(), { r, w: said(sim.writes.slice(from)) });
    }
    ck('the menu L:vars defined afresh for each request', sim.cleared.filter((d) => d === DEF.GSX_OPEN).length >= 7 && sim.defs[DEF.GSX_OPEN].length === 1 && sim.defs[DEF.GSX_OPEN][0].name === OPEN && sim.defs[DEF.GSX_CHOICE][0].name === CHOICE);
    ck('the pulse: MENU_OPEN 0 held for ' + GSX_T.pulse + ' ms (GSX’s panel: 150)', GSX_T.pulse >= 150);
  }
  {
    /* another stand: other entries, other numbers */
    const first = ['Ramp services at 12', 'Request Refueling', 'Request Boarding', 'Request Pushback'].join('\n') + '\n';
    const { sim, L } = setup({ first });
    const r = await L.triggerGsx('boarding');
    ck('another stand: boarding is entry 1 there, not a fixed number', r.ok === true && r.item === 'Request Boarding' && sim.writes[sim.writes.length - 1].v === 1, { r, w: said(sim.writes) });
  }
  {
    /* what follows an entry: GSX's next question, for the pilot to answer with choice */
    const { sim, L, st } = setup({ pages });
    const r = await L.triggerGsx('refueling');
    ck('refueling: GSX’s next question comes back (the operator)', r.ok && r.menu && r.menu.title === 'Select handling operator' && r.menu.items.join() === 'GSX choice,Menzies,Swissport', r.menu);
    st.T += GSX_T.again;
    const c = await L.triggerGsx('choice', 0);
    ck('and the pilot’s answer (choice 0) is written', c.ok === true && sim.writes[sim.writes.length - 1].name === CHOICE && sim.writes[sim.writes.length - 1].v === 0);
  }
  {
    /* not offered, or only to stop it: not chosen */
    const first = ['Ramp services', 'Boarding completed', 'Stop pushback', 'Cancel catering', 'Refueling no longer available', 'Request Deboarding', 'Operate boarding bridge'].join('\n') + '\n';
    const { sim, L, st } = setup({ first });
    const out = {};
    for (const a of ['boarding', 'pushback', 'catering', 'refueling']) { st.T += GSX_T.again; const from = sim.writes.length; out[a] = { r: await L.triggerGsx(a), w: said(sim.writes.slice(from)) }; }
    ck('entries that stop a service, or say it is done or gone: never chosen', Object.values(out).every((x) => x.r.ok === false && /does not offer/.test(x.r.error) && !x.w.some((s) => /^CHOICE=\d/.test(s))), out);
    ck('and the menu left open, shown to the pilot', out.boarding.r.menu && out.boarding.r.menu.items.length === 6);
    st.T += GSX_T.again;
    const j = await L.triggerGsx('jetway');
    ck('"Operate boarding bridge" is the jetway (not boarding)', j.ok === true && j.item === 'Operate boarding bridge', j);
  }

  /* the menu itself */
  {
    const { sim, L } = setup();
    const r = await L.triggerGsx('menu');
    ck('menu: opened (0, 1, -2) and what GSX shows comes back', r.ok === true && said(sim.writes).join() === 'OPEN=0,OPEN=1,CHOICE=-2' && r.menu && r.menu.title === 'Ramp services at A5' && r.menu.items.length === 8, { r, w: said(sim.writes) });
  }
  {
    /* GSX's menu file not found on this PC */
    const { sim, L, st } = setup({ noMenu: true });
    const r = await L.triggerGsx('boarding');
    ck('no menu file: a service is refused (no number guessed), nothing written', r.ok === false && /cannot be read/.test(r.error) && sim.writes.length === 0, r);
    const m = await L.triggerGsx('menu');
    ck('no menu file: the menu still opens', m.ok === true && m.menu === null && said(sim.writes).join() === 'OPEN=0,OPEN=1,CHOICE=-2', m);
    st.T += GSX_T.again; const t = st.T;
    const c = await L.triggerGsx('choice', 4);
    ck('no menu file: the pilot’s choice is still written (and no wait for a file there is not)', c.ok === true && sim.writes[sim.writes.length - 1].v === 4 && st.T === t, { c, waited: st.T - t });
  }
  {
    /* Additional services chosen, but its page never comes */
    const { sim, L } = setup({ pages: {} });
    const r = await L.triggerGsx('gpu');
    ck('the next page never comes: "did not come up", nothing chosen on it', r.ok === false && /did not come up/.test(r.error) && said(sim.writes).join() === 'OPEN=0,OPEN=1,CHOICE=-2,CHOICE=7', { r, w: said(sim.writes) });
  }
  {
    /* GSX Pro not running: its menu file says so (#BOOT#) when the menu is asked for */
    const { sim, L, st } = setup({ gsx: false });
    st.due.push({ at: st.T + 500, f: () => { st.file = { text: '#BOOT# Starting GSX...\n', at: 99 }; } });
    const r = await L.triggerGsx('catering');
    ck('GSX Pro not running (#BOOT#): refused with GSX’s own words, no entry chosen', r.ok === false && /GSX Pro is not running: Starting GSX/.test(r.error) && !said(sim.writes).some((s) => /^CHOICE=\d/.test(s)), { r, w: said(sim.writes) });
  }
  {
    const { sim, L, st } = setup({ gsx: false });
    const t0 = st.T, r = await L.triggerGsx('boarding');
    ck('GSX does not answer: "did not come up" after ' + GSX_T.open / 1000 + ' s, no entry chosen', r.ok === false && /did not come up/.test(r.error) && st.T - t0 >= GSX_T.open && !said(sim.writes).some((s) => /^CHOICE=\d/.test(s)), { r, waited: st.T - t0 });
  }

  /* one at a time, and not twice in a row */
  {
    const { L, st } = setup({ pages });
    const p1 = L.triggerGsx('boarding');
    const r2 = await L.triggerGsx('catering');
    ck('while a request is under way: another refused (busy)', r2.ok === false && /busy/.test(r2.error), r2);
    const r1 = await p1;
    ck('and the first one done', r1.ok === true && r1.item === 'Request Boarding', r1);
    const again = await L.triggerGsx('choice', 1), done = st.T, again2 = await L.triggerGsx('choice', 1);
    ck('the same again within 1.5 s of it being done (a double tap): refused', again.ok === true && again2.ok === false && /moment ago/.test(again2.error), [again, again2]);
    st.T = done + GSX_T.again - 1;
    ck('…still at 1.499 s', (await L.triggerGsx('choice', 1)).ok === false);
    st.T = done + GSX_T.again;
    ck('…and taken at 1.5 s', (await L.triggerGsx('choice', 1)).ok === true);
    const other = await L.triggerGsx('menu');
    ck('another action at once: taken (the wait is for the same one)', other.ok === true, other);
  }

  /* MSFS gone, or refusing */
  {
    const { sim, L } = setup();
    L.close();
    const rs = []; for (const a of GSX_ACTIONS) rs.push(await L.triggerGsx(a, 0));
    ck('MSFS disconnected: every action refused, nothing written', rs.every((r) => r.ok === false && r.error === 'MSFS is not connected') && sim.writes.length === 0, rs.map((r) => r.error));
  }
  {
    /* the connection goes while the menu opens: nothing more written */
    const { sim, L } = setup({ onSleep: (st, L) => L.close() });
    const r = await L.triggerGsx('boarding');
    ck('MSFS gone during a request: stopped before its next write', r.ok === false && r.error === 'MSFS is not connected' && said(sim.writes).join() === 'OPEN=0', { r, w: said(sim.writes) });
  }
  {
    /* SimConnect's socket closed under it: an answer, not a crash */
    const { sim, L, st } = setup();
    sim.down = true;
    const r = await L.triggerGsx('menu');
    ck('SimConnect closed (writing throws): refused with why, no crash', r.ok === false && /MSFS did not take it: .*socket/.test(r.error), r);
    sim.down = false; st.T += GSX_T.again;
    const r2 = await L.triggerGsx('menu');
    ck('and the next request goes again (not left busy)', r2.ok === true, r2);
  }
  {
    /* SimConnect refuses a write (an exception for its packet): the request stops, and says so */
    const { sim, L, logs } = setup();
    sim.onWrite = (w) => { if (w.name === OPEN && w.v === 0) setImmediate(() => sim.emit('exception', { exception: 3, sendId: w.sendId, index: 0 })); };
    const sleep0 = L.sleep; L.sleep = async (ms) => { await new Promise((r) => setImmediate(r)); return sleep0(ms); };
    const r = await L.triggerGsx('boarding');
    ck('a write MSFS refuses: the request stops before the next one, saying which', r.ok === false && /did not take L:FSDT_GSX_MENU_OPEN \(SimConnect exception 3\)/.test(r.error) && said(sim.writes).join() === 'OPEN=0', { r, w: said(sim.writes) });
    ck('and it is logged', logs.some((m) => /did not take L:FSDT_GSX_MENU_OPEN/.test(m)), logs);
  }
  {
    /* the aircraft starts to move while GSX's menu comes up: the entry is not chosen */
    let moved = false;
    const s = setup({ pages, onSleep: (st) => { if (!moved && st.file && st.file.text === MAIN) { moved = true; s.ground(1, 8); } } });
    const r = await s.L.triggerGsx('pushback');
    ck('moving before the entry is chosen: stopped, entry not written', r.ok === false && r.error === 'Aircraft must be stationary on the ground' && !said(s.sim.writes).some((x) => /^CHOICE=\d/.test(x)), { r, w: said(s.sim.writes) });
  }

  /* Polaris Navdata itself (never connected to MSFS here): hello says gsxControl; gsx_act answered */
  await (async () => {
    let WebSocket; try { ({ WebSocket } = require('ws')); } catch (e) { ck('ws installed (for Polaris Navdata itself)', false, e.message); return; }
    const port = 23050 + Math.floor(Math.random() * 400);
    const c = spawn(process.execPath, [path.join(__dirname, 'main.js'), '--port', String(port), '--xp-port', '1', '--xplane', path.join(__dirname, 'no-such-folder'), '--no-link', '--no-msfs', '--stay', '--gsx-menu', tmp, '--data-dir', path.dirname(tmp)], { env: process.env });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    try {
      const open = () => new Promise((r) => { const w = new WebSocket('ws://127.0.0.1:' + port, { origin: 'https://koz8738.com' }); const q = [];
        w.on('message', (m) => q.push(JSON.parse(String(m)))); w.on('open', () => r({ w, q })); w.on('error', () => r(null)); });
      let s = null; for (let i = 0; i < 60 && !s; i++) { s = await open(); if (!s) await new Promise((r) => setTimeout(r, 250)); }
      ck('Polaris Navdata starts', !!s, out.slice(-300));
      if (!s) return;
      const next = async (cmd, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const i = s.q.findIndex((m) => m.cmd === cmd); if (i >= 0) return s.q.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 25)); } return null; };
      const h = await next('hello');
      ck('hello: gsxControl true (this Polaris Navdata takes gsx_act)', h && h.gsxControl === true && h.v === require('./package.json').version && h.msfs === false, h);
      s.w.send(JSON.stringify({ cmd: 'gsx_act', action: 'warp', id: 7 }));
      const a1 = await next('gsx_act');
      ck('gsx_act, an unknown action: refused', a1 && a1.ok === false && a1.error === 'Unknown GSX action' && a1.action === 'warp' && a1.id === 7, a1);
      s.w.send(JSON.stringify({ cmd: 'gsx_act', action: 'boarding' }));
      const a2 = await next('gsx_act');
      ck('gsx_act without MSFS: refused, MSFS not connected', a2 && a2.ok === false && /MSFS is not connected/.test(a2.error) && a2.action === 'boarding', a2);
      s.w.send(JSON.stringify({ cmd: 'gsx_act', action: { toString: 1 } })); s.w.send('{"cmd":"gsx_act"}');
      const a3 = await next('gsx_act'), a4 = await next('gsx_act');
      ck('gsx_act with no action or an object: refused, still running', a3 && a4 && a3.ok === false && a4.ok === false && c.exitCode === null, [a3, a4]);
      s.w.close();
    } finally { c.kill(); }
  })();

  console.log(`${nOk} ok, ${nFail} failed`);
  console.log(ok ? 'ALL OK' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
})().catch((e) => { console.log('FAIL no error', e && e.stack); process.exit(1); });

/* Polaris Navdata sending by itself (cloud.js) with MSFS: the touchdown, as test_cloud.js has it for X-Plane. MSFS's
   ground values come once a second (and stamp ON), its fast values only while Cloud wants them: the touchdown (the
   most G in the 1.5 s after contact) must be kept whatever the second the wheels touch in. On a stand-in clock, with no
   simulator or server. node test_cloud_msfs.js */
'use strict';
const os = require('os'), fs = require('fs'), path = require('path');
const { Cloud } = require('./cloud');
let ok = true; const ck = (name, cond, extra) => { ok = ok && !!cond; console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? ' ' + JSON.stringify(extra) : '')); };

const realNow = Date.now;
let T = 0; Date.now = () => T;
const FL = { fid: 'F9', flight: 'PAW900', from: 'RCTP', to: 'VHHH', at: 0 };

/* one landing: airborne, the wheels touch at `phase` ms into a second of the ground values (and of Cloud's tick) */
async function landing(phase, opt = {}) {
  T = 1_000_000_000_000; FL.at = T;
  const posts = [], logs = [];
  const c = new Cloud({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pnm-')), server: 'http://127.0.0.1:1', log: (...a) => logs.push(a.join(' ')),
    sim: () => 'msfs', localEfb: () => false, procs: async () => { throw new Error('no procedures here'); }, changed: () => {}, paired: () => {} });
  c.key = 'nk.x.y'; c.auto = opt.auto !== false;
  c.api = async (m, p, b) => {
    if (p.startsWith('/api/nav/flight')) return { flight: FL, oo: opt.auto === false ? {} : { OUT: '10:00', OFF: '10:20' }, want: [] };
    if (p === '/api/nav/gsx') { posts.push(JSON.parse(JSON.stringify(b))); return { ok: true }; }
    return null;
  };
  /* the aircraft: in the air, 140 kt, −600 fpm; then on the ground with 1.35 G for a moment, slowing */
  const TD = T + 20_000 + phase;
  const state = (t) => (t < TD ? { gnd: 0, ias: 140, vs: -600, gf: 1.05 } : { gnd: 1, ias: Math.max(0, 130 - (t - TD) / 100), vs: -40, gf: t - TD < 600 ? 1.35 : 1.0 });
  const frames = { n: 0, afterTd: 0 };
  /* SimConnect: the fast values every 66 ms while wanted (as MsfsLive.want asks for them), the ground values once a
     second; Cloud's tick once a second */
  const end = TD + 15_000;
  for (let t = T; t <= end; t += 33) {
    T = t; const s = state(t), off = t - FL.at;
    if (off % 1000 < 33) { await c.tick(); }
    if (c.wantLive && off % 66 < 33) { frames.n++; if (t >= TD) frames.afterTd++; c.onFrame({ p: -2, b: 0, h: 70, ias: s.ias, gs: s.ias, vs: s.vs, alt: s.gnd ? 30 : 200, ra: s.gnd ? 0 : 170, g: s.gnd, gf: s.gf, tdv: t >= TD && t - TD < 5000 ? -600 : 0, la: 22.3, lo: 113.9, ac: 'A339' }, 'msfs'); }
    if (c.wantGsx && (off + 500) % 1000 < 33) c.onGsx({ v: { board: 0, deboard: 0, cater: 0, fuel: 0, dep: 0, deice: 0, coua: 1, hose: 0 }, g: { title: 'A339', gnd: s.gnd, kt: s.ias, eng: 2, fob: 9000, la: 22.3, lo: 113.9 } });
    await null;
  }
  const last = posts[posts.length - 1] || {};
  c.stop();
  return { land: last.land, oo: last.oo || {}, frames, wantLive: c.wantLive, logs };
}

(async () => {
  try {
    /* the wheels touching in each tenth of a second of the ground values' second */
    const miss = [];
    for (let ph = 0; ph < 1000; ph += 100) {
      const r = await landing(ph);
      if (!(r.land && r.land.fpm === -600 && r.land.g === 1.35 && r.land.fid === 'F9' && r.land.fl === 'PAW900' && r.oo.ON)) miss.push({ ph, land: r.land || null, on: r.oo.ON || null, afterTd: r.frames.afterTd });
    }
    ck('MSFS: the touchdown kept and posted (−600 fpm, 1.35 G, this flight, ON stamped), whatever the moment of contact', miss.length === 0, miss);
    const r = await landing(300);
    ck('the fast values went on past the 1.5 s after contact', r.frames.afterTd >= 20, r.frames);
    ck('and stopped afterwards (on the ground, nobody watching the PFD)', r.wantLive === false);
    ck('said in the log', r.logs.some((l) => /Touchdown -600 fpm, 1\.35 G/.test(l)), r.logs);
    /* the times not stamped here (auto off on the EFB): the landing is still caught (the ground values say airborne) */
    const a = await landing(700, { auto: false });
    ck('auto off (no OFF): the touchdown still kept', a.land && a.land.fpm === -600 && a.land.g === 1.35 && !a.oo.ON, { land: a.land, oo: a.oo });
  } catch (e) { ck('no error', false, e.stack); }
  Date.now = realNow;
  console.log(ok ? 'ALL OK' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
})();

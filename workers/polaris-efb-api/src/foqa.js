/* ---------- Black Box Theater, phase 2: the FOQA rules (Dec 2026) ----------
   A flight's 5 Hz recording from Polaris Navdata (blackbox.js there), looked over the way an airline's flight data
   monitoring (FOQA) looks at every landing: deterministic, no I/O, the same answer for the same samples. reel.js runs
   it on each recording the server keeps; the admin's Replays page shows what it found as bookmarks on the timeline,
   and the moments it found are the ones Navdata uploads Polaris Cam's video of (wantClips).

   samples: [{ t, lat, lon, alt, ra, gs, ias, vs, hdg, pitch, bank, g, flaps, gear, sp, ap, onG }]
     t ms on the recording's own clock (rising); alt/ra ft; gs/ias kt; vs fpm; hdg, pitch, bank degrees; g the load
     factor; flaps and sp (speed brake) 0..1 handle ratios; gear 1 down / 0 up; ap 1 engaged; onG 1 on the ground.
     Anything the simulator does not give is null (gear null is not "gear up").
   ctx: { vapp (kt), rwyLat, rwyLon, rwyHdg (true, degrees: the landing runway's threshold), touchdown (t, ms), tdVs
          (the simulator's own touchdown rate, fpm, negative), tdG (the most G Navdata saw in the 1.5 s after the
          touchdown, from every frame: the 5 Hz samples can miss the peak) }: each may be left out. A touchdown rate
          neither given nor recorded is unknown (null), never taken for 0 fpm.

   Rules (each at most once a flight, at the moment it happened: t is the sample's):
     TOUCHDOWN         always, once there is a landing: ok; amber at -400 fpm or 1.55 G; red at -500 fpm or 1.75 G
     HARD_LANDING      red, with TOUCHDOWN, when the touchdown is red
     UNSTABLE_1000/500 the last time below 1000 / 500 ft RA on the final approach: IAS above Vapp+15 or below Vapp-5
                       (with vapp), sinking faster than 1000 fpm, banked more than 20°, or the gear up (amber at 1000 ft,
                       red at 500 ft)
     LONG_LANDING      with the runway's threshold: the touchdown more than 750 m along the runway past it (amber), 950 m
                       (red)
     HIGH_BANK         more than 35° in the air (amber), more than 15° below 200 ft RA (red); its peak
     TAILSTRIKE_PITCH  the nose 8.5° up (amber), 9.5° (red), at the touchdown or the lift-off; the worse of the two
     HIGH_SINK_LOW     sinking faster than 1200 fpm below 1000 ft RA (red); its peak
   (an RA of 0 in the air is taken as no reading: some aircraft give 0 out of the radio altimeter's range; no gate, high
   bank or high sink is judged on one)
   -> { score, worst, events: [{ id, t, code, sev, title, detail, val }], summary, wantClips: [{ evId, code, t, beforeMs,
        afterMs, evs }] }
   wantClips: the video worth keeping, around TOUCHDOWN and every amber or red event, coalesced: windows less than
   30 s apart are one clip (around the most important of them, within what Polaris Cam can cut: 60 s before, 30 s
   after), so no two clips overlap; 4 at most a flight (the touchdown first, then red, then amber). */

export const SEV = Object.freeze({ ok: 0, amber: 1, red: 2 });
export const FOQA = Object.freeze({
  tdAmberVs: -400, tdRedVs: -500, tdAmberG: 1.55, tdRedG: 1.75,
  gates: [1000, 500], vappHi: 15, vappLo: 5, gateVs: -1000, gateBank: 20,
  longAmber: 750, longRed: 950,
  bankAmber: 35, bankLowRed: 15, bankLowRa: 200,
  pitchAmber: 8.5, pitchRed: 9.5,
  sinkRed: -1200, sinkRa: 1000,
  airMs: 10000, bounceMs: 10000, gMs: 1500, maxSamples: 60000,
});
/* each code's clip around its moment: [ms before, ms after] */
export const CLIP_WIN = Object.freeze({
  TOUCHDOWN: [20000, 8000], HARD_LANDING: [20000, 8000], LONG_LANDING: [20000, 8000], TAILSTRIKE_PITCH: [10000, 8000],
  UNSTABLE_1000: [10000, 10000], UNSTABLE_500: [10000, 10000], HIGH_BANK: [10000, 8000], HIGH_SINK_LOW: [10000, 8000],
});
export const CLIP_GAP = 30000, CLIP_MAX = 4, CAM_BEFORE_MAX = 60000, CAM_AFTER_MAX = 30000;
export const FIELDS = Object.freeze(['t', 'lat', 'lon', 'alt', 'ra', 'gs', 'ias', 'vs', 'hdg', 'pitch', 'bank', 'g', 'flaps', 'gear', 'sp', 'ap', 'onG']);
const TITLE = { TOUCHDOWN: 'Touchdown', HARD_LANDING: 'Hard landing', UNSTABLE_1000: 'Unstable at 1000 ft', UNSTABLE_500: 'Unstable at 500 ft',
  LONG_LANDING: 'Long landing', HIGH_BANK: 'High bank', TAILSTRIKE_PITCH: 'Tailstrike risk (pitch)', HIGH_SINK_LOW: 'High sink rate, low' };

/* ---- the samples, as kept: each value a number in its range (rounded), or null; t rising ---- */
/* [min, max, decimals] */
const RANGE = { lat: [-90, 90, 5], lon: [-180, 180, 5], alt: [-2000, 70000, 0], ra: [0, 70000, 0], gs: [0, 1200, 0], ias: [0, 1000, 1],
  vs: [-30000, 30000, 0], hdg: [0, 360, 1], pitch: [-90, 90, 1], bank: [-180, 180, 1], g: [-6, 10, 2], flaps: [0, 1, 2], sp: [-1, 1, 2] };
const DAY_MS = 30 * 3600_000;
const fin = (v) => (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v));
function val(k, v) {
  const sw = k === 'gear' || k === 'ap' || k === 'onG';
  if (sw && typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === undefined || v === '' || !fin(v)) return null;
  const x = +v;
  if (sw) return x ? 1 : 0;
  const R = RANGE[k]; if (!R) return null;
  const p = 10 ** R[2];
  /* a heading goes round (361.2 is 1.2); the rest stop at their ends */
  if (k === 'hdg') { const h = Math.round((((x % 360) + 360) % 360) * p) / p; return h >= 360 ? 0 : h; }
  return Math.round(Math.max(R[0], Math.min(R[1], x)) * p) / p;
}
/* from objects ({ t, lat, ... }) or rows ([t, lat, ...] in the order cols gives, FIELDS when not given): at most max
   samples (the first ones), t a whole number of ms from 0 to 30 h, rising (a sample not later than the one before is
   left out) */
export function cleanSamples(input, cols, max = FOQA.maxSamples) {
  const out = []; if (!Array.isArray(input)) return out;
  const C = Array.isArray(cols) && cols.length ? cols.map(String) : FIELDS;
  const at = Object.fromEntries(C.map((k, i) => [k, i]));
  let last = -1;
  for (const r of input) {
    if (out.length >= max) break;
    const get = Array.isArray(r) ? (k) => (at[k] == null ? null : r[at[k]]) : r && typeof r === 'object' ? (k) => r[k] : null;
    if (!get) continue;
    const t = get('t'); if (!fin(t)) continue;
    const tt = Math.round(+t); if (tt < 0 || tt > DAY_MS || tt <= last) continue;
    const s = { t: tt };
    for (const k of FIELDS) if (k !== 't') s[k] = val(k, get(k));
    if (s.onG === null) s.onG = 0;
    out.push(s); last = tt;
  }
  return out;
}
/* the samples as rows, FIELDS' order (what is kept in R2, about half the size of the objects) */
export const toRows = (S) => S.map((s) => FIELDS.map((k) => s[k]));

/* ---- geometry ---- */
const RAD = Math.PI / 180;
export function distM(la1, lo1, la2, lo2) {
  const x = Math.sin((la2 - la1) * RAD / 2) ** 2 + Math.cos(la1 * RAD) * Math.cos(la2 * RAD) * Math.sin((lo2 - lo1) * RAD / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(x)));
}
export function bearing(la1, lo1, la2, lo2) {
  const y = Math.sin((lo2 - lo1) * RAD) * Math.cos(la2 * RAD), x = Math.cos(la1 * RAD) * Math.sin(la2 * RAD) - Math.sin(la1 * RAD) * Math.cos(la2 * RAD) * Math.cos((lo2 - lo1) * RAD);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}
/* how far along the runway (from its threshold, along hdg) a point is: metres, negative before the threshold */
export function alongM(thrLa, thrLo, hdg, la, lo) { const d = distM(thrLa, thrLo, la, lo); return d < 0.5 ? 0 : d * Math.cos((bearing(thrLa, thrLo, la, lo) - hdg) * RAD); }

/* ---- the flight's moments ---- */
const air = (s) => s && s.onG === 0;
/* the stretches in the air: [first index, last index] */
function airRuns(S) { const R = []; let a = -1; for (let i = 0; i < S.length; i++) { if (air(S[i])) { if (a < 0) a = i; } else if (a >= 0) { R.push([a, i - 1]); a = -1; } } if (a >= 0) R.push([a, S.length - 1]); return R; }
const fast = (s) => s && ((s.ias != null && s.ias > 40) || (s.gs != null && s.gs > 40));
/* the touchdown of the last landing (its first sample on the ground): the end of the last stretch in the air of at
   least airMs (a bounce, less than bounceMs up just after, is the same landing); with ctx.touchdown, the sample on the
   ground nearest it (within 3 s). -1: none */
export function findTouchdown(S, hint) {
  if (fin(hint)) {
    let best = -1, bd = 3001;
    for (let i = 1; i < S.length; i++) if (!air(S[i]) && air(S[i - 1])) { const d = Math.abs(S[i].t - +hint); if (d < bd) { bd = d; best = i; } }
    if (best >= 0) return best;
  }
  const R = airRuns(S); let td = -1;
  for (const [a, b] of R) {
    if (b + 1 >= S.length || !(fast(S[b]) || fast(S[b + 1]))) continue;
    const long = S[b].t - S[a].t >= FOQA.airMs;
    /* a short hop right after the touchdown kept: a bounce, the same landing */
    if (!long) continue;
    td = b + 1;
  }
  return td;
}
/* the lift-off: the first sample in the air of the first long stretch up that began rolling fast on the ground */
export function findLiftoff(S) {
  for (const [a, b] of airRuns(S)) if (a > 0 && S[b].t - S[a].t >= FOQA.airMs && (fast(S[a - 1]) || fast(S[a]))) return a;
  return -1;
}
/* runs of samples (indexes from..to) where ok(s) holds, in the air */
function runs(S, from, to, ok) {
  const R = []; let a = -1;
  for (let i = Math.max(0, from); i <= Math.min(S.length - 1, to); i++) { if (air(S[i]) && ok(S[i])) { if (a < 0) a = i; } else if (a >= 0) { R.push([a, i - 1]); a = -1; } }
  if (a >= 0) R.push([a, Math.min(S.length - 1, to)]);
  return R;
}
const peak = (S, [a, b], f) => { let k = a; for (let i = a; i <= b; i++) if (f(S[i]) > f(S[k])) k = i; return k; };
const r1 = (v) => Math.round(v * 10) / 10;
const sgn = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(Math.round(v));

/* ---- the rules ---- */
export function analyzeFoqa(samples, ctx = {}) {
  const S = Array.isArray(samples) ? samples : [];
  ctx = ctx && typeof ctx === 'object' ? ctx : {};
  const ev = [], add = (code, i, sev, detail, v) => ev.push({ t: S[i].t, code, sev, title: TITLE[code], detail, val: v, i });
  const td = findTouchdown(S, ctx.touchdown), lo = findLiftoff(S);
  const vapp = fin(ctx.vapp) && +ctx.vapp > 40 && +ctx.vapp < 400 ? +ctx.vapp : null;
  const summary = { tdVs: null, tdG: null, tdPitch: null, tdDistM: null, maxBank: 0, durationMs: S.length ? S[S.length - 1].t - S[0].t : 0, tdT: null, loT: lo >= 0 ? S[lo].t : null, n: S.length, vapp };
  for (const s of S) if (air(s) && s.bank != null) summary.maxBank = Math.max(summary.maxBank, Math.abs(s.bank));
  summary.maxBank = r1(summary.maxBank);

  /* the touchdown */
  let tdPitch = null;
  if (td > 0) {
    const T = S[td], P = S[td - 1];
    /* the rate: the simulator's own, else the samples' just before; null when neither has one (not 0 fpm) */
    const vs = fin(ctx.tdVs) && +ctx.tdVs < 0 && +ctx.tdVs > -6000 ? Math.round(+ctx.tdVs) : P.vs != null ? P.vs : T.vs != null ? T.vs : null;
    let g = null; for (let i = td - 1; i < S.length && S[i].t - T.t <= FOQA.gMs; i++) if (S[i].g != null) g = g == null ? S[i].g : Math.max(g, S[i].g);
    /* Navdata's peak, from every frame (5 samples a second can miss it) */
    const cg = fin(ctx.tdG) && +ctx.tdG > 0 && +ctx.tdG <= 10 ? Math.round(+ctx.tdG * 100) / 100 : null;
    if (cg != null) g = g == null ? cg : Math.max(g, cg);
    tdPitch = [P.pitch, T.pitch].filter((x) => x != null).reduce((a, b) => Math.max(a, b), -Infinity); if (!Number.isFinite(tdPitch)) tdPitch = null;
    Object.assign(summary, { tdVs: vs, tdG: g, tdPitch, tdT: T.t });
    const red = (vs != null && vs <= FOQA.tdRedVs) || (g != null && g >= FOQA.tdRedG), amber = (vs != null && vs <= FOQA.tdAmberVs) || (g != null && g >= FOQA.tdAmberG);
    const d = (vs != null ? Math.round(vs) + ' fpm' : 'rate unknown') + (g != null ? ' · ' + g.toFixed(2) + ' G' : '') + (tdPitch != null ? ' · pitch ' + r1(tdPitch) + '°' : '');
    add('TOUCHDOWN', td, red ? 'red' : amber ? 'amber' : 'ok', d, vs);
    if (red) add('HARD_LANDING', td, 'red', d + ' (limits ' + FOQA.tdRedVs + ' fpm, ' + FOQA.tdRedG + ' G)', vs);
    /* how far down the runway */
    if (fin(ctx.rwyLat) && fin(ctx.rwyLon) && T.lat != null && T.lon != null) {
      const hdg = fin(ctx.rwyHdg) ? +ctx.rwyHdg : P.hdg != null ? P.hdg : null;
      if (hdg != null) {
        const m = Math.round(alongM(+ctx.rwyLat, +ctx.rwyLon, hdg, T.lat, T.lon)); summary.tdDistM = m;
        if (m > FOQA.longAmber) add('LONG_LANDING', td, m > FOQA.longRed ? 'red' : 'amber', m + ' m past the threshold (amber over ' + FOQA.longAmber + ' m, red over ' + FOQA.longRed + ' m)', m);
      }
    }
    /* the approach gates: the last time down through each before the touchdown */
    for (const gate of FOQA.gates) {
      let k = -1;
      for (let i = td - 1; i > Math.max(0, lo); i--) {
        const a = S[i - 1], b = S[i];
        /* (an RA of 0 in the air is no reading, not a crossing: as HIGH_BANK and HIGH_SINK_LOW) */
        if (air(a) && air(b) && a.ra != null && b.ra != null && a.ra > gate && b.ra > 0 && b.ra <= gate) { k = i; break; }
      }
      if (k < 0) continue;
      const s = S[k], why = [];
      if (vapp != null && s.ias != null && s.ias > vapp + FOQA.vappHi) why.push('IAS ' + Math.round(s.ias) + ' kt (Vapp' + sgn(s.ias - vapp) + ')');
      if (vapp != null && s.ias != null && s.ias < vapp - FOQA.vappLo) why.push('IAS ' + Math.round(s.ias) + ' kt (Vapp' + sgn(s.ias - vapp) + ')');
      if (s.vs != null && s.vs < FOQA.gateVs) why.push('sink ' + Math.round(s.vs) + ' fpm');
      if (s.bank != null && Math.abs(s.bank) > FOQA.gateBank) why.push('bank ' + Math.round(Math.abs(s.bank)) + '°');
      if (s.gear === 0) why.push('gear up');
      if (why.length) add('UNSTABLE_' + gate, k, gate === 1000 ? 'amber' : 'red', why.join(' · '), s.ias != null ? Math.round(s.ias) : null);
    }
  }

  /* high bank: the worst kind first (low, red), else the first above 35°; its peak */
  const bk = (s) => (s.bank == null ? 0 : Math.abs(s.bank));
  const low = runs(S, 0, S.length - 1, (s) => s.ra != null && s.ra > 0 && s.ra < FOQA.bankLowRa && bk(s) > FOQA.bankLowRed);
  const high = runs(S, 0, S.length - 1, (s) => bk(s) > FOQA.bankAmber);
  if (low.length) { const k = peak(S, low[0], bk); add('HIGH_BANK', k, 'red', 'bank ' + r1(bk(S[k])) + '° at ' + Math.round(S[k].ra) + ' ft RA (red over ' + FOQA.bankLowRed + '° below ' + FOQA.bankLowRa + ' ft)', r1(bk(S[k]))); }
  else if (high.length) { const k = peak(S, high[0], bk); add('HIGH_BANK', k, 'amber', 'bank ' + r1(bk(S[k])) + '° (amber over ' + FOQA.bankAmber + '°)', r1(bk(S[k]))); }

  /* the nose at the touchdown and at the lift-off: the worse */
  const pt = [];
  if (td > 0 && tdPitch != null) pt.push({ i: td, p: tdPitch, at: 'touchdown' });
  if (lo > 0) { const p = [S[lo - 1].pitch, S[lo].pitch, lo + 1 < S.length ? S[lo + 1].pitch : null].filter((x) => x != null); if (p.length) pt.push({ i: lo, p: Math.max(...p), at: 'lift-off' }); }
  const worstP = pt.filter((x) => x.p >= FOQA.pitchAmber).sort((a, b) => b.p - a.p)[0];
  if (worstP) add('TAILSTRIKE_PITCH', worstP.i, worstP.p >= FOQA.pitchRed ? 'red' : 'amber', 'pitch ' + r1(worstP.p) + '° at the ' + worstP.at + ' (amber from ' + FOQA.pitchAmber + '°, red from ' + FOQA.pitchRed + '°)', r1(worstP.p));

  /* sinking fast, low: its peak */
  const sink = runs(S, 0, S.length - 1, (s) => s.ra != null && s.ra > 0 && s.ra < FOQA.sinkRa && s.vs != null && s.vs < FOQA.sinkRed);
  if (sink.length) { const k = peak(S, sink[0], (s) => -s.vs); add('HIGH_SINK_LOW', k, 'red', Math.round(S[k].vs) + ' fpm at ' + Math.round(S[k].ra) + ' ft RA (red below ' + FOQA.sinkRed + ' fpm under ' + FOQA.sinkRa + ' ft)', Math.round(S[k].vs)); }

  /* in time order (TOUCHDOWN before what comes with it), numbered */
  const ORDER = ['TOUCHDOWN', 'HARD_LANDING', 'LONG_LANDING', 'TAILSTRIKE_PITCH'];
  ev.sort((a, b) => a.t - b.t || (ORDER.indexOf(a.code) + 1 || 9) - (ORDER.indexOf(b.code) + 1 || 9));
  const events = ev.map(({ i, ...e }, n) => ({ id: 'e' + (n + 1), ...e }));
  let worst = 'ok', score = 100;
  for (const e of events) {
    if (SEV[e.sev] > SEV[worst]) worst = e.sev;
    /* a red touchdown is counted as its HARD_LANDING */
    if (e.code === 'TOUCHDOWN' && e.sev === 'red') continue;
    score -= e.sev === 'red' ? 25 : e.sev === 'amber' ? 8 : 0;
  }
  return { score: Math.max(0, score), worst, events, summary, wantClips: clipWindows(events) };
}

/* ---- the video worth keeping ---- */
const pri = (e) => (e.code === 'TOUCHDOWN' ? 10 : 0) + SEV[e.sev];
export function clipWindows(events) {
  const C = (events || []).filter((e) => e && (e.code === 'TOUCHDOWN' || e.sev === 'amber' || e.sev === 'red'))
    .map((e) => { const [b, a] = CLIP_WIN[e.code] || [10000, 8000]; return { e, s: e.t - b, end: e.t + a }; })
    .sort((x, y) => x.s - y.s || pri(y.e) - pri(x.e));
  const W = [];
  for (const c of C) {
    const w = W[W.length - 1];
    if (w && c.s <= w.end + CLIP_GAP) {
      const a = pri(c.e) > pri(w.a) ? c.e : w.a, s = Math.min(w.s, c.s), end = Math.max(w.end, c.end);
      if (a.t - s <= CAM_BEFORE_MAX && end - a.t <= CAM_AFTER_MAX) { w.s = s; w.end = end; w.a = a; w.evs.push(c.e.id); continue; }
      /* too long to be one clip: a moment the last clip already shows is in it; otherwise its own, from where the last
         one ends (never overlapping) */
      if (c.e.t <= w.end) { w.evs.push(c.e.id); continue; }
      c.s = Math.max(c.s, w.end);
    }
    W.push({ s: c.s, end: c.end, a: c.e, evs: [c.e.id] });
  }
  /* 4 at most: the touchdown's, then the worst, then the earliest */
  const rank = (w) => Math.max(...w.evs.map((id) => { const e = events.find((x) => x.id === id); return e ? pri(e) : 0; }));
  const keep = W.slice().sort((x, y) => rank(y) - rank(x) || x.s - y.s).slice(0, CLIP_MAX);
  return W.filter((w) => keep.includes(w)).map((w) => ({ evId: w.a.id, code: w.a.code, t: w.a.t, beforeMs: Math.round(w.a.t - w.s), afterMs: Math.round(w.end - w.a.t), evs: w.evs }));
}

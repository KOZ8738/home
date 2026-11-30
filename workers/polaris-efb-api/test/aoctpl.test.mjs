/* The wording of the automatic AOC messages in the simple format (src/aoctpl.js, Dec 2026): plain Node 22, no npm packages.
     node workers/polaris-efb-api/test/aoctpl.test.mjs
   1. The two rules (parts left out when empty, figures lined up), and the old syntax inside the simple format.
   2. Golden: every default, rewritten in the simple format, reads byte for byte as the old default did, with the
      sample values and with each field empty, long or missing, through the messages' own senders too. The few
      differences are listed below (EXPECTED), each with why it cannot happen or is meant.
   3. Wording saved before (no v: 2) reads exactly as it did: the old rules, checked against a copy of the old renderer.
   4. Saving with and without v: 2, a field left in the old format, and the editor's conversion.
   5. The preview says what was left out, and the admin page's editor (highlighting, groups, hint) is in place. */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { AOC_KINDS, AOC_GROUPS, aocFill, aocMsg, aocSigMsg, aocTpl, aocTplAdmin } from '../src/aoctpl.js';
import { releaseMsg, cleanPlan } from '../src/dispatch.js';
import { loadsheetMsg, cleanWeights } from '../src/loadsheet.js';
import { inVars } from '../src/inreport.js';
import { sigMsg } from '../src/sigroute.js';
import { ADMIN_HTML } from '../src/admin.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}
const KIND = Object.fromEntries(AOC_KINDS.map((K) => [K.k, K]));
const S2 = (K) => ({ v: 2, fig: K.fig });
const SCRIPT = [...ADMIN_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).join('\n');

/* ---- the old renderer, as it was before the simple format (aoctpl.js at 146e2fa), and the old defaults ---- */
const val0 = (v) => String(v == null ? '' : v).replace(/[{}]/g, '').replace(/\[\[|\]\]/g, '');
function fillLine0(line, vars) {
  if (!/[{[]/.test(line)) return line;
  const tok = (s, onEmpty) => s.replace(/\{([A-Z][A-Z0-9_]{0,20})(?::(\d{1,2}))?\}/g, (m, k, w) => { const v = val0(vars[k]); if (!v) onEmpty(); return w ? v.padStart(+w) : v; });
  let s = line, guard = 0;
  for (;;) { const m = s.match(/\[\[((?:(?!\[\[|\]\])[\s\S])*)\]\]/); if (!m || guard++ > 40) break; let empty = false; const t = tok(m[1], () => { empty = true; }); s = s.slice(0, m.index) + (empty ? '' : t.replace(/[{}]/g, '\u0001')) + s.slice(m.index + m[0].length); }
  s = tok(s, () => {}).replace(/\u0001/g, '').replace(/\[\[|\]\]/g, '').replace(/\s+$/, '');
  return s.trim() ? s : null;
}
const fill0 = (tpl, vars) => String(tpl == null ? '' : tpl).replace(/\r/g, '').split('\n').map((l) => (l.trim() ? fillLine0(l, vars || {}) : '')).filter((l) => l !== null).join('\n');
const msg0 = (t, kind, vars, o = {}) => ({ title: fill0(o.chg ? t.titleChg || t.title : t.title, vars).replace(/\s+/g, ' ').trim().slice(0, 60) || OLD[kind].title, body: fill0(o.none ? t.bodyNone || t.body : t.body, vars) });
const sig0 = (t, vars, items) => ({ title: fill0(t.title, vars).replace(/\s+/g, ' ').trim().slice(0, 60) || OLD.sig.title, body: [fill0(t.body, vars)].concat(items.map((it) => fill0(t.item, { ...vars, ...it })), [fill0(t.foot, vars)]).join('\n') });
const NOTE_GATE = 'IF ATC ASSIGNS ANOTHER GATE, FOLLOW ATC', NOTE_DEP = 'IF THE GATE IS TAKEN WHEN YOU SET UP, USE A FREE GATE NEARBY AND TELL GROUND';
const OLD = {
  gate: { title: 'GATE ASSIGNMENT', titleChg: 'GATE CHANGE', body: '{CALLSIGN} {DEP}-{ARR} ETA {ETA}\nGATE {GATE}[[  TERMINAL {TERMINAL}]]\n' + NOTE_GATE, bodyNone: '{CALLSIGN} {DEP}-{ARR} ETA {ETA}\nGATE: CONTACT GROUND ON ARRIVAL\n' + NOTE_GATE },
  dep: { title: 'DEPARTURE GATE', titleChg: 'DEPARTURE GATE CHANGE', body: '{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]][[  {AIRCRAFT}]]\nDEPARTURE GATE {GATE}[[  TERMINAL {TERMINAL}]]\n' + NOTE_DEP,
    bodyNone: '{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]][[  {AIRCRAFT}]]\nNO PLANNED GATE IS FREE AROUND YOUR DEPARTURE: USE ANY FREE GATE\n' + NOTE_DEP },
  ls: { title: 'LOADSHEET FINAL', body: ['LOADSHEET FINAL {TIME}  EDNO 1', '{FLIGHT}/{DATE}  {FROM}-{TO}', '[[{REG}  ]]{TYPE}[[  STD {STD}]]', 'ALL WEIGHTS IN {UNITS}', '',
    'ZFW   {ZFW:9}[[   MAX {MZFW:9}]]', 'TOF   {TOF:9}', 'TOW   {TOW:9}[[   MAX {MTOW:9}]]', 'TIF   {TIF:9}', 'LAW   {LAW:9}[[   MAX {MLW:9}]]', '[[UNDLD {UNDLD:9}   ({LIMIT} LIMITING)]]', '',
    '[[PAX   {PAX:9}[[   OF {SEATS} SEATS]]]]', '[[LOAD  {LOAD:9}   PAX, BAGS AND CARGO]]', '', '{CHANGES}', 'UPDATE THE FMS ZFW IF IT HAS CHANGED.', 'LMC NIL', 'PREPARED BY POLARIS LOAD CONTROL'].join('\n') },
  sig: { title: 'SIGMET ON ROUTE', body: '{CALLSIGN} {DEP}-{ARR}[[  {CRUISE}]]', item: '\n[[{N}. ]]{SUMMARY}\n{POSITION}\n{RAW}', foot: '\nSEE THE SIGMET LAYER ON THE EFB MAP. COORDINATE ANY DEVIATION OR LEVEL CHANGE WITH ATC.' },
  inr: { title: 'ARRIVAL REPORT', body: ['{CALLSIGN} {DEP}-{ARR}  {DATE}', '[[OUT {OUT}  ]][[OFF {OFF}  ]]ON {ON}  IN {IN}', '[[BLOCK {BLOCK}  ]][[AIR {AIR}  ]][[TAXI IN {TAXIIN} MIN]]',
    '[[STA {STA}  {ONTIME}]]', '[[GATE {GATE}[[  TERMINAL {TERMINAL}]]]]', '[[METAR {METAR}]]', '', 'THANK YOU FOR FLYING POLARIS. HAVE A GOOD REST.'].join('\n') },
  rel: { title: 'DISPATCH RELEASE', body: ['DISPATCH RELEASE {RELNO}', '{FLIGHT}/{DATE}  {FROM}-{TO}[[  ALTN {ALTN}]]', '[[{REG}  ]]{TYPE}[[  STD {STD}]][[  ETA {ETA}]]', '[[TAKEOFF ALTN {TOALT}]]', '',
    'FUEL ({UNITS})', 'TRIP  {TRIP:9}', '[[CONT  {CONT:9}]]', '[[ALTN  {ALTNF:9}]]', '[[FINAL {FINAL:9}]]', '[[EXTRA {EXTRA:9}]]', '[[TAXI  {TAXI:9}]]', 'BLOCK {BLOCK:9}', '',
    '{REMARKS}', '', 'RELEASED BY POLARIS DISPATCH (AUTOMATIC) {TIME}'].join('\n') },
};
/* the old defaults as wording saved before the simple format: through the module's old rules */
const asOld = (k) => ({ [k]: { ...OLD[k], old: Object.keys(OLD[k]) } });

/* ---- 1. the rules ---- */
await test('rule 1: parts are cut at two or more spaces; a part whose fields are all empty goes with the spaces before it, and its label with it', () => {
  const f = (t, v) => aocFill(t, v, { v: 2 });
  assert.equal(f('GATE {GATE}  TERMINAL {TERMINAL}', { GATE: 'B12', TERMINAL: '' }), 'GATE B12');
  assert.equal(f('GATE {GATE}  TERMINAL {TERMINAL}', { GATE: '', TERMINAL: 'B' }), 'TERMINAL B', 'the first part left out takes no spaces in front of the next');
  assert.equal(f('{REG}  {TYPE}  STD {STD}', { REG: '', TYPE: 'A21N', STD: '0945Z' }), 'A21N  STD 0945Z');
  assert.equal(f('TAKEOFF ALTN {TOALT}', {}), '', 'a line whose fields are all empty is left out');
  assert.equal(f('A\nTAKEOFF ALTN {TOALT}\nB', {}), 'A\nB');
  assert.equal(f('{CALLSIGN} {DEP}-{ARR}', { CALLSIGN: 'PAW703', ARR: 'KLAX' }), 'PAW703 -KLAX', 'a part with a value is kept, blanks and all');
  assert.equal(f('ETA  {ETA}  GATE  {GATE}', { ETA: '', GATE: 'B1' }), 'GATE  B1', 'a label (a part with no field) goes with the part after it');
  assert.equal(f('NOTE  ETA  {ETA}', { ETA: '' }), '', 'only the one label just before it; then no field has a value');
  assert.equal(f('LOADSHEET {TIME}  EDNO 1', { TIME: '' }), '', 'text after the last field stays only while a field has a value');
  assert.equal(f('    {A}  X {B}', { A: '1', B: '' }), '    1', 'the spaces a line starts with are its indent, not a part');
  assert.equal(f('{A}  {B}', { A: 'X  Y', B: '' }), 'X  Y', 'spaces in a value never cut parts: the template does');
  assert.equal(f('NO FIELD   HERE  ', {}), 'NO FIELD   HERE  ', 'a line with no field is printed as written');
  assert.equal(f('', {}), '');
  assert.equal(f('A\n\nB', {}), 'A\n\nB', 'an empty line stays');
});


await test('rule 2: figures on two or more lines form a table, whatever the spaces in the template: labels padded to the longest and a space, figures right-aligned 9 wide (or the widest), columns 3 spaces apart', () => {
  const R = KIND.rel, f = (t, v) => aocFill(t, v, S2(R)), V = { TRIP: '3,950', FINAL: '1,150', BLOCK: '17,850' };
  const want = 'TRIP      3,950\nFINAL     1,150\nBLOCK    17,850';
  assert.equal(f('TRIP  {TRIP}\nFINAL  {FINAL}\nBLOCK  {BLOCK}', V), want);
  assert.equal(f('TRIP {TRIP}\nFINAL       {FINAL}\nBLOCK   {BLOCK}', V), want, 'any number of spaces (and a label in the part, "TRIP {TRIP}") gives the same');
  assert.equal(f('TRIP  {TRIP}\nBLOCK  {BLOCK}', { TRIP: '3,950', BLOCK: '1,123,456,789' }), 'TRIP          3,950\nBLOCK 1,123,456,789', 'a figure wider than 9 widens its column, so it stays straight');
  assert.equal(f('TRIP  {TRIP}', { TRIP: '3,950' }), 'TRIP  3,950', 'a single line of figures is left as written');
  assert.equal(f('TRIP  {TRIP}\n\nBLOCK  {BLOCK}', { TRIP: '3,950', BLOCK: '7,850' }), 'TRIP      3,950\n\nBLOCK     7,850', 'empty lines between keep one table');
  assert.equal(f('TRIP  {TRIP}\nFUEL\nBLOCK  {BLOCK}', { TRIP: '3,950', BLOCK: '7,850' }), 'TRIP  3,950\nFUEL\nBLOCK  7,850', 'a line of other text ends it');
  assert.equal(f('FROM  {FROM}\nTO  {TO}', { FROM: 'KSFO', TO: 'KLAX' }), 'FROM  KSFO\nTO  KLAX', 'only figures (the kind\'s fig) line up');
  assert.equal(f('TRIP  {TRIP:9}\nBLOCK  {BLOCK}', { TRIP: '3,950', BLOCK: '7,850' }), 'TRIP      3,950\nBLOCK  7,850', 'a figure with a width keeps it, and is not lined up');
  /* a row whose first figure is empty is left out, whatever follows it */
  assert.equal(f('TRIP  {TRIP}  OF {CONT} CONT\nBLOCK  {BLOCK}', { TRIP: '', CONT: '200', BLOCK: '7,850' }), 'BLOCK     7,850');
  /* a second column ("MAX {MZFW}", or "MAX  {MZFW}"), and text after the figures: three spaces apart */
  const L = KIND.ls, g = (t, v) => aocFill(t, v, S2(L)), W = { ZFW: '68,420', MZFW: '75,600', TOW: '178,920', MTOW: '297,000' };
  assert.equal(g('ZFW  {ZFW}  MAX {MZFW}\nTOW  {TOW}  MAX {MTOW}', W), 'ZFW    68,420   MAX    75,600\nTOW   178,920   MAX   297,000');
  assert.equal(g('ZFW {ZFW}        MAX     {MZFW}\nTOW  {TOW}  MAX {MTOW}', W), 'ZFW    68,420   MAX    75,600\nTOW   178,920   MAX   297,000', 'the spaces do not matter');
  assert.equal(g('ZFW  {ZFW}\nUNDLD {UNDLD}      ({LIMIT} LIMITING)', { ZFW: '68,420', UNDLD: '4,230', LIMIT: 'LAW' }), 'ZFW      68,420\nUNDLD     4,230   (LAW LIMITING)');
  assert.equal(g('ZFW  {ZFW}  MAX    {MZFW}\nTOW  {TOW}', { ZFW: '68,420', MZFW: '', TOW: '78,920' }), 'ZFW    68,420\nTOW    78,920', 'a cell left out takes its label');
});

await test('the old syntax inside the simple format works as before: [[ ]] parts and {X:n}', () => {
  const f = (t, v) => aocFill(t, v, { v: 2 });
  assert.equal(f('{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]]  {AIRCRAFT}', { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', STD: '', AIRCRAFT: 'A21N' }), 'PAW703 KSFO-KLAX  A21N');
  assert.equal(f('{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]]  {AIRCRAFT}', { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', STD: '0945Z', AIRCRAFT: '' }), 'PAW703 KSFO-KLAX STD 0945Z');
  assert.equal(f('[[{N}. ]]{SUMMARY}', { N: '2', SUMMARY: 'X' }), '2. X');
  assert.equal(f('[[A {X}[[  B {Y}]]]]', { X: '1', Y: '' }), 'A 1');
  assert.equal(f('[[A {X}[[  B {Y}]]]]', { X: '', Y: '2' }), '', 'a part with a field empty goes, whatever is inside');
  assert.equal(f('W {X:5}|', { X: '12' }), 'W    12|');
});

/* ---- 2. golden ---- */
/* the value sets: the sample; each field empty; each long (a figure of 9 characters, the most a weight up to 2,000,000
   takes; text with double spaces); every field empty; and for the SIGMET, a second item with its number */
function cases(K) {
  const C = [['sample', K.sample]];
  for (const [k] of K.tokens) C.push([k + ' empty', { ...K.sample, [k]: '' }]);
  for (const [k] of K.tokens) C.push([k + ' long', { ...K.sample, [k]: K.fig.includes(k) ? '1,234,567' : 'A LONG VALUE  WITH  DOUBLE  SPACES AND [[BRACKETS]] {BRACES} ' + k }]);
  C.push(['every field empty', {}]);
  return C;
}
const OPTS = { gate: [{}, { none: true }, { chg: true }], dep: [{}, { none: true }, { chg: true }] };
/* the differences, each with why: a field a sender always fills (old: its label with a blank; now: the part, or the
   line, left out); two fields that are always empty together (old: one [[ ]] around both); the aircraft type, where the
   old wording left a double gap; and every field empty at once, which no sender does */
const EXPECTED = [
  'dep/GATE empty',        // the gate messages: with no gate the "none" wording is sent (stands.js { none: !p.stand })
  'gate/GATE empty',
  'inr/GATE empty',        // arrivalGate always has a stand, so TERMINAL is never without GATE
  'inr/IN empty', 'inr/ON empty',   // inReport sends only with on and in
  'inr/ONTIME empty', 'inr/STA empty',   // onTime is '' exactly when STA is (inreport.js)
  'ls/LAW empty', 'ls/TIF empty', 'ls/TOF empty', 'ls/TOW empty', 'ls/ZFW empty', 'ls/TIME empty', 'ls/UNITS empty',   // always figured (finalFigures, cleanWeights)
  'ls/LIMIT empty',        // LIMIT is set exactly when UNDLD is
  'ls/EDNO empty', 'ls/EDNO long',   // the edition (Dec 2026): always set, 1 as the old default had it written, 2 and on for one sent again (loadsheet.js)
  'ls/TYPE empty', 'rel/TYPE empty',   // no type: "N785PL  STD 0945Z" where the old had "N785PL    STD 0945Z"
  'rel/BLOCK empty',       // no block fuel: not released (dispatch.js 'block' is a hard limit)
  'rel/TRIP empty',        // a plan with no trip fuel: the old "TRIP" with no figure; now the line is left out
  'rel/RELNO empty', 'rel/TIME empty', 'rel/UNITS empty',   // always set on a release
  'dep/every field empty', 'gate/every field empty', 'inr/every field empty', 'ls/every field empty', 'rel/every field empty', 'sig/every field empty',
].sort();

await test('golden: every new default reads byte for byte as the old default did, with the sample values and each field empty, long or missing (but for EXPECTED)', () => {
  const diff = new Set();
  let n = 0;
  for (const K of AOC_KINDS) for (const [w, v] of cases(K)) for (const o of OPTS[K.k] || [{}]) {
    let a, b;
    if (K.k === 'sig') { const items = [v, { ...v, N: '2' }, { ...v, N: '3', RAW: '' }]; a = sig0(OLD.sig, v, items); b = aocSigMsg(null, v, items); }
    else { a = msg0(OLD[K.k], K.k, v, o); b = aocMsg(null, K.k, v, o); }
    n++;
    if (a.title !== b.title || a.body !== b.body) diff.add(K.k + '/' + w);
    /* the old defaults through the module's old rules: as the copy of the old renderer */
    const c = K.k === 'sig' ? aocSigMsg(asOld('sig'), v, [v, { ...v, N: '2' }]) : aocMsg(asOld(K.k), K.k, v, o), d = K.k === 'sig' ? sig0(OLD.sig, v, [v, { ...v, N: '2' }]) : a;
    assert.deepEqual(c, d, K.k + ' ' + w + ': the old rules');
  }
  assert.ok(n > 200, n + ' cases');
  assert.deepEqual([...diff].sort(), EXPECTED);
  /* with the sample values, the titles too, nothing differs at all */
  for (const K of AOC_KINDS) for (const o of OPTS[K.k] || [{}]) assert.deepEqual(K.k === 'sig' ? aocSigMsg(null, K.sample, [K.sample]) : aocMsg(null, K.k, K.sample, o), K.k === 'sig' ? sig0(OLD.sig, K.sample, [K.sample]) : msg0(OLD[K.k], K.k, K.sample, o), K.k);
});

await test('golden: the release\'s and the loadsheet\'s tables are written plainly, and any number of spaces in them reads the same', () => {
  assert.deepEqual(KIND.rel.def.body.split('\n').slice(6, 13), ['TRIP  {TRIP}', 'CONT  {CONT}', 'ALTN  {ALTNF}', 'FINAL  {FINAL}', 'EXTRA  {EXTRA}', 'TAXI  {TAXI}', 'BLOCK  {BLOCK}']);
  assert.equal(KIND.ls.def.body.split('\n')[5], 'ZFW  {ZFW}  MAX {MZFW}');
  for (const k of ['rel', 'ls']) {
    const K = KIND[k], wide = K.def.body.split('\n').map((l) => (/^[A-Z]+  \{/.test(l) ? l.replace(/ {2}/g, '      ').replace(/MAX \{/, 'MAX    {') : l)).join('\n');
    assert.notEqual(wide, K.def.body);
    for (const [w, v] of cases(K)) assert.equal(aocMsg({ [k]: { ...K.def, body: wide } }, k, v).body, aocMsg(null, k, v).body, k + ' ' + w);
  }
});

await test('golden: the EXPECTED differences read as the report says (a required field empty, the type\'s double gap)', () => {
  const R = KIND.rel, L = KIND.ls;
  assert.equal(aocMsg(null, 'rel', { ...R.sample, TRIP: '' }).body.includes('\nTRIP'), false); assert.match(msg0(OLD.rel, 'rel', { ...R.sample, TRIP: '' }).body, /\nTRIP\n/);
  assert.match(aocMsg(null, 'ls', { ...L.sample, TYPE: '' }).body, /\nN785PL  STD 0945Z\n/); assert.match(msg0(OLD.ls, 'ls', { ...L.sample, TYPE: '' }).body, /\nN785PL    STD 0945Z\n/);
  assert.equal(aocMsg(null, 'ls', { ...L.sample, LIMIT: '' }).body.split('\n')[10], 'UNDLD     4,230'); assert.equal(msg0(OLD.ls, 'ls', { ...L.sample, LIMIT: '' }).body.split('\n')[10], '');
});

await test('golden: the senders (dispatch release, loadsheet, arrival report, SIGMET) write the same message with the new default as with the old', () => {
  const H = 3600, T0 = Date.UTC(2026, 10, 29, 6, 0) / 1000;
  const ci = { bookingId: '901', flight: 'PAW102', callsign: 'PAW102', from: 'RCTP', to: 'RJAA', std: T0 * 1000, sta: (T0 + 3.5 * H) * 1000, registration: 'B-58201', type: 'A359' };
  const plan = (o = {}) => cleanPlan({ gen: T0 - 2 * H, flight: 'PAW102', reg: 'B-58201', type: 'A359', units: 'kgs', taxi: 600, trip: 18000, cont: 900, altn: 3200, fin: 2700, extra: 500, block: 25900, tof: 25300, minTo: 24800, tanks: 110000,
    out: T0, ete: 3 * H, txo: 900, zfw: 170000, mzfw: 195700, tow: 195300, mtow: 280000, ldw: 177300, mlw: 207000, alts: ['RJTT'], toAlt: '', fl: 39000, ...o });
  const disps = [{ rel: { no: 'PAW102/29NOV/R1' }, items: [], etd: T0 * 1000, eta: (T0 + 3 * H) * 1000 }, { rel: { no: 'PAW102/29NOV/R2' }, items: [{ sev: 'warn', t: 'RJAA: TS AROUND 0900Z' }, { sev: 'soft', t: 'CONT LOW' }], capt: { reason: 'WX OK' } }];
  for (const p of [plan(), plan({ extra: 0, alts: [], toAlt: 'RCKH', reg: '' }), plan({ units: 'lbs', block: 1999999, trip: 1234567, cont: null, altn: null, fin: null, taxi: null })]) for (const d of disps) {
    const ciT = p.type ? ci : { ...ci, type: '' };
    assert.deepEqual(releaseMsg(ciT, p, d, T0 * 1000), releaseMsg(ciT, p, d, T0 * 1000, asOld('rel')), JSON.stringify(p).slice(0, 80));
  }
  /* no aircraft type (EXPECTED): the old wording's double gap is gone */
  const noType = (T) => releaseMsg({ ...ci, type: '' }, plan({ type: '', reg: 'N1' }), disps[0], T0 * 1000, T).body.split('\n')[2];
  assert.equal(noType(null), 'N1  STD 0600Z  ETA 0900Z'); assert.equal(noType(asOld('rel')), 'N1    STD 0600Z  ETA 0900Z');
  const W = [{ units: 'kgs', zfw: 68000, mzfw: 75600, tow: 78500, mtow: 97000, ldw: 74600, mlw: 79200, pax: 180, seats: 194, payload: 18000, tof: 10500, trip: 3900, reg: 'N785PL', type: 'A21N' },
    { units: 'lbs', zfw: 1100000, tow: 1260000, pax: null, seats: 555, reg: '', type: 'A388' }, { units: 'kgs', zfw: 60000, tow: 70000 }];
  for (const w of W) { const c = cleanWeights(w); assert.deepEqual(loadsheetMsg(ci, c, T0 * 1000), loadsheetMsg(ci, c, T0 * 1000, asOld('ls'))); }
  const t = T0 * 1000;
  for (const r of [{ cs: 'PAW102', dep: 'RCTP', arr: 'RJAA', out: t, off: t + 900e3, on: t + 3 * H * 1000, in: t + 3 * H * 1000 + 480e3, sta: t + 3.2 * H * 1000 }, { cs: 'PAW102', dep: '', arr: 'RJAA', off: 0, on: t, in: t + 60e3 }])
    for (const e of [{ gate: '52A', term: '5', metar: 'RJAA 290900Z 34010KT 9999 FEW030 08/M02 Q1021' }, { gate: 'B1' }, {}]) assert.deepEqual(aocMsg(null, 'inr', inVars(r, e)), aocMsg(asOld('inr'), 'inr', inVars(r, e)));
  const s = { base: 30000, top: 41000, from: t, to: t + 4 * H * 1000, firName: 'Los Angeles', fir: 'KZLA', qualifier: 'SEV', hazard: 'TURB', mov: 'E 20KT', raw: 'KZLA SIGMET B2 …' };
  const hit = (o) => ({ s: { ...s, ...o }, t: t + 18 * 60e3, d: 140, lat: 35.7, lon: -120.3, alt: 37000 });
  for (const hits of [[hit({})], [hit({}), hit({ raw: '', mov: '' })], [hit({ base: null, top: null, from: null, to: null })]]) for (const f of [{ cs: 'PAW703', dep: 'KSFO', arr: 'KLAX', cruise: 37000 }, { cs: 'PAW703', arr: 'KLAX' }])
    assert.deepEqual(sigMsg(f, hits, t, null), sigMsg(f, hits, t, asOld('sig')));
});

/* ---- 3. wording saved before ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); if (v == null) return null; return (typeof t === 'string' ? t : t && t.type) === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }, json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); } };
}
const TPL = 'aoc:v1:tpl';
const req = (path, b) => new Request('https://admin.test' + path, b === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
const call = async (env, path, b) => { const r = await aocTplAdmin(req(path, b), path, env, 'ops@example.test'); return { status: r.status, j: await r.json() }; };

await test('wording saved before the simple format (no v: 2) reads exactly as it did, by the old rules: checked against a copy of the old renderer', async () => {
  /* written in the old days, and some of it looking like the simple format: the old rules still hold */
  const saved = { rel: { title: 'RELEASE {FLIGHT}', body: 'REL {RELNO}\nTRIP  {TRIP}\nCONT  {CONT}\n[[TAKEOFF ALTN {TOALT}]]\nETA {ETA}  GATE  {TOALT}\nFINAL {FINAL:9}\nBLOCK {BLOCK:9}' },
    ls: { title: 'LS', body: '[[{REG}  ]]{TYPE}\nZFW {ZFW}  MAX {MZFW}\nTOW {TOW}  MAX {MTOW}' } };
  const env = { STORE: mkKv({ [TPL]: { at: 1, by: 'old', m: saved } }) }, T = await aocTpl(env, true);
  assert.deepEqual(T.rel.old, ['title', 'body']); assert.deepEqual(T.ls.old, ['title', 'body']); assert.equal(T.gate.old, undefined, 'the defaults are in the simple format');
  for (const v of [KIND.rel.sample, { ...KIND.rel.sample, CONT: '', ETA: '', BLOCK: '' }, {}]) assert.deepEqual(aocMsg(T, 'rel', v), msg0(saved.rel, 'rel', v));
  for (const v of [KIND.ls.sample, { ...KIND.ls.sample, REG: '', MZFW: '' }, {}]) assert.deepEqual(aocMsg(T, 'ls', v), msg0(saved.ls, 'ls', v));
  assert.equal(aocMsg(T, 'rel', { ...KIND.rel.sample, CONT: '' }).body.split('\n')[2], 'CONT', 'the old rules keep the label');
  /* the old renderer in the module, on templates of every shape the old syntax has */
  const shapes = ['', '   ', 'A', 'A  ', '{X}', ' {X} ', '[[{X}]]', '[[ A {X}]] B', '[[A {X}[[ B {Y}]]]]', '[[A]] [[B {X}]]', '{X:3}|{Y:12}', '[[{X:4}  ]]{Y}', 'a [[ b', 'b ]] c', '{lower} {X}', '[[{X} {lower}]]', '[[[[{X}]]]]', '{X}\n\n{Y}', '[x] {X}'];
  const vals = [{}, { X: '1' }, { Y: '2' }, { X: 'ab', Y: 'cd' }, { X: '{}[[]]', Y: '  ' }, { X: 'TOO LONG FOR ITS WIDTH' }];
  for (const s of shapes) for (const v of vals) assert.equal(aocFill(s, v), fill0(s, v), JSON.stringify([s, v]));
});

/* ---- 4. saving, the format flag, converting ---- */
await test('saving: the editor (v: 2) keeps the simple format, a field can stay in the old format; a page from before (no v) is refused, 409 "reload"', async () => {
  const env = { STORE: mkKv({ [TPL]: { at: 1, by: 'x', m: {} } }) }, R = KIND.rel;
  const body = 'REL {RELNO}\nTRIP  {TRIP}\nCONT  {CONT}';
  let r = await call(env, '/admin/api/aoctpl', { kind: 'rel', fields: { title: 'RELEASE', body }, v: 2 });
  assert.equal(r.status, 200); assert.equal(r.j.fields.old, undefined);
  { const { at, ...s } = env.STORE.json(TPL).m.rel; assert.deepEqual(s, { title: 'RELEASE', body, v: 2 }); assert.ok(at > 0, 'when it was saved: its ver'); assert.equal(r.j.fields.ver, at); }
  assert.equal(aocMsg(await aocTpl(env, true), 'rel', { ...R.sample, CONT: '' }).body, 'REL PAW703/23NOV/R1\nTRIP     3,950', 'the simple rules: the CONT line is left out, TRIP still set in the table');
  /* a page loaded before the simple format shows the wording it read (here the simple one) and saves it with no v:
     saved for the old rules it would print "CONT" with no figure. Refused, nothing written, the wording kept as it is */
  const before = env.STORE.m.get(TPL);
  for (const b of [{ kind: 'rel', fields: { title: 'RELEASE', body } }, { kind: 'gate', fields: KIND.gate.def }, { kind: 'rel', fields: { title: 'RELEASE', body }, v: 1 }]) {
    r = await call(env, '/admin/api/aoctpl', b);
    assert.equal(r.status, 409); assert.equal(r.j.error, 'This page is out of date: reload it, then save again');
  }
  assert.equal(env.STORE.m.get(TPL), before, 'nothing written');
  assert.equal(aocMsg(await aocTpl(env, true), 'rel', { ...R.sample, CONT: '' }).body, 'REL PAW703/23NOV/R1\nTRIP     3,950');
  /* the page from before shows the error under the wording: its api() throws the answer's error, its Save shows it (the
     same lines in this page) */
  assert.match(SCRIPT, /if\(!r\.ok\)throw Object\.assign\(new Error\(\(j&&j\.error\)\|\|\("HTTP "\+r\.status\)\)/);
  assert.match(SCRIPT, /catch\(er\)\{t\.disabled=false;if\(er\.status===409\)auUi\(\);auSay\(er\.message\)\}\}\}\);/);
  assert.match(SCRIPT, /api\("\/admin\/api\/aoctpl",\{method:"POST",headers:\{"Content-Type":"application\/json"\},body:JSON\.stringify\(\{kind:k,fields:AT\.ed\[k\],v:2,old:AT\.ed\[k\]\.old\|\|\[\]\}\)\}\)/, 'this page saves with v: 2');
  r = await call(env, '/admin/api/aoctpl', { kind: 'rel', fields: { title: 'RELEASE', body }, v: 2, old: ['body', 'nope'] });
  { const { at, ...s } = env.STORE.json(TPL).m.rel; assert.deepEqual(s, { title: 'RELEASE', body, v: 2, old: ['body'] }); }
  assert.deepEqual((await aocTpl(env, true)).rel.old, ['body']);
  assert.equal(aocMsg(await aocTpl(env, true), 'rel', { ...R.sample, CONT: '' }).body, 'REL PAW703/23NOV/R1\nTRIP  3,950\nCONT', 'the body kept in the old format');
  /* a reset reads the same from either page: it goes through without v */
  r = await call(env, '/admin/api/aoctpl', { kind: 'rel', reset: true });
  assert.equal(r.status, 200); assert.equal(env.STORE.json(TPL).m.rel, undefined); assert.equal(r.j.fields.old, undefined); assert.equal(r.j.fields.body, R.def.body);
  /* the GET says which fields are old (wording saved before: no v), and hands the groups and figures to the editor */
  env.STORE.m.set(TPL, JSON.stringify({ at: 1, by: 'x', m: { ls: { title: 'LS', body: 'ZFW {ZFW:9}' } } }));
  const g = await call(env, '/admin/api/aoctpl');
  assert.deepEqual(g.j.tpl.ls.old, ['title', 'body']); assert.deepEqual(g.j.groups, AOC_GROUPS);
  const L = g.j.kinds.find((x) => x.k === 'ls'); assert.deepEqual(L.fig, KIND.ls.fig); assert.ok(L.tokens.every((t) => t.length === 4 && AOC_GROUPS.includes(t[2]) && t[3]), 'every field has a group and a label');
});


await test('convert: the old wording in the simple format, checked against the old rules; what still reads differently is listed; nothing is saved', async () => {
  const env = { STORE: mkKv({ [TPL]: { at: 1, by: 'x', m: {} } }) };
  for (const K of AOC_KINDS) {
    const r = await call(env, '/admin/api/aoctpl/convert', { kind: K.k, fields: OLD[K.k] });
    assert.equal(r.status, 200); assert.deepEqual(r.j.old, []);
    /* every line either reads as the old did with every value set checked, or is listed */
    for (const [f, t] of Object.entries(r.j.fields)) for (const [w, v] of cases(K).filter((c) => !/ long$/.test(c[0]))) {
      const a = fill0(OLD[K.k][f], v).split('\n'), b = aocFill(t, v, S2(K));
      if (a.join('\n') !== b) assert.ok(r.j.diffs.some((d) => d.f === f), K.k + '.' + f + ' ' + w + ' reads differently and is not listed');
    }
    for (const d of r.j.diffs) assert.ok(/^with (the sample values|[A-Z]+ empty|every field empty)$/.test(d.when) && d.line > 0 && 'was' in d && 'now' in d);
  }
  assert.deepEqual(env.STORE.json(TPL).m, {}, 'nothing saved');
  /* the release: the fuel lines lose their widths and brackets, and read the same */
  const r = await call(env, '/admin/api/aoctpl/convert', { kind: 'rel', fields: OLD.rel });
  const lines = r.j.fields.body.split('\n');
  assert.deepEqual(lines.slice(6, 13), ['TRIP  {TRIP}', 'CONT  {CONT}', 'ALTN  {ALTNF}', 'FINAL  {FINAL}', 'EXTRA  {EXTRA}', 'TAXI  {TAXI}', 'BLOCK  {BLOCK}']);
  assert.equal(lines[1], '{FLIGHT}/{DATE}  {FROM}-{TO}  ALTN {ALTN}'); assert.equal(lines[3], 'TAKEOFF ALTN {TOALT}');
  assert.equal(lines[2], OLD.rel.body.split('\n')[2], 'kept as it was: without its brackets it would read differently with no aircraft type');
  assert.equal(r.j.diffs.filter((d) => d.when === 'with the sample values').length, 0);
  assert.ok(r.j.diffs.some((d) => d.when === 'with TRIP empty' && d.was === 'TRIP' && d.now === null));
  /* the loadsheet: its underload line must keep its brackets (LIMIT alone empty would read differently), and without
     it the table's label column would be narrower: so its table stays as it was, and reads the same */
  const ls = await call(env, '/admin/api/aoctpl/convert', { kind: 'ls', fields: OLD.ls });
  assert.equal(ls.j.fields.body.split('\n')[10], OLD.ls.body.split('\n')[10]); assert.equal(ls.j.diffs.filter((d) => d.when === 'with the sample values').length, 0);
  /* a table that converts: widths and brackets go, two spaces after each label, "MAX {MZFW}" */
  const t = (await call(env, '/admin/api/aoctpl/convert', { kind: 'ls', fields: { title: 'LS', body: 'ZFW   {ZFW:9}[[   MAX {MZFW:9}]]\nTOF   {TOF:9}\n[[UNDLD {UNDLD:9}]]' } })).j;
  assert.equal(t.fields.body, 'ZFW  {ZFW}  MAX {MZFW}\nTOF  {TOF}\nUNDLD  {UNDLD}'); assert.equal(t.diffs.filter((d) => !/^with (TOF|ZFW|UNDLD) empty|every field/.test(d.when)).length, 0, JSON.stringify(t.diffs));
  /* staff then save it as the simple format */
  const s = await call(env, '/admin/api/aoctpl', { kind: 'rel', fields: r.j.fields, v: 2 });
  assert.equal(s.status, 200); assert.equal(aocMsg(await aocTpl(env, true), 'rel', KIND.rel.sample).body, msg0(OLD.rel, 'rel', KIND.rel.sample).body);
  /* only the fields asked for */
  const o = await call(env, '/admin/api/aoctpl/convert', { kind: 'rel', fields: { title: '[[{FLIGHT}]]', body: OLD.rel.body }, old: ['title'] });
  assert.equal(o.j.fields.body, OLD.rel.body); assert.equal(o.j.fields.title, '{FLIGHT}');
  assert.equal((await call(env, '/admin/api/aoctpl/convert', { kind: 'rel', fields: { title: 'X', body: '{NOPE}' } })).status, 400);
});

/* ---- 5. the preview, and the editor ---- */
await test('preview: the body line by line, with the lines and parts left out and the empty fields that left them out; fields can be tried empty', async () => {
  const env = { STORE: mkKv({}) };
  let r = (await call(env, '/admin/api/aoctpl/preview', { kind: 'rel', fields: KIND.rel.def, v: 2, empty: ['CONT', 'ALTN', 'NOPE'] })).j;
  assert.equal(r.body, r.rows.filter((x) => !x.gone).map((x) => x.t).join('\n'), 'the rows kept are the body');
  assert.deepEqual(r.rows.find((x) => x.gone && /TOALT/.test(x.t)), { t: 'TAKEOFF ALTN {TOALT}', gone: ['TOALT'] });
  assert.deepEqual(r.rows.find((x) => x.gone && /CONT/.test(x.t)), { t: 'CONT  {CONT}', gone: ['CONT'] });
  assert.deepEqual(r.rows[1], { t: 'PAW703/23NOV  KSFO-KLAX', cut: [{ t: 'ALTN {ALTN}', why: ['ALTN'] }] });
  r = (await call(env, '/admin/api/aoctpl/preview', { kind: 'ls', fields: KIND.ls.def, v: 2, empty: ['MZFW'] })).j;
  assert.deepEqual(r.rows[5].cut, [{ t: 'MAX {MZFW}', why: ['MZFW'] }], 'a label left out with its figure');
  /* the old format: lines left out, and [[ parts ]] */
  r = (await call(env, '/admin/api/aoctpl/preview', { kind: 'rel', fields: OLD.rel, empty: ['ETA'] })).j;
  assert.deepEqual(r.rows.find((x) => x.gone), { t: '[[TAKEOFF ALTN {TOALT}]]', gone: ['TOALT'] });
  assert.deepEqual(r.rows[2].cut, [{ t: '[[  ETA {ETA}]]', why: ['ETA'] }]);
  assert.equal(r.body, msg0(OLD.rel, 'rel', { ...KIND.rel.sample, ETA: '' }).body);
  /* the SIGMET: its three fields; and the GET's previews have rows */
  r = (await call(env, '/admin/api/aoctpl/preview', { kind: 'sig', fields: KIND.sig.def, v: 2 })).j;
  assert.equal(r.body, r.rows.filter((x) => !x.gone).map((x) => x.t).join('\n'));
  assert.ok((await call(env, '/admin/api/aoctpl')).j.kinds.every((K) => Array.isArray(K.preview.rows)));
});

const slice = (a, b) => { const i = SCRIPT.indexOf(a), j = SCRIPT.indexOf(b, i + a.length); assert.ok(i >= 0 && j > i, a); return SCRIPT.slice(i, j); };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

await test('editor: the textarea\'s mirror marks fields (with their description), the old syntax and unknown fields, and keeps the text as it is', () => {
  const ctx = { esc, String, RegExp, Math }; vm.createContext(ctx);
  vm.runInContext(slice('/* the editor\'s highlighting', '/* end of the highlighting */') + ';globalThis.__x={auHl};', ctx);
  const K = { tokens: KIND.ls.tokens };
  const h = ctx.__x.auHl('ZFW  {ZFW}  [[MAX {MZFW:9}]] {NOPE} <b>&\n', K);
  assert.match(h, /<span class="hl-f" data-tip="Zero fuel weight">\{ZFW\}<\/span>/);
  assert.match(h, /<span class="hl-o"[^>]*>\[\[<\/span>/); assert.match(h, /<span class="hl-o"[^>]*>\{MZFW:9\}<\/span>/); assert.match(h, /<span class="hl-x"[^>]*>\{NOPE\}<\/span>/);
  assert.equal(h.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"), 'ZFW  {ZFW}  [[MAX {MZFW:9}]] {NOPE} <b>&\n ', 'the same characters, so the mirror lines up');
});

await test('editor: the insert buttons are grouped with labels, the preview shows what was left out, the hint gives the two rules, and convert is offered for old wording', () => {
  assert.match(SCRIPT, /function auTk\(K\)/); assert.match(SCRIPT, /class="at-tg"/);
  assert.match(SCRIPT, /data-auconv=/); assert.match(SCRIPT, /\/admin\/api\/aoctpl\/convert/);
  assert.match(SCRIPT, /data-auempty/);
  assert.match(readFileSync(new URL('../src/mail.js', import.meta.url), 'utf8'), /path === '\/admin\/api\/aoctpl\/convert'.*return 'read'/, 'converting saves nothing: a read, as the preview');
  assert.match(SCRIPT, /two or more spaces/); assert.match(SCRIPT, /line up on the right/);
  assert.doesNotMatch(SCRIPT, /sets a value to the right in 9 characters/);
  /* the preview's rows: kept lines as they are, lines left out struck through, the parts left out listed under it */
  const ctx = { esc, String, Array, JSON }; vm.createContext(ctx);
  vm.runInContext(slice('/* the preview\'s rows', '/* end of the preview\'s rows */') + ';globalThis.__x={auRows};', ctx);
  const h = ctx.__x.auRows([{ t: 'A <1>' }, { t: 'TAKEOFF ALTN {TOALT}', gone: ['TOALT'] }, { t: 'B', cut: [{ t: 'ALTN {ALTN}', why: ['ALTN'] }] }]);
  assert.match(h.body, /^A &lt;1&gt;\n<s class="pv-gone" title="Left out: TOALT is empty">TAKEOFF ALTN \{TOALT\}<\/s>\nB$/);
  assert.match(h.list, /ALTN \{ALTN\}/); assert.match(h.list, /ALTN is empty/);
});

console.log(passed + ' passed');

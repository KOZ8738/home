/* ---------- The wording of the automatic AOC messages, set on /admin › Automatic messages (Nov 2026) ----------
   Each automatic message (gate assignment, departure gate, final loadsheet, SIGMET on the route, arrival report,
   dispatch release) is written from a template staff can change: plain text with fields in braces, {GATE}. An empty
   line in the template stays; what is not set keeps the default below.

   The simple format (Dec 2026; the defaults, and all wording saved since) has two rules, so staff never count
   characters or nest brackets:

   1. Left out when empty. A line is cut into parts where it has two or more spaces in a row (single spaces and any
      other character keep a part together; the spaces a line starts with are its indent). A part whose fields are
      all empty is left out, with the spaces before it; a label just before it (a part with no field) goes with it.
      A line whose fields are all empty is left out.
        GATE {GATE}  TERMINAL {TERMINAL}      no terminal:              GATE B12
        {REG}  {TYPE}  STD {STD}              no registration:          A21N  STD 0945Z
        TAKEOFF ALTN {TOALT}                  no takeoff alternate:     (no line)
        {CALLSIGN} {DEP}-{ARR}                no departure airport:     PAW703 -KLAX   (the part has a value: kept)
   2. Figures line up, whatever the spaces typed. Two or more lines that have a weight or fuel figure (the kind's
      fig) ending a part, as "TRIP  {TRIP}" or "MAX {MZFW}", in a row or with only empty lines between them, are a
      table. In each column the labels (the text before the figure, in its part or the label part before it) are
      padded to the longest and a space, the figures right-aligned 9 wide (wider when one needs it, for the whole
      column), and the columns and any text after them are three spaces apart. A row whose first figure is empty is
      left out.
        TRIP  {TRIP}                          TRIP      3,950
        FINAL  {FINAL}              ->        FINAL     1,150
        BLOCK  {BLOCK}                        BLOCK     7,850
        ZFW  {ZFW}  MAX {MZFW}                ZFW      68,420   MAX    75,600   (with UNDLD in the table: 6 wide)
      A single line of figures is left as written; so is every other field.

   The old syntax still works in it, exactly as before: {ZFW:9} a value right-aligned in 9 characters (never lined up
   by rule 2), [[ STD {STD}]] a part left out when any field inside it is empty (parts may sit inside parts). The
   defaults keep it only where a part hangs on by one space, which rule 1 cannot cut: [[ STD {STD}]], [[{N}. ]].

   Wording saved before Dec 2026 (no v: 2 in its record) keeps the old rules only, so it reads exactly as it did:
   {X:n} and [[ … ]] as above, a line that had fields and comes out empty is left out, and anything else is printed as
   written, blanks and all. The editor can convert it (…/convert), which checks the result against the old rules with
   the sample values, with each field left empty in turn and with all of them empty, keeps a line as it was where
   that alone reads the same, and lists what still reads differently; nothing is saved until staff save it. A save
   without v (a page loaded before this change) is refused with 409 "reload the page": it would save the wording it
   shows, by then in the simple format, for the old rules.
   Kept in KV: aoc:v1:tpl -> { at, by, m: { gate: { title, body, …, v: 2, old: [fields still in the old format], at } } }

   Admin: GET  /admin/api/aoctpl          -> { kinds, groups, tpl, at, by, last: { kind: { t, cs } } (the last one sent) }
                                             tpl[kind].old: its fields in the old format (none: all simple)
                                             tpl[kind].ver: when that message was last saved (0: the default)
          POST /admin/api/aoctpl          { kind, fields, v: 2, old, base } saves one message ({ kind, reset: true, base } back to the default;
                                             base: the ver it opened; changed since: 409 { error, current: { kind, fields, changed, preview } };
                                             without v: 409, the page is out of date)
          POST /admin/api/aoctpl/preview  { kind, fields, v, old, empty } -> { title, body, rows } with the sample values,
                                             the fields in empty left empty to try the rules. rows: the body line by line,
                                             { t } a line, { t, gone: [empty fields] } one left out (t: its template),
                                             { t, cut: [{ t, why }] } one with parts left out
          POST /admin/api/aoctpl/convert  { kind, fields, old } -> { fields, old: [], diffs: [{ f, line, when, was, now }] } */
import { aocAutoLast } from './aoc.js';
import { kvJson, plainObj } from './kvread.js';
import { docEdit, docView, hasLedger } from './ledger.js';

const KEY = 'aoc:v1:tpl';
const TPL_DOWN = 'The message wording is temporarily unavailable; please try again';
const STALE = 'This page is out of date: reload it, then save again';
/* what staff saved, as kept: {} when nothing is; a storage error or a record that is not one throws (503), so a save of
   one message never writes the others back from an empty read (kvread.js) */
async function readSaved(kv) { return savedOf(await kvJson(kv, KEY, { shape: 'object', msg: TPL_DOWN })); }
/* the same as /admin is shown it: the ledger's (KV can be a minute behind another location's save) */
async function adminSaved(env) { return hasLedger(env) ? savedOf((await docView(env, 'aoctpl', { msg: TPL_DOWN })).v[KEY]) : readSaved(env.STORE); }
/* a message's version for the editor (Dec 2026): when its wording was last saved (0: the default, or saved before) */
const verOf = (raw, k) => +(raw && raw.m && plainObj(raw.m[k]) && raw.m[k].at) || 0;
const withVers = (raw, tpl) => Object.fromEntries(Object.entries(tpl).map(([k, t]) => [k, { ...t, ver: verOf(raw, k) }]));
const CHANGED = 'Someone else saved this message’s wording since you opened it. Reload it to see theirs, then make your change again.';
function savedOf(raw) {
  if (raw && raw.m != null && !plainObj(raw.m)) { console.warn('[aoctpl] the stored wording is not a wording record'); throw Object.assign(new Error(TPL_DOWN), { status: 503 }); }
  return raw || {};
}
/* the templates in use, from what staff saved: the defaults with what they wrote over them. A field saved without v: 2
   (before the simple format) is listed in old, and keeps the old rules; a default never is */
function tplFrom(raw) {
  const m = (raw && raw.m) || {}, v = {};
  for (const K of AOC_KINDS) {
    v[K.k] = { ...K.def }; const s = m[K.k], old = [];
    if (s && typeof s === 'object') {
      const two = s.v === 2, ol = two && Array.isArray(s.old) ? s.old : [];
      for (const [f] of K.fields) if (typeof s[f] === 'string' && s[f].trim()) { v[K.k][f] = s[f]; if (!two || ol.includes(f)) old.push(f); }
    }
    if (old.length) v[K.k].old = old;
  }
  return v;
}
const jsonRes = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const NOTE_GATE = 'IF ATC ASSIGNS ANOTHER GATE, FOLLOW ATC', NOTE_DEP = 'IF THE GATE IS TAKEN WHEN YOU SET UP, USE A FREE GATE NEARBY AND TELL GROUND';

/* the groups the editor's "Insert a field" buttons are in, in this order */
export const AOC_GROUPS = ['Flight', 'Airports', 'Times', 'Gate', 'Weights', 'Fuel', 'Load', 'SIGMET', 'Weather', 'Text'];
const CS = ['CALLSIGN', 'Callsign, as PAW703', 'Flight', 'Callsign'], DEP = ['DEP', 'Departure airport', 'Airports', 'Departure'], ARR = ['ARR', 'Arrival airport', 'Airports', 'Arrival'];
const GATE = ['GATE', 'The gate', 'Gate', 'Gate'], TERM = ['TERMINAL', 'The terminal, when the plan names one', 'Gate', 'Terminal'];

/* every message: its fields (what staff edit), the values it can use ([code, description, group, label]), the figures
   rule 2 lines up (fig), the defaults and a sample for the preview */
export const AOC_KINDS = [
  { k: 'gate', name: 'Gate assignment', when: 'To a flight before it lands, with its arrival gate',
    fields: [['title', 'Title', 1], ['titleChg', 'Title when staff change the gate', 1], ['body', 'Message', 4], ['bodyNone', 'Message when no gate can be given', 4]],
    tokens: [CS, DEP, ARR, ['ETA', 'Landing time, as 0814Z', 'Times', 'Landing time'], GATE, TERM], fig: [],
    def: { title: 'GATE ASSIGNMENT', titleChg: 'GATE CHANGE', body: '{CALLSIGN} {DEP}-{ARR} ETA {ETA}\nGATE {GATE}  TERMINAL {TERMINAL}\n' + NOTE_GATE, bodyNone: '{CALLSIGN} {DEP}-{ARR} ETA {ETA}\nGATE: CONTACT GROUND ON ARRIVAL\n' + NOTE_GATE },
    sample: { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', ETA: '1102Z', GATE: 'B12', TERMINAL: 'B' } },
  { k: 'dep', name: 'Departure gate', when: 'At check-in, with the gate to set up at',
    fields: [['title', 'Title', 1], ['titleChg', 'Title when staff change the gate', 1], ['body', 'Message', 4], ['bodyNone', 'Message when no planned gate is free', 4]],
    tokens: [CS, DEP, ARR, ['STD', 'Departure time, as 0945Z', 'Times', 'Departure time'], ['AIRCRAFT', 'Aircraft type', 'Flight', 'Aircraft type'], GATE, TERM], fig: [],
    def: { title: 'DEPARTURE GATE', titleChg: 'DEPARTURE GATE CHANGE', body: '{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]]  {AIRCRAFT}\nDEPARTURE GATE {GATE}  TERMINAL {TERMINAL}\n' + NOTE_DEP,
      bodyNone: '{CALLSIGN} {DEP}-{ARR}[[ STD {STD}]]  {AIRCRAFT}\nNO PLANNED GATE IS FREE AROUND YOUR DEPARTURE: USE ANY FREE GATE\n' + NOTE_DEP },
    sample: { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', STD: '0945Z', AIRCRAFT: 'A21N', GATE: 'B1', TERMINAL: '1' } },
  { k: 'ls', name: 'Final loadsheet', when: '15 minutes before departure, from the plan the pilot loaded',
    fields: [['title', 'Title', 1], ['body', 'Message', 20]],
    tokens: [['TIME', 'When it is sent, as 0930Z', 'Times', 'Sent at'], ['EDNO', 'Edition: 1, then 2 and on when it is sent again with the passengers GSX boarded', 'Load', 'Edition'], ['FLIGHT', 'Callsign, as PAW703', 'Flight', 'Callsign'], ['DATE', 'Date, as 22NOV', 'Times', 'Date'], ['FROM', 'Departure airport', 'Airports', 'Departure'],
      ['TO', 'Arrival airport', 'Airports', 'Arrival'], ['REG', 'Registration', 'Flight', 'Registration'], ['TYPE', 'Aircraft type', 'Flight', 'Aircraft type'], ['STD', 'Departure time, as 0945Z', 'Times', 'Departure time'],
      ['UNITS', 'KG or LB', 'Weights', 'Units'], ['ZFW', 'Zero fuel weight', 'Weights', 'ZFW'], ['MZFW', 'Maximum zero fuel weight', 'Weights', 'Max ZFW'], ['TOF', 'Takeoff fuel', 'Fuel', 'Takeoff fuel'],
      ['TOW', 'Takeoff weight', 'Weights', 'TOW'], ['MTOW', 'Maximum takeoff weight', 'Weights', 'Max TOW'], ['TIF', 'Trip fuel', 'Fuel', 'Trip fuel'], ['LAW', 'Landing weight', 'Weights', 'LAW'],
      ['MLW', 'Maximum landing weight', 'Weights', 'Max LAW'], ['UNDLD', 'Underload: what more could be loaded', 'Weights', 'Underload'], ['LIMIT', 'The limiting weight: ZFW, TOW or LAW', 'Weights', 'Limiting weight'],
      ['PAX', 'Passengers', 'Load', 'Passengers'], ['SEATS', 'Seats', 'Load', 'Seats'], ['LOAD', 'Passengers, bags and cargo', 'Load', 'Load'], ['CHANGES', 'What changed from the OFP, or NO CHANGES FROM THE OFP', 'Text', 'Changes']],
    fig: ['ZFW', 'MZFW', 'TOF', 'TOW', 'MTOW', 'TIF', 'LAW', 'MLW', 'UNDLD', 'PAX', 'SEATS', 'LOAD'],
    def: { title: 'LOADSHEET FINAL', body: ['LOADSHEET FINAL {TIME}  EDNO {EDNO}', '{FLIGHT}/{DATE}  {FROM}-{TO}', '{REG}  {TYPE}  STD {STD}', 'ALL WEIGHTS IN {UNITS}', '',
      'ZFW  {ZFW}  MAX {MZFW}', 'TOF  {TOF}', 'TOW  {TOW}  MAX {MTOW}', 'TIF  {TIF}', 'LAW  {LAW}  MAX {MLW}', 'UNDLD  {UNDLD}  ({LIMIT} LIMITING)', '',
      'PAX  {PAX}  OF {SEATS} SEATS', 'LOAD  {LOAD}  PAX, BAGS AND CARGO', '', '{CHANGES}', 'UPDATE THE FMS ZFW IF IT HAS CHANGED.', 'LMC NIL', 'PREPARED BY POLARIS LOAD CONTROL'].join('\n') },
    sample: { TIME: '0930Z', EDNO: '1', FLIGHT: 'PAW703', DATE: '22NOV', FROM: 'KSFO', TO: 'KLAX', REG: 'N785PL', TYPE: 'A21N', STD: '0945Z', UNITS: 'KG', ZFW: '68,420', MZFW: '75,600', TOF: '10,500', TOW: '78,920', MTOW: '97,000', TIF: '3,950',
      LAW: '74,970', MLW: '79,200', UNDLD: '4,230', LIMIT: 'LAW', PAX: '182', SEATS: '194', LOAD: '18,340', CHANGES: 'CHANGES FROM THE OFP: PAX -2, ZFW -180 KG' } },
  { k: 'sig', name: 'SIGMET on route', when: 'To a flight in the air with a SIGMET ahead on its route',
    fields: [['title', 'Title', 1], ['body', 'First line', 2], ['item', 'For each SIGMET', 5], ['foot', 'Last lines', 3]],
    tokens: [CS, DEP, ARR, ['CRUISE', 'Cruise level, as FL370', 'Flight', 'Cruise level'],
      ['N', 'Its number, when there are several', 'SIGMET', 'Number'], ['SUMMARY', 'FIR, hazard, levels, validity and movement in one line', 'SIGMET', 'Summary'], ['FIR', 'The FIR', 'SIGMET', 'FIR'], ['HAZARD', 'The hazard', 'SIGMET', 'Hazard'],
      ['LEVELS', 'Its levels', 'SIGMET', 'Levels'], ['VALID', 'Its validity', 'SIGMET', 'Validity'], ['MOVE', 'Its movement', 'SIGMET', 'Movement'],
      ['POSITION', 'Where it is from the aircraft', 'SIGMET', 'Position'], ['RAW', 'The SIGMET as issued', 'SIGMET', 'As issued']], fig: [],
    def: { title: 'SIGMET ON ROUTE', body: '{CALLSIGN} {DEP}-{ARR}  {CRUISE}', item: '\n[[{N}. ]]{SUMMARY}\n{POSITION}\n{RAW}', foot: '\nSEE THE SIGMET LAYER ON THE EFB MAP. COORDINATE ANY DEVIATION OR LEVEL CHANGE WITH ATC.' },
    sample: { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', CRUISE: 'FL370', N: '', SUMMARY: 'KZLA LOS ANGELES FIR  SEV TURB  FL300-FL410  VALID 0900Z-1300Z  MOV E 20KT', FIR: 'KZLA LOS ANGELES FIR', HAZARD: 'SEV TURB', LEVELS: 'FL300-FL410',
      VALID: 'VALID 0900Z-1300Z', MOVE: 'MOV E 20KT', POSITION: 'ABOUT 140 NM AHEAD, IN ABOUT 18 MIN, NEAR N3542 W12018, YOUR LEVEL ABOUT FL370', RAW: 'KZLA SIGMET B2 VALID 220900/221300 KKCI- LOS ANGELES FIR SEV TURB FCST…' } },
  { k: 'inr', name: 'Arrival report', when: 'At the gate after landing, with the flight’s times (inreport.js)',
    fields: [['title', 'Title', 1], ['body', 'Message', 8]],
    tokens: [CS, DEP, ARR, ['DATE', 'Date, as 23NOV', 'Times', 'Date'],
      ['OUT', 'Off the gate, as 0814Z', 'Times', 'Out'], ['OFF', 'Airborne', 'Times', 'Off'], ['ON', 'Landed', 'Times', 'On'], ['IN', 'At the gate', 'Times', 'In'], ['BLOCK', 'Block time, as 1:23', 'Times', 'Block time'], ['AIR', 'Air time', 'Times', 'Air time'],
      ['TAXIOUT', 'Taxi-out minutes', 'Times', 'Taxi out'], ['TAXIIN', 'Taxi-in minutes', 'Times', 'Taxi in'], ['STA', 'Scheduled arrival', 'Times', 'STA'], ['ONTIME', 'ON TIME, or so many MIN LATE / EARLY', 'Times', 'On time'],
      ['GATE', 'The gate AOC gave it', 'Gate', 'Gate'], ['TERMINAL', 'Its terminal', 'Gate', 'Terminal'], ['METAR', 'The arrival airport’s latest METAR', 'Weather', 'METAR']], fig: [],
    def: { title: 'ARRIVAL REPORT', body: ['{CALLSIGN} {DEP}-{ARR}  {DATE}', 'OUT {OUT}  OFF {OFF}  ON {ON}  IN {IN}', 'BLOCK {BLOCK}  AIR {AIR}  TAXI IN {TAXIIN} MIN',
      'STA {STA}  {ONTIME}', 'GATE {GATE}  TERMINAL {TERMINAL}', 'METAR {METAR}', '', 'THANK YOU FOR FLYING POLARIS. HAVE A GOOD REST.'].join('\n') },
    sample: { CALLSIGN: 'PAW703', DEP: 'KSFO', ARR: 'KLAX', DATE: '23NOV', OUT: '0931Z', OFF: '0944Z', ON: '1052Z', IN: '1101Z', BLOCK: '1:30', AIR: '1:08', TAXIOUT: '13', TAXIIN: '9',
      STA: '1105Z', ONTIME: 'ON TIME (-4 MIN)', GATE: '52A', TERMINAL: '5', METAR: 'KLAX 231053Z 25008KT 10SM FEW020 18/12 A2996' } },
  { k: 'rel', name: 'Dispatch release', when: 'When the plan the crew loaded meets the dispatch policy, or the captain accepts what does not (dispatch.js)',
    fields: [['title', 'Title', 1], ['body', 'Message', 20]],
    tokens: [['RELNO', 'Release number, as PAW703/23NOV/R1', 'Flight', 'Release number'], ['TIME', 'When it is sent, as 0850Z', 'Times', 'Sent at'], ['FLIGHT', 'Callsign, as PAW703', 'Flight', 'Callsign'], ['DATE', 'Date, as 23NOV', 'Times', 'Date'],
      ['FROM', 'Departure airport', 'Airports', 'Departure'], ['TO', 'Arrival airport', 'Airports', 'Arrival'], ['ALTN', 'Destination alternates', 'Airports', 'Alternates'], ['TOALT', 'Takeoff alternate', 'Airports', 'Takeoff alternate'],
      ['REG', 'Registration', 'Flight', 'Registration'], ['TYPE', 'Aircraft type', 'Flight', 'Aircraft type'], ['STD', 'Departure time', 'Times', 'Departure time'], ['ETA', 'Arrival time', 'Times', 'Arrival time'], ['UNITS', 'KG or LB', 'Fuel', 'Units'],
      ['BLOCK', 'Block fuel', 'Fuel', 'Block fuel'], ['TAXI', 'Taxi fuel', 'Fuel', 'Taxi fuel'], ['TRIP', 'Trip fuel', 'Fuel', 'Trip fuel'], ['CONT', 'Contingency fuel', 'Fuel', 'Contingency'], ['ALTNF', 'Alternate fuel', 'Fuel', 'Alternate fuel'],
      ['FINAL', 'Final reserve', 'Fuel', 'Final reserve'], ['EXTRA', 'Extra fuel', 'Fuel', 'Extra fuel'], ['REMARKS', 'CAPT DISCRETION and remarks, or REMARKS NIL', 'Text', 'Remarks']],
    fig: ['BLOCK', 'TAXI', 'TRIP', 'CONT', 'ALTNF', 'FINAL', 'EXTRA'],
    def: { title: 'DISPATCH RELEASE', body: ['DISPATCH RELEASE {RELNO}', '{FLIGHT}/{DATE}  {FROM}-{TO}  ALTN {ALTN}', '{REG}  {TYPE}  STD {STD}  ETA {ETA}', 'TAKEOFF ALTN {TOALT}', '',
      'FUEL ({UNITS})', 'TRIP  {TRIP}', 'CONT  {CONT}', 'ALTN  {ALTNF}', 'FINAL  {FINAL}', 'EXTRA  {EXTRA}', 'TAXI  {TAXI}', 'BLOCK  {BLOCK}', '',
      '{REMARKS}', '', 'RELEASED BY POLARIS DISPATCH (AUTOMATIC) {TIME}'].join('\n') },
    sample: { RELNO: 'PAW703/23NOV/R1', TIME: '0850Z', FLIGHT: 'PAW703', DATE: '23NOV', FROM: 'KSFO', TO: 'KLAX', ALTN: 'KONT', TOALT: '', REG: 'N785PL', TYPE: 'A21N', STD: '0945Z', ETA: '1102Z', UNITS: 'KG',
      BLOCK: '7,850', TAXI: '200', TRIP: '3,950', CONT: '200', ALTNF: '1,250', FINAL: '1,150', EXTRA: '1,100',
      REMARKS: 'REMARKS:\n- KLAX: THUNDERSTORMS FORECAST AROUND 1102Z' } },
];
const KIND = Object.fromEntries(AOC_KINDS.map((x) => [x.k, x]));
const LEN = { 1: 60, 2: 300, 3: 600, 4: 800, 5: 800, 8: 1500, 20: 3000 };

const val = (v) => String(v == null ? '' : v).replace(/[{}]/g, '').replace(/\[\[|\]\]/g, '');
const FLD = /\{([A-Z][A-Z0-9_]{0,20})(?::(\d{1,2}))?\}/g;

/* ---- the old rules: wording saved before the simple format, and the [[ parts ]] and {X:n} in it, exactly as they were ---- */
/* a line (or a [[ part ]]) with its parts and fields filled in, trailing spaces kept */
function oldRun(line, vars) {
  const tok = (s, onEmpty) => s.replace(/\{([A-Z][A-Z0-9_]{0,20})(?::(\d{1,2}))?\}/g, (m, k, w) => { const v = val(vars[k]); if (!v) onEmpty(); return w ? v.padStart(+w) : v; });
  let s = line, guard = 0;
  /* the innermost parts first */
  for (;;) { const m = s.match(/\[\[((?:(?!\[\[|\]\])[\s\S])*)\]\]/); if (!m || guard++ > 40) break; let empty = false; const t = tok(m[1], () => { empty = true; }); s = s.slice(0, m.index) + (empty ? '' : t.replace(/[{}]/g, '\u0001')) + s.slice(m.index + m[0].length); }
  return tok(s, () => {}).replace(/\u0001/g, '').replace(/\[\[|\]\]/g, '');
}
/* one line of a template with its fields filled in; null when the line is to be left out */
function fillLine(line, vars) {
  if (!/[{[]/.test(line)) return line;
  const s = oldRun(line, vars).replace(/\s+$/, '');
  return s.trim() ? s : null;
}

/* ---- the simple format ---- */
/* a line in pieces: text { s }, fields { k, w, s } and old [[ parts ]] { g, s, f: their fields }, each kept whole */
function lex(line) {
  const out = []; let i = 0, s = '';
  const put = (x) => { if (s) out.push({ s }); s = ''; out.push(x); };
  while (i < line.length) {
    if (line.startsWith('[[', i)) {
      let d = 0, j = i;
      while (j < line.length) { if (line.startsWith('[[', j)) { d++; j += 2; } else if (line.startsWith(']]', j)) { d--; j += 2; if (!d) break; } else j++; }
      if (!d) { const g = line.slice(i, j); put({ g, s: g, f: [...g.matchAll(FLD)].map((m) => m[1]) }); i = j; continue; }
    }
    const m = line[i] === '{' && /^\{([A-Z][A-Z0-9_]{0,20})(?::(\d{1,2}))?\}/.exec(line.slice(i, i + 26));
    if (m) { put({ k: m[1], w: m[2] ? +m[2] : 0, s: m[0] }); i += m[0].length; continue; }
    s += line[i++];
  }
  if (s) out.push({ s });
  return out;
}
/* a line's parts (rule 1): { ind, P: [{ sep, x: pieces, f: fields, lab, cell, lt, of }], f: all its fields, cells: the
   parts that are figure cells (rule 2: text, then a figure without a width, ending the part). A cell's label (lt) is
   the text before the figure in its part ("MAX {MZFW}"), or else a label part just before it ("TRIP  {TRIP}"; that
   part's of: the cell it labels) */
function partsOf(line, fig) {
  const P = []; let ind = '', cur = null;
  const part = (sep) => { cur = { sep, x: [], f: [] }; P.push(cur); };
  for (const it of lex(line)) {
    if (it.k || it.g) { if (!cur) part(''); cur.x.push(it); if (it.k) cur.f.push(it.k); else cur.f.push(...it.f); continue; }
    let s = it.s;
    if (!cur) { ind = s.match(/^ */)[0]; s = s.slice(ind.length); if (!s) continue; part(''); }
    s.split(/( {2,})/).forEach((b, i) => { if (i % 2) part(b); else if (b) cur.x.push({ s: b }); });
  }
  const Q = P.filter((q) => q.x.length), cells = [], f = [];
  Q.forEach((q, n) => {
    q.lab = !q.f.length; f.push(...q.f);
    const z = q.x[q.x.length - 1];
    if (z.k && !z.w && fig.has(z.k) && q.x.slice(0, -1).every((y) => !y.k && !y.g)) {
      q.cell = z; cells.push(n); q.lt = tplOf({ x: q.x.slice(0, -1) }).trim();
      if (!q.lt && n && Q[n - 1].lab && Q[n - 1].of == null) { q.lt = tplOf(Q[n - 1]).trim(); Q[n - 1].of = n; }
    }
  });
  return { ind, P: Q, f, cells };
}
const piece = (y, vars) => (y.k ? (y.w ? val(vars[y.k]).padStart(y.w) : val(vars[y.k])) : y.g ? oldRun(y.g, vars) : y.s);
const tplOf = (q) => q.x.map((y) => y.s).join('');

/* the simple format's rules over a whole template (rule 2 looks at the lines around). tr: also the rows for the
   preview, one for each template line */
function fill2(tpl, vars, fig, tr) {
  const T = String(tpl == null ? '' : tpl).replace(/\r/g, '').split('\n'), F = new Set(fig || []), emp = (k) => !val(vars[k]);
  const L = T.map((l) => (l.trim() ? partsOf(l, F) : null));
  /* rule 2's blocks: two or more lines with figure cells, in a row or with only empty lines between them */
  const blk = T.map(() => null), B = [];
  for (let i = 0; i < T.length;) {
    if (!(L[i] && L[i].cells.length)) { i++; continue; }
    const rows = [i]; let j = i + 1;
    for (;;) { let n = j; while (n < T.length && !L[n]) n++; if (n < T.length && L[n].cells.length) { rows.push(n); j = n + 1; } else break; }
    if (rows.length >= 2) { const b = { rows, K: [] }; for (const r of rows) blk[r] = b; B.push(b); }
    i = j;
  }
  /* rule 1: the parts left out (a label goes with the part after it), and the lines */
  const drop = L.map((p) => (p && p.f.length ? p.P.map((q) => q.f.length > 0 && q.f.every(emp)) : null));
  drop.forEach((d, i) => { if (d) for (let n = 1; n < d.length; n++) if (d[n] && L[i].P[n - 1].lab) d[n - 1] = true; });
  const gone = L.map((p, i) => !!(p && p.f.length && (p.f.every(emp) || (blk[i] && emp(p.P[p.cells[0]].cell.k)))));
  /* a line; in a block, its cells set in the columns K: [{ S: where the label starts, L: the label's width, V: the
     figures' }], and the parts after its first cell three spaces apart. stop: the cell to stop before (the text
     before its label) */
  const render = (i, K, stop) => {
    const p = L[i], d = drop[i]; let o = p.ind, first = true, c = -1;
    for (let n = 0; n < p.P.length; n++) {
      const q = p.P[n]; if (q.cell) c++;
      if (d[n] || (K && q.of != null)) continue;
      const sep = first ? '' : K && c >= 0 ? '   ' : q.sep;
      if (q.cell && K) {
        const pre = o + sep; if (c === stop) return pre;
        o = pre.padEnd(K[c].S) + q.lt.padEnd(K[c].L) + val(vars[q.cell.k]).padStart(K[c].V);
      } else o += sep + q.x.map((y) => piece(y, vars)).join('');
      first = false;
    }
    return o;
  };
  /* rule 2's columns, whatever the spaces in the template: the labels as wide as the longest and a space, the
     figures right-aligned, 9 wide or as wide as the widest; each column starts where its furthest row reaches */
  for (const b of B) {
    const C = Math.max(...b.rows.map((r) => L[r].cells.length));
    for (let c = 0; c < C; c++) {
      const cell = (r) => L[r].P[L[r].cells[c]], has = b.rows.filter((r) => c < L[r].cells.length), on = has.filter((r) => !gone[r] && !drop[r][L[r].cells[c]]);
      const lw = Math.max(0, ...has.map((r) => cell(r).lt.length));
      b.K[c] = { S: 0, L: lw ? lw + 1 : 0, V: Math.max(9, ...on.map((r) => val(vars[cell(r).cell.k]).length)) };
      b.K[c].S = Math.max(0, ...on.map((r) => render(r, b.K, c).length));
    }
  }
  const out = T.map((l, i) => {
    if (!l.trim()) return '';
    if (!L[i].f.length) return fillLine(l, vars);
    if (gone[i]) return null;
    const s = render(i, blk[i] ? blk[i].K : null, -1).replace(/\[\[|\]\]/g, '').replace(/\s+$/, '');
    return s.trim() ? s : null;
  });
  return { out, rows: tr ? out.map((s, i) => {
    const p = L[i]; if (s == null) return { t: T[i].replace(/\s+$/, ''), gone: p ? [...new Set(p.f.filter(emp))] : [] };
    const cut = [];
    if (p && drop[i]) p.P.forEach((q, n) => {
      if (drop[i][n] && q.f.length) cut.push({ t: (n && drop[i][n - 1] && p.P[n - 1].lab ? tplOf(p.P[n - 1]) + q.sep : '') + tplOf(q), why: [...new Set(q.f.filter(emp))] });
      else if (!drop[i][n]) for (const y of q.x) if (y.g && y.f.length && !oldRun(y.g, vars)) cut.push({ t: y.g, why: [...new Set(y.f.filter(emp))] });
    });
    return cut.length ? { t: s, cut } : { t: s };
  }) : null };
}
/* the old rules over a whole template; tr: the rows as fill2 gives them (a [[ part ]] left out is a cut) */
function fill1(tpl, vars, tr) {
  const T = String(tpl == null ? '' : tpl).replace(/\r/g, '').split('\n'), emp = (k) => !val(vars[k]);
  const out = T.map((l) => (l.trim() ? fillLine(l, vars) : ''));
  return { out, rows: tr ? out.map((s, i) => {
    const fs = [...T[i].matchAll(FLD)].map((m) => m[1]);
    if (s == null) return { t: T[i].replace(/\s+$/, ''), gone: [...new Set(fs.filter(emp))] };
    const cut = lex(T[i]).filter((y) => y.g && y.f.length && !oldRun(y.g, vars)).map((y) => ({ t: y.g, why: [...new Set(y.f.filter(emp))] }));
    return cut.length ? { t: s, cut } : { t: s };
  }) : null };
}
/* a template filled in. o: { v: 2, fig } the simple format (else the old rules), tr: with the rows */
function fillT(tpl, vars, o) {
  const r = o && o.v === 2 ? fill2(tpl, vars || {}, o.fig, o.tr) : fill1(tpl, vars || {}, o && o.tr);
  return { text: r.out.filter((l) => l !== null).join('\n'), rows: r.rows };
}
export function aocFill(tpl, vars, o) { return fillT(tpl, vars, o).text; }
/* how one field of a message is filled: the old rules for what was saved before the simple format */
const fmtOf = (K, t, f) => ({ v: t && Array.isArray(t.old) && t.old.includes(f) ? 1 : 2, fig: K.fig });

let MEM = null;
/* the templates in use, for the automatic messages. A message must still go when KV has a hiccup: then the wording
   last read (else the defaults), and that answer is not kept, so the saved wording is back with the next read */
export async function aocTpl(env, fresh) {
  if (!fresh && MEM && Date.now() - MEM.t < 60_000) return MEM.v;
  if (!env || !env.STORE) return tplFrom(null);
  let raw;
  try { raw = await readSaved(env.STORE); }
  catch (e) { return MEM ? MEM.v : tplFrom(null); }
  const v = tplFrom(raw); MEM = { v, t: Date.now() }; return v;
}
/* { title, body } of one message. opt: { none } no gate could be given, { chg } staff changed it */
export function aocMsg(T, kind, vars, opt) {
  const K = KIND[kind], t = (T && T[kind]) || K.def, o = opt || {}, tf = o.chg && t.titleChg ? 'titleChg' : 'title', bf = o.none && t.bodyNone ? 'bodyNone' : 'body';
  return { title: aocFill(t[tf], vars, fmtOf(K, t, tf)).replace(/\s+/g, ' ').trim().slice(0, 60) || K.def.title, body: aocFill(t[bf], vars, fmtOf(K, t, bf)) };
}
/* the SIGMET message: its first line, a block for each SIGMET, the last lines */
export function aocSigMsg(T, vars, items) {
  const K = KIND.sig, t = (T && T.sig) || K.def, f = (x, v) => aocFill(t[x], v, fmtOf(K, t, x));
  const body = [f('body', vars)].concat(items.map((it) => f('item', { ...vars, ...it })), [f('foot', vars)]).join('\n');
  return { title: f('title', vars).replace(/\s+/g, ' ').trim().slice(0, 60) || K.def.title, body };
}

function clean(K, fields) {
  const out = {};
  for (const [f, label, rows] of K.fields) {
    let s = String((fields && fields[f]) == null ? '' : fields[f]).replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
    if (rows === 1) s = s.replace(/\s+/g, ' ').trim();
    if (s.length > LEN[rows]) throw Object.assign(new Error(label + ' is too long (' + LEN[rows] + ' characters at most)'), { status: 400 });
    if (!s.trim()) throw Object.assign(new Error(label + ' is empty'), { status: 400 });
    const bad = (s.match(/\{([^}]*)\}/g) || []).map((x) => x.slice(1, -1)).find((x) => !K.tokens.some((t) => t[0] === x.replace(/:\d{1,2}$/, '')));
    if (bad != null) throw Object.assign(new Error(label + ': {' + bad.slice(0, 24) + '} is not a field of this message'), { status: 400 });
    if ((s.match(/\[\[/g) || []).length !== (s.match(/\]\]/g) || []).length) throw Object.assign(new Error(label + ': a [[ has no ]] to close it'), { status: 400 });
    out[f] = s;
  }
  return out;
}
/* the fields sent in the old format: with v: 2 those listed in old, else all of them (a preview from a page loaded
   before the simple format, which sends no v) */
const oldOf = (K, b) => (b && b.v === 2 ? (Array.isArray(b.old) ? K.fields.map((f) => f[0]).filter((f) => b.old.includes(f)) : []) : K.fields.map((f) => f[0]));
const withOld = (fields, old) => (old.length ? { ...fields, old } : fields);
/* the preview: the sample values (those in empty left empty), and the body's rows */
function preview(K, t, empty) {
  const S = { ...K.sample }; for (const k of Array.isArray(empty) ? empty : []) if (K.tokens.some((x) => x[0] === k)) S[k] = '';
  const m = K.k === 'sig' ? aocSigMsg({ sig: t }, S, [S]) : aocMsg({ [K.k]: t }, K.k, S);
  const rows = (K.k === 'sig' ? ['body', 'item', 'foot'] : ['body']).flatMap((f) => fillT(t[f], S, { ...fmtOf(K, t, f), tr: 1 }).rows);
  return { title: m.title, body: m.body, rows };
}

/* ---- converting old wording to the simple format (the editor's button) ---- */
/* a [[ part ]] holding one field and standing as a part of its own (two spaces, or the line's start or end, on each
   side, inside the brackets or out) loses its brackets: rule 1 then leaves it out as the brackets did. Anything else
   is kept as written */
function unwrap(s) {
  const L = lex(s); let o = '';
  L.forEach((y, i) => {
    if (!y.g) { o += y.s; return; }
    const inner = y.g.slice(2, -2), own = lex(inner).filter((z) => z.k).length, rest = L.slice(i + 1).map((z) => z.s).join('');
    const pre = /^ {2,}/.test(inner) || /^ *$| {2,}(\]\])?$/.test(o), post = / {2,}$/.test(inner) || /^( {2,}| *$|\[\[ {2,})/.test(rest);
    o += own === 1 && pre && post ? unwrap(inner) : y.g;
  });
  return o;
}
/* a figure {X:n} ending a part becomes {X}, two spaces after its label ("TRIP  {TRIP}"; one in a later column with
   its label in its part, "MAX {MZFW}"), and the wider gaps after it two spaces: rule 2 sets the columns whatever the
   spaces (the check that follows keeps a line as it was where that reads differently) */
function widthOff(s, F) {
  const L = lex(s); let o = '', n = 0;
  L.forEach((y, i) => {
    const nx = L[i + 1];
    if (y.k && y.w && F.has(y.k) && (!nx || (!nx.k && !nx.g && /^( {2,}| *$)/.test(nx.s)))) { const lab = o.replace(/ +$/, ''); o = lab + (!lab ? o : n && /  \S+ $/.test(o) ? ' ' : '  ') + '{' + y.k + '}'; n++; return; }
    o += !y.k && !y.g && n ? y.s.replace(/ {3,}/g, '  ') : y.s;
  });
  return n ? o : s;
}
const outOf = (r) => (r.gone ? null : r.t);
/* the value sets a conversion is checked with: the sample, each field left empty in turn, every field empty */
const checks = (K) => [['with the sample values', K.sample]].concat(K.tokens.filter((t) => K.sample[t[0]]).map((t) => ['with ' + t[0] + ' empty', { ...K.sample, [t[0]]: '' }]),
  [['with every field empty', Object.fromEntries(K.tokens.map((t) => [t[0], '']))]]);
function convText(K, text) {
  const F = new Set(K.fig), src = String(text).replace(/\r/g, '').split('\n'), C = checks(K);
  const nat = src.map((l) => (/[{[]/.test(l) ? unwrap(l) : l)), wo = nat.map((l) => widthOff(l, F));
  const cur = wo.slice();
  const bad = (lines) => { const b = new Set(); for (const [, v] of C) { const a = fill1(src.join('\n'), v, 1).rows, z = fill2(lines.join('\n'), v, K.fig, 1).rows; a.forEach((r, i) => { if (outOf(r) !== outOf(z[i])) b.add(i); }); } return b; };
  /* a line that reads differently goes back to what it was, if that alone reads the same */
  const tried = new Set();
  for (let round = 0; round < 6; round++) {
    const B = [...bad(cur)].filter((i) => cur[i] !== src[i] && !tried.has(i)); if (!B.length) break;
    const keep = cur.slice(); for (const i of B) { tried.add(i); cur[i] = src[i]; }
    const still = bad(cur); for (const i of B) if (still.has(i)) cur[i] = keep[i];
  }
  /* lines of one table hang together (a line kept as it was leaves the table): those still reading differently go
     back together, when that reads differently in fewer cases */
  const score = (lines) => { let n = 0; for (const [, v] of C) { const a = fill1(src.join('\n'), v, 1).rows, z = fill2(lines.join('\n'), v, K.fig, 1).rows; a.forEach((r, i) => { if (outOf(r) !== outOf(z[i])) n++; }); } return n; };
  for (let round = 0; round < 3; round++) {
    const B = [...bad(cur)].filter((i) => cur[i] !== src[i]); if (!B.length) break;
    const alt = cur.map((l, i) => (B.includes(i) ? src[i] : l)); if (score(alt) >= score(cur)) break;
    for (const i of B) cur[i] = src[i];
  }
  return cur.join('\n');
}
function convert(K, fields, old) {
  const out = { ...fields }, diffs = [];
  for (const f of old) out[f] = convText(K, fields[f]);
  for (const f of old) for (const [when, v] of checks(K)) {
    const a = fill1(fields[f], v, 1).rows, z = fill2(out[f], v, K.fig, 1).rows;
    a.forEach((r, i) => { if (outOf(r) !== outOf(z[i]) && diffs.length < 40) diffs.push({ f, line: i + 1, when, was: outOf(r), now: outOf(z[i]) }); });
  }
  return { fields: out, old: [], diffs };
}

export async function aocTplAdmin(req, path, env, who) {
  const kv = env && env.STORE; if (!kv) return jsonRes({ error: 'Storage is not set up' }, 503);
  try {
    if (req.method === 'GET' && path === '/admin/api/aoctpl') {
      /* what is kept (the ledger's: KV can be a minute behind), or an error (503): never the defaults shown as if they
         were what staff saved. tpl[kind].ver: what a save of that message sends back as base */
      const raw = await adminSaved(env), tpl = tplFrom(raw); MEM = { v: tpl, t: Date.now() };
      const titles = Object.fromEntries(AOC_KINDS.map((K) => [K.k, [...new Set([tpl[K.k].title, tpl[K.k].titleChg, K.def.title, K.def.titleChg].filter(Boolean).map((x) => String(x).toUpperCase()))]]));
      let last = {}; try { last = await aocAutoLast(env, titles); } catch (e) { last = {}; }
      return jsonRes({ kinds: AOC_KINDS.map((K) => ({ k: K.k, name: K.name, when: K.when, fields: K.fields, tokens: K.tokens, fig: K.fig, def: K.def, sample: K.sample, changed: !!(raw.m && raw.m[K.k]), preview: preview(K, tpl[K.k]) })), groups: AOC_GROUPS, tpl: withVers(raw, tpl), at: raw.at || 0, by: raw.by || '', last });
    }
    if (req.method !== 'POST') return jsonRes({ error: 'Method not allowed' }, 405);
    if (!/^application\/json\b/i.test(req.headers.get('Content-Type') || '')) return jsonRes({ error: 'Send JSON' }, 415);
    let b = {}; try { b = await req.json(); } catch (e) {}
    /* (only a message's own name: "constructor" is none) */
    const kind = String(b.kind || ''), K = Object.hasOwn(KIND, kind) ? KIND[kind] : null; if (!K) return jsonRes({ error: 'No such message' }, 400);
    if (path === '/admin/api/aoctpl/preview') return jsonRes(preview(K, withOld(clean(K, b.fields), oldOf(K, b)), b.empty));
    if (path === '/admin/api/aoctpl/convert') { const fields = clean(K, b.fields), old = Array.isArray(b.old) ? oldOf(K, { v: 2, old: b.old }) : oldOf(K, {}); return jsonRes(convert(K, fields, old)); }
    if (path !== '/admin/api/aoctpl') return jsonRes({ error: 'Not found' }, 404);
    /* the other messages' wording is kept as it is: a read that fails refuses the save (503). Through the ops ledger
       (ledger.js docEdit, Dec 2026), one save after another, so two at once never write back each other's message as
       it was; KV keeps the copy the automatic messages read. Saved in the simple format (v: 2, old: the fields still in
       the old one). A save without v comes from a page loaded before the simple format: it shows the wording it read
       (by then the simple defaults, or wording saved since) but would save it for the old rules, so the crews' messages
       would print empty labels and figures out of their columns. Refused (409, the old page shows the error under the
       wording); a reset is the same on either page and goes through. base (Dec 2026): the message's ver as the page
       opened it; another save of the same message since is refused (409, with the wording as it is now), so two staff
       never save over each other's wording unseen */
    if (!b.reset && b.v !== 2) return jsonRes({ error: STALE }, 409);
    const fields = b.reset ? null : clean(K, b.fields), old = b.reset ? [] : oldOf(K, b), base = b.base == null ? null : +b.base;
    const r = await docEdit(env, 'aoctpl', (v) => {
      const raw = savedOf(v[KEY]); raw.m = raw.m || {};
      if (base != null && base !== verOf(raw, K.k)) { const tpl = tplFrom(raw); return { stale: true, current: { kind: K.k, fields: { ...tpl[K.k], ver: verOf(raw, K.k) }, changed: !!raw.m[K.k], preview: preview(K, tpl[K.k]) } }; }
      if (b.reset) delete raw.m[K.k]; else raw.m[K.k] = { ...fields, v: 2, ...(old.length ? { old } : {}), at: Math.max(Date.now(), verOf(raw, K.k) + 1) };
      raw.at = Date.now(); raw.by = String(typeof who === 'string' ? who : (who && who.email) || '').slice(0, 120);
      return { raw, put: { [KEY]: raw } };
    }, { msg: TPL_DOWN });
    if (r.stale) return jsonRes({ error: CHANGED, current: r.current }, 409);
    const raw = r.raw, tpl = tplFrom(raw); MEM = { v: tpl, t: Date.now() };
    return jsonRes({ ok: true, kind: K.k, fields: { ...tpl[K.k], ver: verOf(raw, K.k) }, changed: !b.reset, preview: preview(K, tpl[K.k]) });
  } catch (e) { return jsonRes({ error: e.message || 'Error' }, e.status || 500); }
}

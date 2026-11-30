/* The EFB's HTML-to-text helpers (efb/app-*.js: calTxt for the Calendar's event descriptions from /api/site/events,
   dkOfpCover for the OFP cover in Documents). Plain Node 22, no npm packages:
     node workers/polaris-efb-api/test/efb-text.test.mjs
   Text from outside (vAMSYS event descriptions, the SimBrief plan) must be read in an inert document (DOMParser):
   innerHTML on an element made with document.createElement still loads <img src=x onerror=…>, and the handler runs
   on the EFB's origin. The functions are read out of the app script named in efb/index.html and run in a stand-in
   page (vm) whose createElement records any HTML given to a live element. */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

const efb = new URL('../../../efb/', import.meta.url);
const app = readFileSync(new URL('index.html', efb), 'utf8').match(/<script src="(app-[\d.]+\.js)"/)[1];
const SRC = readFileSync(new URL(app, efb), 'utf8');

/* one top-level statement, found by its start at the beginning of a line (it runs to the next line that starts at
   the left edge, other than a closing bracket) */
function grab(start) {
  const i = SRC.indexOf('\n' + start) + 1; assert.ok(i > 0, 'not in ' + app + ': ' + start);
  let k = SRC.indexOf('\n', i);
  while (k >= 0 && k + 1 < SRC.length && /[ \t}\])]/.test(SRC[k + 1])) k = SRC.indexOf('\n', k + 1);
  return SRC.slice(i, k < 0 ? SRC.length : k) + ';';
}

/* a stand-in page: createElement hands out elements that record the HTML given to them (a real one would load the
   <img> in it and run its onerror); DOMParser gives a document whose body text is the markup without its tags, and
   records what it parsed */
function page() {
  const live = [], parsed = [];
  const el = (tag) => { const e = { tag, _h: '', set innerHTML(h) { this._h = String(h); live.push(this._h); }, get innerHTML() { return this._h; },
    get textContent() { return this._h.replace(/<[^>]*>/g, ''); } }; return e; };
  class DOMParser { parseFromString(h, type) { parsed.push([String(h), type]); const t = String(h).replace(/<[^>]*>/g, ''); return { body: { textContent: t } }; } }
  const ctx = vm.createContext({ document: { createElement: el }, DOMParser, String, Math, JSON });
  return { ctx, live, parsed };
}

await test('calTxt: an event description with <img src=x onerror=…> comes back as text, and no live element gets it', () => {
  const P = page();
  const calTxt = vm.runInContext(grab('const calTxt=') + '\ncalTxt', P.ctx);
  const evil = 'Join us <b>tonight</b><img src=x onerror="alert(document.domain)"> at  RJTT\n';
  assert.equal(calTxt(evil), 'Join us tonight at RJTT');
  assert.deepEqual(P.live, [], 'no HTML given to an element made with createElement');
  assert.equal(P.parsed.length, 1); assert.equal(P.parsed[0][0], evil); assert.equal(P.parsed[0][1], 'text/html');
  assert.equal(calTxt(null), ''); assert.equal(calTxt(undefined), '');
});

await test('the build: no element made with createElement is given HTML only to read its text back', () => {
  /* the pattern that let the event description run: X=document.createElement(…); X.innerHTML=…; …X.textContent */
  const bad = [];
  const re = /(?:const|let|var)\s+([\w$]+)\s*=\s*document\.createElement\([^)]*\)\s*;\s*\1\.innerHTML\s*=/g;
  for (let m; (m = re.exec(SRC));) {
    const rest = SRC.slice(m.index, m.index + 600), v = m[1].replace(/\$/g, '\\$');
    if (new RegExp('(?<![\\w$])' + v + '\\.(?:textContent|innerText)(?![\\w$])').test(rest)) bad.push(SRC.slice(0, m.index).split('\n').length + ': ' + rest.slice(0, 100));
  }
  assert.deepEqual(bad, [], 'read the text in an inert document (new DOMParser().parseFromString(h,"text/html")) instead');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

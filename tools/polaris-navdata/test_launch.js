/* The EFB's Launch app: what may be started, and that it is never a shell.
   node test_launch.js */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const { Launch, httpsUrl, exePath, vpilotFromUninstall } = require('./launch');
let ok = true;
const ck = (name, cond, extra) => { ok = ok && !!cond; console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? ' ' + JSON.stringify(extra) : '')); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ln-'));
const VOL = 'C:\\Apps\\Volanta\\Volanta.exe';
const calls = [];
let failSpawn = null;
/* Windows reports a failed CreateProcess later, on the child, not as a throw */
const fakeSpawn = (file, args, opt) => {
  calls.push({ file, args, opt });
  const hs = {};
  const child = {
    unref() {},
    on(ev, fn) { (hs[ev] || (hs[ev] = [])).push(fn); return child; },
    once(ev, fn) { return child.on(ev, fn); },
  };
  const fail = failSpawn;
  queueMicrotask(() => {
    if (fail) (hs.error || []).forEach((fn) => fn(Object.assign(new Error('fail'), { code: fail })));
    else (hs.spawn || []).forEach((fn) => fn());
  });
  return child;
};
let clock = 1_000_000;
let vpilot = '';
let running = false;
const make = () => new Launch({
  dir, platform: 'win32', now: () => clock, spawn: fakeSpawn, explorer: 'C:\\Windows\\explorer.exe',
  exists: (p) => p.toLowerCase() === VOL.toLowerCase() || (!!vpilot && p.toLowerCase() === vpilot.toLowerCase()),
  discover: async (id) => (id === 'vpilot' ? vpilot : ''),
  running: async () => running,
  log: () => {},
});

(async () => {
  ck('https only, with a host, and no password in the address', httpsUrl('https://vamsys.io/flights') === 'https://vamsys.io/flights' && httpsUrl('https://vamsys.io') === 'https://vamsys.io/' && !httpsUrl('http://vamsys.io') && !httpsUrl('javascript:alert(1)') && !httpsUrl('https://user:pw@vamsys.io/') && !httpsUrl('https://localhost/x') && !httpsUrl('file:///C:/Windows/System32/cmd.exe'));
  ck('a program is one absolute .exe', exePath(VOL) === VOL && !exePath('volanta.exe') && !exePath('C:\\Apps\\Volanta\\Volanta.exe --evil') && !exePath('"C:\\Apps\\Volanta\\Volanta.exe"') && !exePath('C:\\Apps\\Volanta\\Volanta.exe:stream'));
  const root = process.env.SystemRoot || 'C:\\Windows';
  ck('a Windows shell is not a program the page may name', !exePath(path.win32.join(root, 'System32', 'cmd.exe')) && !exePath('C:\\Downloads\\logoff.exe') && !exePath(path.win32.join(root, 'SysWOW64', 'notepad.exe')) && !exePath(path.win32.join(root, 'regedit.exe')) && !exePath(path.win32.join(root, 'explorer.exe')) && !exePath(path.win32.join(root, 'WinSxS', 'amd64', 'hh.exe')) && !exePath(path.win32.join(root, 'Microsoft.NET', 'Framework', 'csc.exe')) && exePath(VOL) === VOL && exePath('C:\\Windows.old\\Apps\\Tool.exe') === 'C:\\Windows.old\\Apps\\Tool.exe');
  ck('vPilot’s uninstall icon is the program, not the icon index or the uninstaller', vpilotFromUninstall('"D:\\Sim\\vPilot\\vPilot.exe",0') === 'D:\\Sim\\vPilot\\vPilot.exe' && vpilotFromUninstall('"D:\\Sim\\vPilot\\vPilot.exe",-101') === 'D:\\Sim\\vPilot\\vPilot.exe' && vpilotFromUninstall('D:\\Sim\\vPilot\\vPilot.exe,0') === 'D:\\Sim\\vPilot\\vPilot.exe' && vpilotFromUninstall('"D:\\Sim\\vPilot\\vPilot.exe,0"') === 'D:\\Sim\\vPilot\\vPilot.exe' && vpilotFromUninstall('"D:\\Sim\\vPilot\\vPilot.exe,-101"') === 'D:\\Sim\\vPilot\\vPilot.exe' && !vpilotFromUninstall('D:\\Sim\\vPilot\\unins000.exe') && !vpilotFromUninstall('D:\\Sim\\vPilot\\vPilot.ico,0'));
  ck('the registry read prefers the install folder', Launch.prototype._vpilotReg.toString().indexOf('InstallLocation') < Launch.prototype._vpilotReg.toString().indexOf('DisplayIcon'));

  let L = make();
  let list = await L.handle({ op: 'list' });
  ck('the list starts with vPilot and vAMSYS', list.ok && list.items.map((i) => i.id).join() === 'vpilot,vamsys' && list.items[1].url === 'https://vamsys.io/' && list.items[1].detail === 'Opens in the browser' && list.items[0].detail === 'Not installed', list.items.map((i) => i.detail));

  let add = await L.handle({ op: 'add', name: 'Volanta', target: 'C:\\Windows\\System32\\cmd.exe /c calc.exe' });
  ck('a command hidden after the program is refused, and nothing is started', add.ok === false && /isn’t on this PC|exe file|can’t be started/.test(add.error) && calls.length === 0, add.error);

  add = await L.handle({ op: 'add', name: 'Volanta', target: VOL + ' --evil' });
  ck('arguments after the program are refused', add.ok === false && calls.length === 0, add.error);

  add = await L.handle({ op: 'add', name: '  Volanta  ', target: VOL });
  ck('an .exe that is on this PC is added, by its file name only', add.ok && add.items.some((i) => i.name === 'Volanta' && i.file === 'Volanta.exe' && i.found && !i._path && !JSON.stringify(i).includes('C:\\\\')), add.items.filter((i) => i.custom));
  const id = add.items.find((i) => i.custom).id;

  add = await L.handle({ op: 'add', name: 'Again', target: VOL.toLowerCase() });
  ck('the same program is not added twice', add.ok === false && /already/.test(add.error), add.error);
  add = await L.handle({ op: 'add', name: 'Site', target: 'https://vamsys.io' });
  ck('vAMSYS is not added a second time', add.ok === false && /already/.test(add.error), add.error);

  let st = await L.handle({ op: 'start', id: 'vpilot' });
  ck('vPilot, not installed: not started', st.ok === false && /not installed/.test(st.error) && calls.length === 0, st.error);

  st = await L.handle({ op: 'start', id: 'vamsys' });
  ck('vAMSYS opens in the browser: explorer, the address as its own argument, no shell', st.ok && calls.length === 1 && calls[0].file === 'C:\\Windows\\explorer.exe' && calls[0].args.length === 1 && calls[0].args[0] === 'https://vamsys.io/' && calls[0].opt.shell === false && calls[0].opt.detached === true, calls[0]);

  st = await L.handle({ op: 'start', id: 'vamsys' });
  ck('the same one, a moment later: not started again', st.ok === false && /Wait/.test(st.error) && calls.length === 1, st.error);

  st = await L.handle({ op: 'start', id });
  ck('the added program is started with no arguments and no shell, from its own folder', st.ok && calls.length === 2 && calls[1].file === VOL && calls[1].args.length === 0 && calls[1].opt.shell === false && calls[1].opt.cwd === 'C:\\Apps\\Volanta', calls[1]);

  clock += 3000; running = true;
  st = await L.handle({ op: 'start', id });
  ck('already running: left alone', st.ok && st.already === true && calls.length === 2, st);

  running = false; clock += 3000;
  await L.handle({ op: 'on', id: 'vamsys', on: false });
  calls.length = 0;
  st = await L.handle({ op: 'start', all: true });
  const ids = (st.started || []).slice().sort();
  ck('Start all skips what is turned off, and what is not installed', st.ok && ids.length === 1 && ids[0] === id && calls.length === 1 && calls[0].file === VOL, st.started);

  const gone = await L.handle({ op: 'remove', id: 'vpilot' });
  ck('vPilot stays in the list', gone.ok === false && gone.items.some((i) => i.id === 'vpilot'), gone.error);
  const rm = await L.handle({ op: 'remove', id });
  ck('an added program can be taken off', rm.ok && !rm.items.some((i) => i.id === id));

  L = make();
  const bad = await L.handle({ op: 'start', id: { toString: () => 'vamsys' } });
  ck('a program id that is not text is not a program', bad.ok === false && bad.op === 'start' && calls.length === 1, bad.error);
  const linux = new Launch({ dir: dir + '2', platform: 'linux', spawn: fakeSpawn, discover: async () => '', running: async () => false, exists: () => false });
  fs.mkdirSync(dir + '2');
  const no = await linux.handle({ op: 'start', id: 'vamsys' });
  ck('not Windows: nothing is started', no.ok === false && /Windows/.test(no.error) && calls.length === 1, no.error);

  for (let i = 0; i < 16; i++) await L.handle({ op: 'add', name: 'P' + i, target: 'https://programs.example/' + i });
  const full = await L.handle({ op: 'add', name: 'One more', target: 'https://programs.example/more' });
  ck('at most 16 added programs', full.ok === false && /16/.test(full.error) && (await L.handle({ op: 'list' })).items.filter((i) => i.custom).length === 16, full.error);

  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'launch.json'), 'utf8'));
  ck('the list on disk has no shell and no extra fields', Array.isArray(disk.custom) && disk.custom.every((c) => /^https:/.test(c.target) && !c.args && !c.cmd), disk.custom[0]);

  const root2 = process.env.SystemRoot || 'C:\\Windows';
  const hardDir = dir + '-hard';
  const Lh = new Launch({
    dir: hardDir, platform: 'win32', now: () => clock, spawn: fakeSpawn, explorer: 'C:\\Windows\\explorer.exe',
    exists: () => true, discover: async () => '', running: async () => false, log: () => {},
  });
  const beforeHard = calls.length;
  const sh = await Lh.handle({ op: 'add', name: 'Cmd', target: path.win32.join(root2, 'System32', 'cmd.exe') });
  const off = await Lh.handle({ op: 'add', name: 'Off', target: 'C:\\Downloads\\logoff.exe' });
  const note = await Lh.handle({ op: 'add', name: 'Notes', target: path.win32.join(root2, 'System32', 'notepad.exe') });
  const reg = await Lh.handle({ op: 'add', name: 'Reg', target: path.win32.join(root2, 'regedit.exe') });
  const exp = await Lh.handle({ op: 'add', name: 'Exp', target: path.win32.join(root2, 'explorer.exe') });
  const sx = await Lh.handle({ op: 'add', name: 'Sx', target: path.win32.join(root2, 'WinSxS', 'amd64', 'hh.exe') });
  ck('a shell or a system program is refused, and the reply has no path', sh.ok === false && off.ok === false && note.ok === false && reg.ok === false && exp.ok === false && sx.ok === false && /can’t be started/.test(sh.error) && !/\\|cmd|System32/i.test(sh.error) && calls.length === beforeHard, sh.error);
  const life = 'C:\\Games\\A Pilot\'s Life.exe';
  let listed = 0;
  const seenArgs = [];
  let release = null;
  const taskDir = dir + '-task';
  const csv = '"A Pilot\'s Life.exe","10","Console","1","20,000 K"\r\n"Volanta.exe","11"\r\n';
  const Lt = new Launch({
    dir: taskDir, platform: 'win32', now: () => clock, spawn: fakeSpawn, explorer: 'C:\\Windows\\explorer.exe',
    exists: (p) => p.toLowerCase() === life.toLowerCase() || p.toLowerCase() === VOL.toLowerCase(),
    discover: async () => '',
    execFile: (file, args, opt, cb) => { listed++; seenArgs.push(args.slice()); if (release) release.push(cb); else queueMicrotask(() => cb(null, csv)); },
    log: () => {},
  });
  const addedLife = await Lt.handle({ op: 'add', name: "A Pilot's Life", target: life });
  const lifeRow = addedLife.items.find((i) => i.file === "A Pilot's Life.exe");
  ck('an unusual file name is one tasklist, and it counts as running', addedLife.ok && listed === 1 && lifeRow && lifeRow.running === true && seenArgs[0].join(' ') === '/NH /FO CSV' && !seenArgs[0].includes('/FI'), { listed, running: lifeRow && lifeRow.running, args: seenArgs[0] });
  listed = 0; release = [];
  const p1 = Lt.list(), p2 = Lt.list();
  await new Promise((r) => setTimeout(r, 50));
  const waiting = release; release = null;
  waiting.forEach((cb) => cb(null, csv));
  await Promise.all([p1, p2]);
  ck('two lists at once share that one tasklist', listed === 1, listed);

  const vol = await Lh.handle({ op: 'add', name: 'Volanta', target: VOL });
  const vid = vol.items.find((i) => i.file === 'Volanta.exe').id;
  failSpawn = 'EACCES';
  const missed = await Lh.handle({ op: 'start', id: vid });
  failSpawn = null;
  ck('a program that fails to start is not shown as started', missed.ok === false && !(missed.started || []).includes(vid) && /didn’t start/.test(missed.error), missed);
  clock += 3000;
  const again = await Lh.handle({ op: 'start', id: vid });
  ck('after that failure it can be started', again.ok === true && (again.started || []).includes(vid));

  const cadd = await Lh.handle({ op: 'add', name: 'Comma', target: 'https://example.com/a,b' });
  const cid = cadd.items.find((i) => i.name === 'Comma').id;
  const odd = await Lh.handle({ op: 'add', name: 'Odd', target: 'https://example.com/,file:///C:/Windows/System32/cmd.exe' });
  const oid = odd.items.find((i) => i.name === 'Odd').id;
  ck('a comma stays in the address the page shows', cadd.ok && cadd.items.find((i) => i.id === cid).url === 'https://example.com/a,b' && odd.ok);
  const at = calls.length;
  const cst = await Lh.handle({ op: 'start', id: cid });
  const ost = await Lh.handle({ op: 'start', id: oid });
  ck('Explorer receives the comma encoded, still as one argument', cst.ok && ost.ok && calls[at].args.length === 1 && calls[at].args[0] === 'https://example.com/a%2Cb' && calls[at + 1].args.length === 1 && !calls[at + 1].args[0].includes(',') && calls[at + 1].args[0].includes('%2C'), [calls[at] && calls[at].args, calls[at + 1] && calls[at + 1].args]);
  calls.length = 1;

  const blocker = path.join(dir, 'notdir');
  fs.writeFileSync(blocker, 'x');
  const Lbad = new Launch({
    dir: path.join(blocker, 'child'), platform: 'win32', now: () => clock, spawn: fakeSpawn,
    exists: () => true, discover: async () => '', running: async () => false, log: () => {},
  });
  const denied = await Lbad.handle({ op: 'add', name: 'Volanta', target: VOL });
  const toggled = await Lbad.handle({ op: 'on', id: 'vpilot', on: false });
  ck('a list that cannot be saved is not changed', denied.ok === false && Lbad.custom.length === 0 && toggled.ok === false && !Lbad.off.includes('vpilot'), denied.error);
  Lbad.custom = [{ id: 'c12345678', name: 'X', target: 'https://example.com/x' }];
  const kept = await Lbad.handle({ op: 'remove', id: 'c12345678' });
  ck('a removal that cannot be saved stays in the list', kept.ok === false && Lbad.custom.length === 1 && Lbad.custom[0].id === 'c12345678', kept.error);

  /* the program itself: the page's command, and a refusal, without starting anything real */
  const { spawn: spawnProc } = require('child_process');
  const { WebSocket } = require('ws');
  const port = 23000 + Math.floor(Math.random() * 2000);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'lnw-'));
  const child = spawnProc(process.execPath, [path.join(__dirname, 'main.js'), '--port', String(port), '--xp-port', '1', '--xplane', path.join(__dirname, 'no-such-folder'), '--no-link', '--no-msfs', '--idle-sec', '30', '--data-dir', data], { env: process.env });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const opened = async () => {
    for (let i = 0; i < 40; i++) {
      const x = await new Promise((r) => { let w; try { w = new WebSocket('ws://127.0.0.1:' + port, { origin: 'https://koz8738.com' }); } catch (e) { r(null); return; } w.on('message', (m) => r({ w, hello: JSON.parse(String(m)) })); w.on('error', () => r(null)); });
      if (x && x.w) return x;
      await sleep(250);
    }
    return null;
  };
  try {
    const conn = await opened();
    ck('Navdata says it can start programs', !!(conn && conn.hello && conn.hello.launch === true && conn.hello.v === require('./package.json').version), conn && conn.hello);
    if (conn) {
      const ask = (msg, pred) => {
        let on;
        const p = new Promise((res) => { on = (m) => { const j = JSON.parse(String(m)); if (pred(j)) { conn.w.off('message', on); res(j); } }; conn.w.on('message', on); conn.w.send(JSON.stringify(msg)); });
        return Promise.race([p, sleep(20000).then(() => null)]).finally(() => { try { conn.w.off('message', on); } catch (e) { /* closed */ } });
      };
      const listed = await ask({ cmd: 'launch', op: 'list' }, (j) => j.cmd === 'launch' && j.op === 'list');
      ck('the page can ask what is on this PC', !!(listed && listed.ok && listed.items.some((i) => i.id === 'vamsys' && i.kind === 'url')), listed && listed.items && listed.items.map((i) => i.id));
      const nope = await ask({ cmd: 'launch', op: 'start', id: 'nope' }, (j) => j.cmd === 'launch' && j.op === 'start');
      ck('an unknown program is not started', !!(nope && nope.ok === false), nope && nope.error);
      const junk = await ask({ cmd: 'launch', op: 'add', name: 'X', target: 'https://x.example/\" & calc' }, (j) => j.cmd === 'launch' && j.op === 'add');
      ck('a broken address is refused by Navdata itself', !!(junk && junk.ok === false) && calls.length === 1, junk && junk.error);
      conn.w.close();
    }
  } finally { try { child.kill(); } catch (e) { /* gone */ } }
  /* a quote in the link used to add flags after --from-link. Those must not apply.
     The port and the data folder stay in front, so this does not use port 2050 or the pilot's folder. */
  const src = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  ck('the wake-up link carries no address', src.includes('"${exe}" --from-link`') && !src.includes('%1') && !src.includes('now.includes(cmd)'));
  const port2 = port === 24999 ? 23000 : port + 1;
  const data2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lnw-'));
  const child2 = spawnProc(process.execPath, [path.join(__dirname, 'main.js'), '--port', String(port2), '--xp-port', '1', '--xplane', path.join(__dirname, 'no-such-folder'), '--no-link', '--no-msfs', '--idle-sec', '30', '--data-dir', data2, '--from-link', 'polaris-navdata://x', '--as-version', '99.0.0', '--dev', '--data-dir', path.join(os.tmpdir(), 'ln-evil-' + process.pid), '--cloud-server', 'http://127.0.0.1:9'], { env: process.env });
  let out2 = ''; child2.stdout.on('data', (d) => { out2 += d; }); child2.stderr.on('data', (d) => { out2 += d; });
  try {
    let hello = null;
    for (let i = 0; i < 40 && !hello; i++) {
      hello = await new Promise((r) => { let w; try { w = new WebSocket('ws://127.0.0.1:' + port2, { origin: 'https://koz8738.com' }); } catch (e) { r(null); return; } w.on('message', (m) => { const j = JSON.parse(String(m)); try { w.close(); } catch (e2) { /* gone */ } r(j); }); w.on('error', () => r(null)); });
      if (!hello) await sleep(250);
    }
    const local = await new Promise((r) => { let w; try { w = new WebSocket('ws://127.0.0.1:' + port2, { origin: 'http://127.0.0.1:28773' }); } catch (e) { r('throw'); return; } w.on('unexpected-response', (q, res) => r(res.statusCode)); w.on('open', () => { try { w.close(); } catch (e) { /* gone */ } r('open'); }); w.on('error', () => r('error')); });
    ck('a link cannot add flags', !!(hello && hello.v === require('./package.json').version && hello.v !== '99.0.0') && local === 401, { v: hello && hello.v, local });
  } finally { try { child2.kill(); } catch (e) { /* gone */ } }
  if (!ok) { console.log(out.slice(-500)); console.log(out2.slice(-500)); process.exit(1); }
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });

/* The EFB's Launch app, on the simulator PC. The page asks over the same ws://localhost:2050 connection
   ({ cmd:"launch" }); this starts the programs the pilot flies with. vPilot is the installed program,
   vAMSYS is its site (the browser). The pilot can add more. Two rules, so a page cannot turn this into a shell:
   - an address is https only, and it is handed to explorer.exe as one argument (the browser opens it);
   - a program is one .exe that is already a file on this PC, started with no arguments and no shell.
   Windows' own folders and shells are refused. The list is kept here (launch.json), not on the EFB server.
   A path never comes back out in an error. */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const BUILTIN = [
  { id: 'vpilot', name: 'vPilot', kind: 'exe' },
  { id: 'vamsys', name: 'vAMSYS', kind: 'url', url: 'https://vamsys.io/' },
];
const MAX_CUSTOM = 16, NAME_MAX = 40, URL_MAX = 200, PATH_MAX = 240, GAP = 3000;
/* a copy of one of these, in any folder, is still a shell or a tool that does harm with no arguments */
const BLOCK_NAME = new Set('cmd.exe powershell.exe pwsh.exe wsl.exe wscript.exe cscript.exe mshta.exe rundll32.exe reg.exe regsvr32.exe logoff.exe shutdown.exe'.split(' '));

const oneLine = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

/* an https address with a host and no sign-in embedded in it, or "" */
function httpsUrl(s) {
  const t = String(s || '').trim();
  if (!t || t.length > URL_MAX || /[\u0000-\u001f\u007f\\]/.test(t) || /\s/.test(t)) return '';
  let u;
  try { u = new URL(t); } catch (e) { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname || u.hostname === 'localhost') return '';
  return u.href;
}

const sysRoot = () => process.env.SystemRoot || process.env.windir || 'C:\\Windows';

/* Windows' own folder, and shells, are not programs the page may start */
function blockedExe(full) {
  const base = path.win32.basename(full).toLowerCase();
  if (BLOCK_NAME.has(base)) return true;
  const root = path.win32.normalize(sysRoot()).replace(/[\\/]+$/, '').toLowerCase();
  const low = path.win32.normalize(full).toLowerCase();
  return low.startsWith(root + '\\');
}

/* one absolute Windows program (a drive letter, ending in .exe), or "". ".." is folded by normalize, and the
   result has to be that same path: a second drive, a quote, or an alternate stream (:) is not a program.
   A shell or anything under Windows' system folders is not a program either. */
function resolveExe(s) {
  const t = String(s || '').trim();
  if (!t || t.length > PATH_MAX || /[\u0000-\u001f\u007f]/.test(t)) return '';
  if (!/^[A-Za-z]:\\[^<>:"|?*]+$/.test(t) || !/\.exe$/i.test(t)) return '';
  if (t.slice(2).includes(':')) return '';
  let full;
  try { full = path.win32.normalize(t); } catch (e) { return ''; }
  if (!/^[A-Za-z]:\\/.test(full) || full.includes('..') || !/\.exe$/i.test(full)) return '';
  if (full.toLowerCase() !== path.win32.resolve(full).toLowerCase()) return '';
  return full;
}
function exePath(s) {
  const full = resolveExe(s);
  if (!full || blockedExe(full)) return '';
  return full;
}

/* tasklist's image name: any real .exe file name, including a quote or a letter outside ASCII */
function imageOk(base) {
  return !!base && base.length <= 240 && !/[\\/]/.test(base) && /\.exe$/i.test(base);
}

/* DisplayIcon from the uninstall key. The icon index may sit inside the quotes ("path,0") or after them ("path",0). */
function vpilotFromUninstall(text) {
  let s = String(text || '').trim().split(/\r?\n/)[0] || '';
  s = s.replace(/^"+|"+$/g, '').trim().replace(/,\s*[+-]?\d+\s*$/, '').replace(/^"+|"+$/g, '').trim();
  const full = exePath(s);
  if (!full || path.win32.basename(full).toLowerCase() !== 'vpilot.exe') return '';
  return full;
}

class Launch {
  /* o = { dir, log(), platform, now(), spawn, exists(p)->bool, discover(id)->path, running(file)->bool,
           execFile, explorer }  (the last ones stand in for Windows in the tests) */
  constructor(o) {
    o = o || {};
    this.dir = o.dir;
    this.file = path.join(o.dir, 'launch.json');
    this.log = o.log || (() => {});
    this.platform = o.platform || process.platform;
    this.now = o.now || Date.now;
    this.spawn = o.spawn || spawn;
    this.exists = o.exists || ((p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } });
    this.discover = o.discover || ((id) => this._discover(id));
    this._runningFn = o.running || null;
    this.running = (file) => this._runningFn ? this._runningFn(file) : this._running(file);
    this.execFile = o.execFile || execFile;
    this.explorer = o.explorer || path.win32.join(sysRoot(), 'explorer.exe');
    this.custom = []; this.off = []; this.last = {}; this.cache = {}; this.busy = false;
    this._namesP = null;
    this.load();
  }
  load() {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { j = null; }
    const custom = [], seen = new Set();
    for (const x of (j && Array.isArray(j.custom) ? j.custom : [])) {
      if (!x || typeof x !== 'object' || !/^c[0-9a-f]{8}$/.test(x.id) || seen.has(x.id)) continue;
      const name = oneLine(x.name, NAME_MAX);
      const target = httpsUrl(x.target) || exePath(x.target);
      if (!name || !target) continue;
      seen.add(x.id); custom.push({ id: x.id, name, target });
      if (custom.length >= MAX_CUSTOM) break;
    }
    const ids = new Set([...BUILTIN.map((b) => b.id), ...custom.map((c) => c.id)]);
    this.custom = custom;
    this.off = (j && Array.isArray(j.off) ? j.off : []).filter((id) => ids.has(id));
  }
  /* the new list is written first. Memory changes only after that write, so a full disk leaves the old list. */
  store(custom, off) {
    const body = JSON.stringify({ custom, off });
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, body);
    try { fs.renameSync(tmp, this.file); }
    catch (e) { try { fs.unlinkSync(this.file); } catch (e2) { /* none */ } fs.renameSync(tmp, this.file); }
    this.custom = custom;
    this.off = off;
  }
  known(id) { return BUILTIN.some((b) => b.id === id) || this.custom.some((c) => c.id === id); }
  /* one tasklist for this call, shared with any other list already waiting on it */
  imageNames() {
    if (this._namesP) return this._namesP;
    this._namesP = new Promise((res) => {
      const exe = path.win32.join(sysRoot(), 'System32', 'tasklist.exe');
      this.execFile(exe, ['/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 8000 }, (e, out) => {
        const names = new Set();
        if (!e) {
          for (const line of String(out || '').split(/\r?\n/)) {
            const m = /^"([^"]*)"/.exec(line);
            if (m && imageOk(m[1])) names.add(m[1].toLowerCase());
          }
        }
        res(names);
      });
    });
    const p = this._namesP;
    const clear = () => { if (this._namesP === p) this._namesP = null; };
    p.then(clear, clear);
    return p;
  }
  /* what the page shows. No full path: the program's own file name, or the site. */
  async list() {
    const out = [];
    const watch = [];
    const note = (row, p) => {
      row.found = !!(p && this.exists(p) && !blockedExe(p));
      row.file = row.found ? path.win32.basename(p) : '';
      row._path = row.found ? p : '';
      if (row.found) watch.push(row);
    };
    for (const b of BUILTIN) {
      const row = { id: b.id, name: b.name, kind: b.kind, on: !this.off.includes(b.id), found: b.kind === 'url', running: false, file: '', url: b.kind === 'url' ? b.url : '', detail: '' };
      if (b.kind === 'exe') note(row, await this.discover(b.id));
      out.push(row);
    }
    for (const c of this.custom) {
      const url = httpsUrl(c.target), exe = url ? '' : exePath(c.target);
      const row = { id: c.id, name: c.name, kind: url ? 'url' : 'exe', on: !this.off.includes(c.id), found: !!url, running: false, file: '', url: url || '', detail: '', custom: true };
      if (exe) note(row, exe);
      out.push(row);
    }
    if (watch.length) {
      if (this._runningFn) {
        for (const row of watch) row.running = !!(await this._runningFn(row._path));
      } else {
        const names = await this.imageNames();
        for (const row of watch) {
          const base = path.win32.basename(row._path);
          row.running = imageOk(base) && names.has(base.toLowerCase());
        }
      }
    }
    for (const row of out) row.detail = row.kind === 'url' ? 'Opens in the browser' : row.running ? 'Running' : row.found ? 'Ready' : 'Not installed';
    return out.map((r) => { const o = { ...r }; delete o._path; return o; });
  }
  /* the same rows, with the path this PC resolved (never sent to the page) */
  async rows() {
    const pub = await this.list();
    const paths = {};
    for (const b of BUILTIN) if (b.kind === 'exe') { const p = await this.discover(b.id); if (p && this.exists(p) && !blockedExe(p)) paths[b.id] = p; }
    for (const c of this.custom) { const exe = exePath(c.target); if (exe && this.exists(exe)) paths[c.id] = exe; }
    return pub.map((r) => ({ ...r, _path: paths[r.id] || '' }));
  }
  fail(error, items) { return { ok: false, error, items: items || null }; }
  async handle(j) {
    const op = j && typeof j.op === 'string' ? j.op : '';
    let r;
    try {
      if (op === 'list') r = { ok: true, op, items: await this.list() };
      else if (op === 'add') r = await this.add(j);
      else if (op === 'remove') r = await this.remove(j);
      else if (op === 'on') r = await this.setOn(j);
      else if (op === 'start') r = await this.start(j);
      else r = this.fail('Unknown request.');
    } catch (e) { this.log('Launch: ' + oneLine((e && e.message) || e, 120)); r = this.fail('It didn’t start.'); }
    /* a refusal used to leave op off, so the page could not tell a failed start from anything else */
    if (r && typeof r === 'object' && !r.op) r.op = op;
    return r;
  }
  async add(j) {
    const name = oneLine(j.name, NAME_MAX);
    if (!name) return this.fail('Enter a name.', await this.list());
    const raw = resolveExe(j.target);
    if (raw && blockedExe(raw)) return this.fail('That program can’t be started from here.', await this.list());
    const url = httpsUrl(j.target), exe = url ? '' : exePath(j.target);
    if (!url && !exe) return this.fail('Enter the program’s .exe file, or an https address.', await this.list());
    if (exe && !this.exists(exe)) return this.fail('That file isn’t on this PC.', await this.list());
    if (this.custom.length >= MAX_CUSTOM) return this.fail('The list is full (16 programs).', await this.list());
    const target = url || exe;
    const same = (t) => (url ? httpsUrl(t) === url : exePath(t).toLowerCase() === exe.toLowerCase());
    if (BUILTIN.some((b) => b.kind === 'url' && b.url === url) || this.custom.some((c) => same(c.target))) return this.fail('It’s already in the list.', await this.list());
    let id = '';
    for (let i = 0; i < 5 && !id; i++) { const c = 'c' + crypto.randomBytes(4).toString('hex'); if (!this.known(c)) id = c; }
    if (!id) return this.fail('It didn’t start.', await this.list());
    this.store(this.custom.concat([{ id, name, target }]), this.off);
    this.log('Launch: added ' + name);
    return { ok: true, op: 'add', items: await this.list() };
  }
  async remove(j) {
    const id = typeof j.id === 'string' ? j.id : '';
    if (BUILTIN.some((b) => b.id === id)) return this.fail('vPilot and vAMSYS stay in the list. Turn Include off to leave one out of Start all.', await this.list());
    if (!this.custom.some((c) => c.id === id)) return this.fail('That program isn’t in the list.', await this.list());
    this.store(this.custom.filter((c) => c.id !== id), this.off.filter((x) => x !== id));
    return { ok: true, op: 'remove', items: await this.list() };
  }
  async setOn(j) {
    const id = typeof j.id === 'string' ? j.id : '';
    if (!this.known(id)) return this.fail('That program isn’t in the list.', await this.list());
    const on = j.on === true;
    const off = this.off.filter((x) => x !== id);
    if (!on) off.push(id);
    this.store(this.custom, off);
    return { ok: true, op: 'on', items: await this.list() };
  }
  async start(j) {
    if (this.platform !== 'win32') return this.fail('Programs start on the Windows PC that runs the simulator.', await this.list());
    if (this.busy) return this.fail('Already starting. Wait a moment.', await this.list());
    /* taken before the first wait, so two taps cannot both get past it */
    this.busy = true;
    try {
      const rows = await this.rows();
      const show = () => rows.map(pub);
      let todo = [];
      if (j.id != null && typeof j.id !== 'string') return this.fail('That program isn’t in the list.', show());
      if (typeof j.id === 'string' && j.id) {
        const one = rows.find((r) => r.id === j.id);
        if (!one) return this.fail('That program isn’t in the list.', show());
        todo = [one];
      } else if (j.all === true) todo = rows.filter((r) => r.on);
      else return this.fail('Unknown request.', show());
      if (!todo.length) return this.fail('Nothing to start.', show());
      const started = [], already = [];
      let error = '';
      for (const r of todo) {
        const why = this.canStart(r);
        if (why === 'running') { already.push(r.id); continue; }
        if (why) { if (!error) error = why; continue; }
        const err = await this.spawnOne(r);
        if (err) { if (!error) error = err; }
        else { this.last[r.id] = this.now(); started.push(r.id); this.log('Launch: started ' + r.name); }
      }
      const items = await this.list();
      if (!started.length && !already.length) return this.fail(error || 'Nothing to start.', items);
      return { ok: true, op: 'start', started, already: already.length && !started.length, items, error: started.length ? '' : (error || '') };
    } finally { this.busy = false; }
  }
  /* "" when it can be started now; "running" when it already is; otherwise the sentence for the page */
  canStart(r) {
    const t = this.now();
    if (this.last[r.id] && t - this.last[r.id] < GAP) return 'Already starting. Wait a moment.';
    if (r.kind === 'exe') {
      if (!r.found || !r._path || blockedExe(r._path)) return r._path && blockedExe(r._path) ? 'That program can’t be started from here.' : r.name + ' is not installed on this PC.';
      if (r.running) return 'running';
    }
    return '';
  }
  /* no shell, no arguments. An address goes to explorer as its own argument.
     A comma would be a second argument to explorer.exe, so it is encoded first.
     The result is ready only once Windows has actually created the process. */
  spawnOne(r) {
    return new Promise((res) => {
      let child;
      try {
        const opt = { detached: true, stdio: 'ignore', shell: false, windowsHide: r.kind === 'url' };
        child = r.kind === 'url'
          ? this.spawn(this.explorer, [String(r.url || '').replace(/,/g, '%2C')], opt)
          : this.spawn(r._path, [], { ...opt, cwd: path.win32.dirname(r._path) });
      } catch (e) { res('It didn’t start.'); return; }
      if (!child || (typeof child.on !== 'function' && typeof child.once !== 'function')) { res('It didn’t start.'); return; }
      let settled = false, sawSpawn = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (!err && typeof child.unref === 'function') child.unref();
        res(err ? 'It didn’t start.' : '');
      };
      const on = (ev, fn) => {
        if (typeof child.once === 'function') child.once(ev, fn);
        else child.on(ev, fn);
      };
      on('spawn', () => { sawSpawn = true; finish(''); });
      on('error', () => finish('x'));
      on('exit', () => { if (!sawSpawn) finish('x'); });
    });
  }
  async _discover(id) {
    if (id !== 'vpilot' || this.platform !== 'win32') return '';
    if (this.cache.vpilot && this.exists(this.cache.vpilot) && !blockedExe(this.cache.vpilot)) return this.cache.vpilot;
    const guesses = [];
    if (process.env.LOCALAPPDATA) guesses.push(path.win32.join(process.env.LOCALAPPDATA, 'vPilot', 'vPilot.exe'));
    if (process.env.ProgramFiles) guesses.push(path.win32.join(process.env.ProgramFiles, 'vPilot', 'vPilot.exe'));
    if (process.env['ProgramFiles(x86)']) guesses.push(path.win32.join(process.env['ProgramFiles(x86)'], 'vPilot', 'vPilot.exe'));
    for (const g of guesses) if (g && this.exists(g) && !blockedExe(g)) { this.cache.vpilot = g; return g; }
    /* not in the usual folders: remember the miss, so the page's few-second refresh does not start PowerShell each time */
    if (this.cache.vpilotAt && this.now() - this.cache.vpilotAt < 30000) return '';
    const fromReg = await this._vpilotReg();
    this.cache.vpilotAt = this.now();
    if (fromReg && this.exists(fromReg) && !blockedExe(fromReg)) { this.cache.vpilot = fromReg; return fromReg; }
    return '';
  }
  /* vPilot's uninstall entry, if the usual folders don't have it. The script is fixed: nothing from the page is in it.
     The install folder comes first. DisplayIcon is only a fallback, and only when the file is vPilot.exe. */
  _vpilotReg() {
    const ps = "$roots='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; Get-ItemProperty $roots -EA SilentlyContinue | Where-Object { $_.DisplayName -eq 'vPilot' } | ForEach-Object { if ($_.InstallLocation) { Join-Path $_.InstallLocation 'vPilot.exe' } elseif ($_.DisplayIcon) { $_.DisplayIcon } } | Select-Object -First 1";
    const exe = path.win32.join(sysRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((res) => {
      this.execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, (e, out) => {
        if (e) return res('');
        res(vpilotFromUninstall(out));
      });
    });
  }
  _running(file) {
    const base = path.win32.basename(String(file || ''));
    if (!imageOk(base)) return Promise.resolve(false);
    return this.imageNames().then((names) => names.has(base.toLowerCase()));
  }
}
const pub = (r) => { const o = { ...r }; delete o._path; return o; };

module.exports = { Launch, httpsUrl, exePath, vpilotFromUninstall };

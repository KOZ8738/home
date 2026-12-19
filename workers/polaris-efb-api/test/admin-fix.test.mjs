/* The admin review fixes, page and Mail side (Dec 2026): plain Node 22, no npm packages.
     node workers/polaris-efb-api/test/admin-fix.test.mjs
   Server (mail.js)
   1. The mail index goes through the ops ledger ("mail"); each mail has a ver, a save with base made from an older one
      is 409 with the mail as it is now; attachments are kept by their key, never by their place, so a change made
      meanwhile never keeps or drops the wrong file; a sent notice edited without a time keeps the time it went.
   2. The From names and templates record: ver, base and 409 (the ledger's "mailset"); the From names are binding once
      a list is saved (any name before).
   3. "Change automatic messages" by page: the wording, the dispatch policy and the switches want Automatic messages;
      the From names want Messages; administrators keep everything.
   4. Attachments uploaded and not sent: 10 files and 25 MB a person within the hour (429, 413).
   Page (admin.js)
   5. vAMSYS event text read with DOMParser (nothing in it runs); every editor with a version sends base and handles
      a 409; the chart uploads have an upload id and stop at the first failure; the smaller fixes.
   6. The second review: the mail index trimmed by UTF-8 bytes; attachments let go only once KV's copy of the index
      has the change; the AOC wording's Discard after a 409; a cover POST's network error not remembered.
   7. Seven reports (Dec 2026): a flight first seen in the air (OFF 0, no OUT) is never "still at the gate" (Home,
      Flight Watch, Reports); Reports lists the flights in progress again; the People help says no address needs
      verifying; the Gates airport list no longer slides over the gate log; an AOC template fills {DEP}-{ARR} for a
      callsign typed by hand from what the page has; the stand assignment runs every minute.
   Cloudflare Access, KV and the ledger are stood in for; time is the test's (Date.now). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let NOW = Date.now();
const realNow = Date.now; Date.now = () => NOW;
const later = (ms = 61_000) => { NOW += ms; };
console.warn = () => {};
let passed = 0;
async function test(name, fn) {
  try { later(); await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e)); process.exitCode = 1; }
}

/* ---- KV, stood in for (text, or the bytes put, with metadata) ---- */
function mkKv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const kv = {
    m, meta: new Map(), ttl: new Map(), puts: [], dels: [],
    async get(k, t) {
      const v = m.get(k); if (v == null) return null;
      const type = typeof t === 'string' ? t : t && t.type;
      if (type === 'arrayBuffer') return v instanceof ArrayBuffer ? v.slice(0) : new TextEncoder().encode(v).buffer;
      if (v instanceof ArrayBuffer) return new TextDecoder().decode(v);
      return type === 'json' ? JSON.parse(v) : v;
    },
    async getWithMetadata(k, t) { const value = await kv.get(k, t); return { value, metadata: value == null ? null : kv.meta.get(k) ?? null }; },
    async put(k, v, o) { kv.puts.push(k); m.set(k, typeof v === 'string' ? v : v instanceof ArrayBuffer ? v.slice(0) : ArrayBuffer.isView(v) ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : String(v)); kv.meta.set(k, o && o.metadata); if (o && o.expirationTtl) kv.ttl.set(k, o.expirationTtl); else kv.ttl.delete(k); },
    async delete(k) { kv.dels.push(k); m.delete(k); kv.meta.delete(k); kv.ttl.delete(k); },
    async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
    json(k) { const v = m.get(k); return v == null ? null : JSON.parse(v); },
    bytes(k) { const v = m.get(k); return v instanceof ArrayBuffer ? new Uint8Array(v) : null; },
  };
  return kv;
}
const { OpsLedger } = await import('../src/ledger.js');
/* the ledger: one object per name over its own stand-in storage */
function mkLedger(env) {
  const objs = new Map(), calls = [];
  const obj = (name) => {
    if (!objs.has(name)) {
      const store = new Map(), storage = {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) store.set(a, structuredClone(b)); else store.set(k, structuredClone(v)); },
        setAlarm: async () => {}, delete: async (k) => { store.delete(k); },
      };
      objs.set(name, { store, o: new OpsLedger({ storage }, env) });
    }
    return objs.get(name);
  };
  return { obj, calls, ns: { idFromName: (n) => n, get: (n) => ({ fetch: async (u, init) => { calls.push({ ...JSON.parse(init.body), on: n }); return obj(n).o.fetch(new Request('https://ledger/', { method: 'POST', body: init.body })); } }) } };
}
const jsonResp = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
const mkCrew = () => ({ idFromName: () => 'crew', get: () => ({ fetch: async () => jsonResp({ ok: true }) }) });

/* ---- Cloudflare Access, stood in for ---- */
const TEAM = 'fix.cloudflareaccess.com', AUD = 'fix-aud', ORIGIN = 'https://efb-api.example';
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
globalThis.fetch = async (u) => (String(u) === 'https://' + TEAM + '/cdn-cgi/access/certs' ? jsonResp({ keys: [jwk] }) : new Response('not here (test)', { status: 404 }));
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
async function signIn(email) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })), p = b64u(JSON.stringify({ aud: [AUD], iss: 'https://' + TEAM, email, exp: Math.floor(realNow() / 1000) + 7 * 86400 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(new Uint8Array(sig));
}
const { mailAdmin } = await import('../src/mail.js');
const { ADMIN_HTML } = await import('../src/admin.js');
/* a world: KV and (ledger, the default) the ops ledger, first used now (seeded from KV) */
function world(init = {}, { ledger = true } = {}) {
  const kv = mkKv(init), env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, STORE: kv, CREW: mkCrew() };
  let L = null; if (ledger) { L = mkLedger(env); env.LEDGER = L.ns; }
  return { kv, env, L };
}
async function admin(env, email, path, { method = 'GET', body, headers = {} } = {}) {
  const hd = { 'Cf-Access-Jwt-Assertion': await signIn(email), ...headers };
  const raw = body instanceof ArrayBuffer || ArrayBuffer.isView(body) || typeof body === 'string';
  if (body !== undefined && !raw && !('Content-Type' in hd)) hd['Content-Type'] = 'application/json';
  const req = new Request(ORIGIN + path, { method, headers: hd, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  return mailAdmin(req, new URL(req.url), env, {});
}
/* a file the index no longer names: deleted, or (KV's copy of the index not caught up yet: the ledger's first use here)
   left to expire within the hour (ledger.js kvRetire) */
const gone = (W, k) => W.kv.bytes(k) === null || W.kv.ttl.get(k) > 0;
const MIDX = 'mail:v1:index', SET = 'admin:v1:settings', ROLES = 'admin:v1:roles';
const bytesOf = (n, x = 7) => { const u = new Uint8Array(n); u.fill(x); return u; };
const stage = async (env, email, bytes, name = 'a.pdf') => (await (await admin(env, email, '/admin/api/mail/att', { method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream', 'X-Type': 'application/pdf', 'X-Name': encodeURIComponent(name) } })).json()).att;
const mails = async (env) => (await (await admin(env, 'boss@p.test', '/admin/api/mail')).json()).mails;
const newMail = (subject, more = {}) => ({ from: 'Flight Operations', subject, body: 'x', to: null, ...more });

/* ================= 1. Mail: the ledger, ver and base, attachments by key, the time a sent notice went ================= */
await test('1a a mail is saved through the ops ledger ("mail"), and staff read it from there (KV is only its copy)', async () => {
  const W = world();
  const r = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Hello') }); assert.equal(r.status, 200);
  assert.ok(W.L.calls.some((c) => c.on === 'doc:mail' && c.op === 'docPut'), 'put through the ledger');
  const part = W.L.obj('doc:mail').store.get('p:' + MIDX); assert.equal(part.length, 1); assert.equal(part[0].subject, 'Hello');
  W.kv.m.delete(MIDX);   /* KV's copy not there yet: staff still see the mail (docRead) */
  const L = await mails(W.env); assert.equal(L.length, 1); assert.equal(typeof L[0].ver, 'number');
});

await test('1b ver and base: a save made from an older ver is 409 with the mail as it is now, and changes nothing; without base it goes', async () => {
  for (const ledger of [true, false]) {
    const W = world({}, { ledger });
    await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('One') });
    const m0 = (await mails(W.env))[0];
    later(1000);
    const a = await admin(W.env, 'ops@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Theirs', { id: m0.id, base: m0.ver, keepAtt: [] }) }); assert.equal(a.status, 200);
    const b = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Mine', { id: m0.id, base: m0.ver, keepAtt: [] }) });
    assert.equal(b.status, 409, 'ledger ' + ledger); const j = await b.json();
    assert.match(j.error, /^ops changed this notice/); assert.equal(j.current.subject, 'Theirs'); assert.ok(j.current.ver > m0.ver);
    assert.equal((await mails(W.env))[0].subject, 'Theirs', 'nothing changed');
    const c = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Mine', { id: m0.id, base: j.current.ver, keepAtt: [] }) }); assert.equal(c.status, 200, 'their ver as base: replaces theirs');
    const d = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Old page', { id: m0.id, keepAtt: [] }) }); assert.equal(d.status, 200, 'no base: as before');
  }
});

await test('1c attachments are kept by key: a file removed by someone else meanwhile is not kept by mistake, and the others keep their bytes', async () => {
  const W = world();
  const a = await stage(W.env, 'boss@p.test', bytesOf(10, 1), '1.pdf'), b = await stage(W.env, 'boss@p.test', bytesOf(20, 2), '2.pdf'), c = await stage(W.env, 'boss@p.test', bytesOf(30, 3), '3.pdf');
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Files', { attIds: [a.id, b.id, c.id] }) });
  const m0 = (await mails(W.env))[0]; const K = m0.att.map((x) => x.key);
  assert.equal(new Set(K).size, 3); assert.ok(K.every((k) => /^a[0-9a-f]{16}$/.test(k)));
  /* someone takes out 1.pdf; then an old page (no base) keeps what it read, by key: 2.pdf and 3.pdf */
  await admin(W.env, 'ops@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Files', { id: m0.id, keepAtt: [K[1], K[2]] }) });
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Files', { id: m0.id, keepAtt: [K[0], K[2]] }) });
  const m1 = (await mails(W.env))[0];
  assert.deepEqual(m1.att.map((x) => x.name), ['3.pdf'], '1.pdf is gone (not brought back), 2.pdf was dropped here, 3.pdf kept');
  assert.deepEqual(W.kv.bytes('mail:v1:att:' + m0.id + ':' + K[2]), bytesOf(30, 3), 'its bytes where they were');
  assert.ok(gone(W, 'mail:v1:att:' + m0.id + ':' + K[0])); assert.ok(gone(W, 'mail:v1:att:' + m0.id + ':' + K[1]), 'the files no longer in it are deleted (or expire)');
  assert.equal(W.kv.ttl.has('mail:v1:att:' + m0.id + ':' + K[2]), false, 'the file kept does not expire');
  /* the pilots' link (by place) opens the file kept */
  const { mailAttachment } = await import('../src/mail.js'), sig = async (env, s) => 'sig:' + s, e = NOW + 3600_000;
  const r = await mailAttachment(new URL(ORIGIN + '/api/efb/mail-att?id=' + m0.id + '&n=0&e=' + e + '&k=' + encodeURIComponent('sig:' + m0.id + ':0:' + e)), W.env, {}, sig);
  assert.equal(r.status, 200); assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytesOf(30, 3));
});

await test('1d a mail saved before keys: its files (at their places) are kept by the key the list gives ("0", "1"), and by place from a page from before', async () => {
  const id = 'old1', W = world({ [MIDX]: [{ id, t: NOW - 9e5, sendAt: NOW - 9e5, from: 'Fleet', subject: 'Legacy', body: 'b', att: [{ name: 'a.pdf', type: 'application/pdf', size: 3 }, { name: 'b.pdf', type: 'application/pdf', size: 3 }], to: null, by: 'x' }] });
  await W.kv.put('mail:v1:att:' + id + ':0', bytesOf(3, 1).buffer); await W.kv.put('mail:v1:att:' + id + ':1', bytesOf(3, 2).buffer);
  const m0 = (await mails(W.env))[0]; assert.deepEqual(m0.att.map((x) => x.key), ['0', '1']);
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Legacy', { id, base: m0.ver, keepAtt: ['1'] }) })).status, 200);
  const m1 = (await mails(W.env))[0]; assert.deepEqual(m1.att.map((x) => [x.name, x.key]), [['b.pdf', '1']]);
  assert.deepEqual(W.kv.bytes('mail:v1:att:' + id + ':1'), bytesOf(3, 2)); assert.ok(gone(W, 'mail:v1:att:' + id + ':0'));
  const W2 = world({ [MIDX]: [{ id, t: NOW, sendAt: NOW, from: 'Fleet', subject: 'L', body: 'b', att: [{ name: 'a.pdf', type: 'application/pdf', size: 3 }, { name: 'b.pdf', type: 'application/pdf', size: 3 }], to: null, by: 'x' }] });
  assert.equal((await admin(W2.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('L', { id, keepAtt: [0] }) })).status, 200);
  assert.deepEqual((await mails(W2.env))[0].att.map((x) => x.name), ['a.pdf'], 'a number is a place (an old page)');
});

await test('1e a sent notice edited without a time keeps the time it went (it stays where it was in the pilots\' Mail); a time asked for, or a new one, as before', async () => {
  const W = world();
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Sent') }); const m0 = (await mails(W.env))[0], went = m0.sendAt;
  later(3600_000);
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Newer') });
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Sent, fixed', { id: m0.id, base: m0.ver, keepAtt: [] }) })).status, 200);
  const L = await mails(W.env); assert.deepEqual(L.map((m) => m.subject), ['Newer', 'Sent, fixed'], 'not moved to the top'); assert.equal(L[1].sendAt, went);
  /* a scheduled one changed to "now" goes now */
  const at = new Date(NOW + 7200_000).toISOString();
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Later', { sendAt: at }) });
  const s = (await mails(W.env)).find((m) => m.subject === 'Later'); assert.ok(s.sendAt > NOW);
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Later', { id: s.id, base: s.ver, keepAtt: [] }) });
  assert.equal((await mails(W.env)).find((m) => m.subject === 'Later').sendAt, NOW);
});

await test('1f a delete goes through the ledger too, and its files go once the index no longer has it', async () => {
  const W = world(), a = await stage(W.env, 'boss@p.test', bytesOf(5, 5));
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Del', { attIds: [a.id] }) });
  const m = (await mails(W.env))[0], key = 'mail:v1:att:' + m.id + ':' + m.att[0].key; assert.ok(W.kv.bytes(key));
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail?id=' + m.id, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await mails(W.env), []); assert.ok(gone(W, key));
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail?id=' + m.id, { method: 'DELETE' })).status, 404);
});

/* ================= 2. From names and templates: ver, base, 409; binding once saved ================= */
await test('2a the settings record: ver, a save from an older ver is 409 with theirs (nothing changed), then base = their ver replaces it', async () => {
  const W = world();
  const g0 = (await (await admin(W.env, 'boss@p.test', '/admin/api/settings')).json()).settings; assert.equal(g0.ver, 0);
  const s1 = await admin(W.env, 'ops@p.test', '/admin/api/settings', { method: 'POST', body: { froms: ['Ops desk'], tpl: [], base: g0.ver } }); assert.equal(s1.status, 200);
  const v1 = (await s1.json()).settings.ver; assert.ok(v1 > 0);
  const s2 = await admin(W.env, 'boss@p.test', '/admin/api/settings', { method: 'POST', body: { froms: ['Mine'], tpl: [], base: g0.ver } });
  assert.equal(s2.status, 409); const j = await s2.json(); assert.deepEqual(j.current.froms, ['Ops desk']); assert.equal(j.current.ver, v1);
  assert.deepEqual(W.L.obj('doc:settings').store.get('p:' + SET).froms, ['Ops desk']);
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/settings', { method: 'POST', body: { froms: ['Mine'], tpl: [], base: v1 } })).status, 200);
});

await test('2b From names bind once a list is saved: another name is 400; before any list, any name; an edit may keep the name it has', async () => {
  const W = world();
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Free', { from: 'Anyone' }) })).status, 200, 'no list saved: any name');
  const m = (await mails(W.env))[0];
  await admin(W.env, 'boss@p.test', '/admin/api/settings', { method: 'POST', body: { froms: ['Crew Management', 'Training'], tpl: [] } });
  const bad = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('X', { from: 'Somebody' }) });
  assert.equal(bad.status, 400); assert.match((await bad.json()).error, /not one of the From names/);
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Y', { from: 'Training' }) })).status, 200);
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Free', { from: 'Anyone', id: m.id, keepAtt: [] }) })).status, 200, 'its own name, kept');
});

/* ================= 3. "settings" by page ================= */
const rolesOn = { people: { 'boss@p.test': { role: 'admin' }, 'gp@p.test': { role: 'gp' }, 'cm@p.test': { role: 'cm' }, 'au@p.test': { role: 'au' } },
  roles: { gp: { name: 'Gates', pages: ['gates'], can: ['settings', 'gates'] }, cm: { name: 'Messages', pages: ['comms'], can: ['settings', 'msg'] }, au: { name: 'Auto', pages: ['settings'], can: ['settings'] } }, at: 1, by: 'boss@p.test' };
await test('3 the automatic messages (wording, dispatch policy, switches) want Automatic messages; the From names want Messages; administrators keep all', async () => {
  const W = world({ [ROLES]: rolesOn }, { ledger: false });
  const st = async (email, path, body) => (await admin(W.env, email, path, { method: 'POST', body })).status;
  /* Gates and Messages roles with "settings": no wording, no policy, no switches */
  for (const e of ['gp@p.test', 'cm@p.test']) {
    assert.equal(await st(e, '/admin/api/aoctpl', { kind: 'gate', reset: true }), 403, e + ' wording');
    assert.equal(await st(e, '/admin/api/dispatch', { policy: {} }), 403, e + ' policy');
  }
  const sw = await admin(W.env, 'gp@p.test', '/admin/api/stands', { method: 'POST', body: { part: 'sw', on: false } });
  assert.equal(sw.status, 403, 'the switches');
  /* From names: with Messages, not with Gates or with Automatic messages alone */
  assert.equal(await st('cm@p.test', '/admin/api/settings', { froms: ['A'], tpl: [] }), 200);
  assert.equal(await st('gp@p.test', '/admin/api/settings', { froms: ['A'], tpl: [] }), 403);
  const au = await admin(W.env, 'au@p.test', '/admin/api/settings', { method: 'POST', body: { froms: ['A'], tpl: [] } });
  assert.equal(au.status, 403); assert.match((await au.json()).error, /only on Messages/);
  /* the Automatic messages role gets past the role check (what the module then answers is its own) */
  for (const e of ['au@p.test', 'boss@p.test']) assert.notEqual(await st(e, '/admin/api/aoctpl', { kind: 'nope' }), 403, e);
  const me = async (e) => (await (await admin(W.env, e, '/admin/api/me')).json()).can;
  assert.deepEqual(await me('gp@p.test'), ['gates'], '"settings" with Gates alone is nothing');
  assert.ok((await me('cm@p.test')).includes('settings')); assert.ok((await me('boss@p.test')).includes('settings'));
});

/* ================= 4. uploads waiting to be sent ================= */
await test('4 attachments uploaded and not sent: ten a person within the hour (429), 25 MB (413); a mail sent frees its own; another person is not counted', async () => {
  const W = world();
  const up = (email, n, x) => admin(W.env, email, '/admin/api/mail/att', { method: 'POST', body: bytesOf(n, x), headers: { 'Content-Type': 'application/octet-stream', 'X-Type': 'application/pdf', 'X-Name': 'f.pdf' } });
  const ids = []; for (let i = 0; i < 10; i++) { const r = await up('boss@p.test', 100, i); assert.equal(r.status, 200); ids.push((await r.json()).att.id); }
  const r11 = await up('boss@p.test', 100, 11); assert.equal(r11.status, 429); assert.match((await r11.json()).error, /10 attachments/);
  assert.equal((await up('ops@p.test', 100, 1)).status, 200, 'their own count');
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Two', { attIds: ids.slice(0, 2) }) })).status, 200);
  assert.equal((await up('boss@p.test', 100, 12)).status, 200, 'the two sent are off the count');
  later(3601_000);
  const W2 = world(), big = (x) => admin(W2.env, 'boss@p.test', '/admin/api/mail/att', { method: 'POST', body: bytesOf(5 * 1024 * 1024, x), headers: { 'Content-Type': 'application/octet-stream', 'X-Type': 'application/pdf', 'X-Name': 'big.pdf' } });
  for (let i = 0; i < 5; i++) assert.equal((await big(i)).status, 200);
  const r6 = await big(6); assert.equal(r6.status, 413); assert.match((await r6.json()).error, /more than 25 MB/);
});

/* ================= 5. the page ================= */
const slice = (a, b) => { const i = ADMIN_HTML.indexOf(a); assert.ok(i >= 0, 'no ' + a); const j = ADMIN_HTML.indexOf(b, i + a.length); assert.ok(j > i, 'no ' + b); return ADMIN_HTML.slice(i, j); };
await test('5a vAMSYS event text is read with DOMParser (an <img onerror> in it never runs), and no page element is filled with outside HTML that way', async () => {
  const f = slice('const caPlain=', '\n');
  assert.match(f, /new DOMParser\(\)\.parseFromString\(String\(h\|\|""\),"text\/html"\)\.body\.textContent/); assert.doesNotMatch(f, /innerHTML/);
  assert.doesNotMatch(ADMIN_HTML, /createElement\("(div|span|p|template)"\);\w+\.innerHTML=String\(/);
  /* run it with a stand-in DOMParser: what it returns is the text */
  const caPlain = new Function('DOMParser', 'return ' + f.slice('const caPlain='.length).replace(/;\s*$/, ''))(class { parseFromString(s) { return { body: { textContent: s.replace(/<[^>]*>/g, '') } }; } });
  assert.equal(caPlain('<p>Group  flight</p><img src=x onerror=alert(1)>'), 'Group flight');
});

await test('5b every editor with a version sends base and handles a 409 by keeping what was typed and offering theirs', async () => {
  const want = [
    ['mail', 'if(S.edit&&S.base!=null)body.base=S.base', 'data-mailtheirs'],
    ['from names', '...(SE.ver!=null?{base:SE.ver}:{})', 'data-settheirs'],
    ['wording', 'if(AT.ver[k]!=null)b.base=AT.ver[k]', 'data-autheirs'],
    ['tasks', 'if(F.id&&F.ver!=null)tb.base=F.ver', 'data-tktheirs'],
    ['desk', '...(BC.base!=null?{base:BC.base}:{})', 'data-bctheirs'],
    ['calendar', 'if(f.id&&f.ver!=null)body.base=f.ver', 'data-ca="theirs"'],
    ['documents', 'if(old&&DC.base!=null)body.base=DC.base', 'data-dctheirs'],
  ];
  for (const [n, base, btn] of want) { assert.ok(ADMIN_HTML.includes(base), n + ' sends base'); assert.ok(ADMIN_HTML.includes(btn), n + ' offers theirs'); }
  assert.ok(ADMIN_HTML.includes('const stale=er=>!!(er&&er.status===409&&er.data&&er.data.current)'));
  /* the wording's saves (and reset) go through atapi, which adds base */
  assert.equal((ADMIN_HTML.match(/await atapi\("\/admin\/api\/aoctpl"/g) || []).length, 2); assert.doesNotMatch(ADMIN_HTML, /await api\("\/admin\/api\/aoctpl",/);
  /* a document's pieces and its file carry the upload's id (up) */
  assert.ok(ADMIN_HTML.includes('"&size="+f.size+"&up="+up')); assert.ok(ADMIN_HTML.includes('body.file={v,name:f.name,size:f.size,pages:DC.pages,n,up}'));
  /* the mail keeps attachments by key; a task edit sends who only when it changed */
  assert.match(ADMIN_HTML, /S\.keep=\(m\.att\|\|\[\]\)\.map\(attK\)/);
  assert.ok(ADMIN_HTML.includes('if(!F.id||(F.who||"")!==F.who0||F.dept!==F.dept0)tb.who=F.who'));
  /* Edit on another notice asks first, as New does */
  assert.ok(ADMIN_HTML.includes('if(S.edit!==m.id&&cmDirty()&&!confirm("Discard the message you are writing?"))return;mailFill(m)'));
});

await test('5c the chart uploads: one upload id per aerodrome upload, sent with every PDF and the commit; the first failure stops the other loops', async () => {
  const f = slice('async function ndChartUp(', '/* Japan\'s charts:');
  assert.match(f, /crypto\.randomUUID\(\)/); assert.match(f, /"&up="\+encodeURIComponent\(up\)/); assert.match(f, /commit",\{apt:x\.a,eff,up,files\}/);
  assert.match(f, /if\(stop\)return;const i=next\+\+/); assert.match(f, /ctl\.abort\(\)/); assert.match(f, /Promise\.allSettled/);
  assert.equal((ADMIN_HTML.match(/await ndChartUp\("(jpcharts|cncharts)"/g) || []).length, 2);
  assert.doesNotMatch(ADMIN_HTML, /navdata\/(jp|cn)charts\/put\?apt="\+x\.a\+"&eff=/, 'no loop of its own left');
  /* run it: four loops, the third PDF fails three times; nothing after it starts, and no commit */
  const puts = [], posts = [];
  const run = new Function('fetch', 'ndTmo', 'ndPost', 'dcId', 'crypto', 'AbortController', 'AbortSignal', f + '; return ndChartUp;');
  const up = run(async (u, o) => { puts.push(u); await new Promise((r) => setTimeout(r, 2)); if (/&i=2&/.test(u)) return new Response('{"error":"no"}', { status: 500 }); if (o.signal && o.signal.aborted) throw new Error('aborted'); return new Response('{}'); },
    () => undefined, async (u, b) => { posts.push([u, b]); }, () => 'x', { randomUUID: () => '1234abcd-0000-4000-8000-00000000beef' }, AbortController, AbortSignal);
  const x = { a: 'RJTT', F: Array.from({ length: 40 }, (_, i) => ({ name: i + '.pdf', file: { size: 1 } })) };
  await assert.rejects(up('jpcharts', x, '20261126', (i) => ({ i }), () => {}), /RJTT 2\.pdf: no/);
  assert.ok(puts.length < 20, 'stopped early: ' + puts.length + ' puts'); assert.equal(posts.length, 0, 'not committed');
  const UP = '1234abcd0000400080000000'; assert.ok(puts.every((u) => u.includes('&up=' + UP)));
  puts.length = 0; const ok = { a: 'RJAA', F: [{ name: 'a.pdf', file: { size: 1 } }] };
  await up('cncharts', ok, '20261126', (i, g) => ({ i, file: g.name }), () => {});
  assert.deepEqual(posts[0], ['/admin/api/navdata/cncharts/commit', { apt: 'RJAA', eff: '20261126', up: UP, files: [{ i: 0, file: 'a.pdf' }] }]);
});

await test('5d the smaller fixes: CSV formulas, the calendar start date, covers, Home\'s calendar error, XML entities, long posLists', async () => {
  /* a cell that starts like a formula gets a ' (numbers stay numbers) */
  const q = new Function('return ' + slice('q=v=>{let s=', 'const head=').replace(/^q=/, '').replace(/;\s*$/, ''))();
  assert.equal(q('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"'); assert.equal(q('+1'), "'+1"); assert.equal(q('@a'), "'@a"); assert.equal(q('-x'), "'-x"); assert.equal(q(-5), '-5'); assert.equal(q('PAW123'), 'PAW123');
  /* the calendar's start: from its field (cleared stays cleared), and Save says so */
  assert.match(slice('function caKeep(', 'function caUi('), /s:r\.s,e:r\.e/);
  assert.match(slice('if(k==="save"){caKeep()', 'const body={id:f.id'), /if\(!isFinite\(f\.s\)\)\{caSay\("Pick the date it starts\."\)/);
  /* covers: only with "docs", failures remembered */
  const cv = slice('async function dcCovFill(', '{const _l=dcLoad;');
  assert.match(cv, /PERM&&!PERM\.can\.has\("docs"\)/); assert.match(cv, /dcCovFail\.add\(key\)/); assert.match(cv, /!fail\[d\.id\+":"\+d\.v\]/);
  assert.match(ADMIN_HTML, /localStorage\.setItem\("pmCovFail"/);
  /* Home: the calendar's error, with Retry */
  assert.match(slice('$("#hmUp").innerHTML=', '\n'), /CA\.err\?.*data-hmcalre>Retry/);
  /* XML entities: one pass, hex too, past U+FFFF */
  const xu = new Function(slice('const XML_ENT=', 'const xmlUnx=') + 'return ' + slice('const xmlUnx=', '\n').slice('const xmlUnx='.length).replace(/;\s*$/, ''))();
  assert.equal(xu('A&amp;lt;B &#x41;&#66;&#x1F600; &lt;&gt;&quot;&apos;'), 'A&lt;B AB\u{1F600} <>"\'');
  assert.equal(xu('&#xD800;&#1114112;'), '&#xD800;&#1114112;', 'not a character: left as it was');
  assert.equal((ADMIN_HTML.match(/const unx=(xmlUnx|s=>xmlUnx\()/g) || []).length, 2);
  assert.match(ADMIN_HTML, /for\(const p of ptsOf\(x\)\)out\.push\(p\)/); assert.doesNotMatch(ADMIN_HTML, /out\.push\(\.\.\.ptsOf\(/);
});

/* ================= 6. the second review (Dec 2026) ================= */
await test('6a the mail index is trimmed by its UTF-8 bytes: forty long notices in Chinese stay under the ledger\'s 1.9 MB (counting characters kept them all, and every save was refused)', async () => {
  const { trimIndex } = await import('../src/mail.js');
  const zh = '航班延誤通知請注意'.repeat(2200);   // about 20 000 characters, 60 KB in UTF-8
  const list = Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, t: NOW - i * 1000, sendAt: NOW - i * 1000, from: 'Fleet', subject: '通知 ' + i, body: zh, att: [], to: null, by: 'x' }));
  const { keep, gone } = trimIndex(list), bytes = new TextEncoder().encode(JSON.stringify(keep)).length;
  assert.ok(bytes <= 1_500_000 + 2, bytes + ' bytes kept'); assert.ok(bytes < 1_900_000);
  assert.ok(gone.length > 0 && keep.length + gone.length === 40); assert.equal(keep[0].id, 'm0', 'the newest stay');
  /* and a save of a long notice still goes through the ledger */
  const W = world({ [MIDX]: list.slice(0, 30) });
  const r = await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('最新', { body: zh.slice(0, 19000) }) });
  assert.equal(r.status, 200);
});

await test('6b attachments a change let go are deleted at once when KV\'s copy of the index has the change, else left to expire within the hour (pilots read that copy)', async () => {
  const W = world(), a = await stage(W.env, 'boss@p.test', bytesOf(5, 5)), b = await stage(W.env, 'boss@p.test', bytesOf(6, 6));
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('One', { attIds: [a.id] }) });
  const m = (await mails(W.env))[0], k1 = 'mail:v1:att:' + m.id + ':' + m.att[0].key;
  /* the ledger's first use: its KV copy waits (the seed) */
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail?id=' + m.id, { method: 'DELETE' })).status, 200);
  assert.ok(W.kv.bytes(k1), 'kept for now'); assert.equal(W.kv.ttl.get(k1), 3600, 'goes by itself in an hour');
  /* later, the copy caught up: deleted at once */
  later(91_000); await W.L.obj('doc:mail').o.alarm();
  await admin(W.env, 'boss@p.test', '/admin/api/mail', { method: 'POST', body: newMail('Two', { attIds: [b.id] }) });
  const m2 = (await mails(W.env))[0], k2 = 'mail:v1:att:' + m2.id + ':' + m2.att[0].key;
  assert.equal((await admin(W.env, 'boss@p.test', '/admin/api/mail?id=' + m2.id, { method: 'DELETE' })).status, 200);
  assert.equal(W.kv.bytes(k2), null);
});

/* the page's code, run in a stand-in (the functions it needs given) */
const vm = await import('node:vm');
const SCRIPT2 = [...ADMIN_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).join('\n');
await test('6c AOC wording: Discard after a 409 takes their wording as the one saved against (text and ver agree), so the next save cannot replace theirs unseen; Load theirs the same', async () => {
  const fn = SCRIPT2.match(/function atTheirs\(k\)\{[^\r\n]*?return true\}/); assert.ok(fn, 'atTheirs is there');
  const discard = 'if(AT.cur[AT.open])atTheirs(AT.open);else AT.ed[AT.open]={...AT.v.tpl[AT.open]};delete AT.dirty[AT.open]';
  assert.ok(SCRIPT2.includes(discard), 'Discard uses it');
  const ctx = { AT: { open: 'rel', cur: { rel: { kind: 'rel', fields: { title: 'THEIRS', body: 'B', ver: 9 }, changed: true } }, ed: { rel: { title: 'MINE' } }, v: { tpl: { rel: { title: 'OLD', ver: 3 } } }, ver: { rel: 9 }, dirty: { rel: true } },
    K: { changed: false }, auKind() { return ctx.K; }, atVerOf: (c, f) => f.ver };
  vm.createContext(ctx); vm.runInContext(fn[0] + ';' + discard, ctx);
  assert.equal(ctx.AT.ed.rel.title, 'THEIRS'); assert.equal(ctx.AT.v.tpl.rel.title, 'THEIRS'); assert.equal(ctx.AT.ver.rel, 9); assert.equal(ctx.AT.cur.rel, undefined); assert.equal(ctx.K.changed, true);
  assert.equal(ctx.AT.ed.rel.ver, undefined, 'ver is not a field');
  /* no 409 before: Discard brings back the saved wording, as before */
  vm.runInContext('AT.cur={};AT.ed.rel={title:"MINE2"};AT.dirty.rel=true;' + discard, ctx); assert.equal(ctx.AT.ed.rel.title, 'THEIRS');
});

await test('6d covers: a cover POST that fails on the network is not remembered as "no cover can be made" (got is false before it)', async () => {
  const f = SCRIPT2.match(/async function dcCovFill\(\)\{[\s\S]*?\r?\n\{const _l=dcLoad/); assert.ok(f);
  assert.match(f[0], /if\(!blob\)\{dcCovFail\.add\(key\);continue\}got=false;const p=await fetch\("\/admin\/api\/docs\/cover/);
  assert.match(f[0], /catch\(e\)\{if\(got\)dcCovFail\.add\(key\)\}/, 'only a failure reading or drawing the PDF is remembered');
});

/* ================= 7. seven reports (Dec 2026) ================= */
const esc7 = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* the page's own helpers, as the page has them */
const run7 = (src, names, g = {}) => { const ctx = vm.createContext({ Date, Math, String, Object, Array, JSON, esc: esc7, ...g }); ctx.window = ctx; vm.runInContext(src + '\n;globalThis.__x={' + names + '};', ctx); return ctx.__x; };
const OT_HELP = slice('const otZ=', 'function otRows(') + slice('function otStage(', '\n') + '\n' + slice('function otT(', '\n') + '\n';
const M7 = 60_000;

await test('7a a flight that has OFF (0 too: first seen in the air), ON or IN has left the gate, with or without an OUT; none of them, and no OUT: still there', () => {
  const { otLeft } = run7(OT_HELP, 'otLeft');
  for (const r of [{ out: 5 }, { off: 0 }, { off: 0, first: 5 }, { off: 7 }, { on: 9 }, { in: 9 }, { off: 0, on: 9, in: 12 }]) assert.equal(otLeft(r), true, JSON.stringify(r));
  for (const r of [{}, { std: 5 }, { off: null }, { out: 0 }, null, undefined]) assert.equal(otLeft(r), false, JSON.stringify(r));
  /* every "still at the gate" / "NOT OUT" goes by it, never by OUT alone */
  assert.doesNotMatch(ADMIN_HTML, /!r\.out&&/);
  assert.ok(ADMIN_HTML.includes('live.filter(r=>r.std&&!otLeft(r)&&now-r.std>15*6e4)'), 'Home › Action needed');
  assert.equal((ADMIN_HTML.match(/:!otLeft\(r\)&&(r\.std&&)?now>r\.std\?otLate\(now,r\.std\):null/g) || []).length, 3, 'Reports, the Flight Watch panel and its list count no delay from STD for a flight gone');
  assert.doesNotMatch(ADMIN_HTML, /r\.out\?otLate\(r\.out,r\.std\):(r\.std&&)?now>r\.std/);
});

await test('7b Flight Watch: a flight first seen in the air with no OUT is "off the gate, OUT not seen", with no delay made up from STD; one with no times past STD is still at the gate', () => {
  const now = Date.now(), reasons = [['', 'Not given'], ['wx', '71–79 Weather']];
  const { foOooiHtml } = run7(OT_HELP + slice('const foZ=', '\n') + '\n' + slice('const foMin=', 'function foRec(') + slice('function foOooiHtml(f,r){', 'function foGatesHtml(f){'), 'foOooiHtml',
    { opsV: () => ({ reasons }), foErr: () => '', foWait: () => '' });
  const air = foOooiHtml({ eta: now + 50 * M7 }, { std: now - 40 * M7, sta: now + 60 * M7, first: now - 20 * M7, off: 0 });
  assert.doesNotMatch(air, /still at the gate/); assert.match(air, /off the gate, OUT not seen \(first seen in the air \d\d:\d\dZ\)/);
  assert.doesNotMatch(air, /id="foReason"/, 'not late: its departure delay is not known, its arrival on time');
  const landed = foOooiHtml({}, { std: now - 90 * M7, sta: now - 5 * M7, first: now - 80 * M7, off: 0, on: now - 6 * M7 });
  assert.doesNotMatch(landed, /still at the gate/); assert.match(landed, /OUT not seen/);
  const gate = foOooiHtml({}, { std: now - 40 * M7, sta: now + 60 * M7, first: now - 50 * M7 });
  assert.match(gate, /still at the gate, \+40 min/); assert.match(gate, /id="foReason"/);
  assert.match(foOooiHtml({}, { std: now - 40 * M7, out: now - 30 * M7, off: now - 20 * M7 }), /off the gate <span class="ok">\+10 min/);
});

await test('7c Reports: "In progress" is on the page again (between the figures and the finished flights) and drawn with each load; an airborne flight with no OUT is not NOT OUT', () => {
  const page = ADMIN_HTML.slice(ADMIN_HTML.indexOf('<main id="ot" hidden>'), ADMIN_HTML.indexOf('</main>', ADMIN_HTML.indexOf('<main id="ot" hidden>')));
  assert.match(page, /<section><div class="lh"><h2>In progress<\/h2><span class="hint">Times are UTC<\/span><\/div><div id="otLive"><span class="empty">Loading…<\/span><\/div><\/section>/);
  const i = page.indexOf('id="otKpi"'), j = page.indexOf('id="otLive"'), k = page.indexOf('id="otLog"'); assert.ok(i > 0 && i < j && j < k, 'figures, in progress, finished');
  for (const c of ['.ot-f{', '.ot-fh{', '.ot-st{', '.ot-ts{', '.ot-t{']) assert.ok(ADMIN_HTML.includes(c), c + ' is styled');
  assert.match(ADMIN_HTML, /function otUi\(\)\{const L=otRows\(\);otKpiUi\(L\);otWhyUi\(L\);otLiveUi\(\);/); assert.ok(ADMIN_HTML.includes('PG_TICK.reports=[otLoad,60000]'), 'every minute with the page');
  const now = Date.now(), el = { innerHTML: '' };
  const OT = { loaded: true, live: [{ cs: 'PAW502', dep: 'ZSSS', arr: 'RCSS', std: now - 40 * M7, sta: now + 60 * M7, first: now - 20 * M7, off: 0 }, { cs: 'PAW75', dep: 'ZGHA', arr: 'RJCC', std: now - 30 * M7, sta: now + 200 * M7, first: now - 60 * M7 }] };
  const { otLiveUi } = run7(OT_HELP + slice('function otLiveUi(', 'function otLogUi('), 'otLiveUi', { OT, $: (s) => (s === '#otLive' ? el : null) });
  otLiveUi(); const F = el.innerHTML.split('<div class="ot-f">').slice(1), a = F.find((x) => x.includes('<b>PAW75</b>')), b = F.find((x) => x.includes('<b>PAW502</b>'));
  assert.equal(F.length, 2); assert.match(a, /At the gate/); assert.match(a, /NOT OUT<\/i><span class="ot-d late"[^>]*>\+30/);
  assert.match(b, /Airborne/); assert.doesNotMatch(b, /NOT OUT/); assert.match(b, /<i>OUT<\/i>not seen/); assert.match(b, /<i>OFF<\/i>seen in the air/);
});

await test('7d Settings › People: the help says how task and AIRAC emails are sent (Email Sending, any address), with no Workers plan in it; nothing on the page names the free plan', () => {
  assert.match(ADMIN_HTML, /Task and AIRAC emails go to these addresses\. They are sent with Cloudflare Email Sending, which sends to any address, so no address has to be verified in Cloudflare first\./);
  assert.doesNotMatch(ADMIN_HTML, /free (Workers )?plan|Workers Free|free Workers/i);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /\[\[send_email\]\]\r?\nname = "EMAIL"\r?\n/); assert.doesNotMatch(toml.slice(toml.indexOf('[[send_email]]'), toml.indexOf('[[send_email]]') + 120), /destination_address/, 'the binding is not tied to verified addresses');
});

await test('7e Gates: the airport list and the map sit in a box of their own (.gt-top), so the sticky list stops above the gate log instead of sliding over it', () => {
  const page = ADMIN_HTML.slice(ADMIN_HTML.indexOf('<main id="stands" hidden>'), ADMIN_HTML.indexOf('</main>', ADMIN_HTML.indexOf('<main id="stands" hidden>')));
  assert.match(page, /<div class="gt-top"><section class="gt-apts">[\s\S]*?<\/section>\r?\n<section class="gt-main" id="stMain">[\s\S]*?<\/section><\/div>\r?\n<section class="gt-log">/);
  assert.ok(ADMIN_HTML.includes('main#stands{max-width:1380px;grid-template-columns:minmax(0,1fr)}'));
  assert.ok(ADMIN_HTML.includes('.gt-top{display:grid;grid-template-columns:240px minmax(0,1fr);gap:inherit;align-items:start}'));
  assert.ok(ADMIN_HTML.includes('.gt-apts{padding:14px;position:sticky;top:83px}'), 'still sticky beside the map');
  assert.match(ADMIN_HTML, /@media\(max-width:900px\)\{\.gt-top\{grid-template-columns:minmax\(0,1fr\)\}\.gt-apts\{position:static\}/);
  assert.doesNotMatch(ADMIN_HTML, /main#stands>\.gt-log/);
});

await test('7f AOC templates: {DEP}-{ARR} for a callsign typed by hand (any case, spaces) from what the page has, the freshest first: the live list, the OOOI list, then the check-ins as the crew object sends them (an STD from 12 h ago to a day ahead, the latest check-in first; without at, the STD nearest now); unknown stays ___', async () => {
  const live = { flights: [{ cs: 'PAW502', dep: 'ZSSS', arr: 'RCSS' }, { cs: 'PAW806', dep: 'KSFO', arr: 'RJTT', sample: true }] };
  const ooo = { live: [{ cs: 'PAW1366', dep: 'ZGHA', arr: 'ZJHK', first: 2 }, { cs: 'PAW1366', dep: 'ZJHK', arr: 'ZGHA', first: 1 }, { cs: 'PAW9', dep: 'RJAA', arr: 'RCTP', tomb: 1 }] };
  const C = { live: null, ooo: null, ci: null };
  const { acRoute, tplFill } = run7(slice('const tplFill=', '\n') + '\n' + slice('const acCs=', '/* a template fills in'), 'acRoute,tplFill', { opsV: (k) => C[k] });
  const body = (cs) => { const f = acRoute(cs); return tplFill('{CS} {DEP}-{ARR}', { cs: String(cs).toUpperCase().replace(/[^A-Z0-9]/g, ''), dep: f && f.dep, arr: f && f.arr }); };
  assert.equal(body('paw502'), 'PAW502 ___-___', 'nothing on the page yet');
  C.live = live; assert.equal(body('paw 502'), 'PAW502 ZSSS-RCSS', 'the shared live list (Home, Pilots)');
  C.ooo = ooo; assert.equal(body('Paw1366'), 'PAW1366 ZGHA-ZJHK', 'the OOOI watch list, its latest');
  assert.equal(body('PAW9'), 'PAW9 ___-___', 'a finished row is not a flight now');
  assert.equal(body('PAW806'), 'PAW806 ___-___', 'a sample flight is made up');
  /* the check-ins as /admin/api/checkins sends them: made in the crew Durable Object (node:sqlite for its SQLite), read back with ciList */
  const { Crew } = await import('../src/crew.js'), { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:'), sql = { exec(q, ...b) { const st = db.prepare(q); if (/^\s*(SELECT|PRAGMA)/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows }; } st.run(...b); return { toArray: () => [] }; } };
  const kv = new Map(), crew = new Crew({ storage: { sql, getAlarm: async () => null, setAlarm: async () => {} } }, { STORE: { async get(k) { return kv.get(k) ?? null; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); } } });
  const real = Date.now, now = real(), H = 3600_000, iso = (t) => new Date(t).toISOString();
  const checkin = async (u, at, b) => { Date.now = () => at; try { await crew.call({ op: 'checkin', u, booking: { id: u, ...b } }); } finally { Date.now = real; } };
  await checkin('PAW0002', now - 31 * H, { callsign: 'PAW77', from: 'RJBB', to: 'RCTP', departureTime: iso(now - 30 * H) });   // yesterday's PAW77, the other way
  await checkin('PAW0001', now - H, { callsign: 'paw77', from: 'RCTP', to: 'RJBB', departureTime: iso(now + H) });
  await checkin('PAW0003', now - H, { callsign: 'PAW78', from: 'RCTP', to: 'RJAA' });                                         // no STD
  await checkin('PAW0004', now - 3 * H, { callsign: 'PAW79', from: 'RCTP', to: 'RJAA', departureTime: iso(now + 2 * H) });
  await checkin('PAW0005', now - 20 * M7, { callsign: 'PAW79', from: 'RCTP', to: 'RJFF', departureTime: iso(now + 5 * H) });
  await checkin('PAW0006', now - 14 * H, { callsign: 'PAW80', from: 'RCTP', to: 'RJAA', departureTime: iso(now - 13 * H) });  // STD over 12 h ago
  await checkin('PAW0007', now - H, { callsign: 'PAW81', from: 'RCTP', to: 'RJAA', departureTime: iso(now + 25 * H) });       // STD over a day ahead
  const { list } = await crew.call({ op: 'ciList' });
  assert.deepEqual(Object.keys(list[0]).sort(), ['altn', 'at', 'disp', 'fl', 'from', 'sta', 'std', 'to', 'u']);
  assert.deepEqual(Object.fromEntries(list.map((c) => [c.u, c.at])), { PAW0001: now - H, PAW0002: now - 31 * H, PAW0003: now - H, PAW0004: now - 3 * H, PAW0005: now - 20 * M7, PAW0006: now - 14 * H, PAW0007: now - H }, 'ciList sends when each pilot checked in');
  C.ci = { list };
  assert.equal(body('PAW77'), 'PAW77 RCTP-RJBB', 'today\'s check-in, not yesterday\'s under the callsign');
  assert.equal(body('PAW78'), 'PAW78 ___-___', 'a check-in with no STD is not used');
  assert.equal(body('PAW79'), 'PAW79 RCTP-RJFF', 'the latest check-in first');
  assert.equal(body('PAW80'), 'PAW80 ___-___', 'an STD more than 12 hours ago'); assert.equal(body('PAW81'), 'PAW81 ___-___', 'an STD more than a day ahead');
  /* from a server that sends no at: the STD alone, the one nearest now first */
  C.ci = { list: list.map(({ at, ...c }) => c) };
  assert.equal(body('PAW77'), 'PAW77 RCTP-RJBB'); assert.equal(body('PAW79'), 'PAW79 RCTP-RJAA', 'the STD nearest now'); assert.equal(body('PAW80'), 'PAW80 ___-___');
  C.live = { flights: [{ cs: 'PAW77', dep: 'RCTP', arr: 'RJAA' }] }; assert.equal(body('PAW77'), 'PAW77 RCTP-RJAA', 'a flight on the map before a check-in');
  assert.equal(acRoute(''), null); assert.equal(body('PAW123'), 'PAW123 ___-___');
  assert.doesNotMatch(slice('const acCs=', '/* a template fills in'), /pmLive|pgNow/, 'only the Messages composer uses it (Flight Watch\'s AOC writes to its own flight)');
  assert.ok(ADMIN_HTML.includes('const to=toGet(),cs=acCs(to&&to.cs),f=acRoute(cs);'), 'the template uses it, for a crew and for one pilot');
});

/* the page's shared ops cache (opsGet, opsV, opsOk) with the AOC template handler, acRoute and a pilot's profile, over a
   fake API: the test sets the clock (T), what the server has (srv) and which reads fail (down) */
const opsWorld = () => {
  const w = { T: Date.now(), reads: [], down: new Set(), srv: { live: { flights: [] }, ooo: { live: [], log: [] }, ci: [] }, said: [], cs: '', change: null };
  const el = w.el = { acTpl: { value: '', disabled: false, options: [{ text: 'Fill in from a template…' }] }, acTitle: { value: 'CREW MESSAGE' }, acBody: { value: '' }, plProf: { innerHTML: '', hidden: true }, pilots: { classList: { toggle() {} } } };
  const K = { '/admin/api/live': 'live', '/admin/api/ooo': 'ooo', '/admin/api/checkins': 'ci' };
  const api = (u) => { w.reads.push(u); const k = K[u]; return w.down.has(k) ? Promise.reject(new Error('Check-ins are not available right now')) : Promise.resolve(k === 'ci' ? { list: w.srv.ci.map((c) => ({ ...c })) } : w.srv[k]); };
  class FakeDate extends Date { static now() { return w.T; } }
  const src = slice('const OPS_PG=', 'const opsDrop=') + slice('const tplFill=', '\n') + '\n' + slice('const acCs=', 'PG_LOAD.comms=') + OT_HELP +
    slice('async function plOpen(', 'document.addEventListener("click",e=>{const b=e.target.closest&&e.target.closest("[data-plp]');
  const x = run7(src, 'opsV,acRoute,plOpen', { Date: FakeDate, api, pgHas: () => true, setTimeout, clearTimeout, confirm: () => true, say: (t) => w.said.push(t),
    $: (s) => (s === '#acTpl' ? { addEventListener: (t, f) => { w.change = f; } } : el[s.slice(1)]), SETV: { tpl: [{ title: 'GATE CHANGE', body: '{CS} {DEP}-{ARR} GATE ___' }, { title: 'DELAY', body: '{CS} {DEP}-{ARR} DELAY ___' }] },
    toGet: () => ({ crew: true, cs: w.cs }), acPreview() {}, tplCaret() {},
    PL: { list: { pilots: [{ u: 'PAW0009', name: 'Tom Becker' }] }, sel: '' }, plUi() {}, S: { mails: [], aoc: [] }, IB: { threads: [] }, DC: { list: { docs: [], acks: {} } } });
  w.opsV = x.opsV; w.acRoute = x.acRoute; w.plOpen = x.plOpen;
  w.pick = async (i, cs) => { w.cs = cs; el.acBody.value = ''; el.acTpl.value = String(i); await w.change({ target: el.acTpl }); return el.acBody.value; };
  return w;
};

await test('7h AOC templates: the live list is read again first (20 s), and the check-ins (60 s, the shared cache); 3 s at most, then what the page has (a failed read too); the menu says "Filling in…" meanwhile; a choice overtaken by another is dropped, one whose text was typed over meanwhile is dropped with a note', async () => {
  const h = slice('let acTplN=0', 'PG_LOAD.comms='), calls = [], waits = [], said = [], timers = [];
  const el = { acTpl: { value: '', disabled: false, options: [{ text: 'Fill in from a template…' }] }, acTitle: { value: 'CREW MESSAGE' }, acBody: { value: '' } };
  let change = null, fail = false, live = true, pilots = false;
  const later = (v) => new Promise((ok, no) => waits.push(() => (fail ? no(new Error('offline')) : ok(v))));
  const g = { $: (s) => (s === '#acTpl' ? { addEventListener: (t, f) => { change = f; } } : el[s.slice(1)]), SETV: { tpl: [{ title: 'GATE CHANGE', body: '{CS} {DEP}-{ARR} GATE ___' }, { title: 'DELAY', body: '{CS} {DEP}-{ARR} DELAY ___' }] },
    tplFill: (b, f) => b.replace('{CS}', f.cs || '___').replace('{DEP}', f.dep || '___').replace('{ARR}', f.arr || '___'), confirm: () => true, opsOk: (k) => (k === 'ci' ? pilots : live),
    opsGet: (k, age) => { calls.push([k, age]); return later({}); }, say: (t) => said.push(t),
    setTimeout: (f, ms) => timers.push({ f, ms }), clearTimeout: (i) => { if (timers[i - 1]) timers[i - 1].f = null; },
    toGet: () => ({ crew: true, cs: 'PAW502' }), acCs: (v) => String(v || '').toUpperCase(), acRoute: () => ({ dep: 'ZSSS', arr: 'RCSS' }), acPreview() {}, tplCaret() {} };
  run7(h, 'x:1', g);
  const pick = (i) => { el.acTpl.value = String(i); return change({ target: el.acTpl }); }, settle = () => new Promise((r) => setTimeout(r, 0)), go = () => waits.splice(0).forEach((f) => f());
  /* two choices while the first read is on its way: only the second is written, once; the menu waits meanwhile */
  const a = pick(0), b = pick(1); assert.deepEqual(calls, [['live', 20000], ['live', 20000]], 'the live list (no Pilots: no check-ins)'); assert.equal(el.acBody.value, '', 'nothing before the read');
  assert.equal(el.acTpl.disabled, true); assert.equal(el.acTpl.options[0].text, 'Filling in…'); assert.deepEqual(timers.map((t) => t.ms), [3000, 3000]);
  go(); await a; await b; await settle();
  assert.equal(el.acTitle.value, 'DELAY'); assert.equal(el.acBody.value, 'PAW502 ZSSS-RCSS DELAY ___');
  assert.equal(el.acTpl.disabled, false); assert.equal(el.acTpl.options[0].text, 'Fill in from a template…'); assert.deepEqual(said, []); assert.ok(timers.every((t) => !t.f), 'the 3 s timers stopped');
  /* typed over while it waited: what was typed stays, and a note says the template was not used */
  el.acBody.value = ''; el.acTitle.value = 'CREW MESSAGE'; const c = pick(0); el.acBody.value = 'PAW502 HOLD AT GATE'; go(); await c; await settle();
  assert.equal(el.acBody.value, 'PAW502 HOLD AT GATE'); assert.equal(el.acTitle.value, 'CREW MESSAGE'); assert.equal(el.acTpl.disabled, false);
  assert.deepEqual(said, ['The GATE CHANGE template was not used: the message was changed while it was being filled in.']);
  /* the read fails: the template goes in all the same, from what the page has, and the note goes */
  el.acBody.value = ''; fail = true; const d = pick(0); go(); await d; await settle();
  assert.equal(el.acBody.value, 'PAW502 ZSSS-RCSS GATE ___'); assert.equal(el.acTitle.value, 'GATE CHANGE'); assert.deepEqual(said.slice(1), ['']);
  /* a slow read: after 3 s, what the page has; the late answer (here a failure) changes nothing and is handled */
  const unh = [], onU = (e) => unh.push(e); process.on('unhandledRejection', onU);
  el.acBody.value = ''; timers.length = 0; const e1 = pick(1); assert.equal(el.acTpl.disabled, true); timers[0].f(); await e1; await settle();
  assert.equal(el.acBody.value, 'PAW502 ZSSS-RCSS DELAY ___', 'filled in after 3 s'); assert.equal(el.acTpl.disabled, false);
  el.acBody.value = 'PAW502 DELAY 30 MIN'; go(); await settle(); await settle();
  process.off('unhandledRejection', onU); fail = false;
  assert.equal(el.acBody.value, 'PAW502 DELAY 30 MIN', 'the late answer changes nothing'); assert.deepEqual(unh, [], 'no unhandled rejection');
  /* with Pilots: the check-ins as well, through the shared cache (opsGet "ci", 60 s) */
  pilots = true; calls.length = 0; timers.length = 0; el.acBody.value = ''; const f1 = pick(0);
  assert.deepEqual(calls, [['live', 20000], ['ci', 60000]]); go(); await f1; await settle(); assert.equal(el.acTitle.value, 'GATE CHANGE');
  /* that cache, the page's own: read with the first template, not again within 60 s (the live list, kept 20 s, is), again after it */
  const w = opsWorld(), T0 = w.T;
  await w.pick(0, 'PAW77'); assert.deepEqual(w.reads, ['/admin/api/live', '/admin/api/checkins']);
  w.T = T0 + 30_000; w.reads.length = 0; await w.pick(0, 'PAW77'); assert.deepEqual(w.reads, ['/admin/api/live'], 'not again within 60 s');
  w.T = T0 + 61_000; w.reads.length = 0; await w.pick(0, 'PAW77'); assert.deepEqual(w.reads, ['/admin/api/live', '/admin/api/checkins'], 'again after it');
  /* a role that sees neither: no read, no wait */
  pilots = false; live = false; calls.length = 0; timers.length = 0; el.acBody.value = '';
  await pick(1); assert.deepEqual(calls, []); assert.deepEqual(timers, []); assert.equal(el.acTpl.disabled, false); assert.equal(el.acBody.value, 'PAW502 ZSSS-RCSS DELAY ___');
});

await test('7j check-ins are kept 60 s, like the live list (opsGet "ci"): a flight that checks in after the first read is found by a template once that is older than 60 s, a re-check-in to another airport too; a read that fails keeps what came before (or nothing) and the next one asks again; a pilot\'s profile reads the same list the same way', async () => {
  const H = 3600_000, ck = (u, fl, from, to, at, std) => ({ u, to, altn: '', std, sta: std + 3 * H, fl, from, at, disp: null });
  const w = opsWorld(), T0 = w.T;
  w.srv.ci = [ck('PAW0001', 'PAW75', 'ZGHA', 'RJCC', T0 - 2 * H, T0 + H)];
  assert.equal(await w.pick(0, 'paw77'), 'PAW77 ___-___ GATE ___', 'not checked in yet');
  /* PAW0009 checks in to PAW77 after that read */
  w.srv.ci.push(ck('PAW0009', 'PAW77', 'RCTP', 'RJBB', T0 + 10_000, T0 + H));
  w.T = T0 + 61_000; assert.equal(await w.pick(0, 'paw77'), 'PAW77 RCTP-RJBB GATE ___', 'found by the next template');
  /* checks in again, to another airport: the new route, not the old one */
  w.srv.ci[1] = ck('PAW0009', 'PAW77', 'RCTP', 'RJAA', T0 + 70_000, T0 + H);
  w.T = T0 + 122_000; assert.equal(await w.pick(1, 'PAW77'), 'PAW77 RCTP-RJAA DELAY ___');
  /* the read fails: the last list read is kept, and the next template asks again */
  w.down.add('ci'); w.T = T0 + 183_000; w.reads.length = 0;
  assert.equal(await w.pick(0, 'PAW77'), 'PAW77 RCTP-RJAA GATE ___', 'what came before'); assert.ok(w.reads.includes('/admin/api/checkins'));
  w.down.delete('ci'); w.srv.ci.pop(); w.T += 1000; w.reads.length = 0;   // PAW0009 checked out meanwhile
  assert.equal(await w.pick(0, 'PAW77'), 'PAW77 ___-___ GATE ___'); assert.ok(w.reads.includes('/admin/api/checkins'), 'asked again at once: a failed read is not kept');
  /* a pilot's profile: a failed first read is not "not checked in", and the next opening reads again */
  const p = opsWorld(); p.down.add('ci');
  await p.plOpen('PAW0009'); assert.match(p.el.plProf.innerHTML, /Check-in not known: Check-ins are not available right now/); assert.doesNotMatch(p.el.plProf.innerHTML, /Not flying and not checked in/);
  p.down.delete('ci'); p.srv.ci = [ck('PAW0009', 'PAW77', 'RCTP', 'RJBB', p.T, p.T + H)]; p.reads.length = 0;
  await p.plOpen('PAW0009'); assert.ok(p.reads.includes('/admin/api/checkins')); assert.match(p.el.plProf.innerHTML, /Checked in for <b>PAW77<\/b> RCTP → RJBB · STD \d\d:\d\dZ/);
  /* the template uses the list the profile read (one list), within 60 s without reading it again */
  p.reads.length = 0; assert.equal(await p.pick(0, 'PAW77'), 'PAW77 RCTP-RJBB GATE ___'); assert.ok(!p.reads.includes('/admin/api/checkins'));
  /* checked out: the profile sees it once the list is older than 60 s */
  p.srv.ci = []; p.T += 30_000; p.reads.length = 0; await p.plOpen('PAW0009'); assert.ok(!p.reads.includes('/admin/api/checkins'), 'not again within 60 s');
  p.T += 31_000; await p.plOpen('PAW0009'); assert.ok(p.reads.includes('/admin/api/checkins')); assert.match(p.el.plProf.innerHTML, /Not flying and not checked in\./);
  assert.doesNotMatch(ADMIN_HTML, /PL\.ci/, 'one list, in the shared cache');
  assert.ok(ADMIN_HTML.includes('plUi();if(PL.sel)plOpen(PL.sel);else plProfUi()}'), 'back on Pilots with a profile open, it is read again');
});

await test('7i the row the server makes (oooStep, first seen at FL350, STD two hours before: OFF 0, an estimated OUT): off the gate, no departure delay, ~OUT, left out of D15, in the panel, Reports, the finished table and the CSV', async () => {
  const { oooStep } = await import('../src/ooo.js');
  const now = Date.now(), H = 3600_000;
  const r = { k: 'PAW502:ZSSS:RCSS', cs: 'PAW502', pilot: 'PAW0007', name: 'Arjun Mehta', dep: 'ZSSS', arr: 'RCSS', ac: 'A320', src: 'vAMSYS', first: now, std: now - 2 * H, sta: now + H };
  assert.equal(oooStep(r, { gs: 450, alt: 35000 }, now), true);
  assert.deepEqual([r.off, r.out, r.oe], [0, now, 1], 'what the server sends: OFF 0, OUT when first seen, estimated');
  const HTML = OT_HELP + slice('const foZ=', '\n') + '\n' + slice('const foMin=', 'function foRec(') + slice('function foOooiHtml(f,r){', 'function foGatesHtml(f){');
  const { foOooiHtml } = run7(HTML, 'foOooiHtml', { opsV: () => ({ reasons: [['', 'Not given'], ['wx', '71–79 Weather']] }), foErr: () => '', foWait: () => '' });
  const p = foOooiHtml({ eta: now + 50 * M7 }, r);
  assert.doesNotMatch(p, /still at the gate/); assert.doesNotMatch(p, /\+120|late/); assert.doesNotMatch(p, /id="foReason"/, 'no delay reason asked for');
  assert.match(p, /off the gate, OUT not seen \(first seen in the air \d\d:\d\dZ\)/);
  assert.match(p, /<span>OUT<\/span><b><span class="ot-est" title="Estimated: first seen in the air[^"]*">~\d\d:\d\dZ<\/span><\/b>/, 'the OUT cell says it is an estimate');
  /* Reports › In progress */
  const live = { innerHTML: '' }, OT = { loaded: true, live: [r], log: [], reasons: [['', 'Not given'], ['wx', '71–79 Weather']], p: 90, q: '', need: false };
  const T = run7(OT_HELP + slice('function otRows(', 'function otStage(') + slice('function otLiveUi(', 'function otUi(') + slice('function otCsv(){', 'document.addEventListener("click",e=>{const t=e.target.closest&&e.target.closest("[data-otp]'),
    'otLiveUi,otLogUi,otStats,otKpiUi,otWhyUi,otRows,otCsv', { OT, $: (s) => ({ '#otLive': live, '#otLog': fin, '#otWhy': why, '#otKpi': kpi })[s] || null,
      document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } }, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, Blob: class { constructor(p) { csv.text = p.join(''); } }, setTimeout: () => 0 });
  const fin = { innerHTML: '' }, why = { innerHTML: '' }, kpi = { innerHTML: '' }, csv = { text: '' };
  T.otLiveUi();
  assert.doesNotMatch(live.innerHTML, /NOT OUT|<i>DEP<\/i>/, 'no departure delay at all'); assert.match(live.innerHTML, /Airborne/);
  assert.match(live.innerHTML, /<i>OUT<\/i><span class="ot-est" title="Estimated[^"]*">~\d\d:\d\dZ<\/span>/);
  /* it lands and parks, the way the cron sees it, and is finished; beside it a flight whose OUT was seen, 30 min late */
  oooStep(r, { gs: 80, alt: 0 }, now + 50 * M7); oooStep(r, { gs: 0, alt: 0 }, now + 55 * M7); oooStep(r, { gs: 0, alt: 0 }, now + 58 * M7);
  assert.ok(r.on && r.in, 'landed and in'); const done = { ...r, done: r.in + 5 * M7 };
  const seen = { k: 'PAW760:RCTP:ZGHA', cs: 'PAW760', dep: 'RCTP', arr: 'ZGHA', first: now - 3 * H, std: now - 3 * H, out: now - 3 * H + 30 * M7, off: now - 2 * H, on: now - H, in: now - H + 5 * M7, sta: now - H, done: now - H + 10 * M7 };
  OT.log = [done, seen]; OT.live = [];
  const s = T.otStats(T.otRows()); assert.equal(s.sd, 1, 'only the flight whose OUT was seen counts in D15'); assert.equal(s.d15, 0); assert.equal(s.dAvg, 30); assert.equal(s.sa, 2); assert.equal(s.a15, 2); assert.equal(s.de, 1);
  T.otKpiUi(T.otRows()); assert.match(kpi.innerHTML, /0 of 1 off the gate within 15 min of STD · 1 first seen in the air, left out/, 'the D15 card says one was left out');
  OT.log = [done]; T.otKpiUi(T.otRows()); assert.match(kpi.innerHTML, /<b>–<\/b><small>1 first seen in the air, left out<\/small>/, 'not "no flight with a schedule"'); OT.log = [done, seen];
  T.otWhyUi(T.otRows()); assert.match(why.innerHTML, /Why flights were late \(1\)/, 'one late flight, not two');
  OT.need = true; assert.deepEqual(T.otRows().map((x) => x.cs), ['PAW760'], '"Late, no reason" leaves it out'); OT.need = false;
  T.otLogUi(T.otRows()); const row = fin.innerHTML.split('<tr>').find((x) => x.includes('<b>PAW502</b>'));
  const td = row.split('</td>'); assert.match(td[4], /<span class="ot-est"[^>]*>~\d\d:\d\dZ<\/span>/, 'OUT'); assert.match(td[9], /<span class="ot-est"[^>]*>~\d:\d\d<\/span>/, 'Block');
  assert.match(td[10], /<span class="ot-na">–<\/span>/, 'Dep.: no delay'); assert.doesNotMatch(row, /<select/, 'no delay reason asked for (arrival on time)');
  /* the CSV: the OUT and block time are kept, said to be estimated; no departure delay */
  T.otCsv(); const lines = csv.text.split('\n').map((l) => l.split(',')), h = lines[0], a = lines.find((l) => l[1] === 'PAW502'), b = lines.find((l) => l[1] === 'PAW760');
  assert.deepEqual(h, ['date', 'callsign', 'pilot', 'name', 'aircraft', 'dep', 'arr', 'std_utc', 'out_utc', 'off_utc', 'on_utc', 'in_utc', 'sta_utc', 'block_min', 'dep_delay_min', 'arr_delay_min', 'delay_reason', 'out_estimated'], 'the columns where they were, out_estimated last'); assert.equal(a.length, h.length, 'parseable: one cell per column');
  assert.equal(a[h.indexOf('out_estimated')], 'yes'); assert.equal(a[h.indexOf('dep_delay_min')], ''); assert.match(a[h.indexOf('out_utc')], /^\d{4}-\d\d-\d\d \d\d:\d\d$/); assert.ok(+a[h.indexOf('block_min')] > 0);
  assert.equal(b[h.indexOf('out_estimated')], ''); assert.equal(b[h.indexOf('dep_delay_min')], '30');
  /* Home and the Pilots page count the same way: no departure delay or D15 from an estimated OUT anywhere */
  assert.doesNotMatch(ADMIN_HTML, /otLate\(r\.out,r\.std\)/);
  const { hmD15 } = run7(OT_HELP + slice('function hmD15(', 'async function hmLoad('), 'hmD15');
  assert.deepEqual({ ...hmD15([done, seen], now - 4 * H) }, { n: 1, d15: 0, sub: '0 of 1 today (D15) · 1 left out' }, 'Home\'s D15 card counts as Reports does');
  assert.deepEqual({ ...hmD15([done], now - 4 * H) }, { n: 0, d15: 0, sub: '1 first seen in the air' }, 'not "none today yet"');
  assert.equal(hmD15([done, seen], now + H).sub, 'none today yet', 'only today\'s');
  assert.ok(ADMIN_HTML.includes('const dp=hmD15([...logs,...live],d0)') && ADMIN_HTML.includes('card("#reports","On-time departures",pc(dp.d15,dp.n),dp.sub,fr(dp.d15,dp.n))')); assert.ok(ADMIN_HTML.includes('const need=logs.filter(r=>(r.in||r.done)>=now-7*864e5&&(otLate(otOut(r),r.std)>15||'));
  assert.match(ADMIN_HTML, /A flight first seen already in the air has an estimated OUT[^<]*left out of D15 and the departure delay\./, 'the Reports help says so');
});

await test('7g the stand assignment\'s header says every minute: the every-minute cron runs opsTick, which runs it', () => {
  const st = readFileSync(new URL('../src/stands.js', import.meta.url), 'utf8'), idx = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8'), toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.doesNotMatch(st, /Every 2 minutes/); assert.match(st, /Every minute \(the live cron: opsTick in index\.js\)/);
  assert.match(toml, /crons = \["\* \* \* \* \*"/); assert.match(idx, /const LIVE_CRON = '\* \* \* \* \*'/);
  assert.match(idx, /if \(event\.cron === LIVE_CRON\) \{ for \(const p of liveTick\(env, ctx\)\)/); assert.match(idx, /return \[opsTick\(env, ctx, live\), trackTick\(env, ctx, live\)\];/);
  assert.match(idx, /if \(plan\) await step\('stands', \(\) => standWatch\(/);
});

console.log(passed + ' passed');

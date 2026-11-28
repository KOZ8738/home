/* ---------- Background jobs on a Cloudflare Queue (Workers Paid, Nov 2026) ----------
   Work that must not be lost when it fails once goes on the queue "polaris-efb-jobs" (binding JOBS; this same Worker
   is its consumer: queue() in index.js). A message that fails is tried again later (backoff below; wrangler.toml
   max_retries), and after the last try it goes to the dead-letter queue "polaris-efb-jobs-dlq", where staff can see it
   in the Cloudflare dashboard (Queues › polaris-efb-jobs-dlq › Messages). Messages are small: ids, never the payload;
   the consumer reads what it needs from KV when it runs.

   Kinds of message:
     { t: 'inr', k, first }  the arrival (IN) report of the OOOI record k (cs:dep:arr) first seen at `first`, read from
                             the OOOI log (ooo.js). Sent once, however often the message comes (a retry, or the queue
                             handing it over twice): before sending, the job is claimed in the crew Durable Object
                             (strongly consistent, unlike KV, whose copy in another location can be a minute behind);
                             a claim lasts two minutes, so two deliveries at once never both send, and one that failed
                             gives it up for the next try. Once sent it is marked done there (14 days). If the mark
                             itself failed, the AOC index is looked through too (an automatic 'inr' message to the same
                             crew since the flight reached the gate). Without the crew object a KV marker stands in.

   Without the JOBS binding (before the queue is created, or in tests) the arrival report is sent at once, as before. */

export const INR_SENT = 'inr:v1:sent:';
const SENT_TTL = 14 * 86400, STALE_MS = 6 * 3600_000;
/* once-only marks kept in KV, when there is no crew object: no claim, only "done" */
const kvOnce = (kv) => ({ claim: async (k) => ((await kv.get(INR_SENT + k)) ? 'done' : 'ok'), done: (k) => kv.put(INR_SENT + k, '1', { expirationTtl: SENT_TTL }), free: async () => {} });
/* 30 s, 1, 2, 4, 8 minutes: the five tries of wrangler.toml's max_retries span about a quarter of an hour, and the
   first is long enough for KV to show the OOOI log in another location */
export const backoff = (attempts) => Math.min(600, 30 * 2 ** Math.max(0, (attempts || 1) - 1));

/* put a job on the queue: true when it is queued, false when there is no queue (the caller does the work itself) */
export async function jobSend(env, body) {
  if (!env || !env.JOBS || typeof env.JOBS.send !== 'function') return false;
  await env.JOBS.send(body, { contentType: 'json' });
  return true;
}

/* the arrival report of an OOOI record r, from the cron: on the queue when there is one, else sent now.
   deps = { send(r) -> the report sent }. Returns true when it was queued or sent. */
export async function inrJob(env, r, deps) {
  if (!r || !r.k || !r.first) return deps.send(r);
  try { if (await jobSend(env, { t: 'inr', k: r.k, first: r.first })) return true; }
  catch (e) { console.warn('[jobs] queue send', e && e.message); }
  return deps.send(r);
}

/* one 'inr' message. deps = { plan() -> the gate plan (inr: the arrival report on), record(k, first) -> the OOOI
   record or null, sentBefore(cs, since) -> an automatic arrival report to this crew is already in the AOC index,
   send(r) -> the report sent, once: { claim(key) -> 'ok'|'busy'|'done', done(key), free(key) } (the crew object;
   KV without it) }. Returns what became of it; throws to be tried again. */
export async function inrRun(env, m, deps, now = Date.now()) {
  const kv = env && env.STORE; if (!kv) throw new Error('no KV');
  const once = deps.once || kvOnce(kv), key = m.k + ':' + m.first;
  const c = await once.claim(key);
  if (c === 'done') return 'already';
  if (c !== 'ok') throw new Error('being sent by another try');
  try {
    const plan = await deps.plan(); if (!plan || !plan.inr) { await once.free(key); return 'off'; }   // turned off meanwhile
    const r = await deps.record(m.k, +m.first);
    if (!r) throw new Error('OOOI record ' + m.k + ' not in the log yet');    // KV in this location may be behind: later
    if (!r.in || now - r.in > STALE_MS) { await once.free(key); return 'stale'; }
    if (deps.sentBefore && (await deps.sentBefore(r.cs, r.in - 60_000))) { await once.done(key); return 'already'; }
    if (!(await deps.send(r))) { await once.free(key); return 'nothing'; }
  } catch (e) { await Promise.resolve(once.free(key)).catch(() => {}); throw e; }
  /* sent: a mark that fails now is caught by sentBefore should the message come again (its claim still holds a while) */
  try { await once.done(key); } catch (e) { console.warn('[jobs] inr mark', e && e.message); }
  return 'sent';
}

/* the queue consumer: each message on its own; one that fails is tried again after backoff(attempts), and one of a
   kind not known here is dropped (logged), so a bad message never blocks the rest */
export async function jobsRun(batch, env, deps) {
  const out = [];
  for (const msg of (batch && batch.messages) || []) {
    const b = msg.body || {};
    try {
      let r;
      if (b.t === 'inr') r = await inrRun(env, b, deps.inr);
      else { console.warn('[jobs] unknown job', JSON.stringify(b).slice(0, 200)); r = 'unknown'; }
      msg.ack(); out.push(r);
    } catch (e) {
      console.warn('[jobs]', b.t, (e && e.message) || e, 'try', msg.attempts);
      msg.retry({ delaySeconds: backoff(msg.attempts) }); out.push('retry');
    }
  }
  return out;
}

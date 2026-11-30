// 邊飛邊存軌跡的 Cloudflare Worker
//
// 做兩件事：
//   1. 排程（Cron，每分鐘一次）：去讀 VATSIM 即時資料，找到你的 CID 在線上就把位置記進 KV
//      每個點各自一個 KV 鍵（寫了就不再改），不是每分鐘「讀出整條軌跡、加一點、寫回去」：
//      KV 是最終一致的（讀到的可能是約 60 秒前、或別的機房的舊版本），讀改寫會把剛寫的點蓋掉，
//      甚至誤判成新的一趟。現在排程只寫、不讀，哪一趟、哪些點都在 /trail 讀的時候從所有點算出來
//   2. GET /trail：把目前這一趟飛行的軌跡以 JSON 回傳給網頁（只允許你的網站讀取）
//   3. GET /live：只回傳你這位飛行員目前的即時資料（很小的 JSON），航班頁用它取代每位訪客各自去抓
//      VATSIM 全球的完整資料。邊緣快取 5 秒；VATSIM 自己每 15 秒才更新一次，所以資料最多比 VATSIM 晚幾秒
//
// 設定（wrangler.toml 或 Cloudflare 後台的 Variables）：
//   VATSIM_CID       你的 VATSIM 會員編號
//   ALLOWED_ORIGINS  允許讀取的網站，用逗號分隔，例如 https://koz8738.com,https://www.koz8738.com
// 綁定：KV namespace，綁定名稱必須是 TRAIL

const FEED = 'https://data.vatsim.net/v3/vatsim-data.json';
const SAME_FLIGHT_MS = 3 * 3600 * 1000;   // 中斷超過 3 小時就當成新的一趟
const ENDED_AFTER_MS = 10 * 60 * 1000;    // 離線超過 10 分鐘標記為「已結束」
const PARKED_EVERY_MIN = 5;               // 停著不動（地速很低）時每 5 分鐘才記一個點（省 KV 寫入額度）
const PARKED_KT = 3;
const MAX_POINTS = 6000;
const PREFIX = 't:';                      // 點的鍵：t:<呼號|起飛|目的地>:<時間毫秒，補滿 13 位>，值是空的，點放在 metadata
// 點保留 36 小時就自動刪掉（KV 到期）：最長的航班加上 3 小時內重新連線都還在，鍵的數量也不會一直累積
const POINT_TTL_S = 36 * 3600;
const TRAIL_CACHE_S = 30;                 // /trail 的邊緣快取秒數（每分鐘才多一個點；網頁每 30 秒問一次）
const LIVE_CACHE_S = 5;                   // /live 的邊緣快取秒數（網頁每 10 秒問一次；VATSIM 本身每 15 秒才更新一次，再快也不會有新資料）
const UPSTREAM_CACHE_S = 5;               // 向 VATSIM 抓的完整資料，邊緣快取秒數

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(record(env, event.scheduledTime));
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    if (allowed.includes(origin)) cors['Access-Control-Allow-Origin'] = origin;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/trail') {
      // 邊緣快取，避免很多人同時開頁面時狂讀 KV
      const cacheKey = new Request(url.origin + '/trail');
      const cache = caches.default;
      let body;
      const hit = await cache.match(cacheKey);
      if (hit) {
        body = await hit.text();
      } else {
        try {
          body = JSON.stringify(await readTrail(env, Date.now()));
        } catch (err) {
          return new Response(JSON.stringify({ error: 'kv' }), {
            status: 502, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }
        ctx.waitUntil(cache.put(cacheKey, new Response(body, {
          headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${TRAIL_CACHE_S}` },
        })));
      }
      return new Response(body, { headers: { ...cors, 'content-type': 'application/json', 'cache-control': `public, max-age=${TRAIL_CACHE_S}` } });
    }
    if (request.method === 'GET' && url.pathname === '/live') {
      // 同樣邊緣快取：不管多少人同時開著航班頁，同一個機房每 5 秒最多向 VATSIM 抓一次
      const cacheKey = new Request(url.origin + '/live');
      const cache = caches.default;
      let body;
      const hit = await cache.match(cacheKey);
      if (hit) {
        body = await hit.text();
      } else {
        try {
          body = JSON.stringify(await fetchLive(env));
        } catch (err) {
          // 抓不到就不要快取，讓網頁自己退回直接讀 VATSIM
          return new Response(JSON.stringify({ error: 'upstream' }), {
            status: 502, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }
        ctx.waitUntil(cache.put(cacheKey, new Response(body, {
          headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${LIVE_CACHE_S}` },
        })));
      }
      return new Response(body, { headers: { ...cors, 'content-type': 'application/json', 'cache-control': `public, max-age=${LIVE_CACHE_S}` } });
    }
    return new Response('not found', { status: 404, headers: cors });
  },
};

// 從 VATSIM 全球資料裡只挑出你這位飛行員（沒在線上就是 null），欄位名稱和官方資料一樣，
// 所以網頁可以不改解析邏輯。
export function pickPilot(feed, cid) {
  const p = (feed.pilots || []).find((x) => x.cid === cid);
  if (!p) return null;
  const fp = p.flight_plan || null;
  return {
    cid: p.cid,
    callsign: p.callsign,
    latitude: p.latitude,
    longitude: p.longitude,
    altitude: p.altitude,
    groundspeed: p.groundspeed,
    heading: p.heading,
    // VATSIM 資料裡的 altitude 是用當地 QNH 修正過的海平面高度；要換算成飛行高度層（FL）要靠 QNH
    qnh_i_hg: p.qnh_i_hg,
    qnh_mb: p.qnh_mb,
    logon_time: p.logon_time,
    flight_plan: fp && {
      departure: fp.departure || '',
      arrival: fp.arrival || '',
      aircraft_short: fp.aircraft_short || '',
      altitude: fp.altitude || '',   // 申報的巡航高度，例如 "34100" 或 "FL341"
    },
  };
}

export async function fetchLive(env) {
  const cid = Number(env.VATSIM_CID);
  // cf.cacheTtl：Cloudflare 邊緣也把 VATSIM 的完整資料快取幾秒，同一個機房的多次請求只會真的去抓一次
  const res = await fetch(FEED, { headers: { 'User-Agent': 'flight-trail-worker' }, cf: { cacheTtl: UPSTREAM_CACHE_S, cacheEverything: true } });
  if (!res.ok) throw new Error('feed HTTP ' + res.status);
  const feed = await res.json();
  return {
    updated: (feed.general && feed.general.update_timestamp) || null,
    pilot: cid ? pickPilot(feed, cid) : null,
  };
}

// 排程：在線上就寫一個點，不讀任何東西（見檔案開頭的說明）
export async function record(env, scheduledTime = Date.now()) {
  const cid = Number(env.VATSIM_CID);
  if (!cid) return;
  const res = await fetch(FEED, { headers: { 'User-Agent': 'flight-trail-worker' } });
  if (!res.ok) return;
  const feed = await res.json();
  const p = (feed.pilots || []).find((x) => x.cid === cid);
  if (!p) return;   // 不在線上：什麼都不用寫，「已結束」是讀的時候從最後一個點的時間判斷

  // 停在地上時每 5 分鐘記一點就夠了（用排程的時間判斷，不用讀上一個點）
  const minute = Math.floor(scheduledTime / 60000);
  if (p.groundspeed < PARKED_KT && minute % PARKED_EVERY_MIN !== 0) return;

  const fp = p.flight_plan || {};
  const id = `${p.callsign}|${fp.departure || ''}|${fp.arrival || ''}`;
  const now = Date.now();
  // 每個點：[緯度, 經度, 時間(秒), 高度(ft), 地速(kt)]
  const pt = [+p.latitude.toFixed(4), +p.longitude.toFixed(4), Math.round(now / 1000), Math.round(p.altitude), Math.round(p.groundspeed)];
  // 鍵用排程的那一分鐘：同一分鐘的排程重跑也只會寫到同一個鍵，不會重複
  const key = `${PREFIX}${id}:${String(minute * 60000).padStart(13, '0')}`;
  await env.TRAIL.put(key, '', {
    expirationTtl: POINT_TTL_S,
    metadata: { pt, callsign: p.callsign, dep: fp.departure || null, arr: fp.arrival || null, aircraft: fp.aircraft_short || null },
  });
}

// 把 KV 裡所有的點讀出來，算出最近的一趟飛行（格式和以前存在單一鍵裡的一樣）：
//   最後一個點屬於哪個 呼號|起飛|目的地，就是那一趟；同一組裡中斷超過 3 小時，只取後面那一段；
//   最後一個點超過 10 分鐘以前，就標記為已結束
export async function readTrail(env, now) {
  const all = [];
  let cursor;
  do {
    const page = await env.TRAIL.list({ prefix: PREFIX, cursor });
    for (const k of page.keys) {
      const m = k.metadata;
      const at = k.name.lastIndexOf(':');
      if (!m || !Array.isArray(m.pt) || at <= PREFIX.length) continue;
      all.push({ id: k.name.slice(PREFIX.length, at), t: Number(k.name.slice(at + 1)), m });
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return buildTrail(all, now);
}

// 純計算（測試用得到）：all 是 { id, t(毫秒), m: { pt, callsign, dep, arr, aircraft } }
export function buildTrail(all, now) {
  if (!all.length) return null;
  all.sort((a, b) => a.t - b.t);
  const lastId = all[all.length - 1].id;
  let run = [];
  for (const q of all) {
    if (q.id !== lastId) continue;
    if (run.length && q.t - run[run.length - 1].t > SAME_FLIGHT_MS) run = [];
    run.push(q);
  }
  const head = run[0].m, tail = run[run.length - 1];
  let pts = [];
  for (const q of run) {
    const pt = q.m.pt, last = pts[pts.length - 1];
    const moved = !last || Math.abs(last[0] - pt[0]) > 0.0005 || Math.abs(last[1] - pt[1]) > 0.0005;
    if (moved) pts.push(pt);
  }
  while (pts.length > MAX_POINTS) pts = pts.filter((_, i) => i % 2 === 0 || i === pts.length - 1);
  return {
    id: lastId, callsign: tail.m.callsign, dep: head.dep ?? tail.m.dep, arr: head.arr ?? tail.m.arr,
    aircraft: tail.m.aircraft, started: run[0].t, updated: tail.t,
    ended: now - tail.t > ENDED_AFTER_MS ? tail.t + ENDED_AFTER_MS : null,
    pts,
  };
}

// Посредник для страницы «Світло» (Svitlo.html) — Cloudflare Worker.
// Зачем: API YASNO разрешает браузеру читать ответы только странице static.yasno.ua (CORS), а страница живёт на
// svor89.github.io. Worker берёт ответ YASNO и отдаёт его странице с разрешающим заголовком.
// Пропускает только графики ДнЕМ и поиск адреса (регион 3, ОСР 301), только GET. Ничего не пишет в журнал, адресов не хранит.
// Кеш: график — 10 мин, поиск адреса — сутки; YASNO не ответил или прислал страницу проверки (защита Incapsula)
// — отдаётся последний удачный ответ (до 7 дней) с заголовком X-Svitlo-Stale: 1.
// Установка: dash.cloudflare.com → Workers & Pages → Create → Worker → Edit code → вставить этот файл целиком → Deploy.
// Адрес вида https://<имя>.<аккаунт>.workers.dev вписать в Svitlo.html (const WORKER) — или открыть страницу с ?api=<адрес>.

const API = 'https://app.yasno.ua/api/blackout-service/public/shutdowns/';
const REGION = '3', DSO = '301';
// путь → секунды свежести
const ROUTES = {
  'regions/3/dsos/301/planned-outages': 600,
  'addresses/v2/cities': 86400,
  'addresses/v2/streets': 86400,
  'addresses/v2/houses': 86400,
  'addresses/v2/group': 86400,
};
const PARAMS = ['cityId', 'streetId', 'houseId', 'query'];
const STALE = 7 * 86400;
const mem = new Map(); // в памяти экземпляра: ключ → {body, at}; кеш Cloudflare может не работать на workers.dev

const CORS = {
  'Access-Control-Allow-Origin': '*', // данные публичные, только чтение; страница может открываться и из SV (офлайн-копия)
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Svitlo-At, X-Svitlo-Stale',
  'Access-Control-Max-Age': '86400',
};

function reply(body, status, at, stale) {
  const h = { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (at) h['X-Svitlo-At'] = new Date(at).toISOString();
  if (stale) h['X-Svitlo-Stale'] = '1';
  return new Response(body, { status, headers: h });
}
const fail = (status, error) => reply(JSON.stringify({ error }), status);

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return fail(405, 'Лише GET');
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+|\/+$/g, '');
    if (path === '') return new Response('Svitlo: посередник для графіків YASNO працює', { headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' } });
    const ttl = ROUTES[path];
    if (!ttl) return fail(404, 'Невідомий запит');

    // адрес запроса к YASNO: только известные параметры, регион и ОСР — свои
    const q = new URLSearchParams();
    if (path.startsWith('addresses/')) { q.set('regionId', REGION); q.set('dsoId', DSO); }
    for (const k of PARAMS) {
      const v = url.searchParams.get(k);
      if (v === null) continue;
      if (k !== 'query' && !/^\d{1,12}$/.test(v)) return fail(400, 'Невірний параметр ' + k);
      if (k === 'query' && v.length > 80) return fail(400, 'Задовгий запит');
      q.set(k, v);
    }
    const qs = q.toString();
    const target = API + path + (qs ? '?' + qs : '');
    const key = new Request('https://svitlo.cache/' + path + (qs ? '?' + qs : ''));
    const staleKey = new Request('https://svitlo.cache/stale/' + path + (qs ? '?' + qs : ''));
    const now = Date.now();

    // 1. свежий ответ — из памяти или кеша Cloudflare
    const m = mem.get(target);
    if (m && now - m.at < ttl * 1000) return reply(m.body, 200, m.at);
    const cache = caches.default;
    try {
      const c = await cache.match(key);
      if (c) { const at = +c.headers.get('X-At') || now; const body = await c.text(); mem.set(target, { body, at }); return reply(body, 200, at); }
    } catch (e) { /* кеш недоступен — идём в YASNO */ }

    // 2. YASNO — как браузер на static.yasno.ua
    let status = 502, error = 'YASNO не відповідає';
    try {
      const r = await fetch(target, {
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'uk-UA,uk;q=0.9',
          'Origin': 'https://static.yasno.ua',
          'Referer': 'https://static.yasno.ua/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        },
        cf: { cacheTtl: 0 },
      });
      const text = await r.text();
      if (r.status === 404) return fail(404, 'YASNO: не знайдено'); // так YASNO отвечает «нет такого адреса / шага»
      if (r.ok && /^\s*[\[{]/.test(text)) {
        JSON.parse(text); // не JSON — значит страница проверки
        mem.set(target, { body: text, at: now });
        const save = (k, age) => cache.put(k, new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + age, 'X-At': String(now) } }));
        ctx.waitUntil(Promise.all([save(key, ttl), save(staleKey, STALE)]).catch(() => {}));
        return reply(text, 200, now);
      }
      error = r.ok ? 'YASNO не пустив запит (захист від ботів)' : 'YASNO: помилка ' + r.status;
    } catch (e) { /* сеть */ }

    // 3. YASNO не дал — последний удачный ответ
    if (m) return reply(m.body, 200, m.at, true);
    try {
      const c = await cache.match(staleKey);
      if (c) return reply(await c.text(), 200, +c.headers.get('X-At') || 0, true);
    } catch (e) { }
    return fail(status, error);
  },
};

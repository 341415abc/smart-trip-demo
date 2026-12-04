import { RequestError, getDeparture, readBounds, readJson, validateStops } from './input.js';
import { attachTraffic, cameraData, districtForPoint, inBounds, issueInBounds, scopeAlerts } from './catalog.js';
import { demoData, demoStops } from './demo.js';
import { getFeeds } from './feeds.js';
import { parseItinerary } from './gemini.js';
import { analyzeRoutes } from './planning.js';
import { probeDetour, routeCandidates } from './routing.js';

const notFound = () => new RequestError('這個 API 路徑不存在。', 404, 'not_found');
const namespace = '/api/v1';
const frontendOrigin = 'https://341415abc.github.io';

function headerValues(request, env) {
  const origin = request.headers.get('origin');
  const expected = env.APP_ORIGIN || frontendOrigin;
  const requestOrigin = new URL(request.url).origin;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  };
  if (origin === expected || origin === requestOrigin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '600';
  } else if (origin) {
    return { headers, allowed: false };
  }
  return { headers, allowed: true };
}

function feedMetadata(feeds) {
  return Object.fromEntries(Object.entries(feeds).map(([key, { status, source, updatedAt, sources, failure }]) =>
    [key, { status, source, updatedAt, ...(sources ? { sources } : {}), ...(failure ? { failure } : {}) }]));
}

function usableAt(item, instant) {
  const time = new Date(instant).getTime();
  const start = item.startsAt ? Date.parse(item.startsAt) : -Infinity;
  const end = item.endsAt ? Date.parse(item.endsAt) : Infinity;
  return start <= time && time < end;
}

async function persist(db, result, now) {
  if (!db) return 'unavailable';
  const routes = result.routes.map(({ distance, duration, estimatedDuration, blocked, reason }, index) => ({
    distance, duration: estimatedDuration ?? duration, blocked, reason, recommended: index === result.recommendedIndex,
  }));
  try {
    await db.prepare(
      'INSERT INTO plan_summaries (id, created_at, data_mode, departure_offset_minutes, route_summary, source_status) '
      + 'VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(result.id, now.toISOString(), result.dataMode,
      Math.round((Date.parse(result.departureAt) - now.getTime()) / 60000),
      JSON.stringify(routes), JSON.stringify(result.sources)).run();
    return 'saved';
  } catch {
    return 'unavailable';
  }
}

export function createWorker({ fetcher = fetch, clock = () => new Date(), feedLoader = getFeeds } = {}) {
  const dependencies = { fetcher };

  async function plan(body, env, now) {
    const dataMode = body.dataMode ?? 'live';
    if (!['live', 'simulation'].includes(dataMode)) throw new RequestError('無法辨識資料模式。');
    const simulated = dataMode === 'simulation';
    const mode = simulated ? 'driving' : body.mode ?? 'driving';
    if (!['driving', 'walking'].includes(mode)) throw new RequestError('請選擇開車或步行。');
    const departureAt = getDeparture(simulated ? null : body.departureAt, now);
    const stops = simulated ? demoStops : validateStops(body.stops, districtForPoint);
    const demo = simulated ? demoData(now) : null;
    const [routes, feeds] = demo ? [demo.routes, demo.feeds] : await Promise.all([
      routeCandidates(stops, mode, env, dependencies), feedLoader(env, { ...dependencies, now }),
    ]);
    if (!routes.length) throw new RequestError('找不到這些地點之間的路線。', 422, 'no_route');
    const cameras = demo ? demo.cameras : cameraData();
    const input = {
      routes, stops, departureAt, now, districtForPoint,
      traffic: mode === 'driving' && feeds.traffic.status === 'ok' ? attachTraffic(feeds.traffic.items) : [],
      incidents: feeds.incidents.items.map(item => ({ ...item, mustAvoid: feeds.incidents.status === 'ok' && item.mustAvoid === true })),
      alerts: scopeAlerts(feeds.alerts.items), forecast: feeds.forecast.status === 'ok' ? feeds.forecast.items : [],
      cameras: cameras.items,
    };
    let matched = analyzeRoutes(input);
    if (!simulated && matched.recommendedIndex === null) {
      const original = matched.routes.find(route => route.blocked);
      const incident = original?.incidents.find(item => item.mustAvoid && usableAt(item, departureAt));
      if (incident) {
        const detours = await probeDetour(stops, original, incident, mode, env, dependencies,
          candidate => analyzeRoutes({ ...input, routes: [candidate] }).recommendedIndex !== null);
        if (detours.length) matched = analyzeRoutes({ ...input, routes: [...routes, ...detours] });
      }
    }
    const result = {
      ...matched, id: crypto.randomUUID(), dataMode, mode, departureAt, stops,
      checkedAt: now.toISOString(), sources: feedMetadata({ ...feeds, cameras }),
    };
    result.storage = await persist(env.DB, result, now);
    return result;
  }

  async function summaryEndpoint(url, env, now) {
    const bounds = readBounds(url.searchParams.get('bbox'));
    if (url.pathname === namespace + '/cctv') {
      const result = cameraData();
      return { ...result, items: result.items.filter(item => inBounds(item.lat, item.lng, bounds)) };
    }
    const feeds = await feedLoader(env, { ...dependencies, now });
    if (url.pathname === namespace + '/traffic') {
      const sections = attachTraffic(feeds.traffic.items).filter(item =>
        item.paths.some(path => path.some(([lat, lng]) => inBounds(lat, lng, bounds))));
      return {
        traffic: { ...feeds.traffic, items: sections },
        incidents: { ...feeds.incidents, items: feeds.incidents.items.filter(item => issueInBounds(item, bounds)) },
      };
    }
    const at = getDeparture(url.searchParams.get('departureAt'), now);
    return {
      alerts: { ...feeds.alerts, items: scopeAlerts(feeds.alerts.items)
        .filter(item => usableAt(item, at) && issueInBounds(item, bounds)) },
      forecast: { ...feeds.forecast, items: feeds.forecast.items.filter(item => usableAt(item, at)) },
    };
  }

  return {
    async fetch(request, env = {}) {
      const { headers, allowed } = headerValues(request, env);
      const json = (value, status = 200) => Response.json(value, { status, headers });
      if (!allowed) return json({ error: { code: 'origin_not_allowed', message: '這個網站未設定存取權限。' } }, 403);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      const url = new URL(request.url);
      const now = clock();
      try {
        if (request.method === 'GET' && url.pathname === namespace + '/health') {
          return json({ status: 'ok', version: '1', database: Boolean(env.DB),
            tdxConfigured: Boolean(env.TDX_CLIENT_ID && env.TDX_CLIENT_SECRET),
            geminiConfigured: Boolean(env.GEMINI_API_KEY?.trim()) });
        }
        if (request.method === 'POST' && url.pathname === namespace + '/parse') {
          return json(await parseItinerary(await readJson(request), env, now, fetcher));
        }
        if (request.method === 'POST' && url.pathname === namespace + '/plan') {
          return json(await plan(await readJson(request), env, now));
        }
        if (request.method === 'GET' && ['/traffic', '/cctv', '/water-alerts'].some(path => namespace + path === url.pathname)) {
          return json(await summaryEndpoint(url, env, now));
        }
        throw notFound();
      } catch (error) {
        if (error instanceof RequestError) {
          return json({ error: { code: error.code, message: error.message,
            ...(error.fallback && { fallback: error.fallback }),
            ...(error.failure && { failure: error.failure }) } }, error.status);
        }
        return json({ error: { code: 'internal_error', message: '後端暫時無法完成查詢。' } }, 500);
      }
    },
  };
}

export default createWorker();

import { RequestError, getDeparture, readBounds, readJson, validateStops } from './input.js';
import { attachTraffic, cameraData, districtForPoint, inBounds, issueInBounds, scopeAlerts } from './catalog.js';
import { getFeeds, getRegionalTraffic } from './feeds.js';
import { parseItinerary } from './gemini.js';
import { analyzeRoutes, detourTarget } from './planning.js';
import { probeDetour, routeCandidates } from './routing.js';
import { receiveLine } from './line-webhook.js';
import { lineClient } from './line-api.js';
import { configured, handleLine, lineEndpoint, planTicket } from './line-subscriptions.js';
import { runReminders } from './line-scheduler.js';
import { assessTrip } from './line-events.js';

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
  const client = lineClient(fetcher);

  function liveData(feeds, mode) {
    return {
      traffic: mode === 'driving' && feeds.traffic.status === 'ok' ? attachTraffic(feeds.traffic.items) : [],
      incidents: feeds.incidents.items.map(item => ({ ...item, mustAvoid: feeds.incidents.status === 'ok' && item.mustAvoid === true })),
      alerts: feeds.alerts.status === 'ok' ? scopeAlerts(feeds.alerts.items.filter(item =>
        !['unavailable', 'stale'].includes(feeds.alerts.sources?.[item.type]?.status))) : [],
      forecast: feeds.forecast.status === 'ok' ? feeds.forecast.items : [],
    };
  }

  async function plan(body, env, now, snapshot) {
    if (body.dataMode !== undefined && body.dataMode !== 'live') {
      throw new RequestError('僅支援即時資料模式。', 400, 'unsupported_data_mode');
    }
    const mode = body.mode ?? 'driving';
    if (!['driving', 'walking'].includes(mode)) throw new RequestError('請選擇開車或步行。');
    const started = Date.now();
    const departureAt = getDeparture(body.departureAt, now);
    const stops = validateStops(body.stops, districtForPoint);
    const [routes, feeds] = await Promise.all([
      routeCandidates(stops, mode, env, dependencies), snapshot ?? feedLoader(env, { ...dependencies, now }),
    ]);
    if (!routes.length) throw new RequestError('找不到這些地點之間的路線。', 422, 'no_route');
    const cameras = cameraData();
    const input = {
      routes, stops, departureAt, now, districtForPoint, mode,
      ...liveData(feeds, mode),
      cameras: cameras.items,
    };
    let matched = analyzeRoutes(input);
    const original = matched.routes[matched.recommendedIndex ?? 0];
    const current = Math.abs(+new Date(departureAt) - +now) <= 60_000;
    const target = detourTarget(original, stops, current);
    if (target && (original.blocked || (original.weatherCoverage && Date.now() - started < 9000))) {
      // Leave time to return the evaluated candidates before the client times out.
      const probes = { ...dependencies, deadline: started + 19000 };
      await probeDetour(stops, original, target, mode, env, probes, candidate => {
        if (!original.blocked && (!candidate.steps.length || candidate.distance > original.distance * 2)) return false;
        const revised = analyzeRoutes({ ...input, routes: [...routes, candidate] });
        const alternative = revised.routes.at(-1);
        if (revised.recommendedIndex !== routes.length || (!original.blocked && !alternative.weatherCoverage)) return false;
        if (!original.blocked && alternative.alerts.some(a => !original.alerts.includes(a))) return false;
        if (!original.blocked && alternative.alerts.length >= original.alerts.length
          && !(alternative.congestionMeters != null && alternative.congestionMeters < original.congestionMeters)) return false;
        matched = revised;
        return true;
      });
    }
    const result = {
      ...matched, id: crypto.randomUUID(), dataMode: 'live', mode, departureAt, stops,
      checkedAt: now.toISOString(), sources: feedMetadata({ ...feeds, cameras }),
    };
    result.storage = body.navigation === true ? 'skipped' : await persist(env.DB, result, now);
    if ((body.navigation !== true || body.includeLineTicket === true) && configured(env)) {
      try { result.lineToken = await planTicket(result, env, Boolean(body.departureAt)); }
      catch { /* A reminder configuration issue must not prevent routing. */ }
    }
    return result;
  }

  async function scheduled(_event, env) {
    let snapshot;
    await runReminders(env, client, clock, async (trip, _, now) => {
      snapshot ??= feedLoader(env, { ...dependencies, now });
      const feeds = await snapshot;
      const mode = trip.mode;
      const stops = trip.stops.map((stop,i) => ({ ...stop, name: '地點 ' + (i + 1) }));
      const checkedAt = now.toISOString();
      const original = analyzeRoutes({ ...liveData(feeds, mode), mode, routes: [trip.original],
        stops, districtForPoint, departureAt: checkedAt, now }).routes[0];
      const status = { original, mode, checkedAt, sources: feedMetadata(feeds), routes: [], recommendedIndex: null };
      // Only contact the router when a notice actually needs an alternative.
      const report = assessTrip(status, trip.original.path, trip.seen);
      if (report.newKeys.length || (trip.pre && trip.pre <= +now && report.keys.length)) {
        try {
          const latest = await plan({ mode, stops, navigation: true }, env, now, feeds);
          status.routes = latest.routes;
          status.recommendedIndex = latest.recommendedIndex;
        } catch { /* An unavailable router must not suppress an official warning. */ }
      }
      return status;
    });
  }

  async function summaryEndpoint(url, env, now) {
    const bounds = readBounds(url.searchParams.get('bbox'));
    if (url.pathname === namespace + '/traffic' && url.searchParams.has('network')) {
      if (url.searchParams.get('network') !== 'regional' || url.searchParams.size !== 1) {
        throw new RequestError('跨區路況只接受 network=regional。', 400, 'invalid_network');
      }
      return getRegionalTraffic(env, { ...dependencies, now });
    }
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
    scheduled,
    async fetch(request, env = {}) {
      const { headers, allowed } = headerValues(request, env);
      const json = (value, status = 200) => Response.json(value, { status, headers });
      if (!allowed) return json({ error: { code: 'origin_not_allowed', message: '這個網站未設定存取權限。' } }, 403);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      const url = new URL(request.url);
      const now = clock();
      try {
        if (request.method === 'POST' && url.pathname === namespace + '/line/webhook') {
          return json(await receiveLine(request, env, event => handleLine(event, env, +now, client)));
        }
        if (url.pathname.startsWith(namespace + '/line/')) {
          return json(await lineEndpoint(url.pathname.slice((namespace + '/line/').length), request, env, +now));
        }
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

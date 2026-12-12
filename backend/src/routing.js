import { RequestError } from './input.js';

const routingInterval = 1050;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let nextRequest = 0;

async function waitForSlot(db) {
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const now = Date.now();
    if (db) {
      let accepted;
      try {
        accepted = await db.prepare(
          'INSERT INTO upstream_locks(service, last_started_ms) VALUES (?, ?) '
          + 'ON CONFLICT(service) DO UPDATE SET last_started_ms=excluded.last_started_ms '
          + 'WHERE upstream_locks.last_started_ms <= ? RETURNING last_started_ms',
        ).bind('routing', now, now - routingInterval).first();
      } catch {
        // Avoid unthrottled routing requests if the shared lock is unavailable.
        throw new RequestError('無法排程路線查詢，請稍後再試。', 503, 'routing_unavailable');
      }
      if (accepted) return;
    } else if (now >= nextRequest) {
      nextRequest = now + routingInterval;
      return;
    }
    await pause(250);
  }
  throw new RequestError('路線服務目前忙碌，請稍後再試。', 503, 'routing_busy');
}

export async function routeCandidates(stops, mode, env, { fetcher = fetch } = {}) {
  const host = env.ROUTER_BASE_URL || 'https://routing.openstreetmap.de';
  const profile = mode === 'walking' ? 'routed-foot' : 'routed-car';
  const coords = stops.map(({ lng, lat }) => lng.toFixed(6) + ',' + lat.toFixed(6)).join(';');
  const url = new URL(profile + '/route/v1/driving/' + coords, host.replace(/\/?$/, '/'));
  url.search = new URLSearchParams({
    geometries: 'geojson', overview: 'full', steps: 'false', generate_hints: 'false',
    alternatives: stops.length === 2 ? '2' : 'false',
    radiuses: stops.map(() => mode === 'walking' ? '500' : '800').join(';'),
  });
  await waitForSlot(env.DB);
  let reply;
  try {
    const response = await fetcher(url, {
      headers: { 'User-Agent': 'smart-trip-taipei (https://github.com/341415abc/smart-trip-demo)' },
      signal: AbortSignal.timeout(8500),
    });
    if (response.status === 429) throw new RequestError('路線服務目前忙碌，請稍後再試。', 503, 'routing_busy');
    if (!response.ok && response.status !== 400) throw new Error();
    reply = await response.json();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError('暫時無法取得路線，請稍後再試。', 502, 'routing_unavailable');
  }
  if (['NoRoute', 'NoSegment'].includes(reply?.code)) return [];
  if (reply?.code !== 'Ok' || !Array.isArray(reply.routes)) {
    throw new RequestError('路線服務未回傳可用路線。', 502, 'routing_unavailable');
  }
  const waypoints = (reply.waypoints ?? []).map(waypoint => Array.isArray(waypoint?.location)
    ? { lng: waypoint.location[0], lat: waypoint.location[1], distance: waypoint.distance } : null);
  return reply.routes.slice(0, 3)
    .filter(route => Number.isFinite(route.duration) && route.duration >= 0
      && Number.isFinite(route.distance) && route.distance >= 0
      && route.geometry?.type === 'LineString' && route.geometry.coordinates?.length > 1
      && route.legs?.length === stops.length - 1
      && route.geometry.coordinates.every(coordinate => Array.isArray(coordinate)
        && Number.isFinite(coordinate[0]) && Number.isFinite(coordinate[1]))
      && route.legs.every(leg => Number.isFinite(leg.duration) && Number.isFinite(leg.distance)))
    .map((route, i) => ({
      id: 'route-' + (i + 1), path: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
      distance: route.distance, duration: route.duration,
      legs: route.legs.map(({ duration, distance }) => ({ duration, distance })),
      waypoints,
    }));
}

export async function probeDetour(stops, route, incident, mode, env, dependencies, accept) {
  if (stops.length !== 2 || !Number.isFinite(incident.lat) || !Number.isFinite(incident.lng)) return [];
  const [near, adjacent] = nearbyDirection(route.path, incident);
  const dx = (adjacent[1] - near[1]) * 102000;
  const dy = (adjacent[0] - near[0]) * 111320;
  const length = Math.hypot(dx, dy);
  if (!length) return [];
  const offset = Math.max(425, Math.min(900, 2 * (incident.radiusM || 0)));
  for (const side of [1, -1]) {
    const via = { lat: incident.lat + side * dx / length * offset / 111320,
      lng: incident.lng - side * dy / length * offset / 102000 };
    try {
      const [detour] = await routeCandidates([stops[0], via, stops[1]], mode, env, dependencies);
      if (!detour) continue;
      // The routing waypoint is internal. The public itinerary still has the original stops.
      const candidate = {
        ...detour, id: 'detour-1', legs: [{ distance: detour.distance, duration: detour.duration }],
        waypoints: [detour.waypoints[0], detour.waypoints.at(-1)],
      };
      if (accept(candidate)) return [candidate];
    } catch (error) {
      if (error.code === 'routing_busy' || error.code === 'routing_unavailable') break;
      throw error;
    }
  }
  return [];
}

function nearbyDirection(path, point) {
  let index = 0;
  let distance = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    const meters = Math.hypot((path[i][0] - point.lat) * 111320, (path[i][1] - point.lng) * 102000);
    if (meters < distance) { distance = meters; index = i; }
  }
  return [path[index], path[index + 1]];
}

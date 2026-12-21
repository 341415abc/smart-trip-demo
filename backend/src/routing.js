import { RequestError } from './input.js';
import { routeSteps } from '../../route-steps.js';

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

export async function routeCandidates(stops, mode, env, { fetcher = fetch, through = -1, deadline = Infinity } = {}) {
  const host = env.ROUTER_BASE_URL || 'https://routing.openstreetmap.de';
  const profile = mode === 'walking' ? 'routed-foot' : 'routed-car';
  const coords = stops.map(({ lng, lat }) => lng.toFixed(6) + ',' + lat.toFixed(6)).join(';');
  const url = new URL(profile + '/route/v1/driving/' + coords, host.replace(/\/?$/, '/'));
  url.search = new URLSearchParams({
    geometries: 'geojson', overview: 'full', steps: 'true', generate_hints: 'false',
    // Shape a detour through its internal coordinate without creating a stop there.
    ...(through >= 0 ? { waypoints: stops.map((_, i) => i).filter(i => i !== through).join(';') } : {}),
    alternatives: stops.length === 2 ? '2' : 'false',
    radiuses: stops.map(() => mode === 'walking' ? '500' : '800').join(';'),
  });
  if (deadline - Date.now() < 1500) return [];
  await waitForSlot(env.DB);
  const remaining = deadline - Date.now();
  if (remaining < 1000) return [];
  let reply;
  try {
    const response = await fetcher(url, {
      headers: { 'User-Agent': 'smart-trip-taipei (https://github.com/341415abc/smart-trip-demo)' },
      signal: AbortSignal.timeout(Math.min(8500, remaining)),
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
      && route.legs?.length === (stops.length - (through >= 0 ? 2 : 1))
      && route.geometry.coordinates.every(coordinate => Array.isArray(coordinate)
        && Number.isFinite(coordinate[0]) && Number.isFinite(coordinate[1]))
      && route.legs.every(leg => Number.isFinite(leg.duration) && Number.isFinite(leg.distance)))
    .map((route, i) => ({
      id: 'route-' + (i + 1), path: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
      distance: route.distance, duration: route.duration,
      legs: route.legs.map(({ duration, distance }) => ({ duration, distance })),
      steps: routeSteps(route),
      waypoints,
    }));
}

export async function probeDetour(stops, route, incident, mode, env, dependencies, accept) {
  if (!Number.isFinite(incident.lat) || !Number.isFinite(incident.lng)) return [];
  const { near, adjacent, fraction } = nearbyDirection(route.path, incident);
  if (!near) return [];
  let through = 1;
  let accumulated = 0;
  while (through < stops.length - 1) {
    accumulated += route.legs[through - 1].distance;
    if (accumulated >= fraction * route.distance) break;
    through++;
  }
  const dx = (adjacent[1] - near[1]) * 102000;
  const dy = (adjacent[0] - near[0]) * 111320;
  const length = Math.hypot(dx, dy);
  if (!length) return [];
  const offset = Math.max(425, Math.min(900, 2 * (incident.radiusM || 0)));
  for (const side of [1, -1]) {
    const via = { lat: incident.lat + side * dx / length * offset / 111320,
      lng: incident.lng - side * dy / length * offset / 102000 };
    try {
      const shaped = [...stops.slice(0, through), via, ...stops.slice(through)];
      const [detour] = await routeCandidates(shaped, mode, env, { ...dependencies, through });
      if (!detour) continue;
      // The routing waypoint is internal. The public itinerary still has the original stops.
      const candidate = {
        ...detour, id: 'detour-1',
        waypoints: detour.waypoints.length === shaped.length
          ? detour.waypoints.filter((_, i) => i !== through) : detour.waypoints,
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
  let best, total = 0;
  for (let i = 1; i < path.length; i++) {
    const near = path[i - 1], adjacent = path[i];
    const dx = (adjacent[1] - near[1]) * 102000, dy = (adjacent[0] - near[0]) * 111320;
    const x = (point.lng - near[1]) * 102000, y = (point.lat - near[0]) * 111320;
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (length * length)));
    const gap = Math.hypot(x - dx * t, y - dy * t);
    if (!best || gap < best.gap) best = { near, adjacent, gap, at: total + length * t };
    total += length;
  }
  return best ? { ...best, fraction: best.at / total } : {};
}

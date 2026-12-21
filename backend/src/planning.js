import { createTrafficMatcher, estimateTraffic, rankRoutes } from '../../route-traffic-match.mjs';

const CELL_SIZE = 500;
const MAX_CONGESTION_AGE = 15 * 60_000;
const LOOKAHEAD = 24 * 60 * 60_000;
const TAIPEI = '臺北市';

// A local metre grid is adequate over Taipei and keeps corridor tests inexpensive.
const project = ([lat, lng]) => [(lng - 121.5) * 101_000, (lat - 25) * 111_195];
const onGrid = value => Math.floor(value / CELL_SIZE);
const cellKey = (x, y) => `${x}:${y}`;
const time = value => value == null ? NaN : +new Date(value);
const mix = (a, b, ratio) => [a[0] + ratio * (b[0] - a[0]), a[1] + ratio * (b[1] - a[1])];

function validPoint([lat, lng] = []) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function boundsOf(points) {
  const bounds = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
  for (const [x, y] of points) {
    bounds.west = Math.min(bounds.west, x);
    bounds.east = Math.max(bounds.east, x);
    bounds.south = Math.min(bounds.south, y);
    bounds.north = Math.max(bounds.north, y);
  }
  return bounds;
}

function overlap(a, b, buffer = 0) {
  return a.west <= b.east + buffer && a.east >= b.west - buffer
    && a.south <= b.north + buffer && a.north >= b.south - buffer;
}

function within([x, y], bounds, buffer = 0) {
  return x >= bounds.west - buffer && x <= bounds.east + buffer
    && y >= bounds.south - buffer && y <= bounds.north + buffer;
}

function makeIndex(path) {
  const points = path.map(project);
  const bounds = boundsOf(points);
  const cells = new Map();
  const segments = [];
  let progress = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const extent = boundsOf([a, b]);
    const segment = { a, b, dx, dy, length, progress, extent };
    for (let x = onGrid(extent.west); x <= onGrid(extent.east); x++) {
      for (let y = onGrid(extent.south); y <= onGrid(extent.north); y++) {
        const key = cellKey(x, y);
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(segment);
      }
    }
    segments.push(segment);
    progress += length;
  }
  return { points, bounds, cells, segments };
}

function nearest(index, point, radius, heading, bidirectional = false) {
  if (!within(point, index.bounds, radius)) return null;
  const [x, y] = point;
  let best = null;
  let limit = radius * radius;
  for (let gx = onGrid(x - radius); gx <= onGrid(x + radius); gx++) {
    for (let gy = onGrid(y - radius); gy <= onGrid(y + radius); gy++) {
      for (const segment of index.cells.get(cellKey(gx, gy)) ?? []) {
        const { a, dx, dy, length, progress } = segment;
        if (heading) {
          const cosine = (heading[0] * dx + heading[1] * dy) / length;
          if ((bidirectional ? Math.abs(cosine) : cosine) < .75) continue;
        }
        const ratio = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (length * length)));
        const ex = x - a[0] - ratio * dx;
        const ey = y - a[1] - ratio * dy;
        const distanceSquared = ex * ex + ey * ey;
        if (distanceSquared > limit) continue;
        limit = distanceSquared;
        best = { distance: Math.sqrt(distanceSquared), progress: progress + ratio * length };
      }
    }
  }
  return best;
}

function nearbyLineParts(index, line, radius, minimum, bidirectional = false) {
  if (line.length < 2) return [];
  const points = line.map(project);
  if (!overlap(index.bounds, boundsOf(points), radius)) return [];
  const matched = [];
  let group = [];
  let lengthInGroup = 0;

  function finish() {
    if (lengthInGroup >= minimum) matched.push(group);
    group = [];
    lengthInGroup = 0;
  }

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!overlap(index.bounds, boundsOf([a, b]), radius)) {
      finish();
      continue;
    }
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const steps = Math.ceil(length / 32);
    const heading = [dx / length, dy / length];
    for (let step = 0; step < steps; step++) {
      const middle = mix(a, b, (step + .5) / steps);
      if (!nearest(index, middle, radius, heading, bidirectional)) {
        finish();
        continue;
      }
      if (!group.length) group.push(mix(line[i - 1], line[i], step / steps));
      group.push(mix(line[i - 1], line[i], (step + 1) / steps));
      lengthInGroup += length / steps;
    }
  }
  finish();
  return matched;
}

function ringContains(ring, [x, y]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

function turn(a, b, c) {
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(cross) <= 1e-6 ? 0 : Math.sign(cross);
}

function segmentsCross(a, b, c, d) {
  return turn(a, b, c) * turn(a, b, d) <= 0 && turn(c, d, a) * turn(c, d, b) <= 0;
}

function polygonOverlaps(index, [outer, ...holes]) {
  if (!outer?.length || !overlap(index.bounds, boundsOf(outer))) return false;
  // The route is continuous. If it starts outside, it must cross a boundary to enter.
  if (ringContains(outer, index.points[0]) && !holes.some(ring => ringContains(ring, index.points[0]))) return true;
  for (const ring of [outer, ...holes]) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[j];
      const b = ring[i];
      const extent = boundsOf([a, b]);
      if (!overlap(index.bounds, extent)) continue;
      for (const segment of index.segments) {
        if (overlap(segment.extent, extent) && segmentsCross(segment.a, segment.b, a, b)) return true;
      }
    }
  }
  return false;
}

function toLatLng(position) {
  return Array.isArray(position) ? [position[1], position[0]] : [];
}

function prepareGeometry(value) {
  const geo = value?.type === 'Feature' ? value.geometry : value;
  const { type, coordinates } = geo ?? {};
  if (!Array.isArray(coordinates)) return null;
  if (type === 'Point' || type === 'MultiPoint') {
    const items = type === 'Point' ? [coordinates] : coordinates;
    return { points: items.map(toLatLng).filter(validPoint).map(project) };
  }
  if (type === 'LineString' || type === 'MultiLineString') {
    const items = type === 'LineString' ? [coordinates] : coordinates;
    return { lines: items.filter(Array.isArray).map(line => line.map(toLatLng)).filter(line => line.length >= 2 && line.every(validPoint)) };
  }
  if (type === 'Polygon' || type === 'MultiPolygon') {
    const items = type === 'Polygon' ? [coordinates] : coordinates;
    const polygons = items.filter(Array.isArray).map(polygon => polygon.filter(Array.isArray).map(ring => ring.map(toLatLng)))
      .filter(polygon => polygon.length > 0 && polygon.every(ring => ring.length >= 4 && ring.every(validPoint)))
      .map(polygon => polygon.map(ring => ring.map(project)));
    return { polygons };
  }
  return null;
}

function geometryHits(index, geometry, radius) {
  if (geometry.points) return geometry.points.some(point => nearest(index, point, radius));
  if (geometry.lines) return geometry.lines.some(line => nearbyLineParts(index, line, radius, 12, true).length);
  return geometry.polygons.some(polygon => polygonOverlaps(index, polygon));
}

function activeAt(item, at) {
  const start = time(item.startsAt);
  const end = time(item.endsAt);
  return (item.startsAt == null || start <= at) && (item.endsAt == null || at < end);
}

function asDistrict(value) {
  return typeof value === 'string' ? value.trim().replaceAll('台', '臺').replace(/^臺北市(?=.+區$)/, '') : '';
}

function routeDistricts(path, stops, districtForPoint) {
  const names = new Set();
  let covered = true;
  if (!districtForPoint) return { names, covered };
  function add(lat, lng) {
    const name = asDistrict(districtForPoint(lat, lng));
    if (name && name !== TAIPEI) names.add(name);
    else if (!name) covered = false;
  }
  add(...path[0]);
  let remaining = 160;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const distance = Math.hypot((b[0] - a[0]) * 111_195, (b[1] - a[1]) * 101_000);
    for (; remaining <= distance; remaining += 160) add(...mix(a, b, remaining / distance));
    remaining -= distance;
  }
  add(...path.at(-1));
  for (const stop of stops) if (validPoint([stop.lat, stop.lng])) add(stop.lat, stop.lng);
  return { names, covered };
}

function alertHits(index, districts, item, geometry) {
  if (geometry) return geometryHits(index, geometry, 15);
  return (item.areas ?? []).some(area => {
    const name = asDistrict(area);
    return name === TAIPEI ? districts.size > 0 : districts.has(name);
  });
}

function incidentHits(index, item, geometry) {
  const isPreciseObstacle = item.mustAvoid && (item.type === 'closure' || item.type === 'flood');
  const radius = isPreciseObstacle ? Math.min(120, item.radiusM > 0 ? item.radiusM : 25) : 70;
  if (geometry) return geometryHits(index, geometry, radius);
  const point = [item.lat, item.lng];
  return validPoint(point) && Boolean(nearest(index, project(point), radius));
}

function isObstacle(item) {
  return item.mustAvoid === true && (item.type === 'closure' || item.type === 'flood');
}

function routeCameras(index, cameras) {
  const matches = [];
  for (const item of cameras) {
    const point = [item.lat, item.lng];
    if (!validPoint(point)) continue;
    const hit = nearest(index, project(point), 600);
    if (hit) matches.push({ item, ...hit });
  }
  matches.sort((a, b) => a.distance - b.distance);
  return matches.slice(0, 12).sort((a, b) => a.progress - b.progress)
    .map(({ item, distance }) => ({ ...item, distanceM: Math.round(distance) }));
}

function isFreshTraffic(item, checkedAt) {
  const age = checkedAt - time(item.observedAt);
  return age >= -120_000 && age <= MAX_CONGESTION_AGE;
}

function routeForecast(forecast, districts, at, checkedAt) {
  if (!districts.size) return { baseline: null };
  const latest = checkedAt + LOOKAHEAD;
  const rows = forecast.map(item => ({
    district: asDistrict(item.district), start: time(item.startsAt), end: time(item.endsAt), probability: item.probability,
  })).filter(row => districts.has(row.district) && row.start <= latest && row.end > checkedAt
    && Number.isFinite(row.probability) && row.probability >= 0 && row.probability <= 100);
  function probabilityAt(instant) {
    const probabilities = new Map();
    for (const row of rows) {
      if (row.start <= instant && instant < row.end) {
        probabilities.set(row.district, Math.max(probabilities.get(row.district) ?? 0, row.probability));
      }
    }
    return probabilities.size === districts.size ? Math.max(...probabilities.values()) : null;
  }
  const times = new Set(rows.map(row => row.start).filter(start => checkedAt <= start && start <= latest && start !== at));
  return { baseline: probabilityAt(at), times, probabilityAt };
}

function timeSuggestions(route, at) {
  const { baseline, times, probabilityAt } = route.forecast;
  if (baseline === null || baseline === 0) return [];
  let best = null;
  for (const instant of times) {
    if (route.alerts.some(alert => activeAt(alert, instant))
      || route.incidents.some(incident => isObstacle(incident) && activeAt(incident, instant))) continue;
    const probability = probabilityAt(instant);
    if (probability === null || probability >= baseline) continue;
    if (!best || probability < best.probability || (probability === best.probability && Math.abs(instant - at) < Math.abs(best.instant - at))) {
      best = { instant, probability };
    }
  }
  return best ? [{
    type: 'departure_time', departureAt: new Date(best.instant).toISOString(), probability: best.probability,
    reason: `沿途行政區的預報最高降雨機率由 ${baseline}% 降至 ${best.probability}%。出發前可再次查詢最新警示。`,
  }] : [];
}

// Only probe a bypass when a specific affected stretch can be located.
// The probe is a routing hint. Its entire path is scored again before use.
export function detourTarget(route, stops, useCurrentTraffic = true) {
  if (route.blocked) return route.incidents.find(isObstacle);
  for (const alert of route.alerts) {
    if (alert.type !== 'rain' && alert.type !== 'flood') continue;
    const geometry = prepareGeometry(alert.geometry);
    if (geometry?.points?.length === 1) {
      const [[x, y]] = geometry.points;
      return { lat: y / 111195 + 25, lng: x / 101000 + 121.5 };
    }
    if (!geometry?.polygons?.length) continue;
    const affected = point => geometry.polygons.some(([outer, ...holes]) =>
      ringContains(outer, point) && !holes.some(ring => ringContains(ring, point)));
    // Driving around an alert that covers the origin or destination is impossible.
    if (stops.some(p => affected(project([p.lat, p.lng])))) continue;
    const sample = [];
    for (let i = 1; i < route.path.length; i += Math.max(1, Math.ceil(route.path.length / 64))) {
      if (affected(project(route.path[i]))) sample.push(route.path[i]);
    }
    if (sample.length) {
      const [lat, lng] = sample[Math.floor(sample.length / 2)];
      return { lat, lng, radiusM: 450 };
    }
  }
  if (!useCurrentTraffic || !(route.congestionMeters > 0)) return null;
  const affected = route.traffic.filter(item => item.level >= 4 || item.speed === 0).flatMap(item => item.paths);
  let target, longest = 0;
  for (const path of affected) {
    const [x, y] = project(path[0]);
    const [u, v] = project(path.at(-1));
    const length = Math.hypot(u - x, v - y);
    if (length <= longest) continue;
    longest = length;
    const [lat, lng] = path.length === 2 ? mix(path[0], path[1], .5) : path[Math.floor(path.length / 2)];
    target = { lat, lng };
  }
  return target;
}

export function analyzeRoutes({
  routes = [], traffic = [], incidents = [], cameras = [], alerts = [], forecast = [], stops = [], departureAt, now, districtForPoint, mode = 'driving',
}) {
  const checkedAt = time(now);
  const at = time(departureAt);
  const useCurrentTraffic = mode === 'driving' && Math.abs(at - checkedAt) <= 60_000;
  const freshTraffic = mode === 'driving' ? traffic.filter(item => isFreshTraffic(item, checkedAt)) : [];
  const alertAreas = alerts.map(item => ({ item, geometry: prepareGeometry(item.geometry) }));
  const incidentAreas = incidents.map(item => ({ item, geometry: prepareGeometry(item.geometry) }));
  const routeContext = routes.map(route => {
    const index = makeIndex(route.path);
    const { names: districts, covered } = routeDistricts(route.path, stops, districtForPoint);
    const prediction = covered ? routeForecast(forecast, districts, at, checkedAt) : { baseline: null };
    const allIncidents = incidentAreas.filter(({ item, geometry }) => incidentHits(index, item, geometry)).map(({ item }) => item);
    const allAlerts = alertAreas.filter(({ item, geometry }) => alertHits(index, districts, item, geometry)).map(({ item }) => item);
    const incidentHitsAtDeparture = allIncidents.filter(item => activeAt(item, at));
    const alertHitsAtDeparture = allAlerts.filter(item => activeAt(item, at));
    const trafficHits = [];
    if (freshTraffic.length) {
      const matchTraffic = createTrafficMatcher(route.path);
      for (const item of freshTraffic) {
        const paths = matchTraffic(item.paths);
        if (paths.length) trafficHits.push({ ...item, paths });
      }
    }
    const obstacle = incidentHitsAtDeparture.find(isObstacle);
    return {
      forecast: prediction, incidents: allIncidents, alerts: allAlerts,
      route: {
        ...route, blocked: Boolean(obstacle), ...estimateTraffic(route, trafficHits, useCurrentTraffic),
        rainProbability: prediction.baseline, weatherCoverage: covered,
        reason: obstacle ? `須避開官方通報路段（${obstacle.title}）。` : '可比較的候選路線。',
        traffic: trafficHits, trafficAligned: true,
        incidents: incidentHitsAtDeparture, cameras: routeCameras(index, cameras), alerts: alertHitsAtDeparture,
      },
    };
  });
  const results = routeContext.map(({ route }) => route);
  const { recommendedIndex, reason } = rankRoutes(results, useCurrentTraffic);
  if (recommendedIndex !== null) results[recommendedIndex].reason = reason;
  const selected = routeContext[recommendedIndex ?? 0];
  return {
    routes: results, recommendedIndex,
    suggestions: selected ? timeSuggestions(selected, at) : [],
  };
}

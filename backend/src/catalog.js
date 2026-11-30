import boundaries from './taipei-districts.json' with { type: 'json' };
import trafficCatalog from '../../route-traffic.json' with { type: 'json' };
import cameraCatalog from '../../route-cameras.json' with { type: 'json' };

const districts = boundaries.map(district => {
  const polygons = district.geometry.type === 'Polygon' ? [district.geometry.coordinates] : district.geometry.coordinates;
  const bounds = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const polygon of polygons) for (const [lng, lat] of polygon[0]) {
    bounds.west = Math.min(bounds.west, lng);
    bounds.east = Math.max(bounds.east, lng);
    bounds.south = Math.min(bounds.south, lat);
    bounds.north = Math.max(bounds.north, lat);
  }
  return { ...district, polygons, bounds };
});

export function inBounds(lat, lng, box) {
  return !box || (lng >= box.west && lng <= box.east && lat >= box.south && lat <= box.north);
}

function inRing(x, y, ring) {
  let intersects = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) intersects = !intersects;
  }
  return intersects;
}

export function districtForPoint(lat, lng) {
  for (const { name, bounds, polygons } of districts) {
    if (inBounds(lat, lng, bounds) && polygons.some(([outer, ...holes]) =>
      inRing(lng, lat, outer) && !holes.some(ring => inRing(lng, lat, ring)))) return name;
  }
  return null;
}

export function scopeAlerts(items) {
  return items.map(alert => {
    if (alert.geometry && ['Polygon', 'MultiPolygon'].includes(alert.geometry.type)) return alert;
    const areas = (alert.areas ?? []).map(value => String(value).replaceAll('台', '臺').trim());
    const allTaipei = areas.includes('臺北市');
    const named = districts.filter(({ name, code }) => areas.some(area =>
      area === name || area === code || area === '臺北市' + name));
    const relevant = allTaipei ? districts : named;
    if (!relevant.length) return alert;
    return {
      ...alert,
      geometry: { type: 'MultiPolygon', coordinates: relevant.flatMap(district => district.polygons) },
      geometrySource: '國家災害防救科技中心行政區界線',
    };
  });
}

function decodePath(value) {
  const path = [];
  let at = 0;
  let lat = 0;
  let lng = 0;
  function delta() {
    let sum = 0;
    let shift = 0;
    let part;
    do {
      part = value.charCodeAt(at++) - 63;
      sum |= (part & 31) << shift;
      shift += 5;
    } while (part >= 32 && at < value.length);
    return sum & 1 ? ~(sum >> 1) : sum >> 1;
  }
  while (at < value.length) {
    lat += delta();
    lng += delta();
    path.push([lat / 100000, lng / 100000]);
  }
  return path;
}

const sectionCache = new Map();

export function attachTraffic(items) {
  return items.flatMap(item => {
    const id = String(item.id);
    const catalog = trafficCatalog.taipei[id];
    if (!catalog) return [];
    let section = sectionCache.get(id);
    if (!section) {
      const [name, direction, paths] = catalog;
      section = { name, direction, paths: paths.map(decodePath) };
      sectionCache.set(id, section);
    }
    return [{ ...item, ...section }];
  });
}

let cityCameras;
export function cameraData() {
  const source = cameraCatalog.sources.taipei;
  cityCameras ??= cameraCatalog.cameras.filter(row => row[0] === 'taipei')
    .map(([, id, name, lat, lng, prefix, suffix]) => ({
      id, name, lat, lng, url: cameraCatalog.streamPrefixes[prefix] + suffix,
      source: source.name, linkOnly: true,
    }));
  return { status: 'ok', source: source.name, updatedAt: source.capturedAt ?? null, items: cityCameras };
}

export function issueInBounds(item, bounds) {
  if (!bounds) return true;
  if (Number.isFinite(item.lat) && Number.isFinite(item.lng) && inBounds(item.lat, item.lng, bounds)) return true;
  const coordinates = item.geometry?.coordinates;
  if (!coordinates) return false;
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  function collect(value) {
    if (Number.isFinite(value?.[0]) && Number.isFinite(value?.[1])) {
      west = Math.min(west, value[0]);
      east = Math.max(east, value[0]);
      south = Math.min(south, value[1]);
      north = Math.max(north, value[1]);
    } else if (Array.isArray(value)) for (const child of value) collect(child);
  }
  collect(coordinates);
  return west <= bounds.east && east >= bounds.west && south <= bounds.north && north >= bounds.south;
}

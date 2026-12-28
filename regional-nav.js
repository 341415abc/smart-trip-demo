'use strict';

const regionalNav = (() => {
  const matcher = () => import('./route-traffic-match.mjs?v=nav1');
  const minute = 60_000;

  // Roads and route paths use [lat, lng]. Warning polygons are GeoJSON [lng, lat].
  function bounds(line) {
    let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
    for (const [x, y] of line) {
      left = Math.min(left, x); right = Math.max(right, x);
      bottom = Math.min(bottom, y); top = Math.max(top, y);
    }
    return { left, right, bottom, top };
  }

  function overlaps(a, b, margin = 0) {
    return a.left <= b.right + margin && a.right >= b.left - margin
      && a.bottom <= b.top + margin && a.top >= b.bottom - margin;
  }

  function polygons(feature) {
    const shape = feature?.geometry;
    const parts = shape?.type === 'Polygon' ? [shape.coordinates]
      : shape?.type === 'MultiPolygon' ? shape.coordinates : null;
    return Array.isArray(parts) ? parts.filter(p => Array.isArray(p) && p.length
      && p.every(r => Array.isArray(r) && r.length >= 4
        && r.every(v => Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1])))) : [];
  }

  function contains(ring, [x, y]) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [a, b] = ring[i], [c, d] = ring[j];
      if ((b > y) !== (d > y) && x < (c - a) * (y - b) / (d - b) + a) inside = !inside;
    }
    return inside;
  }

  const side = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

  // Check segment crossings too. A narrow warning can fall between two route vertices.
  function intersects(path, feature) {
    const areas = polygons(feature);
    if (!areas.length || !path?.length) return false;
    const points = path.map(([lat, lng]) => [lng, lat]);
    const extent = bounds(points);
    return areas.some(([outer, ...holes]) => {
      if (!overlaps(extent, bounds(outer))) return false;
      if (contains(outer, points[0]) && !holes.some(h => contains(h, points[0]))) return true;
      for (const ring of [outer, ...holes]) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j], b = ring[i];
          const edge = bounds([a, b]);
          if (!overlaps(extent, edge)) continue;
          for (let k = 1; k < points.length; k++) {
            const c = points[k - 1], d = points[k];
            if (Math.max(c[0], d[0]) < edge.left || Math.min(c[0], d[0]) > edge.right
              || Math.max(c[1], d[1]) < edge.bottom || Math.min(c[1], d[1]) > edge.top) continue;
            if (side(a, b, c) * side(a, b, d) <= 0
              && side(c, d, a) * side(c, d, b) <= 0) return true;
          }
        }
      }
      return false;
    });
  }

  // One deadline covers all sources. None of the shared fetches may be cancelled
  // on behalf of an individual route, and no late response can change the ranking.
  async function snapshot(driving, signal, timeout) {
    if (signal?.aborted) throw signal.reason || new DOMException('操作已取消', 'AbortError');
    const sources = { traffic: null, rain: null, tools: null };
    let timer, cancel;
    const limit = new Promise((resolve, reject) => {
      timer = setTimeout(resolve, timeout);
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    const load = async (name, get) => { sources[name] = await get(); };
    const pending = Promise.allSettled([
      load('tools', matcher), load('rain', () => liveRain.load()),
      ...(driving ? [load('traffic', () => liveTraffic.load(true))] : []),
    ]);
    try {
      await Promise.race([limit, pending]);
      return { ...sources };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  function aligned(path, sections, tools) {
    if (!sections.length || !tools) return [];
    const extent = bounds(path);
    const match = tools.createTrafficMatcher(path);
    const hits = [];
    for (const section of sections) {
      // Skip distant sections before the expensive direction and distance tests.
      if (!section.paths?.some(line => overlaps(extent, bounds(line), .00025))) continue;
      const paths = match(section.paths);
      if (paths.length) hits.push({ ...section, paths });
    }
    return hits;
  }

  async function assess(routes, mode, signal, departureAt = null, timeout = 4500) {
    const driving = mode === 'driving';
    const { traffic, rain, tools: module } = await snapshot(driving, signal, timeout);
    const tools = module?.estimateTraffic && module?.rankRoutes ? module : null;
    if (signal?.aborted) throw signal.reason || new DOMException('操作已取消', 'AbortError');
    const now = Date.now();
    const at = departureAt ? Date.parse(departureAt) : now;
    const current = Math.abs(at - now) <= minute;
    const notes = [];
    const rows = Array.isArray(traffic?.feeds) ? traffic.feeds.flatMap(group => group?.sections || []) : [];
    const fresh = rows.filter(row => {
      const age = now - Date.parse(row?.observedAt);
      return age >= -2 * minute && age <= 15 * minute;
    });
    if (driving && !current) notes.push('預約行程不以目前車速估算。');
    else if (driving && (!tools || !traffic)) notes.push('路況暫無法確認，採路網估時。');
    else if (driving && !fresh.length) notes.push(rows.length ? '路況時間異常或已過期。' : '目前缺少有效車速觀測。');
    else if (driving && traffic.errors?.length) notes.push('部分路況來源缺測。');

    const age = now - Date.parse(rain?.issuedAt);
    const validRain = rain && Array.isArray(rain.alerts) && age >= -10 * minute && age <= 1440 * minute;
    const active = validRain ? rain.alerts.filter(item => Date.parse(item?.from) <= at && at < Date.parse(item?.to)) : [];
    // A county reference for an unspecified district is not an affected polygon.
    const confirmed = [], uncertain = [];
    for (const a of active) (polygons(a.feature).length ? confirmed : uncertain).push(a);
    if (!validRain) notes.push(rain ? '豪大雨資料時間或內容待確認。' : '豪大雨特報暫無法取得。');
    else if (uncertain.length) notes.push('有特報缺少確切範圍，請查閱公告。');
    if (!current) notes.push('僅比對已發布且出發時有效的特報。');

    const comparisons = routes.map(route => {
      const alerts = confirmed.filter(a => intersects(route.path, a.feature));
      const weatherCoverage = Boolean(validRain) && !uncertain.some(a =>
        !polygons(a.referenceFeature).length || intersects(route.path, a.referenceFeature));
      const hits = current && driving ? aligned(route.path, fresh, tools) : [];
      const estimate = tools?.estimateTraffic(route, hits, current && driving);
      return {
        ...route, ...estimate, weatherCoverage, alerts: alerts.map(a => ({ ...a, type: 'rain' })),
        estimatedDuration: estimate?.estimatedDuration ?? route.duration,
        trafficDelay: estimate?.trafficDelay ?? null,
      };
    });
    const { recommendedIndex, reason } = tools?.rankRoutes(comparisons, current && driving)
      ?? { recommendedIndex: routes.findIndex(r => !r.blocked), reason: '暫時無法比較候選路線。' };
    const hasMatches = comparisons.some(r => r.trafficCoverage > 0);
    if (current && driving && fresh.length && tools && !hasMatches) {
      notes.push('沿途未比對到同向路況，採路網估時。');
    }

    if (signal?.aborted) throw signal.reason || new DOMException('操作已取消', 'AbortError');
    routes.forEach((route, index) => {
      const data = comparisons[index];
      route.regionalDelay = data.trafficDelay;
      if (data.trafficDelay !== null) route.estimatedDuration = data.estimatedDuration;
      else delete route.estimatedDuration;
      route.regionalWarnings = [...new Set(data.alerts.map(a => [a.area, a.name].filter(Boolean).join(' ')))];
      if (data.congestionMeters > 0) route.regionalWarnings.push('沿途有嚴重壅塞或零速觀測');
      const notes = [];
      if (index === recommendedIndex && routes.length > 1 && reason) notes.push(reason);
      if (hasMatches) {
        if (!data.trafficCoverage) notes.push('此路線無同向觀測，無法判斷壅塞。');
        else if (data.trafficDelay !== null) {
          const coverage = Math.min(100, Math.floor(100 * data.speedCoverage));
          notes.push('同向車速涵蓋' + (coverage ? '約 ' + coverage : '不到 1')
            + (coverage < 100 ? '%，其餘依路網估時。' : '%。'));
        } else notes.push('此路線沒有足以估算延遲的車速。');
      }
      route.reason = notes.join('');
    });
    return { recommendedIndex, summary: notes.join(''), traffic, rain: validRain ? rain : null };
  }

  return { assess, intersects };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = regionalNav;

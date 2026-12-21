const CELL_METERS = 160;
const MAX_OFFSET_METERS = 16;
const SAMPLE_METERS = 18;
const MIN_SPAN_METERS = 45;
const MIN_DIRECTION_COSINE = .86;
const MAX_JOIN_GAP_METERS = 7;
const METERS_PER_DEGREE = 111195;

const cell = value => Math.floor(value / CELL_METERS);
const key = (x, y) => `${x}:${y}`;
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const validPoint = point => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]);

export function createTrafficMatcher(path) {
  if (!Array.isArray(path) || path.length < 2 || !path.every(validPoint)) return () => [];
  const longitudeScale = METERS_PER_DEGREE * Math.cos(path[0][0] * Math.PI / 180);
  const project = ([lat, lng]) => [lng * longitudeScale, lat * METERS_PER_DEGREE];
  const points = path.map(project);
  const cells = new Map();
  let progress = 0;

  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1];
    const end = points[i];
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const segment = { i, start, dx, dy, length, progress };
    for (let x = cell(Math.min(start[0], end[0])); x <= cell(Math.max(start[0], end[0])); x++) {
      for (let y = cell(Math.min(start[1], end[1])); y <= cell(Math.max(start[1], end[1])); y++) {
        const gridKey = key(x, y);
        if (!cells.has(gridKey)) cells.set(gridKey, []);
        cells.get(gridKey).push(segment);
      }
    }
    progress += length;
  }

  function nearest([x, y], ux, uy) {
    let best;
    let limit = MAX_OFFSET_METERS ** 2;
    for (let gx = cell(x - MAX_OFFSET_METERS); gx <= cell(x + MAX_OFFSET_METERS); gx++) {
      for (let gy = cell(y - MAX_OFFSET_METERS); gy <= cell(y + MAX_OFFSET_METERS); gy++) {
        for (const segment of cells.get(key(gx, gy)) ?? []) {
          const { i, start, dx, dy, length } = segment;
          if ((ux * dx + uy * dy) / length < MIN_DIRECTION_COSINE) continue;
          const a = x - start[0];
          const b = y - start[1];
          const fraction = Math.max(0, Math.min(1, (a * dx + b * dy) / (length * length)));
          const distance = (a - fraction * dx) ** 2 + (b - fraction * dy) ** 2;
          if (distance > limit) continue;
          limit = distance;
          best = { i, fraction, progress: segment.progress + fraction * length };
        }
      }
    }
    return best;
  }

  return function matchTrafficPaths(paths) {
    const aligned = [];
    const ranges = [];
    for (const line of paths ?? []) {
      if (!Array.isArray(line) || line.length < 2 || !line.every(validPoint)) continue;
      const source = line.map(project);
      let first;
      let last;

      function finish() {
        if (first && last.progress - first.progress >= MIN_SPAN_METERS) {
          ranges.push([first.progress, last.progress]);
          aligned.push([
            mix(path[first.i - 1], path[first.i], first.fraction),
            ...path.slice(first.i, last.i),
            mix(path[last.i - 1], path[last.i], last.fraction),
          ]);
        }
        first = last = undefined;
      }

      for (let i = 1; i < source.length; i++) {
        const start = source[i - 1];
        const end = source[i];
        const dx = end[0] - start[0];
        const dy = end[1] - start[1];
        const length = Math.hypot(dx, dy);
        if (!length) continue;
        const steps = Math.ceil(length / SAMPLE_METERS);
        const sample = length / steps;
        const ux = dx / length;
        const uy = dy / length;
        let previous = nearest(start, ux, uy);
        for (let step = 1; step <= steps; step++) {
          const next = nearest(mix(start, end, step / steps), ux, uy);
          const offset = previous && next ? next.progress - previous.progress : 0;
          if (offset < sample * .45 || offset > sample * 1.6
            || !nearest(mix(start, end, (step - .5) / steps), ux, uy)) {
            finish();
          } else {
            if (last && Math.abs(previous.progress - last.progress) > MAX_JOIN_GAP_METERS) finish();
            first ??= previous;
            if (!last || next.progress > last.progress) last = next;
          }
          previous = next;
        }
      }
      finish();
    }
    if (ranges.length) matchedRanges.set(aligned, { ranges, total: progress });
    return aligned;
  };
}

// Aligned paths already have precise route offsets at match time. Keep those
// offsets private so the API and map continue receiving plain coordinate arrays.
const matchedRanges = new WeakMap();
const TIE_SECONDS = 180;

export function estimateTraffic(route, trafficHits, useCurrentTraffic = true) {
  const events = [];
  let congestionCount = 0;
  let length = route.distance;
  for (const item of trafficHits) {
    const match = matchedRanges.get(item.paths);
    if (!match) continue;
    if (!(length > 0)) length = match.total;
    const speed = Number.isFinite(item.speed) && item.speed >= 0 && item.speed <= 200 ? item.speed : null;
    const level = Number.isInteger(item.level) && item.level >= 1 && item.level <= 5 ? item.level : null;
    if (speed === null && level === null) continue;
    const severe = level >= 4 || speed === 0;
    if (severe) congestionCount++;
    for (const [start, end] of match.ranges) {
      const span = { speed, severe, graded: level !== null || speed === 0, time: +new Date(item.observedAt) || 0 };
      events.push({ at: start / match.total, span, begin: true }, { at: end / match.total, span, begin: false });
    }
  }

  // Sweep each covered interval once. Prefer the newest overlapping observation
  // and never turn missing, zero or faster-than-baseline speeds into time savings.
  events.sort((a, b) => a.at - b.at);
  const active = new Set();
  let previous = 0, trafficCoverage = 0, speedCoverage = 0, levelCoverage = 0, delay = 0, congested = 0;
  for (const { at, span, begin } of events) {
    const fraction = at - previous;
    if (fraction > 0 && active.size) {
      let hit;
      for (const report of active) {
        if (!hit || report.time > hit.time || (report.time === hit.time &&
          (Number(report.severe) > Number(hit.severe) || (report.severe === hit.severe &&
            (report.speed ?? Infinity) < (hit.speed ?? Infinity))))) hit = report;
      }
      trafficCoverage += fraction;
      if (hit.graded) levelCoverage += fraction;
      if (hit.severe) congested += fraction * length;
      if (hit.speed > 0) {
        speedCoverage += fraction;
        delay += fraction * Math.max(0, length * 3.6 / hit.speed - route.duration);
      }
    }
    if (begin) active.add(span);
    else active.delete(span);
    previous = at;
  }
  const trafficDelay = useCurrentTraffic && speedCoverage > 0 ? Math.round(delay) : null;
  return {
    estimatedDuration: route.duration + (trafficDelay ?? 0), trafficDelay, congestionCount,
    congestionMeters: levelCoverage > 0 ? Math.round(congested) : null,
    trafficCoverage: Math.min(1, trafficCoverage), speedCoverage: Math.min(1, speedCoverage), levelCoverage: Math.min(1, levelCoverage),
  };
}

const warningNames = { flood: '淹水警戒', rain: '大雨或豪雨特報', typhoon: '颱風警報' };
const warningList = types => [...types].map(type => warningNames[type] || '氣象警示').join('、');

// Only prefer a detour for congestion when its observed share or observed
// distance is at least as good as the baseline's. No observation is not a green road.
function comparableCoverage(route, base, key) {
  return route[key] > 0 && (route[key] >= base[key] ||
    Math.round(route[key] * route.distance) >= Math.round(base[key] * base.distance));
}

export function rankRoutes(routes, useCurrentTraffic = true) {
  const open = routes.map((route, index) => ({
    route, index, hazards: new Set((route.alerts ?? []).map(alert => alert.type)),
  })).filter(item => !item.route.blocked).sort((a, b) => a.route.duration - b.route.duration);
  if (!open.length) return { recommendedIndex: null, reason: '所有候選路線都有需避開的通報。' };

  // Remove routes with additional active alerts only if another candidate
  // avoids them without adding a different category of warning.
  const candidates = open.filter(item => !open.some(other =>
    other.route.weatherCoverage !== false && other.hazards.size < item.hazards.size &&
    [...other.hazards].every(type => item.hazards.has(type))));
  const baseline = candidates[0];
  let best = baseline;
  const eta = item => item.route.estimatedDuration ?? item.route.duration;
  if (useCurrentTraffic) {
    for (const item of candidates) {
      if (eta(item) < eta(best) && comparableCoverage(item.route, baseline.route, 'speedCoverage')) best = item;
    }
  }
  const quickest = best;
  const close = candidates.filter(item => eta(item) <= eta(quickest) + TIE_SECONDS).sort((a, b) => eta(a) - eta(b));
  if (useCurrentTraffic && best.route.congestionMeters > 0) {
    for (const item of close) {
      if (item.route.congestionMeters !== null && item.route.congestionMeters < best.route.congestionMeters
        && comparableCoverage(item.route, quickest.route, 'levelCoverage')) best = item;
    }
  }
  const beforeRain = best;
  if (Number.isFinite(best.route.rainProbability)) {
    for (const item of close) {
      if (!Number.isFinite(item.route.rainProbability) || item.route.rainProbability >= best.route.rainProbability) continue;
      // A lower forecast probability must not undo a known traffic advantage.
      if (useCurrentTraffic && [['congestionMeters', 'levelCoverage'], ['trafficDelay', 'speedCoverage']].some(([metric, coverage]) => {
        const value = beforeRain.route[metric];
        if (value == null) return item.route[metric] > 0;
        return item.route[metric] == null || item.route[metric] > value || !comparableCoverage(item.route, beforeRain.route, coverage);
      })) continue;
      best = item;
    }
  }

  const reasons = [];
  if (open.length < routes.length) reasons.push('已排除有封路或道路淹水通報的路線。');
  const avoided = [...open[0].hazards].filter(type => !best.hazards.has(type));
  if (avoided.length && best.route.weatherCoverage !== false) reasons.push('這條路線未穿越較快路線上的' + warningList(avoided) + '範圍。');
  if (best.hazards.size) reasons.push('沿途仍有' + warningList(best.hazards) + '，請留意官方警示及管制。');
  if (beforeRain !== best) reasons.push('行程時間相近，沿途行政區最高降雨機率較低（' + best.route.rainProbability + '%）。');
  else if (best !== quickest) reasons.push('時間差在 3 分鐘內，觀測到的嚴重壅塞路段較短。');
  else if (best !== baseline) reasons.push('依同向路段車速估計，繞行可減少壅塞延遲。');
  else if (!reasons.length && candidates.length > 1) reasons.push(useCurrentTraffic && candidates.some(item => eta(item) < eta(best))
    ? '替代路線的車速資料不足，沿用路網估時較短的路線。' : '比對可用資料後，預估行程時間最短。');
  if (best.route.weatherCoverage === false) reasons.push('部分路段超出氣象比對範圍。');
  if (useCurrentTraffic && best.route.trafficDelay > 0) reasons.push('依已量測車速估算，可能增加約 ' + Math.ceil(best.route.trafficDelay / 60) + ' 分鐘。');
  return { recommendedIndex: best.index, reason: reasons.join('') || '目前只有這條候選路線。' };
}

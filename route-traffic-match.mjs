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
    for (const line of paths ?? []) {
      if (!Array.isArray(line) || line.length < 2 || !line.every(validPoint)) continue;
      const source = line.map(project);
      let first;
      let last;

      function finish() {
        if (first && last.progress - first.progress >= MIN_SPAN_METERS) {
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
    return aligned;
  };
}

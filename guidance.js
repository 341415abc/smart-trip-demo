'use strict';

const guideMath = (() => {
  const north = 111195;
  const east = lat => north * Math.cos(lat * Math.PI / 180);
  function measure(a, b) {
    return Math.hypot((a.lat - b.lat) * north, (a.lng - b.lng) * east(b.lat));
  }

  // Scale cumulative polyline lengths to OSRM's manoeuvre distances.
  function line(route) {
    let total = 0;
    const segments = [];
    for (let i = 1; i < route.path.length; i++) {
      const [lat, lng] = route.path[i - 1], [endLat, endLng] = route.path[i];
      const scale = east(lat);
      const dx = (endLng - lng) * scale, dy = (endLat - lat) * north;
      const length = Math.hypot(dx, dy);
      if (!length) continue;
      segments.push({ lat, lng, dx, dy, scale, length, start: total });
      total += length;
    }
    if (!total || !route.distance) return null;
    return { segments, ratio: route.distance / total };
  }

  function project(track, position, previous, maxForward = Infinity) {
    let best;
    for (const s of track.segments) {
      const x = (position.lng - s.lng) * s.scale, y = (position.lat - s.lat) * north;
      const t = Math.max(0, Math.min(1, (x * s.dx + y * s.dy) / (s.length * s.length)));
      const gap = Math.hypot(x - s.dx * t, y - s.dy * t);
      const at = (s.start + s.length * t) * track.ratio;
      const delta = at - (previous ?? 0);
      // Prefer the current branch at crossings and reject implausible jumps.
      if (previous != null && (delta < -65 || delta > maxForward)) continue;
      const cost = gap + Math.min(12, Math.abs(delta) * .035);
      if (!best || cost < best.cost) best = { at, gap, cost };
    }
    return best || { at: previous ?? 0, gap: Infinity };
  }
  function instructions(route, points) {
    const directions = {
      'sharp left': '向左急轉', 'sharp right': '向右急轉', 'slight left': '往左前方',
      'slight right': '往右前方', left: '左轉', right: '右轉', uturn: '迴轉', straight: '直行',
    };
    return (route.steps || []).flatMap(step => {
      const { type, name, modifier, exit } = step;
      const left = modifier?.includes('left'), right = modifier?.includes('right');
      const side = left ? '左' : right ? '右' : '';
      let glyph = modifier === 'uturn' ? '↶' : side ? (left ? '↰' : '↱') : '↑';
      let hint = directions[modifier] || '依路線前進';
      if (type === 'depart') return [];
      if (type === 'arrive') {
        const final = step.leg === points.length - 2;
        return [{ ...step, glyph: final ? '⚑' : '●', text: (final ? '抵達' : '途經') + points[step.leg + 1].name }];
      }
      if (['new name', 'notification'].includes(type) && (!side || modifier === 'straight')) return [];
      if (['roundabout', 'rotary', 'roundabout turn'].includes(type)) {
        glyph = '⟳';
        hint = exit ? '進入圓環，從第 ' + exit + ' 個出口離開' : '進入圓環';
      } else if (['exit roundabout', 'exit rotary'].includes(type)) hint = '離開圓環';
      else if (type === 'merge') hint = (side ? '向' + side : '') + '匯入車道';
      else if (type === 'fork') hint = side ? '岔路靠' + side : '在岔路依指示前進';
      else if (type === 'on ramp' || type === 'off ramp') hint = (side ? '靠' + side : '') + (type === 'on ramp' ? '上匝道' : '下匝道');
      else if (type === 'end of road') hint = '路口盡頭' + hint;
      else if (type === 'continue' && modifier === 'straight') return [];
      return [{ ...step, glyph, text: hint + (name ? ' · ' + name : '') }];
    });
  }
  function remaining(points, route, progress, here, passed) {
    let count = passed;
    const arrivals = route.steps.filter(s => s.type === 'arrive');
    while (count < points.length - 2) {
      const stop = arrivals[count];
      if (!stop || progress < stop.at - 20 || (measure(here, stop) > 35 && progress < stop.at + 35)) break;
      count++;
    }
    return count;
  }
  function next(steps, at, passed) {
    return steps.find(s => s.type === 'arrive' ? s.leg >= passed : s.at > at + 3) || steps.at(-1);
  }
  return { line, measure, project, instructions, remaining, next };
})();

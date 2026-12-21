// OSRM places the maneuver at the beginning of a step. Its distance is
// travelled AFTER the instruction, and includes the road up to the next one.
export function routeSteps(route) {
  const result = [];
  let start = 0;
  for (const [leg, part] of route.legs.entries()) {
    const { steps, distance } = part;
    if (!Array.isArray(steps) || steps.length < 2 || !Number.isFinite(distance) || distance < 0) return [];
    let offset = 0;
    for (const [i, step] of steps.entries()) {
      const maneuver = step?.maneuver;
      const point = maneuver?.location;
      const type = maneuver?.type;
      const arrival = i === steps.length - 1;
      // A partial set of directions could skip an essential turn. Preserve the
      // overview route, but do not issue instructions for an incomplete leg.
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])
        || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90
        || typeof type !== 'string' || !type.trim()
        || (type === 'depart') !== (i === 0) || (type === 'arrive') !== arrival
        || !Number.isFinite(step.distance) || step.distance < 0) return [];
      // OSRM rounds each distance separately. Use the leg totals at stops
      // so that the arrival and subsequent departure have the same position.
      const at = start + (arrival ? distance : Math.min(offset, distance));
      result.push({
        type, modifier: typeof maneuver.modifier === 'string' ? maneuver.modifier : '',
        name: typeof step.name === 'string' ? step.name.trim() : '',
        exit: Number.isInteger(maneuver.exit) && maneuver.exit > 0 ? maneuver.exit : null,
        lat: point[1], lng: point[0], at: Math.round(at * 10) / 10, leg,
      });
      offset += step.distance;
    }
    if (Math.abs(offset - distance) > Math.max(1, steps.length * 0.1)) return [];
    start += distance;
  }
  return result;
}

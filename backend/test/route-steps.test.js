import assert from 'node:assert/strict';
import test from 'node:test';
import { routeSteps } from '../../route-steps.js';
import { analyzeRoutes } from '../src/planning.js';
import { probeDetour, routeCandidates } from '../src/routing.js';

const start = [121.51705, 25.04776];
const turn = [121.518, 25.04776];
const via = [121.518, 25.04876];
const end = [121.519, 25.04876];
const stops = [start, via, end].map(([lng, lat]) => ({ lng, lat }));
const env = { DB: { prepare: () => ({ bind: () => ({ first: async () => ({}) }) }) } };
function step(type, location, distance, name = '', modifier, exit) {
  return { distance, name, maneuver: { type, location, modifier, exit }, intersections: [{}] };
}
function trip() {
  return {
    distance: 306.1, duration: 74, geometry: { type: 'LineString', coordinates: [start, turn, via, end] },
    legs: [
      { distance: 203.7, duration: 50, steps: [
        step('depart', start, 95.9), step('turn', turn, 107.7, '甲路', 'left'), step('arrive', via, 0),
      ] },
      { distance: 102.4, duration: 24, steps: [
        step('depart', via, 35), step('roundabout', [121.51835, 25.04876], 67.4, '乙路', 'right', 2), step('arrive', end, 0),
      ] },
    ],
  };
}

test('driving and walking retain OSRM maneuver offsets, leg boundaries and road names after route analysis', async () => {
  for (const mode of ['driving', 'walking']) {
    const fetcher = async url => {
      assert.ok(url.pathname.startsWith(mode === 'walking' ? '/routed-foot/' : '/routed-car/'));
      assert.equal(url.searchParams.get('steps'), 'true');
      assert.equal(url.searchParams.has('waypoints'), false);
      return Response.json({ code: 'Ok', routes: [trip()] });
    };
    const routes = await routeCandidates(stops, mode, env, { fetcher });
    const { routes: [route] } = analyzeRoutes({ routes, stops, now: new Date(), departureAt: new Date() });
    assert.deepEqual(route.steps.map(s => [s.leg, s.type, s.at]), [
      [0, 'depart', 0], [0, 'turn', 95.9], [0, 'arrive', 203.7], [1, 'depart', 203.7],
      [1, 'roundabout', 238.7], [1, 'arrive', 306.1],
    ]);
    assert.deepEqual(route.steps[1], {
      type: 'turn', modifier: 'left', name: '甲路', exit: null, lat: turn[1], lng: turn[0], at: 95.9, leg: 0,
    });
    assert.equal(route.steps[4].exit, 2);
  }
});

test('missing, incomplete and invalid maneuvers disable instructions without discarding the overview', async () => {
  const invalid = trip();
  invalid.legs[0].steps[1].maneuver.location = [121.517, 181];
  const absent = trip();
  delete absent.legs[1].steps;
  const incomplete = trip();
  incomplete.legs[0].steps.splice(1, 1);
  const noArrival = trip();
  noArrival.legs[0].steps.pop();
  assert.deepEqual(routeSteps(noArrival), []);
  const fetcher = async () => Response.json({ code: 'Ok', routes: [invalid, absent, incomplete] });
  const routes = await routeCandidates(stops, 'driving', env, { fetcher });
  assert.equal(routes.length, 3);
  for (const route of routes) {
    assert.deepEqual(route.steps, []);
    assert.deepEqual(route.path[1], [turn[1], turn[0]]);
  }
});

test('a detour has only one arrival, even when routing through a temporary shaping point', async () => {
  const fetcher = async url => {
    assert.equal(url.searchParams.get('waypoints'), '0;2');
    const route = trip();
    route.legs = [{ distance: route.distance, duration: route.duration, steps: [
      step('depart', start, 95.9), step('turn', turn, 107.8, '甲路', 'left'),
      step('turn', via, 102.4, '乙路', 'right'), step('arrive', end, 0),
    ] }];
    return Response.json({ code: 'Ok', routes: [route], waypoints: [start, via, end].map(location => ({ location })) });
  };
  const [detour] = await probeDetour([stops[0], stops[2]], { path: [[start[1], start[0]], [end[1], end[0]]] },
    stops[1], 'driving', env, { fetcher }, () => true);
  assert.equal(detour.legs.length, 1);
  assert.equal(detour.waypoints.length, 2);
  assert.deepEqual(detour.steps.map(s => s.type), ['depart', 'turn', 'turn', 'arrive']);
  assert.ok(detour.steps.every(s => s.leg === 0));
});

test('detours on the second leg preserve the real intermediate stop and all instruction boundaries', async () => {
  const fetcher = async url => {
    assert.equal(url.searchParams.get('waypoints'), '0;1;3');
    const coords = url.pathname.split('/').at(-1).split(';').map(pair => pair.split(',').map(Number));
    assert.deepEqual(coords[1], via);
    return Response.json({ code: 'Ok', routes: [trip()], waypoints: coords.map(location => ({ location })) });
  };
  const [route] = await routeCandidates(stops, 'driving', env, {
    fetcher: async () => Response.json({ code: 'Ok', routes: [trip()] }),
  });
  const [detour] = await probeDetour(stops, route, { lng: 121.5186, lat: 25.04876 }, 'driving', env, { fetcher }, () => true);
  assert.equal(detour.legs.length, 2);
  assert.deepEqual(detour.waypoints.map(p => [p.lng, p.lat]), [start, via, end]);
  assert.deepEqual(detour.steps.filter(s => s.type === 'arrive').map(s => s.leg), [0, 1]);
});

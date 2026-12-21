import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRoutes, detourTarget } from '../src/planning.js';
import { createWorker } from '../src/worker.js';

const now = new Date('2026-12-21T08:00:00+08:00');
const when = minutes => new Date(+now + minutes * 60000).toISOString();
const point = (x, y) => [25 + y / 111195, 121.5 + x / (111195 * Math.cos(25 * Math.PI / 180))];
const direct = { path: [point(0, 0), point(1000, 0)], duration: 100, distance: 1000, steps: [{ type: 'depart' }] };
const bypass = { path: [point(0, 0), point(0, 120), point(1000, 120), point(1000, 0)], duration: 124, distance: 1240 };
const speed = (y, value, level, start = 0, end = 1000) => ({
  paths: [[point(start, y), point(end, y)]], observedAt: when(-1), speed: value, level,
});
const analyze = options => analyzeRoutes({ routes: [direct, bypass], now, departureAt: now, ...options });
const localWarning = {
  type: 'flood', geometry: { type: 'Point', coordinates: point(500, 0).reverse() },
  startsAt: when(-5), endsAt: when(30),
};
const districtForPoint = lat => lat > point(0, 60)[0] ? '中山區' : '大同區';
const forecast = (district, probability) => ({ district, probability, startsAt: when(-1), endsAt: when(60) });

test('live speed is applied only to aligned metres, counting overlapping reports once', () => {
  const plan = analyze({ traffic: [speed(0, 9, 4, 0, 400), speed(0, 9, 4, 100, 500), speed(120, 36, 1)] });
  const main = plan.routes[0];
  assert.equal(plan.recommendedIndex, 1);
  assert.equal(main.estimatedDuration, 250);
  assert.equal(main.trafficDelay, 150);
  assert.equal(main.congestionMeters, 500);
  assert.ok(Math.abs(main.trafficCoverage - 0.5) < .001);
  assert.deepEqual(main.steps, direct.steps);
  assert.match(plan.routes[1].reason, /車速|壅塞|路況/);
});

test('zero speed is not infinite delay, unobserved segments are not free-flow, and no current data is projected into tomorrow', () => {
  const traffic = [speed(0, 0, 5), speed(120, null, 2)];
  const plan = analyze({ traffic });
  assert.equal(plan.recommendedIndex, 1);
  assert.equal(plan.routes[0].trafficDelay, null);
  assert.ok(Number.isFinite(plan.routes[0].estimatedDuration));
  const scarce = analyze({ traffic: [speed(0, 5, 5), speed(120, 50, 1, 0, 80)] });
  assert.equal(scarce.recommendedIndex, 0);
  const unknown = analyze({ traffic: [speed(0, 5, 5)] });
  assert.equal(unknown.recommendedIndex, 0);
  assert.equal(unknown.routes[1].congestionMeters, null);
  const stale = analyze({ traffic: [{...speed(0, 4, 4), observedAt: when(-16)}, speed(120, 40, 1)] });
  assert.equal(stale.routes[0].traffic.length, 0);
  const future = analyze({ traffic: [speed(0, 5, 5), speed(120, 40, 1)], departureAt: when(120) });
  assert.equal(future.recommendedIndex, 0);
  assert.equal(future.routes[0].trafficDelay, null);
  assert.equal(future.routes[0].estimatedDuration, direct.duration);
});

test('active local warnings and city-wide warnings lead to distinct recommendations; closures always prevail', () => {
  const city = { type: 'rain', areas: ['臺北市'], startsAt: when(-10), endsAt: when(20) };
  const affected = analyze({ alerts: [localWarning, city], districtForPoint });
  assert.equal(affected.recommendedIndex, 1);
  assert.equal(affected.routes[0].blocked, false);
  assert.match(affected.routes[1].reason, /淹水/);
  assert.match(affected.routes[1].reason, /警示|特報/);
  const common = analyze({ alerts: [city, { ...localWarning, endsAt: when(0) }], districtForPoint });
  assert.equal(common.recommendedIndex, 0);
  assert.doesNotMatch(common.routes[0].reason, /已避開|安全通行/);
  assert.match(common.routes[0].reason, /警示|特報/);
  const closed = { type: 'closure', mustAvoid: true, lat: point(500, 120)[0], lng: point(500, 120)[1], endsAt: when(30) };
  assert.equal(analyze({ alerts: [localWarning], incidents: [closed] }).recommendedIndex, 0);
  assert.equal(analyze({ incidents: [closed, { ...closed, lat: point(500, 0)[0] }] }).recommendedIndex, null);
});

test('avoid higher forecast exposure only with full district coverage', () => {
  const routes = [direct, { ...bypass, duration: 90 }];
  const dry = forecast('大同區', 20);
  const rainy = forecast('中山區', 85);
  const plan = analyze({ routes, forecast: [dry, rainy], districtForPoint });
  assert.equal(plan.recommendedIndex, 0);
  assert.equal(plan.routes[0].rainProbability, 20);
  assert.equal(plan.routes[1].rainProbability, 85);
  assert.match(plan.routes[0].reason, /降雨機率/);
  const missing = analyze({ routes, forecast: [dry], districtForPoint });
  assert.equal(missing.routes[1].rainProbability, null);
  assert.equal(missing.recommendedIndex, 1);
});

test('a bypass target needs a localized, current hazard or an observed serious queue', () => {
  const stops = [point(0,0), point(1000,0)].map(([lat,lng]) => ({lat,lng}));
  const target = options => detourTarget(analyze({ ...options, routes: [direct] }).routes[0], stops);
  const queue = target({ traffic: [speed(0, 10, 4)] });
  assert.ok(queue.lng > stops[0].lng && queue.lng < stops[1].lng);
  assert.ok(target({ alerts: [localWarning] }));
  const wholeCity = { ...localWarning, geometry: null, areas: ['臺北市'] };
  assert.ok(!target({ alerts: [wholeCity], districtForPoint }));
  assert.ok(!target({ traffic: [speed(0, 40, 1)] }));
  assert.ok(!target({ alerts: [{ ...localWarning, endsAt: when(-1) }] }));
});

test('a forecast alone does not put the driver back on a known severe queue', () => {
  const forecastRows = [forecast('大同區', 20), forecast('中山區', 30)];
  const traffic = [speed(0, 12, 4, 0, 500), speed(120, 45, 1)];
  const plan = analyze({ traffic, forecast: forecastRows, districtForPoint });
  assert.equal(plan.recommendedIndex, 1);
  assert.equal(plan.routes[1].congestionMeters, 0);
  assert.equal(plan.routes[1].rainProbability, 30);
  const walk = analyze({ mode: 'walking', traffic, forecast: forecastRows, districtForPoint });
  assert.equal(walk.recommendedIndex, 0);
  assert.equal(walk.routes[0].trafficDelay, null);
  assert.deepEqual(walk.routes[0].traffic, []);
});

test('navigation probes a detour around a localized rain area, checks its full path, and excludes the shaping point', async () => {
  const stops = [{ name: '臺北車站', lat: 25.04776, lng: 121.51705 }, { name: '士林夜市', lat: 25.0879, lng: 121.52403 }];
  const empty = { status: 'empty', items: [] };
  const patch = { type: 'Polygon', coordinates: [[[121.5195,25.067],[121.5215,25.067],
    [121.5215,25.069],[121.5195,25.069],[121.5195,25.067]]] };
  const rain = { ...localWarning, type: 'rain', geometry: patch, title: '測試局部豪雨' };
  let calls = 0;
  const api = createWorker({ clock: () => now,
    feedLoader: async () => ({ traffic: empty, incidents: empty, forecast: empty, alerts: { status: 'ok', items: [rain] } }),
    fetcher: async url => {
      calls++;
      const shaped = url.searchParams.has('waypoints');
      const a = [121.51705, 25.04776], b = [121.52403,25.0879];
      const c = [121.5205,25.068], duration = shaped ? 540 : 500;
      // First probe still traverses the alert. Only the second is acceptable.
      const mid = calls === 3 ? [121.5295,25.068] : c;
      const steps = [{ maneuver: { type: 'depart', location: a }, distance: 5100 },
        { maneuver: { type: 'arrive', location: b }, distance: 0 }];
      return Response.json({ code: 'Ok', routes: [{ distance: 5100, duration, legs: [{ distance: 5100, duration, steps }],
        geometry: { type: 'LineString', coordinates: [a,mid,b] } }] });
    },
  });
  const DB = { prepare: () => ({ bind: () => ({ first: async () => ({}) }) }) };
  const response = await api.fetch(new Request('https://worker.example/api/v1/plan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stops, navigation: true }),
  }), { DB });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(calls, 3);
  assert.equal(result.recommendedIndex, 1);
  assert.equal(result.routes[1].alerts.length, 0);
  assert.equal(result.routes[1].steps.length, 2);
  assert.equal(result.stops.length, 2);
  assert.match(result.routes[1].reason, /未穿越/);
});

test('navigation refresh skips anonymous plan writes and stale alerts cannot drive a detour', async () => {
  const stops = [{ name: '臺北車站', lat: 25.04776, lng: 121.51705 }, { name: '士林夜市', lat: 25.0879, lng: 121.52403 }];
  const empty = { status: 'empty', items: [] };
  const api = createWorker({ clock: () => now,
    feedLoader: async () => ({ traffic: empty, incidents: empty, forecast: empty,
      alerts: { status: 'stale', items: [{ ...localWarning, geometry: null, areas: ['臺北市'] }] } }),
    fetcher: async () => Response.json({ code: 'Ok', routes: [{
      distance: 5000, duration: 500, legs: [{ distance: 5000, duration: 500 }],
      geometry: { type: 'LineString', coordinates: stops.map(stop => [stop.lng, stop.lat]) },
    }] }),
  });
  const statements = [];
  const DB = { prepare(sql) {
    statements.push(sql);
    return { bind: () => ({ first: async () => ({ last_started_ms: +now }), run: async () => ({}) }) };
  } };
  const response = await api.fetch(new Request('https://worker.example/api/v1/plan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stops, navigation: true }),
  }), { DB });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.storage, 'skipped');
  assert.ok(!statements.some(sql => sql.includes('plan_summaries')));
  assert.equal(result.routes[0].alerts.length, 0);
  assert.equal(result.sources.alerts.status, 'stale');
});

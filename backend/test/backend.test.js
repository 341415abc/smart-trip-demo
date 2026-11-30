import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { districtForPoint } from '../src/catalog.js';
import { demoStops } from '../src/demo.js';
import routes from '../src/shilin-demo-routes.json' with { type: 'json' };
import districts from '../src/taipei-districts.json' with { type: 'json' };
import { createWorker } from '../src/worker.js';

const time = new Date('2026-11-30T13:00:00+08:00');
const clock = () => time;
const isoAt = hours => new Date(time.getTime() + hours * 3_600_000).toISOString();

function request(path, body, headers = {}) {
  return new Request('https://worker.example/api/v1/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_create_schema.sql', import.meta.url), 'utf8'));
  const db = {
    prepare(sql) {
      return { bind(...values) {
        return {
          async first() { return sqlite.prepare(sql).get(...values); },
          async run() { return sqlite.prepare(sql).run(...values); },
        };
      } };
    },
  };
  return { sqlite, db };
}

function source(items) {
  return { status: items.length ? 'ok' : 'empty', items, source: '測試資料', updatedAt: time.toISOString() };
}

test('Taipei locations and sentence parsing, including an explicit 24-hour window', async () => {
  assert.ok(demoStops.every(stop => districtForPoint(stop.lat, stop.lng)));
  assert.equal(districtForPoint(25.012, 121.465), null);
  const api = createWorker({ clock });
  const accepted = await api.fetch(request('parse', {
    sentence: '明天上午 8 點從臺北車站出發，先到大稻埕，再去士林夜市',
  }));
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), {
    places: ['臺北車站', '大稻埕', '士林夜市'], departureAt: isoAt(19), status: 'needs_confirmation',
  });
  const tooLate = await api.fetch(request('plan', { stops: demoStops, departureAt: isoAt(24.01) }));
  assert.equal(tooLate.status, 422);
  assert.equal((await tooLate.json()).error.code, 'departure_outside_window');
});

test('backed simulation chooses the detour and writes only an anonymous summary', async () => {
  const { db, sqlite } = database();
  try {
    const api = createWorker({ clock, fetcher: () => assert.fail('simulation must not use external data') });
    const res = await api.fetch(request('plan', { dataMode: 'simulation', sentence: 'do not save me' }), { DB: db });
    assert.equal(res.status, 200);
    const plan = await res.json();
    assert.equal(plan.storage, 'saved');
    assert.deepEqual(plan.routes.map(route => route.blocked), [true, false]);
    assert.equal(plan.recommendedIndex, 1);
    const record = sqlite.prepare('SELECT * FROM plan_summaries WHERE id=?').get(plan.id);
    assert.equal(record.data_mode, 'simulation');
    const serialized = JSON.stringify(record);
    assert.ok(!serialized.includes('do not save me') && !serialized.includes('25.04867'));
    assert.equal(JSON.parse(record.route_summary)[1].recommended, true);
  } finally { sqlite.close(); }
});

test('live backend contract matches city warnings, traffic incidents and a drier time', async () => {
  const forecast = districts.flatMap(({ name: district }) => [
    { district, startsAt: isoAt(-1), endsAt: isoAt(2), probability: 80 },
    { district, startsAt: isoAt(2), endsAt: isoAt(5), probability: 20 },
  ]);
  const incident = {
    id: 'road-test', title: '測試路段封閉', type: 'closure', lat: 25.06853, lng: 121.51853,
    radiusM: 150, mustAvoid: true, startsAt: isoAt(-1), endsAt: isoAt(1), source: '測試資料',
  };
  const alerts = ['typhoon', 'rain', 'flood'].map(type => ({
    id: type, type, title: type, areas: ['臺北市'], startsAt: isoAt(-1), endsAt: isoAt(1), source: '測試資料',
  }));
  const api = createWorker({
    clock,
    feedLoader: async () => ({
      traffic: source([]), incidents: source([incident]), alerts: source(alerts), forecast: source(forecast),
    }),
    fetcher: async () => Response.json({
      code: 'Ok', routes: routes.map(route => ({
        distance: route.distance, duration: route.duration, legs: [{ distance: route.distance, duration: route.duration }],
        geometry: { type: 'LineString', coordinates: route.path.map(([lat, lng]) => [lng, lat]) },
      })),
    }),
  });
  const response = await api.fetch(request('plan', { stops: demoStops }));
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.equal(plan.recommendedIndex, 1);
  assert.ok(plan.routes[1].cameras.length > 0);
  assert.deepEqual(plan.routes[1].alerts.map(alert => alert.type).sort(), ['flood', 'rain', 'typhoon']);
  assert.equal(plan.suggestions[0].probability, 20);
});

test('alerts and storage failures are reported separately from a successful plan', async () => {
  const api = createWorker({ clock });
  const forbidden = await api.fetch(request('health', undefined, { Origin: 'https://unrelated.example' }));
  assert.equal(forbidden.status, 403);
  const plan = await api.fetch(request('plan', { dataMode: 'simulation' }));
  assert.equal(plan.status, 200);
  assert.equal((await plan.json()).storage, 'unavailable');
});

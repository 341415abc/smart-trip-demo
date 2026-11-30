import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { districtForPoint } from '../src/catalog.js';
import { demoStops } from '../src/demo.js';
import routes from '../src/shilin-demo-routes.json' with { type: 'json' };
import districts from '../src/taipei-districts.json' with { type: 'json' };
import { getFeeds } from '../src/feeds.js';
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
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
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

test('TDX authorization uses a trimmed form and reports only the failure phase and HTTP status', async () => {
  let authorizations = 0;
  const result = await getFeeds({ TDX_CLIENT_ID: ' test-id ', TDX_CLIENT_SECRET: ' test-secret\r\n' }, {
    now: time,
    fetcher: async (url, options) => {
      if (String(url).endsWith('/protocol/openid-connect/token')) {
        authorizations++;
        assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
          grant_type: 'client_credentials', client_id: 'test-id', client_secret: 'test-secret',
        });
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      }
      return new Response(null, { status: 503 });
    },
  });
  assert.equal(authorizations, 1);
  const failure = { code: 'tdx_authorization_failed', upstreamStatus: 401 };
  assert.deepEqual(result.traffic.failure, failure);
  assert.deepEqual(result.incidents.failure, failure);
  assert.ok(!JSON.stringify(result).includes('test-secret'));
});

test('TDX throttling exposes the cooldown without trying each resource separately', async () => {
  let calls = 0;
  const env = { TDX_CLIENT_ID: 'fixture', TDX_CLIENT_SECRET: 'fixture' };
  const fetcher = async url => {
    if (String(url).includes('tdx.transportdata.tw')) {
      calls++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    }
    return new Response(null, { status: 503 });
  };
  const first = await getFeeds(env, { fetcher, now: time });
  const second = await getFeeds(env, { fetcher, now: time });
  assert.equal(calls, 1);
  const failure = { code: 'tdx_authorization_failed', upstreamStatus: 429, retryAfterSeconds: 120 };
  assert.deepEqual(first.traffic.failure, failure);
  assert.deepEqual(second.incidents.failure, failure);
});

test('separate workers reuse a D1 snapshot without storing the TDX token', async () => {
  const { db, sqlite } = database();
  try {
    let authorizations = 0;
    const options = {
      now: time,
      fetcher: async url => {
        const endpoint = String(url);
        if (endpoint.endsWith('/protocol/openid-connect/token')) {
          authorizations++;
          return Response.json({ access_token: 'private-test-token', expires_in: 300 });
        }
        if (endpoint.includes('/v2/Road/Traffic/Live/City/Taipei')) {
          return Response.json({ LiveTraffics: [{
            SectionID: 'test-section', DataCollectTime: time.toISOString(), TravelSpeed: 35, CongestionLevel: 1,
          }] });
        }
        if (endpoint.includes('/v1/Traffic/RoadEvent/LiveEvent/City/Taipei')) {
          return Response.json({ LiveEvents: [] });
        }
        return new Response(null, { status: 503 });
      },
    };
    const credentials = { DB: db, TDX_CLIENT_ID: 'test-client', TDX_CLIENT_SECRET: 'private-test-secret' };
    const first = await getFeeds({ ...credentials }, options);
    const second = await getFeeds({ ...credentials }, { ...options, fetcher: (...args) => options.fetcher(...args) });
    assert.equal(first.traffic.status, 'ok');
    assert.deepEqual(second.traffic.items, first.traffic.items);
    assert.equal(second.incidents.status, 'empty');
    assert.equal(authorizations, 1);
    for (const row of sqlite.prepare('SELECT * FROM tdx_feed_cache').all()) {
      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes('private-test-token') && !serialized.includes('private-test-secret'));
    }
  } finally { sqlite.close(); }
});

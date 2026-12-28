import test from 'node:test';
import assert from 'node:assert/strict';
import { assessTrip } from '../src/line-events.js';
import { analyzeRoutes } from '../src/planning.js';

const now = new Date('2026-12-21T07:15:00+08:00');
const at = minutes => new Date(+now + minutes * 60000).toISOString();
const xy = (x, y) => [25 + y / 111195, 121.5 + x / 100800];
const path = [xy(0, 0), xy(1000, 0)];
const original = { path, duration: 90, distance: 1000 };
const detour = { path: [path[0], xy(0, 140), xy(1000, 140), path[1]], duration: 149, distance: 1280,
  steps: [{ type: 'turn', name: '測試東路' }] };
const local = { id: 'cap-1', type: 'rain', title: '豪雨特報', areas: ['大同區'], startsAt: at(-15), endsAt: at(5),
  geometry: { type: 'Point', coordinates: xy(510, 0).reverse() } };
const block = { id: 'event-1', type: 'closure', mustAvoid: true, roadNames: ['測試西路'],
  lat: path[0][0], lng: xy(430, 0)[1], startsAt: at(-30), endsAt: at(30) };
const section = (y, speed, level) => ({ id: 's' + y, name: '測試路段', speed, level, observedAt: at(-1),
  paths: [[xy(0, y), xy(1000, y)]] });

function makePlan(options = {}) {
  const result = analyzeRoutes({ routes: [original, detour], now, departureAt: now, ...options });
  const ok = { status: 'ok' };
  return { ...result, original: result.routes[0], checkedAt: at(0), mode: 'driving',
    sources: { incidents: ok, alerts: ok, traffic: ok, forecast: ok },
    stops: [{ name: '不可公開的站名' }] };
}

test('LINE reports the subscribed route and a verified bypass even when routing now recommends a different path', () => {
  const plan = makePlan({ incidents: [block], alerts: [local] });
  assert.equal(plan.recommendedIndex, 1);
  const result = assessTrip(plan, path);
  assert.equal(result.urgent, true);
  assert.equal(result.newKeys.length, 2);
  assert.match(result.incident, /測試西路封路/);
  assert.match(result.incident, /大同區豪雨特報/);
  assert.match(result.incident, /替代路線.*測試東路.*3 分鐘/);
  assert.match(result.pretrip, /07:15/);
  assert.doesNotMatch(JSON.stringify(result), /不可公開|121\.5|安全通行/);
  const repeat = assessTrip(plan, path, result.keys);
  assert.equal(repeat.incident, '');
  assert.equal(repeat.urgent, false);
  assert.match(repeat.pretrip, /封路/);
});

test('LINE ignores expired reports, changed CAP identifiers and identical road updates, but detects escalation', () => {
  const accident = { ...block, type: 'accident', mustAvoid: false };
  const first = assessTrip(makePlan({ incidents: [accident], alerts: [local] }), path);
  assert.match(first.incident, /交通事故/);
  const second = makePlan({ incidents: [{ ...accident, updatedAt: at(0) }],
    alerts: [{ ...local, id: 'reissued-2', endsAt: at(12) }] });
  assert.equal(assessTrip(second, path, first.keys).incident, '');
  const next = assessTrip(makePlan({ incidents: [block], alerts: [local] }), path, first.keys);
  assert.equal(next.newKeys.length, 1);
  assert.equal(next.urgent, true);
  const old = makePlan({ incidents: [{ ...block, endsAt: at(-1) }], alerts: [{ ...local, startsAt: at(1) }] });
  assert.deepEqual(assessTrip(old, path).keys, []);
});

test('LINE never promises a bypass through a shared warning or a second closure', () => {
  const widespread = { ...local, type: 'typhoon', title: '颱風警報', areas: ['臺北市'], geometry: null };
  const storm = makePlan({ alerts: [widespread], districtForPoint: () => '中山區' });
  storm.recommendedIndex = 1;
  const out = assessTrip(storm, path);
  assert.match(out.incident, /颱風警報/);
  assert.match(out.incident, /沒有可確認/);
  const closed = makePlan({ incidents: [block, { ...block, id: 'other', lat: xy(0, 140)[0] }] });
  assert.equal(closed.recommendedIndex, null);
  assert.match(assessTrip(closed, path).incident, /勿進入/);
});

test('LINE compares serious traffic only on measured stretches, suppressing speed jitter and walking alerts', () => {
  const severe = section(0, 10, 4);
  const plan = makePlan({ traffic: [severe, section(140, 46, 1)] });
  const first = assessTrip(plan, path);
  assert.match(first.incident, /嚴重壅塞路段較短/);
  const update = makePlan({ traffic: [section(0, 0, 5)] });
  update.recommendedIndex = 1;
  assert.match(assessTrip(update, path).incident, /沒有可確認/);
  assert.equal(assessTrip(update, path, first.keys).incident, '');
  assert.equal(assessTrip({ ...plan, mode: 'walking' }, path).incident, '');
  const stale = makePlan({ traffic: [{ ...severe, observedAt: at(-20) }] });
  assert.equal(assessTrip(stale, path).incident, '');
});

test('LINE distinguishes stale feeds, absent observations, warning subsets and a real zero forecast', () => {
  const plan = makePlan({ alerts: [{ ...local, type: 'flood' }, local], incidents: [block] });
  plan.sources.alerts = { status: 'ok', sources: { rain: { status: 'ok' }, flood: { status: 'stale' } } };
  plan.sources.incidents = { status: 'unavailable' };
  plan.original.rainProbability = 0;
  const out = assessTrip(plan, path);
  assert.equal(out.newKeys.length, 1);
  assert.match(out.pretrip, /淹水警戒資料已過期/);
  assert.match(out.pretrip, /道路事件資料暫缺/);
  assert.match(out.pretrip, /未比對到車速/);
  assert.match(out.pretrip, /降雨機率 0%/);
  assert.doesNotMatch(out.pretrip, /暢通|安全通行/);
  assert.equal(assessTrip({ ...plan, checkedAt: null }, path).incident, '');
});

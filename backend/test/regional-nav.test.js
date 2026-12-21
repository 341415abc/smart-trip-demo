import assert from 'node:assert/strict';
import test from 'node:test';
import regionalNav from '../../regional-nav.js';

const point = (x, y) => [25 + y / 111195, 121.5 + x / (111195 * Math.cos(25 * Math.PI / 180))];
const time = offset => new Date(Date.now() + offset * 60_000).toISOString();
const choices = () => [
  { path: [point(0, 0), point(1000, 0)], distance: 1000, duration: 100 },
  { path: [point(0, 0), point(0, 120), point(1000, 120), point(1000, 0)], distance: 1240, duration: 124 },
];
const jam = (y, speed, level = 4) => ({
  speed, level, paths: [[point(0, y), point(1000, y)]], observedAt: time(-1),
});
const traffic = (...sections) => ({ feeds: [{ sections }], errors: [] });
const rain = (...alerts) => ({ alerts, issuedAt: time(-5) });
const rectangle = (x1, y1, x2, y2) => [[x1, y1], [x1, y2], [x2, y2], [x2, y1], [x1, y1]]
  .map(([x, y]) => point(x, y).reverse());
const feature = (...rings) => ({ geometry: { type: 'Polygon', coordinates: rings } });
const warning = () => ({
  name: '豪雨特報', area: '測試區', feature: feature(rectangle(101, -5, 110, 5)), from: time(-1), to: time(30),
});

function setup(t) {
  const feeds = { traffic: traffic(), rain: rain() };
  for (const [field, name] of [['traffic', 'liveTraffic'], ['rain', 'liveRain']]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    globalThis[name] = { load: () => feeds[field] };
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
  }
  return feeds;
}

test('regional ranking uses fresh same-direction segments, without double-counting or presuming missing sections are clear', async t => {
  const feeds = setup(t);
  const routes = choices();
  feeds.traffic = traffic(jam(0, 9), jam(0, 9), jam(120, 42, 1));
  const plan = await regionalNav.assess(routes, 'driving');
  assert.equal(plan.recommendedIndex, 1);
  assert.equal(plan.traffic, feeds.traffic);
  assert.equal(routes[0].estimatedDuration, 400);
  assert.equal(routes[0].regionalDelay, 300);
  assert.match(routes[0].regionalWarnings.join(''), /壅塞/);
  feeds.traffic = traffic(jam(0, 9), { ...jam(120, 40, 1), paths: [[point(1000, 120), point(0, 120)]] });
  assert.equal((await regionalNav.assess(routes, 'driving')).recommendedIndex, 0);
  assert.equal(routes[1].regionalDelay, null);
  assert.match(routes[1].reason, /無同向觀測/);
  feeds.traffic = traffic({ ...jam(0, 9), observedAt: time(-16) });
  assert.match((await regionalNav.assess(routes, 'driving')).summary, /過期/);
  assert.equal(routes[0].regionalDelay, null);
  assert.equal(routes[0].estimatedDuration, undefined);
});

test('regional walking and future trips do not infer travel delay from current car speeds', async t => {
  const feeds = setup(t);
  feeds.traffic = traffic(jam(0, 0), jam(120, 40, 1));
  const routes = choices();
  assert.equal((await regionalNav.assess(routes, 'driving')).recommendedIndex, 1);
  assert.equal(routes[0].regionalDelay, null);
  assert.equal((await regionalNav.assess(routes, 'walking')).recommendedIndex, 0);
  assert.equal((await regionalNav.assess(routes, 'driving', undefined, time(90))).recommendedIndex, 0);
  assert.ok(routes.every(r => !r.regionalWarnings.length && r.regionalDelay === null));
});

test('regional weather ranking tests real polygon intersections, holes, broad coverage, expiry and partial reports', async t => {
  const feeds = setup(t);
  const routes = choices();
  const alert = warning();
  feeds.rain = rain(alert);
  const plan = await regionalNav.assess(routes, 'walking');
  assert.equal(plan.rain, feeds.rain);
  assert.equal(plan.recommendedIndex, 1);
  assert.deepEqual(routes[0].regionalWarnings, ['測試區 豪雨特報']);
  const broad = rectangle(-100, -100, 1100, 200);
  const hole = rectangle(-10, -10, 1010, 10);
  const multi = { geometry: { type: 'MultiPolygon', coordinates: [[broad, hole]] } };
  assert.equal(regionalNav.intersects(routes[0].path, multi), false);
  assert.equal(regionalNav.intersects(routes[1].path, multi), true);
  feeds.rain = rain({ ...alert, feature: feature(broad) });
  assert.equal((await regionalNav.assess(routes, 'driving')).recommendedIndex, 0);
  assert.ok(routes.every(r => r.regionalWarnings.length));
  assert.doesNotMatch(routes[0].reason, /已避開|安全通行/);
  feeds.rain = rain({ ...alert, to: time(-1) }, { ...alert, feature: null, referenceFeature: alert.feature });
  const uncertain = await regionalNav.assess(routes, 'driving');
  assert.equal(uncertain.recommendedIndex, 0);
  assert.match(uncertain.summary, /範圍/);
  assert.ok(routes.every(r => !r.regionalWarnings.length));
  feeds.rain = rain(alert, { ...alert, feature: null, referenceFeature: feature(rectangle(5, 110, 200, 130)) });
  const incomplete = await regionalNav.assess(routes, 'driving');
  assert.equal(incomplete.recommendedIndex, 0);
  assert.doesNotMatch(routes[0].reason, /已避開|未穿越/);
  feeds.rain = rain(alert, { ...alert, feature: null, referenceFeature: feature(rectangle(5, 400, 200, 500)) });
  assert.equal((await regionalNav.assess(routes, 'driving')).recommendedIndex, 1);
  feeds.rain = { ...rain(alert), issuedAt: time(-1500) };
  assert.equal((await regionalNav.assess(routes, 'driving')).rain, null);
  assert.equal((await regionalNav.assess(routes, 'driving')).recommendedIndex, 0);
});

test('a source timeout or failure does not discard the other source; abort leaves candidates untouched', async t => {
  const feeds = setup(t);
  const routes = choices();
  const wait = Promise.withResolvers();
  feeds.traffic = wait.promise;
  feeds.rain = rain(warning());
  const plan = await regionalNav.assess(routes, 'driving', undefined, null, 30);
  assert.equal(plan.traffic, null);
  assert.equal(plan.recommendedIndex, 1);
  assert.match(plan.summary, /路況/);
  wait.resolve(traffic(jam(120, 0)));
  await wait.promise;
  assert.equal(plan.traffic, null);
  feeds.traffic = traffic(jam(0, 9), jam(120, 42, 1));
  feeds.rain = Promise.reject(new Error('unavailable'));
  const dry = await regionalNav.assess(routes, 'driving');
  assert.equal(dry.rain, null);
  assert.equal(dry.recommendedIndex, 1);
  assert.match(dry.summary, /暫無法取得/);
  const controller = new AbortController();
  const untouched = choices();
  feeds.rain = new Promise(() => {});
  const work = regionalNav.assess(untouched, 'driving', controller.signal);
  controller.abort();
  await assert.rejects(work, { name: 'AbortError' });
  assert.deepEqual(untouched, choices());
});

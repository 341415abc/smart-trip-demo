import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorker } from '../src/worker.js';

const stops = [
  { name: '臺北車站', lat: 25.04867, lng: 121.51513 },
  { name: '士林夜市', lat: 25.087808, lng: 121.523924 },
];
const minute = 60_000;
const base = Date.parse('2026-12-28T12:00:00+08:00');
const iso = minutes => new Date(base + minutes * minute).toISOString();

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  function prepare(sql, ...values) {
    const stmt = sqlite.prepare(sql);
    return {
      bind: (...args) => prepare(sql, ...args),
      async first(key) {
        const row = stmt.get(...values);
        return (key ? row?.[key] : row) ?? null;
      },
      async all() { return { success: true, results: stmt.all(...values) }; },
      async run() { return { success: true, meta: stmt.run(...values) }; },
    };
  }
  return { sqlite, DB: { prepare } };
}

function route(distance, duration, via, name) {
  const [start, end] = stops.map(p => [p.lng, p.lat]);
  return {
    distance, duration,
    geometry: { type: 'LineString', coordinates: [start, via, end] },
    legs: [{ distance, duration, steps: [
      { distance: distance / 2, maneuver: { type: 'depart', location: start } },
      { distance: distance / 2, name, maneuver: { type: 'turn', modifier: 'right', location: via } },
      { distance: 0, maneuver: { type: 'arrive', location: end } },
    ] }],
  };
}

function fixture(t, onPush = () => Response.json({}), onReply = () => Response.json({})) {
  const { sqlite, DB } = database(t);
  const env = {
    DB, LINE_DATA_KEY: randomBytes(32).toString('base64'), LINE_BOT_ID: '@example',
    LINE_CHANNEL_ID: '1234567890', LINE_CHANNEL_SECRET: randomUUID(),
  };
  const userId = 'U' + randomBytes(16).toString('hex');
  const token = randomUUID();
  const pushes = [], replies = [], incidents = [];
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const clock = () => new Date();
  const source = items => ({ status: items.length ? 'ok' : 'empty', items, updatedAt: clock().toISOString() });
  const feedLoader = async () => ({
    traffic: source([]), incidents: source(incidents), alerts: source([]), forecast: source([]),
  });
  const fetcher = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === 'routing.openstreetmap.de') {
      return Response.json({ code: 'Ok', routes: [
        route(4700, 660, [121.51853, 25.06853], '原道路'),
        route(5100, 760, [121.523, 25.06853], '替代道路'),
      ] });
    }
    assert.equal(url.origin, 'https://api.line.me');
    // workerd only accepts 'follow' and 'manual'. Never redirect the secret or token.
    assert.equal(req.redirect, 'manual');
    if (url.pathname === '/oauth2/v3/token') {
      const form = new URLSearchParams(await req.text());
      assert.equal(form.get('client_id'), env.LINE_CHANNEL_ID);
      assert.equal(form.get('client_secret'), env.LINE_CHANNEL_SECRET);
      return Response.json({ access_token: token, expires_in: 900 });
    }
    assert.equal(req.headers.get('authorization'), 'Bearer ' + token);
    if (url.pathname === '/v2/bot/message/reply') {
      replies.push((await req.json()).messages[0].text);
      return onReply(req, replies.length);
    }
    assert.equal(url.pathname, '/v2/bot/message/push');
    pushes.push(await req.json());
    return onPush(req, pushes.length);
  };
  const worker = createWorker({ fetcher, clock, feedLoader });
  function post(path, body, headers = {}) {
    return worker.fetch(new Request('https://worker.example/api/v1/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), env);
  }
  async function send(path, body) {
    const response = await post(path, body);
    const data = await response.json();
    assert.ok(response.ok, path + ' returned ' + response.status + ' ' + (data.error?.code ?? ''));
    return data;
  }
  function webhook(text, secret = env.LINE_CHANNEL_SECRET, recipient = userId) {
    const body = { events: [{
      type: 'message', mode: 'active', source: { type: 'user', userId: recipient },
      message: { type: 'text', text }, replyToken: randomUUID(), webhookEventId: randomUUID(), timestamp: Date.now(),
    }] };
    const signature = createHmac('sha256', secret).update(JSON.stringify(body)).digest('base64');
    return post('line/webhook', body, { 'x-line-signature': signature });
  }
  async function subscriptionInput() {
    const trip = { stops, mode: 'driving', departureAt: iso(90) };
    const plan = await send('plan', trip);
    assert.ok(plan.lineToken);
    return {
      ...trip, stops: stops.map(({ lat, lng }) => ({ lat, lng })), leadMinutes: 30, incidents: true,
      path: plan.routes[0].path, routeIndex: 0, planToken: plan.lineToken,
    };
  }
  async function subscribe() {
    const reminder = await send('line/reminders', await subscriptionInput());
    const { id, manageToken, code } = reminder;
    assert.ok(id && manageToken && code);
    return { handle: { id, manageToken }, phrase: '綁定 ' + code, ...reminder };
  }
  async function run(at) {
    t.mock.timers.setTime(base + at * minute);
    await worker.scheduled({}, env);
  }
  return { sqlite, userId, pushes, replies, incidents, subscriptionInput, subscribe, send, post, webhook, run };
}

test('navigation omits LINE tickets by default or without a boolean opt-in and never writes a summary', async t => {
  const f = fixture(t);
  for (const includeLineTicket of [undefined, false, 'true', 1]) {
    const plan = await f.send('plan', { stops, mode: 'driving', navigation: true, includeLineTicket });
    assert.equal(plan.storage, 'skipped');
    assert.equal(Object.hasOwn(plan, 'lineToken'), false);
    t.mock.timers.tick(2000); // Move beyond the shared router's rate limit.
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM plan_summaries').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM line_reminders').get().n, 0);
});

test('a requested navigation ticket binds the selected alternative for incidents without recording summaries', async t => {
  const f = fixture(t);
  const plan = await f.send('plan', { stops, mode: 'driving', departureAt: null, navigation: true, includeLineTicket: true });
  assert.equal(plan.storage, 'skipped');
  assert.ok(plan.lineToken);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM line_reminders').get().n, 0);
  const input = {
    mode: 'driving', stops: stops.map(({ lat, lng }) => ({ lat, lng })), departureAt: null,
    leadMinutes: 0, incidents: true, routeIndex: 1, path: plan.routes[1].path, planToken: plan.lineToken,
  };
  assert.equal((await f.post('line/reminders', { ...input, path: plan.routes[0].path })).status, 422);
  const { code, id, manageToken } = await f.send('line/reminders', input);
  assert.equal((await f.webhook('綁定 ' + code)).status, 200);
  assert.equal((await f.send('line/check', { id, manageToken })).status, 'active');
  f.incidents.push({
    id: 'selected-route', type: 'closure', title: '測試路段封閉', mustAvoid: true, radiusM: 25,
    lat: 25.06853, lng: 121.523, startsAt: iso(1), endsAt: iso(20),
  });
  await f.run(3);
  assert.equal(f.pushes.length, 1);
  assert.match(f.pushes[0].messages[0].text, /突發事件提醒/);
  assert.match(f.pushes[0].messages[0].text, /替代路線.*原道路/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM plan_summaries').get().n, 0);
});

test('LINE binds only the signed sender, sends one scheduled notice and rechecks the original route for closures', async t => {
  const f = fixture(t);
  const { handle, phrase, code } = await f.subscribe();
  const row = () => JSON.stringify(f.sqlite.prepare('SELECT * FROM line_reminders WHERE id = ?').get(handle.id));
  assert.equal(row().includes(code), false);
  const status = async () => (await f.send('line/check', handle)).status;
  assert.equal((await f.webhook(phrase, randomUUID())).status, 401);
  assert.equal(await status(), 'pending');
  assert.equal((await f.webhook(phrase)).status, 200);
  assert.equal(await status(), 'active');
  assert.equal((await f.send('line/check', handle)).confirmation, 'accepted');
  assert.match(f.replies[0], /智慧出遊已綁定本次行程/);
  assert.doesNotMatch(row(), /25\.04867|121\.523924|臺北車站|士林夜市/);
  assert.equal(row().includes(f.userId), false);
  assert.equal(row().includes(handle.manageToken), false);
  await f.webhook(phrase, undefined, 'U' + 'b'.repeat(32));
  await f.run(59);
  assert.equal(f.pushes.length, 0);
  await Promise.all([f.run(60), f.run(60)]);
  assert.equal(f.pushes.length, 1);
  assert.equal(f.pushes[0].to, f.userId);
  const first = JSON.stringify(f.pushes[0].messages);
  assert.match(first, /行前/);
  assert.doesNotMatch(first, /25\.04867|121\.523924/);
  const token = first.match(/#line=([A-Za-z0-9_.~-]+)/)?.[1];
  assert.ok(token);
  assert.equal(row().includes(token), false);
  const restored = await f.send('line/open', { token });
  assert.equal(restored.mode, 'driving');
  assert.deepEqual(restored.stops.map(s => [s.lat, s.lng]), stops.map(s => [s.lat, s.lng]));
  await f.run(63);
  assert.equal(f.pushes.length, 1);
  f.incidents.push({
    id: 'test-block', type: 'closure', title: '測試路段封閉', mustAvoid: true, radiusM: 25,
    lat: 25.06853, lng: 121.51853, startsAt: iso(67), endsAt: iso(120),
  });
  await f.run(70);
  assert.equal(f.pushes.length, 2);
  assert.match(JSON.stringify(f.pushes[1].messages), /封路|封閉/);
  assert.match(JSON.stringify(f.pushes[1].messages), /替代路線/);
  await f.run(80);
  assert.equal(f.pushes.length, 2);
  assert.equal((await f.send('line/cancel', handle)).status, 'cancelled');
  assert.equal(await status(), 'expired');
  assert.equal((await f.post('line/open', { token })).ok, false);
  await f.run(85);
  assert.equal(f.pushes.length, 2);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM plan_summaries').get().n, 1);
});

test('LINE answers a status check only for its sender and handles pasted binding text', async t => {
  const f = fixture(t);
  const { handle, code } = await f.subscribe();
  await f.webhook('綁定：123');
  assert.match(f.replies.at(-1), /12 碼/);
  assert.equal((await f.send('line/check', handle)).status, 'pending');
  await f.webhook('綁定\u200b' + code.slice(0, 6).toLowerCase() + '　' + code.slice(6));
  assert.match(f.replies.at(-1), /已綁定本次行程/);
  await f.webhook('我的提醒', undefined, 'U' + 'c'.repeat(32));
  assert.match(f.replies.at(-1), /沒有已綁定/);
  await f.webhook('我的提醒');
  assert.match(f.replies.at(-1), /已綁定 1 筆[\s\S]*13:30 出發[\s\S]*13:00[\s\S]*突發事件/);
  assert.doesNotMatch(f.replies.at(-1), /臺北車站|士林夜市|25\.04867|121\.523924|https:/);
  await f.run(300);
  await f.webhook('我的提醒');
  assert.match(f.replies.at(-1), /沒有已綁定/);
  assert.equal(f.pushes.length, 0);
});

test('LINE binding survives an unconfirmed reply and the original notification can still be sent', async t => {
  const f = fixture(t, undefined, () => new Response(null, { status: 429 }));
  const { handle, phrase } = await f.subscribe();
  assert.equal((await f.webhook(phrase)).status, 200);
  const status = await f.send('line/check', handle);
  assert.equal(status.status, 'active');
  assert.equal(status.confirmation, 'unknown');
  assert.equal(f.replies.length, 1);
  assert.equal(f.pushes.length, 0);
  await f.run(60);
  assert.equal(f.pushes.length, 1);
  assert.match(f.pushes[0].messages[0].text, /行前提醒/);
});

test('LINE cancellation during the acknowledgement cannot be overwritten by the reply', async t => {
  let handle;
  const f = fixture(t, undefined, async () => {
    assert.equal((await f.send('line/check', handle)).confirmation, 'sending');
    assert.equal((await f.send('line/cancel', handle)).status, 'cancelled');
    return Response.json({});
  });
  const r = await f.subscribe();
  handle = r.handle;
  await f.webhook(r.phrase);
  assert.equal((await f.send('line/check', handle)).status, 'expired');
  await f.run(60);
  assert.equal(f.pushes.length, 0);
});

test('LINE rejects route substitution and clears expired subscriptions before sending', async t => {
  const f = fixture(t);
  const body = await f.subscriptionInput();
  const rerouted = structuredClone(body);
  rerouted.path[1][1] += .001;
  assert.equal((await f.post('line/reminders', rerouted)).ok, false);
  const reminder = await f.send('line/reminders', body);
  await f.webhook('綁定 ' + reminder.code);
  const stranger = { id: reminder.id, manageToken: randomBytes(24).toString('base64url') };
  assert.notEqual((await f.send('line/cancel', stranger)).status, 'cancelled');
  const handle = { ...stranger, manageToken: reminder.manageToken };
  assert.equal((await f.send('line/check', handle)).status, 'active');
  await f.run(300);
  assert.equal(f.pushes.length, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM line_reminders').get().n, 0);
});

test('LINE pending codes expire without notification and active reminders can be cancelled by their owner', async t => {
  const f = fixture(t);
  const pending = await f.subscribe();
  await f.run(11);
  await f.webhook(pending.phrase);
  assert.equal((await f.send('line/check', pending.handle)).status, 'expired');
  const active = await f.subscribe();
  await f.webhook(active.phrase);
  await f.webhook('取消提醒', undefined, 'U' + 'c'.repeat(32));
  assert.equal((await f.send('line/check', active.handle)).status, 'active');
  await f.webhook('取消提醒');
  assert.equal((await f.send('line/check', active.handle)).status, 'expired');
  await f.run(60);
  assert.equal(f.pushes.length, 0);
});

test('LINE retries the exact notification after a timeout and accepts an already-delivered acknowledgement', async t => {
  const keys = [];
  const f = fixture(t, (req, count) => {
    keys.push(req.headers.get('x-line-retry-key'));
    if (count === 1) throw new Error('simulated network timeout');
    return new Response(null, { status: 409, headers: { 'x-line-accepted-request-id': randomUUID() } });
  });
  const { phrase } = await f.subscribe();
  await f.webhook(phrase);
  f.incidents.push({
    id: 'combined', type: 'accident', title: '測試交通事故', lat: 25.06853, lng: 121.51853,
    startsAt: iso(58), endsAt: iso(95),
  });
  await f.run(60);
  await f.run(61);
  await f.run(62);
  assert.equal(f.pushes.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.deepEqual(f.pushes[0], f.pushes[1]);
  assert.match(f.pushes[0].messages[0].text, /行前提醒[\s\S]*交通事故/);
  await f.run(80);
  assert.equal(f.pushes.length, 2);
});

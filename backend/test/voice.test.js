import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspect } from 'node:util';
import { createWorker } from '../src/worker.js';

const clock = () => new Date('2026-12-21T12:00:00+08:00');
const navigate = (places, origin = '', mode = 'driving') => ({ action: 'navigate', origin, places, mode });

function harness(t, reply, key = 'mock-voice-key') {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../migrations/0003_gemini_usage.sql', import.meta.url), 'utf8'));
  const queries = [];
  const DB = {
    prepare(query) {
      queries.push(query);
      const stmt = sql.prepare(query);
      return { bind(...args) {
        queries.push(args);
        return { async first() { return stmt.get(...args) ?? null; } };
      } };
    },
  };
  const calls = [];
  const worker = createWorker({ clock, fetcher: async (url, init) => {
    calls.push(JSON.parse(init.body));
    if (typeof reply === 'function') return reply();
    return Response.json({ candidates: [{
      finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(reply) }] },
    }] });
  } });
  async function parse(sentence, context, parser = 'voice') {
    const response = await worker.fetch(new Request('https://worker.example/api/v1/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parser, sentence, context }),
    }), { DB, GEMINI_API_KEY: key });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return response.json();
  }
  return { parse, calls, queries };
}

test('voice accepts a short destination, spoken corrections and an explicit walking route', async t => {
  for (const [sentence, expected] of [
    ['101', navigate(['101'])],
    ['我選成大，呃不，改去101，然後去士林夜市', navigate(['101', '士林夜市'])],
    ['從臺北車站走路去中正紀念堂再回Z1X', navigate(['中正紀念堂', 'Z1X'], '臺北車站', 'walking')],
  ]) {
    const { parse, calls } = harness(t, expected);
    const result = await parse(sentence);
    assert.equal(result.parser, 'gemini');
    for (const [field, value] of Object.entries(expected)) assert.deepEqual(result[field], value, field);
    assert.equal(calls.length, 1);
    assert.ok(JSON.stringify(calls[0].contents).includes(sentence.normalize('NFKC')));
  }
});

test('spoken digits may be normalized without substituting a different destination', async t => {
  const ok = harness(t, navigate(['101', '401']));
  const spoken = await ok.parse('先去一零一，然後去四零一');
  assert.deepEqual(spoken.places, ['101', '401']);
  assert.equal(spoken.parser, 'gemini');
  const wrong = harness(t, navigate(['101']));
  const bad = await wrong.parse('去四零一');
  assert.notEqual(bad.parser, 'gemini');
  assert.ok(!bad.places.includes('101'));
});

test('voice can replace only the last stop using the previous route as context', async t => {
  const context = { origin: '淡水老街', places: ['士林夜市', '台北101'], mode: 'driving' };
  const expected = navigate(['士林夜市', '大安森林公園'], context.origin);
  const { parse, calls } = harness(t, expected);
  const result = await parse('最後一站改去大安森林公園', context);
  assert.equal(result.parser, 'gemini');
  assert.equal(result.action, 'navigate');
  assert.equal(result.origin, context.origin);
  assert.deepEqual(result.places, expected.places);
  const payload = JSON.stringify(calls[0].contents);
  for (const place of [context.origin, ...context.places]) assert.ok(payload.includes(place));
});

test('an unclear request or cancellation produces no navigation target', async t => {
  for (const [sentence, action] of [['我要去那個地方', 'clarify'], ['取消', 'cancel']]) {
    const { parse } = harness(t, { action, origin: '', places: [], mode: 'driving' });
    const result = await parse(sentence);
    assert.equal(result.action, action);
    assert.deepEqual(result.places, []);
  }
});

test('voice rejects invented destinations and origins, invalid modes and too many stops from the model', async t => {
  for (const invalid of [
    navigate(['台北101', '士林夜市']), navigate(['台北101'], '桃園機場'),
    navigate(['台北101'], '', 'flying'), navigate([]),
  ]) {
    const { parse, calls } = harness(t, invalid);
    const result = await parse('我要去台北101');
    assert.equal(calls.length, 1);
    assert.notEqual(result.parser, 'gemini');
    assert.ok(result.places.length <= 4);
    assert.doesNotMatch(JSON.stringify(result), /士林夜市|桃園機場|flying/);
  }
  const places = ['臺北車站', '中正紀念堂', '大安森林公園', '台北101', '士林夜市'];
  const { parse } = harness(t, navigate(places));
  const oversized = await parse('先去' + places.join('再去'));
  assert.notEqual(oversized.parser, 'gemini');
  assert.equal(oversized.action, 'clarify');
});

test('voice falls back to rules on missing configuration, throttling and timeout', async t => {
  for (const [key, reply, fallback] of [
    ['', null, 'not_configured'],
    ['mock-key', () => new Response(null, { status: 429 }), 'rate_limited'],
    ['mock-key', () => { throw new DOMException('timeout', 'TimeoutError'); }, 'unavailable'],
  ]) {
    const { parse, calls } = harness(t, reply, key);
    const result = await parse('導航到臺北車站');
    assert.equal(result.parser, 'rules');
    assert.equal(result.fallback, fallback);
    assert.ok(['navigate', 'clarify'].includes(result.action));
    assert.equal(calls.length, key ? 1 : 0);
  }
});

test('voice fallback preserves the two named landmarks and mode on a first turn', async t => {
  const { parse } = harness(t, () => new Response(null, { status: 429 }));
  for (const [sentence, origin, destination] of [
    ['從台北車站到士林夜市', '台北車站', '士林夜市'],
    ['從北車到台北101', '北車', '台北101'],
    [' 從 北車， 到 台北 １０１。 ', '北車', '台北101'],
    ['從臺北車站, 到士林夜市.', '臺北車站', '士林夜市'],
    ['從大安森林公園到龍山寺！', '大安森林公園', '龍山寺'],
  ]) {
    const result = await parse(sentence, { mode: 'walking' });
    assert.equal(result.parser, 'rules');
    assert.equal(result.fallback, 'rate_limited');
    assert.equal(result.action, 'navigate');
    assert.equal(result.mode, 'walking');
    assert.equal(result.origin, origin);
    assert.deepEqual(result.places, [destination]);
  }
});

test('voice fallback asks for clarification rather than guessing a route or dropping previous stops', async t => {
  const { parse } = harness(t, null, '');
  for (const [sentence, context] of [
    ['明天下午五點從北車到台北101'], ['從北車到士林夜市，晚上六點出發'],
    ['從北車到台北101再去士林夜市'], ['從北車到台北101到士林夜市'],
    ['從北車到台北101，呃不，改成士林夜市'], ['從北車到台北101取消'],
    ['從北車到Z1X'], ['從 Z 1 X 到台北101'], ['從北車到那個地方'],
    ['從北車到臺北車站'], ['從北車到'], ['從北車到台北101', { focus: 0 }],
    ['從台北車站到士林夜市', { origin: '西門町', places: ['中正紀念堂', '台北101'] }],
  ]) {
    const result = await parse(sentence, context);
    assert.equal(result.action, 'clarify', sentence);
    assert.equal(result.origin, '');
    assert.deepEqual(result.places, []);
  }
  assert.equal((await parse('取消導航')).action, 'cancel');
});

test('voice and text parsing share the daily call limit', async t => {
  const { parse, calls } = harness(t, navigate(['士林夜市']));
  for (let i = 0; i < 30; i++) {
    assert.equal((await parse('我要去士林夜市')).parser, 'gemini');
  }
  for (const parser of ['voice', 'gemini']) {
    const result = await parse('從臺北車站到士林夜市', undefined, parser);
    assert.equal(result.parser, 'rules');
    assert.equal(result.fallback, 'rate_limited');
  }
  assert.equal(calls.length, 30);
});

test('voice never sends a street number in the current or previous turn to Gemini, D1 or logs', async t => {
  const address = '測試市範例路二段987號';
  const logs = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, level, (...args) => logs.push(inspect(args, { depth: null })));
  }
  const { parse, calls, queries } = harness(t, navigate(['臺北車站']));
  await parse('帶我去' + address);
  await parse('改去臺北車站', { origin: address, places: ['淡水老街'], mode: 'driving' });
  await parse('再去臺北車站', { origin: '', places: [address], mode: 'driving' });
  assert.ok(!JSON.stringify({ calls, queries, logs }).includes(address));
  const sentence = '導航到臺北車站';
  await parse(sentence);
  assert.ok(queries.length > 0);
  assert.doesNotMatch(JSON.stringify({ queries, logs }), /臺北車站|mock-voice-key/);
});

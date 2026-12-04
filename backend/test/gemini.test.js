import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorker } from '../src/worker.js';

const now = new Date('2026-12-04T13:00:00+08:00');
const clock = () => now;
const key = 'mock-gemini-key';
const sentence = '從臺北車站出發，先去大稻埕，再到士林夜市';
const places = ['臺北車站', '大稻埕', '士林夜市'];
const ruleResult = { places, departureAt: null, status: 'needs_confirmation' };

function request(body) {
  return new Request('https://worker.example/api/v1/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function candidate(output = { places, departureAt: null }) {
  return Response.json({ candidates: [{
    finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }] },
  }] });
}

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../migrations/0003_gemini_usage.sql', import.meta.url), 'utf8'));
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return { bind(...values) {
        return {
          async first() { return statement.get(...values) ?? null; },
          async run() { return statement.run(...values); },
        };
      } };
    },
  };
}

test('the original parser stays local with a Gemini key configured', async t => {
  let sent = 0;
  const worker = createWorker({ clock, fetcher: async () => { sent++; return candidate(); } });
  const response = await worker.fetch(request({ sentence }), { DB: database(t), GEMINI_API_KEY: key });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), ruleResult);
  assert.equal(sent, 0);
});

test('rule parsing recognizes returning home and preserves names such as 回龍', async () => {
  const worker = createWorker({ clock, fetcher: async () => assert.fail('Rule parsing must stay local') });
  for (const [sentence, places] of [
    ['從淡水回家', ['淡水', '家']],
    ['從淡水回Z1X', ['淡水', 'Z1X']],
    ['從淡水回到Z1X', ['淡水', 'Z1X']],
    ['從淡水老街 到士林夜市 在回家', ['淡水老街', '士林夜市', '家']],
    ['從淡水老街 到士林夜市 在回Z1X', ['淡水老街', '士林夜市', 'Z1X']],
    ['從回龍到臺北車站', ['回龍', '臺北車站']],
    ['從回龍回家', ['回龍', '家']],
  ]) {
    const response = await worker.fetch(request({ sentence }));
    assert.equal(response.status, 200, sentence);
    assert.deepEqual(await response.json(), { ...ruleResult, places }, sentence);
  }
});

test('a Gemini outage falls back to rule parsing without replacing the home token', async t => {
  const sentence = '從淡水老街 到士林夜市 在回Z1X';
  let sent;
  const worker = createWorker({ clock, fetcher: async (url, init) => {
    sent = JSON.parse(init.body).contents[0].parts[0].text;
    return new Response(null, { status: 503 });
  } });
  const response = await worker.fetch(request({ sentence, parser: 'gemini' }), {
    DB: database(t), GEMINI_API_KEY: key,
  });
  assert.equal(sent, sentence);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ...ruleResult, places: ['淡水老街', '士林夜市', 'Z1X'], parser: 'rules', fallback: 'unavailable',
    failure: { stage: 'upstream', status: 503 },
  });
});

test('the Gemini option sends colloquial routes without rewriting them as rule syntax', async t => {
  const sentence = '我人在淡水，想先去臺北車站，再回Z1X';
  const places = ['淡水', '臺北車站', 'Z1X'];
  let calls = 0;
  const worker = createWorker({ clock, fetcher: async (url, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).contents[0].parts[0].text, sentence.normalize('NFKC'));
    return candidate({ places, departureAt: null });
  } });
  const env = { DB: database(t), GEMINI_API_KEY: key };
  const rules = await worker.fetch(request({ sentence }), env);
  assert.equal(rules.status, 422);
  assert.equal(calls, 0);
  const model = await worker.fetch(request({ sentence, parser: 'gemini' }), env);
  assert.equal(model.status, 200);
  assert.deepEqual(await model.json(), { ...ruleResult, places, parser: 'gemini' });
  assert.equal(calls, 1);
});

test('Gemini parses an explicitly requested sentence and uses the key in a header only', async t => {
  const input = '臺北車站出發，我想下午兩點先去大稻埕，最後到士林夜市。';
  const calls = [];
  const worker = createWorker({ clock, fetcher: async (url, init) => {
    calls.push({ url: String(url), init });
    return candidate({ places, departureAt: '2026-12-04T14:00:00+08:00' });
  } });
  const response = await worker.fetch(request({ sentence: input, parser: 'gemini' }), {
    DB: database(t), GEMINI_API_KEY: key,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ...ruleResult, departureAt: '2026-12-04T06:00:00.000Z', parser: 'gemini',
  });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent');
  assert.equal(init.redirect, 'manual');
  assert.equal(new Headers(init.headers).get('x-goog-api-key'), key);
  assert.ok(!init.body.includes(key));
  const body = JSON.parse(init.body);
  assert.ok(body.systemInstruction);
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.generationConfig.responseJsonSchema.properties.places.type, 'array');
  assert.ok(body.contents[0].parts.some(part => part.text === input.normalize('NFKC')));
});

test('missing Gemini configuration and private address input never go to Google', async t => {
  let sent = 0;
  const worker = createWorker({ clock, fetcher: async () => { sent++; return candidate(); } });
  const missing = await worker.fetch(request({ sentence, parser: 'gemini' }));
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), { ...ruleResult, parser: 'rules', fallback: 'not_configured' });
  const unparseable = await worker.fetch(request({ sentence: '臺北車站出發再到士林夜市', parser: 'gemini' }));
  assert.equal(unparseable.status, 422);
  const { error } = await unparseable.json();
  assert.equal(error.code, 'needs_confirmation');
  assert.equal(error.fallback, 'not_configured');

  const privateAddress = '臺北市中正區忠孝西路一段49號';
  const local = await worker.fetch(request({ sentence: '從臺北車站到' + privateAddress, parser: 'gemini' }), {
    DB: database(t), GEMINI_API_KEY: key,
  });
  assert.equal(local.status, 200);
  assert.deepEqual(await local.json(), {
    ...ruleResult, places: ['臺北車站', privateAddress], parser: 'rules', fallback: 'private_input',
  });
  assert.equal(sent, 0);
});

test('Google quota errors and invented places fall back to rules', async t => {
  const replies = [new Response(null, { status: 429 }), candidate({
    places: ['臺北車站', '新店區公所', '士林夜市'], departureAt: null,
  })];
  const env = { DB: database(t), GEMINI_API_KEY: key };
  for (const [index, fallback] of ['rate_limited', 'unavailable'].entries()) {
    const worker = createWorker({ clock, fetcher: async () => replies[index] });
    const response = await worker.fetch(request({ sentence, parser: 'gemini' }), env);
    assert.equal(response.status, 200);
    const failure = index === 0 ? { stage: 'upstream', status: 429 } : { stage: 'response' };
    assert.deepEqual(await response.json(), { ...ruleResult, parser: 'rules', fallback, failure });
  }
});

test('the Gemini result keeps the existing 24-hour departure limit', async t => {
  const worker = createWorker({ clock, fetcher: async () => candidate({
    places, departureAt: '2026-12-05T15:00:00+08:00',
  }) });
  const response = await worker.fetch(request({ sentence: '明天下午三點' + sentence, parser: 'gemini' }), {
    DB: database(t), GEMINI_API_KEY: key,
  });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error.code, 'departure_outside_window');
});

test('separate workers share the daily Gemini request cap and reset after Taipei midnight', async t => {
  let current = new Date('2026-12-04T23:59:59+08:00');
  let sent = 0;
  const env = { DB: database(t), GEMINI_API_KEY: key };
  const run = () => createWorker({ clock: () => current, fetcher: async () => {
    sent++;
    return candidate();
  } }).fetch(request({ sentence, parser: 'gemini' }), env);

  const calls = await Promise.all(Array.from({ length: 31 }, run));
  assert.ok(calls.every(response => response.status === 200));
  const results = await Promise.all(calls.map(response => response.json()));
  assert.equal(results.filter(result => result.parser === 'gemini').length, 30);
  assert.deepEqual(results.find(result => result.parser === 'rules'), {
    ...ruleResult, parser: 'rules', fallback: 'rate_limited',
  });
  assert.equal(sent, 30);

  current = new Date('2026-12-05T00:00:00+08:00');
  assert.equal((await (await run()).json()).parser, 'gemini');
  assert.equal(sent, 31);
});

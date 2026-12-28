import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createWorker } from '../src/worker.js';

test('LINE requires the signature of the original bytes, including for verification probes', async () => {
  const worker = createWorker();
  const env = { LINE_CHANNEL_SECRET: randomUUID() };
  const raw = '{ "events": [], "destination":"測試" }';
  const sign = text => createHmac('sha256', env.LINE_CHANNEL_SECRET).update(text).digest('base64');
  const send = (body, sig, config = env) => worker.fetch(new Request('https://example.test/api/v1/line/webhook', {
    method: 'POST', body, headers: sig ? { 'x-line-signature': sig } : {},
  }), config);
  assert.equal((await send(raw, sign(raw))).status, 200);
  assert.equal((await send(raw, null)).status, 401);
  assert.equal((await send(raw + ' ', sign(raw))).status, 401);
  assert.equal((await send(raw, sign(raw), {})).status, 503);
  assert.equal((await send('{}', sign('{}'))).status, 400);
  assert.equal((await send('[', sign('['))).status, 400);
  assert.equal((await send('a'.repeat(270000), sign(''))).status, 413);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const math = vm.runInNewContext(readFileSync(new URL('../../guidance.js', import.meta.url), 'utf8') + '\nguideMath');
const route = { path: [[25,121], [25.001,121], [25.001,121.001]], distance: 210, steps: [
  { type: 'depart', at: 0, leg: 0 },
  { type: 'turn', at: 110, leg: 0, modifier: 'right', name: '測試路' },
  { type: 'arrive', at: 160, leg: 0, lat: 25.001, lng: 121.0005 },
  { type: 'depart', at: 160, leg: 1 },
  { type: 'arrive', at: 210, leg: 1, lat: 25.001, lng: 121.001 },
] };
const points = [{ name: '起點' }, { name: '第一站' }, { name: '終點' }];

test('navigation follows the road around bends and rejects impossible jumps', () => {
  const track = math.line(route);
  const bend = math.project(track, { lat: 25.001, lng: 121 }, 80);
  assert.ok(Math.abs(bend.at - 110) < 2 && bend.gap < 1);
  assert.ok(math.project(track, { lat: 25.001, lng: 121.001 }, 5, 30).gap > 50);
  assert.equal(math.line({ path: [[25,121], [25,121]], distance: 0 }), null);
});

test('turn prompts and pending waypoints advance in order', () => {
  const steps = math.instructions(route, points);
  assert.equal(math.next(steps, 40, 0).text, '右轉 · 測試路');
  assert.equal(math.next(steps, 120, 0).text, '途經第一站');
  assert.equal(math.remaining(points, route, 100, route.steps[2], 0), 0);
  assert.equal(math.remaining(points, route, 160, route.steps[2], 0), 1);
  assert.equal(math.next(steps, 161, 1).text, '抵達終點');
  assert.equal(math.instructions({steps:[]}, points).length, 0);
});

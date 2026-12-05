
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoff, full, equal, spread, clamp } from '../src/jitter.mjs';

test('零次重试用基础延迟', () => {
  assert.equal(backoff(0), 100);
});
test('每次翻倍', () => {
  assert.equal(backoff(2), 400);
});
test('不超过上限', () => {
  assert.equal(backoff(20, { maxMs: 1000 }), 1000);
});
test('全抖动落在零到上限之间', () => {
  const v = full(1000, () => 0.5);
  assert.equal(v, 500);
});
test('全抖动下界为零', () => {
  assert.equal(full(1000, () => 0), 0);
});
test('等抖动不小于基准部分', () => {
  const v = equal(1000, { rand: () => 0 });
  assert.equal(v, 500);
});
test('等抖动不超过上限', () => {
  assert.ok(equal(1000, { rand: () => 1 }) <= 1000);
});
test('去同步把延迟摊开', () => {
  const r = spread(['a', 'b', 'c'], 2);
  const delays = r.map((x) => x.delayMs);
  assert.equal(new Set(delays).size, delays.length);
});
test('去同步保留全部客户端', () => {
  assert.equal(spread(['a', 'b'], 1).length, 2);
});
test('夹住上限', () => {
  assert.equal(clamp(99999, 1000), 1000);
});
test('负值夹到零', () => {
  assert.equal(clamp(-5, 1000), 0);
});

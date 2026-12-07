
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weight, ready, timeout, rollback } from '../src/warmup.mjs';

test('刚开始权重为零', () => {
  assert.equal(weight(0, { rampMs: 1000 }), 0);
});
test('时间到权重为一', () => {
  assert.equal(weight(1000, { rampMs: 1000 }), 1);
});
test('中途按比例', () => {
  assert.equal(weight(500, { rampMs: 1000 }), 0.5);
});
test('无需预热直接为一', () => {
  assert.equal(weight(0, { rampMs: 0 }), 1);
});
test('未开始不就绪', () => {
  assert.equal(ready({}, 0).reason, 'not_started');
});
test('开始后就有权重', () => {
  assert.ok(ready({ startedAt: 0 }, 100).weight > 0);
});
test('迟迟不完成判超时', () => {
  assert.equal(timeout({ startedAt: 0, rampMs: 1000 }, 10000).timedOut, true);
});
test('回滚权重归零', () => {
  assert.equal(rollback({ weight: 1 }).weight, 0);
});

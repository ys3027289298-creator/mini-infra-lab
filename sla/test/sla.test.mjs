
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availability, errorBudget, withinSLA, allowedDowntimeMinutes, rollingStatus } from '../src/sla.mjs';

test('可用性', () => {
  assert.equal(availability(999, 1000), 0.999);
});
test('零样本返回 -1', () => {
  assert.equal(availability(0, 0), -1);
});

test('错误预算', () => {
  assert.equal(errorBudget(1000, 0.99), 10);
});
test('非法参数返回 null', () => {
  assert.equal(errorBudget(1000, 1.5), null);
});
test('零目标返回 null', () => {
  assert.equal(errorBudget(100, 0), null);
});

test('超预算不达标', () => {
  assert.equal(withinSLA(20, 1000, 0.99).ok, false);
});
test('在预算内达标', () => {
  assert.equal(withinSLA(5, 1000, 0.99).ok, true);
});
test('给出剩余预算', () => {
  assert.equal(withinSLA(3, 1000, 0.99).left, 7);
});
test('非法目标返回 null', () => {
  assert.equal(withinSLA(1, 100, 0), null);
});

test('年停机分钟', () => {
  const r = allowedDowntimeMinutes(365 * 24 * 60, 0.999);
  assert.ok(Math.abs(r - 525.6) < 1);
});
test('非法目标返回 -1', () => {
  assert.equal(allowedDowntimeMinutes(100, 0), -1);
});

test('滚动判定', () => {
  const r = rollingStatus([{ at: 1, failures: 1, samples: 1000 }, { at: 2, failures: 50, samples: 1000 }], 0.99);
  assert.deepEqual(r.map((x) => x.ok), [true, false]);
});

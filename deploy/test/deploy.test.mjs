
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rollingPlan, isReady, deployWindow, shouldRollback } from '../src/deploy.mjs';

test('分批覆盖全部实例', () => {
  const p = rollingPlan(5, { batchSize: 2 });
  assert.equal(p.reduce((a, b) => a + b.size, 0), 5);
});
test('每批可容忍一个不可用', () => {
  const p = rollingPlan(4, { batchSize: 2, maxUnavailable: 1 });
  assert.equal(p[0].healthyRequired, 1);
});
test('零实例返回空', () => {
  assert.deepEqual(rollingPlan(0), []);
});
test('非法批次返回空', () => {
  assert.deepEqual(rollingPlan(4, { batchSize: 0 }), []);
});

test('连续成功才算就绪', () => {
  assert.equal(isReady([true, true, true]), true);
});
test('中间失败不算就绪', () => {
  assert.equal(isReady([true, false, true]), false);
});
test('不足次数不算就绪', () => {
  assert.equal(isReady([true, true]), false);
});
test('空探针不算就绪', () => {
  assert.equal(isReady([]), false);
});

test('部署窗口按批次累加', () => {
  const p = rollingPlan(4, { batchSize: 2 });
  assert.equal(deployWindow(p, { batchMs: 100, probeMs: 50 }), 300);
});
test('非法参数返回 -1', () => {
  assert.equal(deployWindow([], { batchMs: 0 }), -1);
});

test('错误率高回滚', () => {
  assert.equal(shouldRollback({ errorRate: 0.2, readyCount: 5, desired: 5 }).reason, 'error_rate');
});
test('就绪不足回滚', () => {
  assert.equal(shouldRollback({ errorRate: 0, readyCount: 1, desired: 5 }).reason, 'not_ready');
});
test('健康则不回滚', () => {
  assert.equal(shouldRollback({ errorRate: 0, readyCount: 5, desired: 5 }).rollback, false);
});

import { compareStrategies } from '../src/deploy.mjs';

test('并行部署不可用时长更短', () => {
  const rows = compareStrategies({ instances: 10, batchSize: 5, drainMs: 1000, stopMs: 1000, startMs: 5000, cutoverMs: 200 });
  assert.equal(rows[0].strategy, 'parallel');
  assert.equal(rows[0].unavailableMs, 2 * 200);
  assert.equal(rows[1].unavailableMs, 2 * (1000 + 1000 + 5000 + 200));
});
test('原地替换不占额外资源', () => {
  const rows = compareStrategies({ instances: 10, batchSize: 5, startMs: 5000, cutoverMs: 200 });
  const inPlace = rows.find((r) => r.strategy === 'in_place');
  assert.equal(inPlace.extraResourceInstanceMs, 0);
  const parallel = rows.find((r) => r.strategy === 'parallel');
  assert.ok(parallel.extraResourceInstanceMs > 0);
});
test('原地替换那批实例在切换期间全丢', () => {
  const rows = compareStrategies({ instances: 10, batchSize: 5, startMs: 5000, cutoverMs: 200 });
  const inPlace = rows.find((r) => r.strategy === 'in_place');
  assert.equal(inPlace.peakLostCapacity, 0.5);
  assert.equal(inPlace.coexists, false);
});
test('排序依次看不可用时长、资源占用', () => {
  // 两边不可用都为 0 时，省资源的一方胜出
  const rows = compareStrategies({ instances: 4, batchSize: 4, startMs: 0, cutoverMs: 0, teardownMs: 0 });
  assert.equal(rows[0].strategy, 'in_place');
});
test('非法参数返回空', () => {
  assert.deepEqual(compareStrategies({ instances: 0 }), []);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuota, oversell } from '../src/quota.mjs';

test('申请成功', () => {
  const q = createQuota({ cpu: 10, memory: 100, storage: 1000 });
  assert.equal(q.request({ cpu: 2 }).ok, true);
});
test('超额被拒', () => {
  const q = createQuota({ cpu: 1, memory: 1, storage: 1 });
  assert.equal(q.request({ cpu: 2 }).reason, 'cpu_exceeded');
});
test('拒绝时不占用其他资源', () => {
  const q = createQuota({ cpu: 1, memory: 100, storage: 100 });
  q.request({ cpu: 5, memory: 10 });
  assert.equal(q.available.memory, 100);
});
test('释放后可用', () => {
  const q = createQuota({ cpu: 10, memory: 10, storage: 10 });
  q.request({ cpu: 10 });
  q.release({ cpu: 10 });
  assert.equal(q.available.cpu, 10);
});
test('释放不会变负', () => {
  const q = createQuota({ cpu: 10, memory: 10, storage: 10 });
  q.release({ cpu: 100 });
  assert.equal(q.available.cpu, 10);
});
test('使用率', () => {
  const q = createQuota({ cpu: 10, memory: 100, storage: 100 });
  q.request({ cpu: 5 });
  assert.equal(q.usage().cpu, 0.5);
});
test('超额时给出剩余量', () => {
  const q = createQuota({ cpu: 10, memory: 1, storage: 1 });
  q.request({ cpu: 8 });
  assert.equal(q.request({ cpu: 5 }).left, 2);
});

test('超卖计算', () => {
  assert.equal(oversell(10, 0.5), 15);
});
test('零超卖等于物理量', () => {
  assert.equal(oversell(10, 0), 10);
});
test('非法比例返回 -1', () => {
  assert.equal(oversell(10, 2), -1);
});

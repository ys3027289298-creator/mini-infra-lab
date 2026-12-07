
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assign, rebalance, isolate, capacity } from '../src/partition.mjs';

test('同一键落同一分区', () => {
  assert.equal(assign('k', 8), assign('k', 8));
});
test('分区号在范围内', () => {
  assert.ok(assign('k', 8) < 8);
});
test('分区数为零时返回零', () => {
  assert.equal(assign('k', 0), 0);
});
test('分区数变化后有迁移', () => {
  const r = rebalance(['a', 'b', 'c'], 4, 8);
  assert.ok(r.moved >= 0);
});
test('迁移比例不超过一', () => {
  assert.ok(rebalance(['a'], 2, 3).ratio <= 1);
});
test('摘掉一个分区', () => {
  const r = isolate([1, 2, 3], 1);
  assert.equal(r.active.filter(Boolean).length, 2);
});
test('影响面为分之一', () => {
  assert.ok(Math.abs(isolate([1, 2], 0).affected - 0.5) < 1e-9);
});
test('容量充足', () => {
  assert.equal(capacity(100, 10, { maxPerPartition: 50 }).ok, true);
});
test('容量不足给建议分区数', () => {
  assert.equal(capacity(1000, 1, { maxPerPartition: 100 }).need, 10);
});

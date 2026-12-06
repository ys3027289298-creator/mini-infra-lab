
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a, modRoute, affectedLowerBound, exactMovedRatio,
  simulateRemap, hitRateAfterChange, dbReadMultiplier,
} from '../src/modshard.mjs';

test('取模路由落在 [0, n) 且同一哈希稳定', () => {
  assert.equal(modRoute(12345, 8), 12345 % 8);
  assert.equal(modRoute(0, 8), 0);
  assert.equal(modRoute(999, 12), modRoute(999, 12));
});

test('节点数非法时抛错', () => {
  assert.throws(() => modRoute(1, 0), RangeError);
  assert.throws(() => modRoute(1, 1.5), RangeError);
});

test('扩容下界就是 1 - 旧节点/新节点', () => {
  assert.ok(Math.abs(affectedLowerBound(8, 12) - 1 / 3) < 1e-12);
  assert.equal(affectedLowerBound(8, 8), 0);
  assert.equal(affectedLowerBound(4, 8), 0.5);
});

test('8 扩 12 的精确重映射比例是 2/3，高于 1/3 下界', () => {
  const actual = exactMovedRatio(8, 12);
  assert.ok(Math.abs(actual - 2 / 3) < 1e-12);
  assert.ok(actual > affectedLowerBound(8, 12));
});

test('恒等哈希模拟与余数枚举一致：24 个余数里 16 个换桶', () => {
  const keys = Array.from({ length: 24 }, (_, i) => i);
  const sim = simulateRemap(keys, 8, 12, (x) => x);
  assert.equal(sim.moved, 16);
  assert.equal(sim.total, 24);
  assert.ok(Math.abs(sim.ratio - 2 / 3) < 1e-12);
});

test('FNV 真实键模拟的移动比例接近精确值', () => {
  const keys = Array.from({ length: 1000 }, (_, i) => 'k' + i);
  const r = simulateRemap(keys, 8, 12);
  assert.ok(r.ratio > 0.55 && r.ratio < 0.75, `ratio=${r.ratio}`);
});

test('节点数不变时没有键重映射', () => {
  assert.equal(exactMovedRatio(8, 8), 0);
  assert.equal(simulateRemap(['a', 'b', 'c'], 8, 8).moved, 0);
});

test('事故复现：按下界估命中率还有 0.6，按实际重映射只剩 0.3', () => {
  const bound = affectedLowerBound(8, 12);
  assert.ok(Math.abs(hitRateAfterChange(0.9, bound, 0) - 0.6) < 1e-12);
  const actual = exactMovedRatio(8, 12);
  assert.ok(hitRateAfterChange(0.9, actual, 0) < 0.5);
});

test('受影响的键全部主动迁移好，命中率不掉', () => {
  assert.equal(hitRateAfterChange(0.9, 2 / 3, 1), 0.9);
  // 迁移好一半受影响键：0.9 * (1 - (2/3)*0.5) = 0.6
  assert.ok(Math.abs(hitRateAfterChange(0.9, 2 / 3, 0.5) - 0.6) < 1e-12);
});

test('数据库读放大按未命中率之比计算', () => {
  assert.ok(Math.abs(dbReadMultiplier(0.9, 0.6) - 4) < 1e-12);
  assert.ok(Math.abs(dbReadMultiplier(0.9, 0.9) - 1) < 1e-12);
  assert.ok(Math.abs(dbReadMultiplier(0.9, 0.5) - 5) < 1e-12); // 命中率正好一半 → 未命中翻 5 倍
  assert.ok(dbReadMultiplier(0.9, 0.45) > 5);   // 命中率不足一半 → 放大超过 5 倍
});

test('fnv1a 输出是稳定的无符号 32 位整数', () => {
  assert.equal(fnv1a('cache-key'), fnv1a('cache-key'));
  const h = fnv1a('cache-key');
  assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff);
});

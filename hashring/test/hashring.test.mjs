
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRing, lookup, impact, balance } from '../src/hashring.mjs';

// 用 FNV-1a：乘 31 那种实现对「a#0」和「a#1」只差 1，
// 所有虚拟节点会聚在一个小区间里，测不出环的行为。
const h = (s) => {
  let x = 2166136261;
  for (const c of s) { x ^= c.charCodeAt(0); x = Math.imul(x, 16777619) >>> 0; }
  return x >>> 0;
};
test('环上节点数等于节点乘副本', () => {
  assert.equal(createRing(['a', 'b'], { replicas: 10, hash: h }).length, 20);
});
test('环有序', () => {
  const r = createRing(['a', 'b'], { replicas: 5, hash: h });
  assert.ok(r.every((x, i) => i === 0 || r[i - 1].hash <= x.hash));
});
test('空环返回 null', () => {
  assert.equal(lookup([], 1), null);
});
test('路由到某个节点', () => {
  const r = createRing(['a', 'b'], { replicas: 10, hash: h });
  assert.ok(['a', 'b'].includes(lookup(r, 12345)));
});
test('同一个键路由稳定', () => {
  const r = createRing(['a', 'b'], { replicas: 10, hash: h });
  assert.equal(lookup(r, 999), lookup(r, 999));
});
test('加节点只影响一部分键', () => {
  const keys = Array.from({ length: 200 }, (_, i) => 'k' + i);
  const r = impact(['a', 'b'], 'c', keys, h);
  assert.ok(r.ratio < 1);
});
test('加节点后确有迁移', () => {
  const keys = Array.from({ length: 200 }, (_, i) => 'k' + i);
  assert.ok(impact(['a', 'b'], 'c', keys, h).moved > 0);
});
test('均衡度不超过一', () => {
  const keys = Array.from({ length: 100 }, (_, i) => 'k' + i);
  const r = createRing(['a', 'b'], { replicas: 100, hash: h });
  assert.ok(balance(r, keys, h).max <= 1);
});
test('虚拟节点多则更均衡', () => {
  const keys = Array.from({ length: 200 }, (_, i) => 'k' + i);
  const few = balance(createRing(['a', 'b', 'c'], { replicas: 2, hash: h }), keys, h).max;
  const many = balance(createRing(['a', 'b', 'c'], { replicas: 200, hash: h }), keys, h).max;
  assert.ok(many <= few);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hit, warmup, evict, reconcile } from '../src/hotcache.mjs';

test('命中返回值', () => {
  assert.equal(hit(new Map([['a', { value: 1, at: 0 }]]), 'a').value, 1);
});
test('未命中', () => {
  assert.equal(hit(new Map(), 'a').hit, false);
});
test('命中带时间戳', () => {
  assert.equal(hit(new Map([['a', { value: 1, at: 5 }]]), 'a').at, 5);
});
test('预热按频次取前几', () => {
  assert.deepEqual(warmup(['a', 'a', 'b'], 1), ['a']);
});
test('预热数量受预算限制', () => {
  assert.equal(warmup(['a', 'b', 'c'], 2).length, 2);
});
test('未满不淘汰', () => {
  assert.equal(evict(new Map([['a', { at: 0 }]]), 5, 10).evicted.length, 0);
});
test('满了淘汰最久未用', () => {
  const m = new Map([['a', { at: 0 }], ['b', { at: 9 }]]);
  assert.deepEqual(evict(m, 1, 10).evicted, ['a']);
});
test('源没有就丢弃', () => {
  assert.equal(reconcile(1, undefined).action, 'drop');
});
test('一致就保留', () => {
  assert.equal(reconcile(1, 1).action, 'keep');
});
test('不一致回写源的值', () => {
  assert.equal(reconcile(1, 2).value, 2);
});

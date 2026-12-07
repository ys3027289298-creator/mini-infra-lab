
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquire, release, expired, enqueue } from '../src/mutex.mjs';

test('空闲可加锁', () => {
  assert.equal(acquire({ owner: null }, 'a', 0, 100).ok, true);
});
test('被占时拿不到', () => {
  assert.equal(acquire({ owner: 'b', at: 0, ttl: 100 }, 'a', 10, 100).reason, 'held');
});
test('被占时给出剩余时间', () => {
  assert.equal(acquire({ owner: 'b', at: 0, ttl: 100 }, 'a', 10, 100).left, 90);
});
test('同一个人可重入', () => {
  assert.equal(acquire({ owner: 'a', at: 0, ttl: 100 }, 'a', 10, 100).reentrant, true);
});
test('持有者可释放', () => {
  assert.equal(release({ owner: 'a' }, 'a').ok, true);
});
test('别人不能释放', () => {
  assert.equal(release({ owner: 'a' }, 'b').reason, 'not_owner');
});
test('未过期', () => {
  assert.equal(expired({ owner: 'a', at: 0, ttl: 100 }, 50).expired, false);
});
test('过期', () => {
  assert.equal(expired({ owner: 'a', at: 0, ttl: 100 }, 200).expired, true);
});
test('无人持有不算过期', () => {
  assert.equal(expired({ owner: null }, 200).expired, false);
});
test('排队加人', () => {
  assert.equal(enqueue([], 'a').queue.length, 1);
});
test('重复排队只留一个', () => {
  assert.equal(enqueue(['a'], 'a').dup, true);
});

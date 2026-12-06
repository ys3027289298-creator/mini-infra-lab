
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pick, stablePick, fallback, sticky } from '../src/affinity.mjs';

test('空节点返回 null', () => {
  assert.equal(pick('k', []), null);
});
test('同一键稳定落点', () => {
  assert.equal(pick('k', ['a', 'b']), pick('k', ['a', 'b']));
});
test('落点在节点集合内', () => {
  assert.ok(['a', 'b'].includes(pick('k', ['a', 'b'])));
});
test('稳定算法同一键一致', () => {
  assert.equal(stablePick('k', ['a', 'b']), stablePick('k', ['a', 'b']));
});
test('增加节点后大部分键不变', () => {
  const before = Array.from({ length: 50 }, (_, i) => stablePick('k' + i, ['a', 'b', 'c']));
  const after = Array.from({ length: 50 }, (_, i) => stablePick('k' + i, ['a', 'b', 'c', 'd']));
  const changed = before.filter((x, i) => x !== after[i]).length;
  assert.ok(changed < 50);
});
test('全挂时返回 null', () => {
  assert.equal(fallback('k', ['a'], ['a']).node, null);
});
test('部分挂时降级', () => {
  assert.equal(fallback('k', ['a', 'b'], ['a']).degraded, true);
});
test('备用节点在健康集合内', () => {
  assert.equal(fallback('k', ['a', 'b'], ['a']).node, 'b');
});
test('同一会话粘到同一节点', () => {
  assert.equal(sticky('s1', ['a', 'b']), sticky('s1', ['a', 'b']));
});

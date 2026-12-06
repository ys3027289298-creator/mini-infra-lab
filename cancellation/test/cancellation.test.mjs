
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNode, attach, cancel, check, cleanup } from '../src/cancellation.mjs';

test('取消标记自身', () => {
  const n = createNode('a');
  cancel(n);
  assert.equal(n.cancelled, true);
});
test('取消广播到子节点', () => {
  const a = createNode('a');
  const b = attach(a, createNode('b'));
  cancel(a);
  assert.equal(b.cancelled, true);
});
test('取消递归到孙节点', () => {
  const a = createNode('a');
  const b = attach(a, createNode('b'));
  const c = attach(b, createNode('c'));
  cancel(a);
  assert.equal(c.cancelled, true);
});
test('已完成的节点不取消', () => {
  const n = createNode('a');
  n.done = true;
  cancel(n);
  assert.equal(n.cancelled, false);
});
test('挂到已取消父节点立即取消', () => {
  const a = createNode('a');
  cancel(a);
  const b = attach(a, createNode('b'));
  assert.equal(b.cancelled, true);
});
test('取消返回访问过的节点', () => {
  const a = createNode('a');
  attach(a, createNode('b'));
  assert.equal(cancel(a).size, 2);
});
test('检查未取消', () => {
  assert.equal(check(createNode('a')).aborted, false);
});
test('检查已取消', () => {
  const n = createNode('a');
  cancel(n);
  assert.equal(check(n).aborted, true);
});
test('清理统计释放数量', () => {
  assert.equal(cleanup({ id: 'a' }, [{ owner: 'a' }, { owner: 'b' }]).released, 1);
});

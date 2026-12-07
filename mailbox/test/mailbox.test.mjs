
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, take, drain, overflow } from '../src/mailbox.mjs';

test('投递成功', () => {
  assert.equal(deliver([], { a: 1 }, 5).ok, true);
});
test('投递带序号', () => {
  assert.equal(deliver([], { a: 1 }, 5).box[0].seq, 0);
});
test('满了拒绝', () => {
  assert.equal(deliver([1, 2], { a: 1 }, 2).reason, 'full');
});
test('满了给出被丢的', () => {
  assert.equal(deliver([1, 2], { a: 9 }, 2).dropped.a, 9);
});
test('按序号取到', () => {
  assert.equal(take([{ seq: 0, a: 1 }], 0).msg.a, 1);
});
test('取走之后没了', () => {
  assert.equal(take([{ seq: 0 }], 0).box.length, 0);
});
test('重复取返回空', () => {
  assert.equal(take([{ seq: 1 }], 0).reason, 'gone');
});
test('批量取够就停', () => {
  assert.equal(drain([1, 2, 3], 2).taken.length, 2);
});
test('批量剩余正确', () => {
  assert.equal(drain([1, 2, 3], 2).left.length, 1);
});
test('溢出数量正确', () => {
  assert.equal(overflow(2, 5, 1).overflowed, 4);
});
test('不溢出时接受全部', () => {
  assert.equal(overflow(10, 3, 1).accepted, 3);
});

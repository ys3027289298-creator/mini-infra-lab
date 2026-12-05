
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuffer, requeue, admit } from '../src/buffer.mjs';

test('未满不冲刷', () => {
  const b = createBuffer(() => {});
  assert.equal(b.push(1).flushed, false);
});
test('满时自动冲刷', () => {
  const b = createBuffer(() => {}, { maxSize: 2 });
  b.push(1);
  assert.equal(b.push(2).flushed, true);
});
test('冲刷返回本批数据', () => {
  const b = createBuffer(() => {}, { maxSize: 2 });
  b.push(1);
  assert.deepEqual(b.push(2).batch, [1, 2]);
});
test('冲刷后缓冲清空', () => {
  const b = createBuffer(() => {}, { maxSize: 1 });
  b.push(1);
  assert.equal(b.pending, 0);
});
test('空缓冲冲刷无效', () => {
  assert.equal(createBuffer(() => {}).flush().flushed, false);
});
test('到时间要冲刷', () => {
  const b = createBuffer(() => {}, { maxMs: 100 });
  b.lastFlushAt = 0;
  b.push(1);
  assert.equal(b.tick(200).flushed, true);
});
test('未到时间不冲', () => {
  const b = createBuffer(() => {}, { maxMs: 100 });
  b.lastFlushAt = 0;
  b.push(1);
  assert.equal(b.tick(50).flushed, false);
});
test('批量计数', () => {
  const b = createBuffer(() => {}, { maxSize: 2 });
  b.push(1); b.push(2); b.push(3); b.push(4);
  assert.equal(b.batches, 2);
});
test('失败重入不丢数据', () => {
  assert.equal(requeue({ pending: 0 }, [1, 2]).requeued, 2);
});
test('超上限拒绝', () => {
  assert.equal(admit(9999, 10, { limit: 10000 }).reason, 'overflow');
});
test('限内接受', () => {
  assert.equal(admit(0, 10, { limit: 100 }).ok, true);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, share, shouldRetry } from '../src/retrybudget.mjs';

test('初始预算可用', () => {
  assert.equal(create(5).left, 5);
});
test('消耗预算', () => {
  const b = create(5);
  b.take(2);
  assert.equal(b.left, 3);
});
test('超出预算拒绝', () => {
  assert.equal(create(1).take(2).ok, false);
});
test('耗尽标记', () => {
  const b = create(1);
  b.take(1);
  assert.equal(b.exhausted, true);
});
test('归还可恢复', () => {
  const b = create(1);
  b.take(1);
  b.refund(1);
  assert.equal(b.left, 1);
});
test('多下游均分预算', () => {
  assert.equal(share(9, 3).per, 3);
});
test('单下游全给', () => {
  assert.equal(share(9, 1).note, 'single');
});
test('超时错误可重试', () => {
  assert.equal(shouldRetry('timeout', 0).retry, true);
});
test('业务错误不重试', () => {
  assert.equal(shouldRetry('invalid', 0).reason, 'not_retryable');
});
test('超过次数不重试', () => {
  assert.equal(shouldRetry('timeout', 3).reason, 'max_attempts');
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remaining, propagate, downstreamTimeout, tooLate } from '../src/deadline.mjs';

test('剩余时间计算', () => {
  assert.equal(remaining(1000, 400), 600);
});
test('已过期返回零', () => {
  assert.equal(remaining(1000, 2000), 0);
});
test('扣掉本层耗时再下传', () => {
  assert.equal(propagate(1000, 0, { localCost: 200 }).left, 800);
});
test('本层耗时吃光则失败', () => {
  assert.equal(propagate(1000, 900, { localCost: 200 }).reason, 'deadline_exceeded');
});
test('下传的截止点正确', () => {
  assert.equal(propagate(1000, 0, { localCost: 200 }).deadline, 800);
});
test('下游超时被剩余时间夹住', () => {
  assert.equal(downstreamTimeout(1000, 900, 5000), 100);
});
test('剩余充足时用期望值', () => {
  assert.equal(downstreamTimeout(100000, 0, 500), 500);
});
test('剩余太少判定太晚', () => {
  assert.equal(tooLate(1000, 980).late, true);
});
test('剩余充足不算太晚', () => {
  assert.equal(tooLate(1000, 100).late, false);
});

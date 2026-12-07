
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { borrow, release, deadline, sweep } from '../src/connpool.mjs';

test('有空闲直接借', () => {
  assert.equal(borrow({ idle: [1], used: [], max: 5 }, 0).id, 1);
});
test('借走的不在空闲里', () => {
  assert.equal(borrow({ idle: [1], used: [], max: 5 }, 0).idle.length, 0);
});
test('空闲空时新建', () => {
  assert.equal(borrow({ idle: [], used: [], max: 5, next: 7 }, 0).id, 7);
});
test('达到上限借不到', () => {
  assert.equal(borrow({ idle: [], used: [1, 2], max: 2 }, 0).reason, 'exhausted');
});
test('归还成功', () => {
  assert.equal(release({ idle: [], used: [1] }, 1).ok, true);
});
test('归还后回到空闲', () => {
  assert.deepEqual(release({ idle: [], used: [1] }, 1).idle, [1]);
});
test('没借过不能还', () => {
  assert.equal(release({ idle: [], used: [] }, 9).reason, 'not_borrowed');
});
test('未超时', () => {
  assert.equal(deadline(0, 50, 100).expired, false);
});
test('超时', () => {
  assert.equal(deadline(0, 200, 100).expired, true);
});
test('剩余时间不为负', () => {
  assert.equal(deadline(0, 200, 100).left, 0);
});
test('空闲过久要丢', () => {
  assert.deepEqual(sweep([1, 2], { 1: 0, 2: 900 }, 1000, 500).drop, [1]);
});
test('新鲜的要留', () => {
  assert.deepEqual(sweep([1], { 1: 900 }, 1000, 500).keep, [1]);
});

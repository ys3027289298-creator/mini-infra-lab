
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, level, topUp, rollover } from '../src/budget.mjs';

test('按比例分配', () => {
  const r = allocate(100, { a: 1, b: 1 });
  assert.deepEqual(r.alloc, { a: 50, b: 50 });
});
test('分配总和等于总额', () => {
  const r = allocate(100, { a: 1, b: 1, c: 1 });
  assert.equal(Object.values(r.alloc).reduce((x, y) => x + y, 0), 100);
});
test('非法份额被拒', () => {
  assert.equal(allocate(100, {}).reason, 'bad_shares');
});
test('正常范围', () => {
  assert.equal(level(10, 100).level, 'ok');
});
test('到八成预警', () => {
  assert.equal(level(85, 100).level, 'warn');
});
test('用满拦截', () => {
  assert.equal(level(100, 100).level, 'blocked');
});
test('超支给出超出量', () => {
  assert.equal(level(120, 100).over, 20);
});
test('零上限直接拦', () => {
  assert.equal(level(1, 0).level, 'blocked');
});
test('追加成功', () => {
  assert.equal(topUp(100, 50).limit, 150);
});
test('非法追加被拒', () => {
  assert.equal(topUp(100, -1).reason, 'bad_amount');
});
test('跨周期重置', () => {
  const r = rollover(50, 0, 2000, 1000);
  assert.equal(r.reset, true);
});
test('周期内不重置', () => {
  assert.equal(rollover(50, 0, 500, 1000).reset, false);
});
test('已用值保留', () => {
  assert.equal(rollover(50, 0, 500, 1000).used, 50);
});

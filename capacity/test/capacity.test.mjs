
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { project, headroom, expandAt, bottleneck } from '../src/capacity.mjs';

test('按月外推', () => {
  assert.deepEqual(project(100, 0.1, 2), [110, 121]);
});
test('零增长保持不变', () => {
  assert.deepEqual(project(100, 0, 1), [100]);
});
test('外推长度等于月数', () => {
  assert.equal(project(100, 0.05, 6).length, 6);
});
test('按峰值加余量', () => {
  assert.equal(headroom(100).need, 130);
});
test('余量可调', () => {
  assert.equal(headroom(100, { safety: 0.5 }).need, 150);
});
test('找到到达上限的月份', () => {
  assert.equal(expandAt([50, 80, 120], 100).month, 3);
});
test('提前量留出部署时间', () => {
  assert.equal(expandAt([50, 80, 120], 100, { leadMonths: 2 }).startBy, 1);
});
test('不超限返回 null', () => {
  assert.equal(expandAt([10, 20], 100).month, null);
});
test('瓶颈是最先到顶的资源', () => {
  const b = bottleneck({ cpu: { used: 90, limit: 100 }, mem: { used: 10, limit: 100 } });
  assert.equal(b.name, 'cpu');
});
test('空资源返回 null', () => {
  assert.equal(bottleneck({}), null);
});
test('零上限被跳过', () => {
  assert.equal(bottleneck({ cpu: { used: 1, limit: 0 } }), null);
});

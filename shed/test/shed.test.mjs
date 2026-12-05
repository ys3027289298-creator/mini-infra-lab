
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, shed, recover, sample } from '../src/shed.mjs';

test('低负载正常', () => {
  assert.equal(load({ cpu: 0.1, queue: 1 }).level, 'normal');
});
test('单个指标高是高位', () => {
  assert.equal(load({ cpu: 0.9, queue: 1 }).level, 'high');
});
test('两个都高是危急', () => {
  assert.equal(load({ cpu: 0.9, queue: 200 }).level, 'critical');
});
test('中间区间是偏高', () => {
  assert.equal(load({ cpu: 0.6, queue: 1 }).level, 'elevated');
});
test('正常时不砍', () => {
  const r = shed('normal', { tier: 'background' });
  assert.equal(r.accept, true);
});
test('高位时砍背景', () => {
  assert.equal(shed('high', { tier: 'background' }).accept, false);
});
test('高位时核心仍接', () => {
  assert.equal(shed('high', { tier: 'critical' }).accept, true);
});
test('危急时只留核心', () => {
  assert.equal(shed('critical', { tier: 'normal' }).accept, false);
});
test('恢复要逐级', () => {
  assert.equal(recover('critical', 'normal').level, 'high');
});
test('已恢复不变', () => {
  assert.equal(recover('normal', 'normal').changed, false);
});
test('全放行', () => {
  assert.equal(sample({}, 1).accept, true);
});
test('全拒绝', () => {
  assert.equal(sample({}, 0).accept, false);
});
test('按哈希抽样稳定', () => {
  const h = (k) => 42;
  assert.equal(sample({ key: 'x' }, 0.5, { hash: h }).accept, true);
});
test('抽样拒绝', () => {
  const h = (k) => 90;
  assert.equal(sample({ key: 'x' }, 0.5, { hash: h }).accept, false);
});

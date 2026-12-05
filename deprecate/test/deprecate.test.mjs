
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register, scan, report, silence, shouldWarn } from '../src/deprecate.mjs';

const DAY = 86400000;
test('登记成功', () => {
  assert.equal(register(new Map(), 'old', { since: 1 }).ok, true);
});
test('重复登记被拒', () => {
  const r = new Map();
  register(r, 'old', { since: 1 });
  assert.equal(register(r, 'old', { since: 2 }).reason, 'exists');
});
test('缺 since 被拒', () => {
  assert.equal(register(new Map(), 'old', {}).reason, 'need_since');
});
test('扫描聚合调用方', () => {
  const reg = new Map([['old', { name: 'old' }]]);
  const hits = scan([{ name: 'old', caller: 'a' }, { name: 'old', caller: 'a' }], reg);
  assert.equal(hits[0].names.length, 1);
});
test('不认识的调用被忽略', () => {
  assert.equal(scan([{ name: 'new' }], new Map([['old', {}]])).length, 0);
});
test('没人用可以删', () => {
  assert.equal(report([], new Map(), 0).removable, true);
});
test('刚用过不能删', () => {
  const r = report([{ caller: 'a', names: ['x'] }], new Map([['a', 0]]), DAY);
  assert.equal(r.removable, false);
});
test('过了宽限可以删', () => {
  const r = report([{ caller: 'a', names: ['x'] }], new Map([['a', 0]]), 31 * DAY);
  assert.equal(r.removable, true);
});
test('静默成功', () => {
  const e = { name: 'x' };
  assert.equal(silence(e, 100, 0).ok, true);
});
test('静默到过去的时间被拒', () => {
  assert.equal(silence({ name: 'x' }, 0, 100).reason, 'bad_until');
});
test('静默期内不告警', () => {
  const e = { name: 'x', silentUntil: 100 };
  assert.equal(shouldWarn(e, 50), false);
});
test('静默期过恢复告警', () => {
  const e = { name: 'x', silentUntil: 100 };
  assert.equal(shouldWarn(e, 200), true);
});
test('未登记的项不告警', () => {
  assert.equal(shouldWarn(null, 0), false);
});

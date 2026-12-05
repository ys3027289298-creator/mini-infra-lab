
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, tolerantParse, bothWays, breaking } from '../src/compat.mjs';

test('字段齐全兼容', () => {
  assert.equal(check({ provides: ['a'] }, { requires: ['a'] }).ok, true);
});
test('缺字段不兼容', () => {
  assert.deepEqual(check({ provides: [] }, { requires: ['a'] }).missing, ['a']);
});
test('多余字段列在 extra', () => {
  assert.deepEqual(check({ provides: ['a', 'b'] }, { requires: ['a'] }).extra, ['b']);
});
test('宽松解析忽略多余字段', () => {
  const r = tolerantParse({ a: { type: 'number' } }, { a: 1, z: 9 });
  assert.equal(r.value.a, 1);
  assert.deepEqual(r.unknown, ['z']);
});
test('缺必填字段报错', () => {
  const r = tolerantParse({ a: { required: true } }, {});
  assert.equal(r.errors[0].reason, 'missing');
});
test('类型不符报错', () => {
  const r = tolerantParse({ a: { type: 'number' } }, { a: 'x' });
  assert.equal(r.errors[0].reason, 'type');
});
test('可选字段缺失不报错', () => {
  assert.deepEqual(tolerantParse({ a: { type: 'number' } }, {}).errors, []);
});
test('双向都支持', () => {
  assert.equal(bothWays(['a'], ['a'], { required: ['a'] }).ok, true);
});
test('旧版不支持报出', () => {
  assert.deepEqual(bothWays([], ['a'], { required: ['a'] }).missOld, ['a']);
});
test('删字段是破坏性的', () => {
  assert.equal(breaking({ a: {} }, {}).length, 1);
});
test('改类型是破坏性的', () => {
  const r = breaking({ a: { type: 'number' } }, { a: { type: 'string' } });
  assert.equal(r[0].kind, 'type_changed');
});
test('变成必填是破坏性的', () => {
  const r = breaking({ a: {} }, { a: { required: true } });
  assert.equal(r[0].kind, 'made_required');
});
test('新增可选字段不破坏', () => {
  assert.deepEqual(breaking({ a: {} }, { a: {}, b: {} }), []);
});

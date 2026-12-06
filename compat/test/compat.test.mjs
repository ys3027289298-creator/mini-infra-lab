
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  check, tolerantParse, bothWays, breaking,
  readsWith, publishGate, changeAllowed, compatWindowDays, replayDeterministic,
} from '../src/compat.mjs';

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

// 向前兼容：服务端回滚后，老解析器读新响应，读不了的字段靠「是否必填」决定能否忽略
const oldSchema = { id: { type: 'number', required: true }, name: { type: 'string' } };
test('老解析器忽略新增可选字段，读得动新版响应', () => {
  const r = readsWith(oldSchema, { id: 1, name: 'x', extra: { nested: true } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ignored, ['extra']);
});
test('老解析器读不了被改成必填的新字段', () => {
  const r = readsWith({ ...oldSchema, tenant: { required: true } }, { id: 1 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.unreadable.map((e) => e.field), ['tenant']);
});
test('老解析器读不了类型变了的新字段', () => {
  const r = readsWith(oldSchema, { id: '1', name: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.unreadable.length, 1);
});
test('发布门禁：全部老版本都能读就放行', () => {
  const g = publishGate([{ version: 1, oldSchema, response: { id: 1, name: 'x', extra: true } }]);
  assert.equal(g.ok, true);
});
test('发布门禁：有一个老版本读不了就拦下', () => {
  const g = publishGate([
    { version: 1, oldSchema, response: { id: 1, name: 'x', extra: true } },
    { version: 2, oldSchema, response: { id: '1' } },
  ]);
  assert.equal(g.ok, false);
  assert.equal(g.failures[0].version, 2);
  assert.deepEqual(g.failures[0].unreadable.map((e) => e.field), ['id']);
});
test('只能新增可选字段', () => {
  assert.equal(changeAllowed({ kind: 'added', required: false }), true);
  assert.equal(changeAllowed({ kind: 'added', required: true }), false);
  assert.equal(changeAllowed({ kind: 'made_required' }), false);
  assert.equal(changeAllowed({ kind: 'type_changed' }), false);
});
test('兼容窗口覆盖九成用户约 3.32 个半衰期', () => {
  const w = compatWindowDays({ upgradeHalfLifeDays: 30, targetCoverage: 0.9 });
  assert.ok(Math.abs(w.halfLives - 3.32) <= 0.01);
  assert.ok(Math.abs(w.days - 99.7) / w.days <= 0.2);
});
test('同一份响应重放两次解析结果相同', () => {
  const resp = { id: 1, name: 'x', extra: [1, 2, 3] };
  assert.equal(replayDeterministic(oldSchema, resp), true);
});
test('不修改输入，重放后原对象不变', () => {
  const resp = { id: 1, extra: true };
  readsWith(oldSchema, resp);
  assert.deepEqual(resp, { id: 1, extra: true });
});

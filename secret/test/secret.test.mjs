
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVault, mask, strength } from '../src/secret.mjs';

test('存入合法密钥', () => {
  assert.equal(createVault().put('k', 'abcdefgh').ok, true);
});
test('太短被拒', () => {
  assert.equal(createVault().put('k', 'abc').reason, 'too_short');
});
test('读取返回值', () => {
  const v = createVault();
  v.put('k', 'abcdefgh');
  assert.equal(v.get('k', 'u').value, 'abcdefgh');
});
test('不存在返回错误', () => {
  assert.equal(createVault().get('x', 'u').reason, 'not_found');
});
test('读取记审计', () => {
  const v = createVault();
  v.put('k', 'abcdefgh');
  v.get('k', 'alice');
  assert.equal(v.auditLog()[0].actor, 'alice');
});
test('轮换递增版本', () => {
  const v = createVault();
  v.put('k', 'abcdefgh');
  v.rotate('k', 'ijklmnop');
  assert.equal(v.get('k', 'u').value, 'ijklmnop');
});
test('轮换不存在的密钥报错', () => {
  assert.equal(createVault().rotate('x', 'abcdefgh').reason, 'not_found');
});
test('未过期不需要轮换', () => {
  const v = createVault();
  v.put('k', 'abcdefgh');
  assert.equal(v.needsRotation('k'), false);
});

test('日志里的密钥被打码', () => {
  assert.equal(mask('token=abcdefgh', ['abcdefgh']), 'token=***');
});
test('多个密钥都打码', () => {
  assert.equal(mask('a b', ['a', 'b']), '*** ***');
});
test('普通文本不变', () => {
  assert.equal(mask('hello', []), 'hello');
});

test('强密钥通过', () => {
  assert.equal(strength('Abcd1234').ok, true);
});
test('纯小写不通过', () => {
  assert.equal(strength('abcdefgh').ok, false);
});
test('太短不通过', () => {
  assert.equal(strength('Ab1').ok, false);
});

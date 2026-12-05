
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generate, allow, expiry, state, usable, display } from '../src/apikey.mjs';

const rb = (n) => Buffer.alloc(n, 7);
test('带前缀生成', () => {
  assert.ok(generate('sk', 16, rb).startsWith('sk_'));
});
test('长度随字节数变化', () => {
  assert.notEqual(generate('sk', 8, rb), generate('sk', 24, rb));
});
test('相同随机源结果相同', () => {
  assert.equal(generate('sk', 16, rb), generate('sk', 16, rb));
});
test('作用域覆盖时放行', () => {
  assert.equal(allow(['read', 'write'], ['read']).ok, true);
});
test('缺少作用域被拒并指出', () => {
  assert.deepEqual(allow(['read'], ['read', 'write']).missing, ['write']);
});
test('空需求放行', () => {
  assert.equal(allow([], []).ok, true);
});
test('按天数算到期', () => {
  assert.equal(expiry({ ttlDays: 30, createdAt: 0 }), 30 * 86400000);
});
test('给绝对时间就用它', () => {
  assert.equal(expiry({ notAfter: 999 }), 999);
});
test('都没给返回 null', () => {
  assert.equal(expiry({}), null);
});
test('刚建的是 active', () => {
  assert.equal(state({ createdAt: 0 }, 100), 'active');
});
test('撤销优先于过期', () => {
  assert.equal(state({ revokedAt: 1, expiresAt: 5 }, 100), 'revoked');
});
test('过期状态', () => {
  assert.equal(state({ expiresAt: 50 }, 100), 'expired');
});
test('过期可以续期', () => {
  assert.equal(usable({ expiresAt: 50 }, 100).renewable, true);
});
test('撤销不可续期', () => {
  assert.equal(usable({ revokedAt: 1 }, 100).renewable, false);
});
test('短密钥全遮', () => {
  assert.equal(display('abc'), '***');
});
test('长密钥保留前 3 后 4', () => {
  const d = display('sk_1234567890');
  assert.ok(d.startsWith('sk_'));
  assert.ok(d.endsWith('7890'));
  assert.ok(!d.includes('123456'));
});

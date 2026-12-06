
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReap, release, admit, consistent } from '../src/connection.mjs';

test('空闲超时回收', () => {
  assert.equal(shouldReap({ lastUsedAt: 0, createdAt: 0 }, 999999, { idleMs: 100 }).reason, 'idle');
});
test('存活超时回收', () => {
  const r = shouldReap({ lastUsedAt: 999990, createdAt: 0 }, 999999, { maxAgeMs: 100 });
  assert.equal(r.reason, 'aged');
});
test('健康连接不回收', () => {
  assert.equal(shouldReap({ lastUsedAt: 999990, createdAt: 999990 }, 999999, {}).reap, false);
});
test('正常归还回池', () => {
  assert.equal(release([], { id: 1 }, true).discarded, false);
});
test('坏连接被丢弃', () => {
  assert.equal(release([], { id: 1 }, false).discarded, true);
});
test('池满时丢弃新归还的', () => {
  assert.equal(admit([{}, {}], {}, 2).dropped, true);
});
test('池未满接收', () => {
  assert.equal(admit([], {}, 2).dropped, false);
});
test('计数一致', () => {
  assert.equal(consistent(3, 1, 2).ok, true);
});
test('计数不一致标记泄漏', () => {
  assert.equal(consistent(3, 1, 1).diff, 1);
});

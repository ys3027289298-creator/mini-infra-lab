
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  lockKey, lockValue, createLockRecord, reenter, sameHolder, isExpired, release, acquireAll,
} from '../src/lock.mjs';
import { createLockStore } from '../src/store.mjs';

// ---- 锁键只由资源决定：同资源必须抢同一个键 ----
test('锁键由资源决定', () => {
  assert.equal(lockKey('batch-1'), 'settle:batch-1');
});
test('同资源的键与持有者无关', () => {
  // 若键里拼了持有者，两个 worker 就锁不到同一个键，互斥消失。
  const store = createLockStore({ ttlMs: 100 });
  assert.equal(store.acquire(lockKey('batch-1'), 'w1', { at: 0 }).ok, true);
  assert.equal(store.acquire(lockKey('batch-1'), 'w2', { at: 1 }).reason, 'held');
});
test('缺资源抛错', () => {
  assert.throws(() => lockKey(''), TypeError);
});

// ---- 锁的值带持有者 ----
test('锁值带持有者标识', () => {
  assert.equal(lockValue({ holder: 'w1', token: 1, expiresAt: 100 }).holder, 'w1');
});
test('锁值缺持有者抛错', () => {
  assert.throws(() => lockValue({ token: 1, expiresAt: 100 }), TypeError);
});

// ---- 重入判据是比较持有者 ----
test('同持有者重入被识别', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  const r = reenter(rec, 'w1', 10);
  assert.equal(r.ok, true);
  assert.equal(r.reentrant, true);
  assert.equal(r.depth, 2);
});
test('记录不存在时不能重入', () => {
  assert.equal(reenter(null, 'w1', 0).reason, 'not_held');
});
test('别人的记录不能重入', () => {
  assert.equal(reenter(createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 }), 'w2', 10).reason, 'not_owner');
});
test('过期后不能重入', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  assert.equal(reenter(rec, 'w1', 100).reason, 'expired');
});
test('sameHolder 判据', () => {
  assert.equal(sameHolder('w1', 'w1'), true);
  assert.equal(sameHolder('w1', 'w2'), false);
  assert.equal(sameHolder(null, null), false);
});

// ---- 过期 ----
test('未到到期时刻不算过期', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  assert.equal(isExpired(rec, 99), false);
});
test('到期时刻算过期（>=）', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  assert.equal(isExpired(rec, 100), true);
});
test('空记录不算过期', () => {
  assert.equal(isExpired(null, 100), false);
});

// ---- 释放 ----
test('持有者释放成功并带清理记录', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  const r = release(rec, 'w1', 50, { reason: 'done' });
  assert.equal(r.ok, true);
  assert.equal(r.record.reason, 'done');
  assert.equal(r.record.at, 50);
});
test('非持有者不能释放', () => {
  const rec = createLockRecord({ holder: 'w1', resource: 'r', now: 0, ttlMs: 100, token: 1 });
  assert.equal(release(rec, 'w2', 50).reason, 'not_owner');
});
test('空记录释放失败', () => {
  assert.equal(release(null, 'w1', 50).reason, 'not_held');
});

// ---- 批量获取与回滚 ----
test('顺序获取全部资源', () => {
  const store = createLockStore({ ttlMs: 100 });
  const r = acquireAll(store, 'w1', ['r1', 'r2'], { now: 0, ttlMs: 100 });
  assert.equal(r.ok, true);
  assert.equal(r.keys.length, 2);
});
test('任一失败按逆序回滚已得锁', () => {
  const store = createLockStore({ ttlMs: 100 });
  // 另一个持有者先占住 r2，w1 在第二把锁上失败。
  store.acquire(lockKey('r2'), 'w2', { at: 0 });
  const r = acquireAll(store, 'w1', ['r1', 'r2'], { now: 0, ttlMs: 100 });
  assert.equal(r.ok, false);
  assert.equal(r.failedKey, 'settle:r2');
  // r1 已回滚，不再被 w1 持有。
  assert.equal(store.holder('settle:r1', { at: 0 }), null);
});

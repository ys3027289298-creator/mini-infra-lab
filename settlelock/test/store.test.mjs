
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLockStore } from '../src/store.mjs';
import { lockKey } from '../src/lock.mjs';

test('空闲可获取', () => {
  const s = createLockStore({ ttlMs: 100 });
  assert.equal(s.acquire('k', 'a', { at: 0 }).ok, true);
});
test('被占时别人拿不到', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.acquire('k', 'b', { at: 10 }).reason, 'held');
});
test('被占时给出剩余时间', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.acquire('k', 'b', { at: 10 }).left, 90);
});
test('同持有者重入成功且沿用同一 token', () => {
  const s = createLockStore({ ttlMs: 100 });
  const g1 = s.acquire('k', 'a', { at: 0 });
  const g2 = s.acquire('k', 'a', { at: 10 });
  assert.equal(g2.reentrant, true);
  assert.equal(g2.token, g1.token);
  assert.equal(g2.depth, 2);
});
test('过期后可被抢占并发新 token', () => {
  const s = createLockStore({ ttlMs: 100 });
  const g1 = s.acquire('k', 'a', { at: 0 });
  const g2 = s.acquire('k', 'b', { at: 100 });
  assert.equal(g2.ok, true);
  assert.equal(g2.token > g1.token, true);
});
test('到期时刻前一刻不算过期', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.acquire('k', 'b', { at: 99 }).reason, 'held');
});

test('持有者可续期', () => {
  const s = createLockStore({ ttlMs: 100 });
  const g = s.acquire('k', 'a', { at: 0 });
  const r = s.renew('k', 'a', { at: 60, token: g.token });
  assert.equal(r.ok, true);
  assert.equal(r.expiresAt, 160);
});
test('非持有者不能续期', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.renew('k', 'b', { at: 10 }).reason, 'not_owner');
});
test('过期后不能续期', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.renew('k', 'a', { at: 150 }).reason, 'expired');
});
test('token 不匹配拒绝续期', () => {
  const s = createLockStore({ ttlMs: 100 });
  const g = s.acquire('k', 'a', { at: 0 });
  assert.equal(s.renew('k', 'a', { at: 10, token: g.token + 1 }).reason, 'fence_mismatch');
});

test('持有者释放成功', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.release('k', 'a', { at: 1 }).ok, true);
});
test('释放写入清理记录', () => {
  const s = createLockStore({ ttlMs: 100 });
  const g = s.acquire('k', 'a', { at: 0 });
  s.release('k', 'a', { at: 1, reason: 'done' });
  assert.equal(s.audits.length, 1);
  assert.equal(s.audits[0].token, g.token);
  assert.equal(s.audits[0].reason, 'done');
});
test('非持有者不能释放', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.release('k', 'b', { at: 1 }).reason, 'not_owner');
});
test('查询持有者', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.holder('k', { at: 10 }).holder, 'a');
});
test('过期后查询无持有者', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.holder('k', { at: 100 }), null);
});
test('定时清扫过期记录并落库', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  const gone = s.sweep({ at: 200 });
  assert.deepEqual(gone, ['k']);
  assert.equal(s.audits.at(-1).reason, 'ttl_sweep');
});

// ---- 缓存不可用 ----
test('缓存不可用时获取直接失败', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.setAvailable(false);
  assert.equal(s.acquire('k', 'a', { at: 0 }).reason, 'cache_unavailable');
});
test('缓存不可用时续期直接失败', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  s.setAvailable(false);
  assert.equal(s.renew('k', 'a', { at: 10 }).reason, 'cache_unavailable');
});
test('缓存恢复后重新可用', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.setAvailable(false);
  s.setAvailable(true);
  assert.equal(s.acquire('k', 'a', { at: 0 }).ok, true);
});

// ---- 排队原语 ----
test('排队加入', () => {
  const s = createLockStore();
  assert.equal(s.enqueue('k', 'a').queued, true);
});
test('重复排队只留一个', () => {
  const s = createLockStore();
  s.enqueue('k', 'a');
  assert.equal(s.enqueue('k', 'a').dup, true);
});
test('出队先来先得', () => {
  const s = createLockStore();
  s.enqueue('k', 'a');
  s.enqueue('k', 'b');
  assert.equal(s.dequeue('k'), 'a');
  assert.equal(s.dequeue('k'), 'b');
  assert.equal(s.dequeue('k'), null);
});
test('同资源多持有者互斥（锁键只由资源决定）', () => {
  const s = createLockStore({ ttlMs: 100 });
  s.acquire(lockKey('r'), 'a', { at: 0 });
  assert.equal(s.acquire(lockKey('r'), 'b', { at: 0 }).reason, 'held');
});

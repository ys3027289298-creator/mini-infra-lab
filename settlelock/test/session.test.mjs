
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLockStore } from '../src/store.mjs';
import { createSession, SESSION_STATUS } from '../src/session.mjs';

function setup({ ttlMs = 90_000, startAt = 0, renewCall = null } = {}) {
  const store = createLockStore({ ttlMs });
  const key = 'k';
  const g = store.acquire(key, 'w1', { at: startAt });
  const session = createSession({ store, leases: [{ key, token: g.token }], holder: 'w1', ttlMs, startAt, renewCall });
  return { store, key, g, session };
}

test('初始状态是 holding', () => {
  assert.equal(setup().session.status, SESSION_STATUS.HOLDING);
});
test('第一次续期点在 2/3 TTL', () => {
  assert.equal(setup({ ttlMs: 90_000 }).session.nextRenewAt, 60_000);
});
test('续期成功后到期时刻后推', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.tick(60_000);
  assert.equal(session.expiresAt, 150_000);
  assert.equal(session.renewals, 1);
});
test('续期后下一个续期点 = 本次 + 2/3 TTL', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.tick(60_000);
  assert.equal(session.nextRenewAt, 120_000);
});
test('未到续期点的 tick 不动作', () => {
  const { session } = setup({ ttlMs: 90_000 });
  assert.equal(session.tick(10_000).actions.length, 0);
});

// ---- 续不上就放弃 ----
test('续期失败立即 abort', () => {
  const { session } = setup({ ttlMs: 90_000, renewCall: () => ({ ok: false, reason: 'store_down' }) });
  session.tick(60_000);
  assert.equal(session.status, SESSION_STATUS.ABORTED);
});
test('abort 后写闸门关闭', () => {
  const { session } = setup({ ttlMs: 90_000, renewCall: () => ({ ok: false, reason: 'x' }) });
  session.tick(60_000);
  assert.deepEqual(session.guardWrite({ at: 61_000 }), { allowed: false, reason: 'lease_aborted' });
});
test('续期抛异常按失败处理并 abort', () => {
  const { session } = setup({ ttlMs: 90_000, renewCall: () => { throw new Error('boom'); } });
  session.tick(60_000);
  assert.equal(session.status, SESSION_STATUS.ABORTED);
});
test('abort 时释放持有的锁', () => {
  const { store, key, session } = setup({ ttlMs: 90_000, renewCall: () => ({ ok: false, reason: 'x' }) });
  session.tick(60_000);
  assert.equal(store.holder(key, { at: 61_000 }), null);
});
test('abort 释放写进清理记录', () => {
  const { store, session } = setup({ ttlMs: 90_000, renewCall: () => ({ ok: false, reason: 'x' }) });
  session.tick(60_000);
  assert.match(store.audits.at(-1).reason, /abort/);
});

// ---- 到期兜底 ----
test('本地发现到期直接 abort', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.tick(90_000);
  assert.equal(session.status, SESSION_STATUS.ABORTED);
});
test('到期后写闸门拒绝', () => {
  const { session } = setup({ ttlMs: 90_000 });
  assert.deepEqual(session.guardWrite({ at: 90_000 }), { allowed: false, reason: 'lease_expired' });
});

// ---- 正常收尾 ----
test('finish 后是 released', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.finish(30_000);
  assert.equal(session.status, SESSION_STATUS.RELEASED);
});
test('finish 后写闸门拒绝', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.finish(30_000);
  assert.equal(session.guardWrite({ at: 31_000 }).allowed, false);
});
test('holding 期间写闸门放行', () => {
  const { session } = setup({ ttlMs: 90_000 });
  assert.deepEqual(session.guardWrite({ at: 10_000 }), { allowed: true });
});

// ---- 长任务跨多个续期点 ----
test('长任务可以续期多次', () => {
  const { session } = setup({ ttlMs: 90_000 });
  session.tick(60_000);
  session.tick(120_000);
  session.tick(180_000);
  assert.equal(session.renewals, 3);
  assert.equal(session.status, SESSION_STATUS.HOLDING);
});
test('续期窗口为 TTL 的 1/3', () => {
  assert.equal(setup({ ttlMs: 90_000 }).session.renewWindowMs, 30_000);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFencedLeaseStore } from '../src/fence.mjs';
import { createLeaseSession, SESSION_STATUS } from '../src/session.mjs';
import { renewIntervalMs, retryBackoffMs } from '../src/policy.mjs';

function makeHarness({ ttlMs = 525, startAt = 0, renewCall = null, leases } = {}) {
  const store = createFencedLeaseStore({ now: () => 0, ttlMs });
  const grant1 = store.acquire('order:O1', 'node-A', { at: startAt });
  const grant2 = store.acquire('stock:S1', 'node-A', { at: startAt });
  const session = createLeaseSession({
    store,
    leases: leases ?? [{ key: 'order:O1', token: grant1.token }, { key: 'stock:S1', token: grant2.token }],
    owner: 'node-A',
    ttlMs,
    startAt,
    renewCall,
  });
  return { store, session, grant1, grant2 };
}

test('会话初始 holding，写闸门放行并带令牌', () => {
  const { session } = makeHarness();
  assert.equal(session.status, SESSION_STATUS.HOLDING);
  const g = session.writeGate();
  assert.equal(g.allowed, true);
  assert.equal(session.guardWrite('stock').ok, true);
  assert.equal(session.tokenOf('order:O1'), 1);
  assert.equal(session.tokenOf('stock:S1'), 2);
});

test('到续约时刻 tick 成功：续期并把下次续约推一个间隔', () => {
  const { session, store } = makeHarness();
  const interval = session.renewInterval; // floor(525/3)=175
  assert.equal(interval, 175);
  assert.equal(session.nextRenewAt, 175);
  const r = session.tick(175);
  assert.equal(session.status, 'holding');
  assert.equal(r.actions.some((a) => a.type === 'renew_ok'), true);
  assert.equal(session.nextRenewAt, 350);
  // 存储侧过期时间被延长到 175+525=700
  assert.equal(store.holder('order:O1', { at: 699 })?.owner, 'node-A');
  assert.equal(store.holder('order:O1', { at: 701 }), null);
});

test('续约瞬时失败两次后第三次成功：会话保持 holding，写不被拒', () => {
  const calls = [];
  const flaky = ({ attempt }) => {
    calls.push(attempt);
    if (attempt < 3) return { ok: false, reason: 'store_unavailable' };
    return { ok: true };
  };
  const { session } = makeHarness({ renewCall: flaky });
  // 第一次正式尝试在 t=175 失败 → 退避 43，下次 t=218
  session.tick(175);
  assert.equal(session.status, 'holding');
  assert.equal(session.nextRenewAt, 218);
  assert.equal(session.guardWrite('shipment').ok, true); // 尚未放弃
  // 第一次重试 t=220 仍失败 → 退避到 263
  session.tick(220);
  assert.equal(session.status, 'holding');
  assert.equal(session.nextRenewAt, 263);
  // 第二次重试 t=265 成功（第 3 次尝试）
  const r = session.tick(265);
  assert.equal(session.status, 'holding');
  assert.ok(r.actions.some((a) => a.type === 'renew_ok'));
  // 每轮两把锁各调一次：轮次尝试号 1/2/3，每号两次（order + stock）
  assert.deepEqual(calls, [1, 1, 2, 2, 3, 3]);
  assert.equal(session.guardWrite('shipment').ok, true);
});

test('最关键规则：1+2 次续约全部失败 → 立即 aborted，写闸门全拒，锁被释放', () => {
  const failing = () => ({ ok: false, reason: 'store_unavailable' });
  const { session, store } = makeHarness({ renewCall: failing });
  session.tick(175); // 正式失败，排重试 218
  assert.equal(session.status, 'holding');
  session.tick(220); // 重试 1 失败，排重试 263
  assert.equal(session.status, 'holding');
  const r = session.tick(265); // 重试 2 失败 → abort
  assert.equal(session.status, SESSION_STATUS.ABORTED);
  assert.ok(r.actions.some((a) => a.type === 'abort' && a.reason === 'renew_failed'));
  // 之后所有写被拒
  const gate = session.writeGate();
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'lease_aborted');
  const w = session.guardWrite('shipment', 270);
  assert.equal(w.ok, false);
  assert.equal(w.reason, 'lease_aborted');
  // abort 主动释放了全部锁（存储侧已无持有者，别的节点可立即获取）
  assert.equal(store.holder('order:O1', { at: 270 }), null);
  assert.equal(store.holder('stock:S1', { at: 270 }), null);
  const takeover = store.acquire('order:O1', 'node-B', { at: 280 });
  assert.equal(takeover.ok, true);
  assert.ok(takeover.token > 2); // 新代际令牌
  // 再次 tick 是 no-op，状态不回退
  const again = session.tick(400);
  assert.equal(again.status, 'aborted');
});

test('续约抛异常按失败处理，三次后放弃', () => {
  const throwing = () => { throw new Error('network reset'); };
  const { session } = makeHarness({ renewCall: throwing });
  session.tick(175);
  session.tick(220);
  session.tick(265);
  assert.equal(session.status, 'aborted');
  const abortEvt = session.events.find((e) => e.type === 'abort');
  assert.equal(abortEvt.reason, 'renew_failed');
});

test('续约返回 expired（锁已被抢占）→ 放弃', () => {
  const expiredRenew = () => ({ ok: false, reason: 'expired' });
  const { session } = makeHarness({ renewCall: expiredRenew, ttlMs: 100 });
  // interval=floor(100/3)=33；maxAttempts=3，backoff=floor(33/4)=8
  session.tick(33); // attempt1
  session.tick(42); // attempt2 (33+8=41)
  session.tick(51); // attempt3 (42+8=50) → abort
  assert.equal(session.status, 'aborted');
});

test('本地时钟发现到期也会 abort（兜底，不依赖续约结果）', () => {
  // 续约间隔设得很大，续约轮次不会在 TTL 前触发
  const store = createFencedLeaseStore({ now: () => 0, ttlMs: 100 });
  const g = store.acquire('k', 'a', { at: 0 });
  const session = createLeaseSession({
    store, leases: [{ key: 'k', token: g.token }], owner: 'a',
    ttlMs: 100, startAt: 0, renewInterval: 100000,
  });
  const r = session.tick(100);
  assert.equal(session.status, 'aborted');
  assert.ok(r.actions.some((a) => a.reason === 'lease_expired'));
});

test('正常 finish 释放锁并进入 released', () => {
  const { session, store } = makeHarness();
  const r = session.finish(200);
  assert.equal(r.status, 'released');
  assert.equal(session.status, 'released');
  assert.equal(store.holder('order:O1', { at: 201 }), null);
  assert.equal(session.guardWrite('stock').ok, false);
});

test('续约预算不等式：首次续约 + 两次重试退避全程落在 TTL 内（扫掠）', () => {
  for (const ttl of [100, 300, 525, 1000, 5000]) {
    const interval = renewIntervalMs(ttl);
    const backoff = retryBackoffMs(interval);
    const firstDue = interval; // startAt=0
    const lastAttemptAt = firstDue + 2 * backoff; // 第 1/2/3 次尝试时刻上界
    assert.ok(lastAttemptAt < ttl, `ttl=${ttl} last=${lastAttemptAt}`);
  }
});

test('事件流记录 renew_failed/abort/write_rejected 供场景审计', () => {
  const { session } = makeHarness({ renewCall: () => ({ ok: false, reason: 'boom' }) });
  session.tick(175);
  session.tick(220);
  session.tick(265);
  session.guardWrite('shipment', 266);
  const types = session.events.map((e) => e.type);
  assert.ok(types.includes('renew_failed'));
  assert.ok(types.includes('abort'));
  assert.ok(types.includes('write_rejected'));
});

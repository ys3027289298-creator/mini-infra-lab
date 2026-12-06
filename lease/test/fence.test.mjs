import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFencedLeaseStore, createFencedLedger, createPlainLedger } from '../src/fence.mjs';

test('fenced store: 首次获取发 token=1', () => {
  let t = 0;
  const s = createFencedLeaseStore({ now: () => t, ttlMs: 100 });
  const r = s.acquire('order:O1', 'node-A', { at: t });
  assert.equal(r.ok, true);
  assert.equal(r.token, 1);
  assert.equal(r.expiresAt, 100);
});

test('fenced store: 被占时别人拿不到并返回 held', () => {
  const s = createFencedLeaseStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  const r = s.acquire('k', 'b', { at: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'held');
});

test('fenced store: 同 owner 重入沿用同一 token 并续期', () => {
  const s = createFencedLeaseStore({ ttlMs: 100 });
  const r1 = s.acquire('k', 'a', { at: 0 });
  const r2 = s.acquire('k', 'a', { at: 40 });
  assert.equal(r2.ok, true);
  assert.equal(r2.token, r1.token);
  assert.equal(r2.reentrant, true);
  assert.equal(r2.expiresAt, 140);
});

test('fenced store: 过期后新 owner 拿到单调递增的新 token', () => {
  const s = createFencedLeaseStore({ ttlMs: 100 });
  const a = s.acquire('k', 'a', { at: 0 });
  const b = s.acquire('k', 'b', { at: 200 });
  assert.equal(b.ok, true);
  assert.ok(b.token > a.token);
  assert.equal(b.token, 2);
});

test('fenced store: 续期成功保持 token，过期续期返回 expired', () => {
  const s = createFencedLeaseStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  const ok = s.renew('k', 'a', { at: 50 });
  assert.equal(ok.ok, true);
  assert.equal(ok.token, 1);
  assert.equal(ok.expiresAt, 150);
  const late = s.renew('k', 'a', { at: 300 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'expired');
});

test('fenced store: 非持有者不能续期/释放；token 不匹配拒绝', () => {
  const s = createFencedLeaseStore({ ttlMs: 100 });
  s.acquire('k', 'a', { at: 0 });
  assert.equal(s.renew('k', 'b', { at: 10 }).reason, 'not_owner');
  assert.equal(s.release('k', 'b').reason, 'not_owner');
  const badToken = s.release('k', 'a', { token: 999 });
  assert.equal(badToken.ok, false);
  assert.equal(badToken.reason, 'fence_mismatch');
  assert.equal(s.holder('k', { at: 10 }).owner, 'a'); // 没被误释放
});

test('fenced store: holder/sweep 到期口径', () => {
  let t = 0;
  const s = createFencedLeaseStore({ now: () => t, ttlMs: 100 });
  s.acquire('k', 'a', { at: t });
  assert.equal(s.holder('k', { at: 50 })?.owner, 'a');
  assert.equal(s.holder('k', { at: 100 }), null);
  t = 200;
  assert.deepEqual(s.sweep(), ['k']);
});

test('ledger: 令牌递增写入成功并推进高水位', () => {
  const l = createFencedLedger();
  const r1 = l.append({ resourceKey: 'order:O1', token: 1, idemKey: 'ship:O1', type: 'shipment', at: 0 });
  const r2 = l.append({ resourceKey: 'order:O1', token: 2, idemKey: 'ship:O2', type: 'shipment', at: 10 });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(l.highWaterOf('order:O1'), 2);
  assert.equal(l.entries.length, 2);
});

test('ledger: 旧令牌迟到写被 stale_fence 拒绝（核心 fencing 语义）', () => {
  const l = createFencedLedger();
  l.append({ resourceKey: 'order:O1', token: 3, idemKey: 'ship:O1', at: 350 });
  const stale = l.append({ resourceKey: 'order:O1', token: 1, idemKey: 'legacy', at: 500 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale_fence');
  assert.equal(stale.highWater, 3);
  assert.equal(l.entries.length, 1);
  assert.equal(l.rejects.length, 1);
});

test('ledger: 同一幂等键重放返回 duplicate，即使令牌更新', () => {
  const l = createFencedLedger();
  l.append({ resourceKey: 'order:O1', token: 3, idemKey: 'ship:O1', type: 'shipment', at: 350 });
  const replay = l.append({ resourceKey: 'order:O1', token: 5, idemKey: 'ship:O1', type: 'shipment', at: 790 });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'duplicate');
  assert.equal(replay.priorSeq, 1);
  assert.equal(l.entries.length, 1);
});

test('ledger: 先查 fencing 再查幂等（旧令牌 + 同幂等键报 stale_fence）', () => {
  const l = createFencedLedger();
  l.append({ resourceKey: 'order:O1', token: 3, idemKey: 'ship:O1', at: 350 });
  const r = l.append({ resourceKey: 'order:O1', token: 1, idemKey: 'ship:O1', at: 500 });
  assert.equal(r.reason, 'stale_fence');
});

test('ledger: 不同资源各自记高水位', () => {
  const l = createFencedLedger();
  l.append({ resourceKey: 'order:O1', token: 1, idemKey: 'ship:O1' });
  const stock = l.append({ resourceKey: 'stock:SKU-42', token: 2, idemKey: 'deduct:O1:S42' });
  assert.equal(stock.ok, true);
  assert.equal(l.highWaterOf('stock:SKU-42'), 2);
  assert.equal(l.highWaterOf('order:O1'), 1);
  // 库存资源上的旧令牌 1 仍被拒
  assert.equal(l.append({ resourceKey: 'stock:SKU-42', token: 1, idemKey: 'x' }).reason, 'stale_fence');
});

test('plain ledger 是旧实现对照：无 fence/幂等，两次写都成功', () => {
  const l = createPlainLedger();
  l.append({ type: 'shipment', orderId: 'O1', nodeId: 'A' });
  l.append({ type: 'shipment', orderId: 'O1', nodeId: 'B' });
  assert.equal(l.entries.length, 2);
});

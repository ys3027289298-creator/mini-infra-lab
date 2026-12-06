import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldReap, release, admit, consistent,
  probePolicy, idleTier, layerPolicies, borrow,
  elasticRange, targetCap, strategyCost, chooseProbeTiming,
} from '../src/connection.mjs';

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

// 分级时长由对端空闲断开时间折算，保护带不超过两成
test('分级阈值以对端空闲断开时间为基准', () => {
  const p = probePolicy({ peerIdleCloseMs: 60000 });
  assert.equal(p.skipMs, 30000);
  assert.equal(p.discardMs, 72000);
});
test('丢弃边界留出两成保护带', () => {
  const p = probePolicy({ peerIdleCloseMs: 10000 });
  assert.ok((p.discardMs - 10000) / 10000 <= 0.2);
  assert.ok((10000 - p.discardMs) / 10000 <= 0.2);
});
test('刚用完跳过探测', () => {
  assert.equal(idleTier(1000, probePolicy({ peerIdleCloseMs: 60000 })), 'skip');
});
test('放置一段时间的探测', () => {
  assert.equal(idleTier(40000, probePolicy({ peerIdleCloseMs: 60000 })), 'probe');
});
test('超过对端断开时间的直接丢弃', () => {
  assert.equal(idleTier(80000, probePolicy({ peerIdleCloseMs: 60000 })), 'discard');
});
test('两段池各自独立配置，数据库层阈值更短', () => {
  const p = layerPolicies({ clientPeerIdleCloseMs: 60000, dbPeerIdleCloseMs: 10000 });
  assert.ok(p.db.discardMs < p.client.discardMs);
});

// 归还：分级的探测只作用在放置过一段的连接上
test('归还时刚用完不探测', () => {
  let hits = 0;
  const policy = probePolicy({ peerIdleCloseMs: 60000 });
  const r = release([], { id: 1, lastUsedAt: 1000 }, true, { now: 1500, policy, prober: () => (hits++, true) });
  assert.equal(r.discarded, false);
  assert.equal(r.probed, false);
  assert.equal(hits, 0);
});
test('归还时放置过一段的要探测', () => {
  let hits = 0;
  const policy = probePolicy({ peerIdleCloseMs: 60000 });
  const r = release([], { id: 1, lastUsedAt: 1000 }, true, { now: 41000, policy, prober: () => (hits++, true) });
  assert.equal(r.discarded, false);
  assert.equal(r.probed, true);
  assert.equal(hits, 1);
});
test('探测失败的坏连接不回池', () => {
  const policy = probePolicy({ peerIdleCloseMs: 60000 });
  const r = release([], { id: 1, lastUsedAt: 1000 }, true, { now: 41000, policy, prober: () => false });
  assert.equal(r.discarded, true);
  assert.equal(r.reason, 'probe_failed');
});
test('错过对端断开时间的直接丢弃，不浪费往返', () => {
  let hits = 0;
  const policy = probePolicy({ peerIdleCloseMs: 60000 });
  const r = release([], { id: 1, lastUsedAt: 0 }, true, { now: 90000, policy, prober: () => (hits++, true) });
  assert.equal(r.discarded, true);
  assert.equal(r.reason, 'stale');
  assert.equal(hits, 0);
});

// 借出：最久未用优先且顺序确定，同一批连接重放两次结果相同
test('借出取最久未用的连接', () => {
  const pool = [{ id: 'a', lastUsedAt: 30 }, { id: 'b', lastUsedAt: 10 }, { id: 'c', lastUsedAt: 20 }];
  assert.equal(borrow(pool, { now: 100, policy: probePolicy() }).conn.id, 'b');
});
test('同一批连接重放两次借出结果相同', () => {
  const pool = [{ id: 'a', lastUsedAt: 10 }, { id: 'b', lastUsedAt: 10 }, { id: 'c', lastUsedAt: 10 }];
  const one = borrow(pool, { now: 100, policy: probePolicy() }).conn.id;
  const two = borrow([...pool].reverse(), { now: 100, policy: probePolicy() }).conn.id;
  assert.equal(one, two);
});
test('借出时探测失败就丢弃并取下一个', () => {
  const pool = [{ id: 'a', lastUsedAt: 0 }, { id: 'b', lastUsedAt: 1 }];
  const r = borrow(pool, { now: 41000, policy: probePolicy(), prober: (c) => c.id !== 'a' });
  assert.equal(r.conn.id, 'b');
  assert.deepEqual(r.discarded, [{ id: 'a', reason: 'probe_failed' }]);
  // a 被丢弃、b 已借出，池里两条都不在了
  assert.equal(r.pool.length, 0);
});

// 上限：弹性范围封顶于下游可承受连接数
test('上限不超过下游可承受数', () => {
  assert.deepEqual(elasticRange({ min: 2, configuredMax: 100, downstreamMax: 20 }), { min: 2, max: 20 });
});
test('自适应上限随并发上涨', () => {
  const low = targetCap({ active: 4, queued: 0, downstreamMax: 50 });
  const high = targetCap({ active: 20, queued: 5, downstreamMax: 50 });
  assert.ok(high > low);
  assert.ok(high <= 50);
});
test('自适应上限落在弹性范围内', () => {
  assert.equal(targetCap({ active: 1, queued: 0, min: 4, downstreamMax: 50 }), 4);
  const capped = targetCap({ active: 100, queued: 100, downstreamMax: 20 });
  assert.ok(capped / 20 <= 1.2 && capped / 20 >= 0.8);
});

// 两条探测时机的延迟与坏连接存活时间
test('归还时探测：请求路径零延迟，坏连接存活为零，但每次借出都探一次', () => {
  const c = strategyCost('release', { rttMs: 2, probeRate: 0.3, poolIdleMs: 5000 });
  assert.equal(c.userLatencyMs, 0);
  assert.equal(c.badSurvivalMs, 0);
  assert.equal(c.probePerCheckout, 1);
});
test('借出时探测：延迟落在请求上，坏连接多存活一个池内空闲期', () => {
  const c = strategyCost('borrow', { rttMs: 2, probeRate: 0.3, poolIdleMs: 5000 });
  assert.equal(c.userLatencyMs, 2);
  assert.equal(c.badSurvivalMs, 5000);
  assert.equal(c.probePerCheckout, 0.3);
});
test('按两项指标挑探测时机', () => {
  const r = chooseProbeTiming({ rttMs: 2, poolIdleMs: 5000, maxUserLatencyMs: 0, maxBadSurvivalMs: 0 });
  assert.equal(r.strategy, 'release');
  assert.equal(r.ok, true);
});
test('延迟预算宽松时选借出时探测', () => {
  const r = chooseProbeTiming({ rttMs: 2, poolIdleMs: 5000, maxUserLatencyMs: 10, maxBadSurvivalMs: 10000 });
  assert.equal(r.strategy, 'borrow');
});
test('有没有分级探测都算每次借出一次往返，分级之后才省下来', () => {
  const perCheckout = strategyCost('release', { rttMs: 2 });
  const tiered = strategyCost('borrow', { rttMs: 2, probeRate: 0.3 });
  assert.equal(perCheckout.probePerCheckout, 1);
  assert.equal(tiered.probePerCheckout, 0.3);
});

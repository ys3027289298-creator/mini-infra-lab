import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClockGuard } from '../src/clock.mjs';
import { skewLimitForBudget } from '../src/policy.mjs';

test('对时记录按 NTP 口径校正偏移（扣除 rtt/2）', () => {
  const g = createClockGuard({ now: () => 1000, ttlMs: 525, maxSkewRatio: 0.05 });
  // 源时刻 1000；节点钟读数 1012；往返 4ms → 单向延迟估计 2ms
  const s = g.recordSync('node-A', { sourceMs: 1000, nodeMs: 1012, rttMs: 4, at: 1000 });
  assert.equal(s.offsetMs, 10); // 1012 - 1000 - 2
  assert.equal(s.absOffsetMs, 10);
  const st = g.syncStats('node-A');
  assert.equal(st.maxAbsSkewMs, 10);
  assert.equal(st.samples, 1);
});

test('未对时节点 fail-closed：checkNode 返回 unsynced 且不 fit', () => {
  const g = createClockGuard({ ttlMs: 525 });
  const v = g.checkNode('node-ghost');
  assert.equal(v.fit, false);
  assert.equal(v.reason, 'unsynced');
  assert.equal(v.skewMs, null);
});

test('偏差在限值内放行，超标拒绝 clock_skew', () => {
  const g = createClockGuard({ ttlMs: 525, maxSkewRatio: 0.05 }); // limit 26.25
  g.recordSync('ok', { sourceMs: 0, nodeMs: 20 });
  g.recordSync('bad', { sourceMs: 0, nodeMs: 120 });
  assert.equal(g.checkNode('ok').fit, true);
  const bad = g.checkNode('bad');
  assert.equal(bad.fit, false);
  assert.equal(bad.reason, 'clock_skew');
  assert.equal(bad.skewMs, 120);
  assert.ok(bad.limitMs < 30);
});

test('多次对时取最大绝对偏差作为准入口径，并保留样本', () => {
  const g = createClockGuard({ ttlMs: 1000, maxSkewMs: 50 });
  g.recordSync('n', { sourceMs: 0, nodeMs: 5 });
  g.recordSync('n', { sourceMs: 100, nodeMs: 140 }); // offset 40
  g.recordSync('n', { sourceMs: 200, nodeMs: 260 }); // offset 60 → 超标
  const st = g.syncStats('n');
  assert.equal(st.samples, 3);
  assert.equal(st.maxAbsSkewMs, 60);
  assert.equal(g.checkNode('n').reason, 'clock_skew');
});

test('syncFleet 批量脚本化偏差；clusterPairwiseSkew 给上界', () => {
  const g = createClockGuard({ ttlMs: 525, maxSkewMs: 23.34 });
  g.syncFleet([
    { nodeId: 'A', offsetMs: 6 },
    { nodeId: 'B', offsetMs: -9 },
    { nodeId: 'rogue', offsetMs: 200 },
  ], { sourceMs: 0 });
  assert.equal(g.checkNode('A').fit, true);
  assert.equal(g.checkNode('B').fit, true);
  assert.equal(g.checkNode('rogue').fit, false);
  assert.ok(g.clusterPairwiseSkewMs() >= 400); // 200*2 上界
  const snap = g.snapshot();
  assert.equal(snap.nodes.length, 3);
  assert.equal(snap.events.some((e) => e.type === 'clock_sync'), true);
});

test('预算反推比例驱动的限值能放行健康集群、拒绝 +200ms 偏差节点', () => {
  const clock = skewLimitForBudget({ ttlMs: 525, sigmaMs: 6, pOverlap: 0.0001 });
  const g = createClockGuard({ ttlMs: 525, maxSkewMs: clock.limitMs });
  g.syncFleet([
    { nodeId: 'A', offsetMs: 6 },
    { nodeId: 'B', offsetMs: -9 },
    { nodeId: 'C', offsetMs: 12 },
    { nodeId: 'edge', offsetMs: 18 },
    { nodeId: 'rogue', offsetMs: 200 },
  ], { sourceMs: 0 });
  for (const id of ['A', 'B', 'C', 'edge']) assert.equal(g.checkNode(id).fit, true, id);
  assert.equal(g.checkNode('rogue').reason, 'clock_skew');
  // 反推比例是 TTL 的很小一部分（< 10%）
  assert.ok(clock.ratio < 0.1);
});

test('样本历史有上限，防止长期运行内存无限增长', () => {
  const g = createClockGuard({ ttlMs: 100 });
  for (let i = 0; i < 100; i += 1) {
    g.recordSync('n', { sourceMs: i, nodeMs: i });
  }
  assert.equal(g.syncStats('n').samples, 64);
});

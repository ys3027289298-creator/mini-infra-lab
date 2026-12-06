
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  relativeError,
  rankHotspots,
  hotspotCoverage,
  warmupDuration,
  warmupTiming,
  penetration,
  createKeyLocks,
  readLogical,
  breakdownTradeoff,
} from '../src/warmup.mjs';

// 活动前浏览数据选出的热点访问量（降序、含同量键测字典序兜底）
const browseAccess = [
  { key: 'sku-001', views: 90_000 },
  { key: 'sku-002', views: 60_000 },
  { key: 'sku-003', views: 30_000 },
  { key: 'sku-004', views: 15_000 },
  { key: 'sku-009', views: 12_000 },
  { key: 'sku-010', views: 12_000 },
  { key: 'sku-005', views: 8_000 },
];

// 零点真实访问：top4 与浏览预测一致，sku-009/010 表现也强，另有长尾
const actualAccess = {
  'sku-001': 54_000,
  'sku-002': 36_000,
  'sku-003': 18_000,
  'sku-004': 9_000,
  'sku-009': 6_000,
  'sku-010': 6_000,
  'sku-005': 3_000,
  'long-tail': 18_000,
};

test('相对误差', () => {
  assert.equal(relativeError(1650, 1500), 0.1);
});

test('热点排序按访问量降序，同量按键名字典序', () => {
  const ranked = rankHotspots(browseAccess, { topN: 5 });
  assert.deepEqual(ranked.map((r) => r.key), ['sku-001', 'sku-002', 'sku-003', 'sku-004', 'sku-009']);
  const tie = rankHotspots([{ key: 'b', count: 10 }, { key: 'a', count: 10 }]);
  assert.deepEqual(tie.map((r) => r.key), ['a', 'b']);
});

test('份额与累计份额单调', () => {
  const ranked = rankHotspots(browseAccess);
  const last = ranked[ranked.length - 1];
  assert.ok(Math.abs(last.cumulativeShare - 1) < 1e-9);
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i].cumulativeShare >= ranked[i - 1].cumulativeShare);
});

test('minShare 过滤长尾', () => {
  const ranked = rankHotspots({ a: 100, b: 10, c: 1 }, { minShare: 0.2 });
  assert.deepEqual(ranked.map((r) => r.key), ['a']);
});

test('热点覆盖：浏览选出的 top5 覆盖零点约 85%，漏损不超过两成', () => {
  const predicted = rankHotspots(browseAccess, { topN: 5 }).map((r) => r.key);
  const cov = hotspotCoverage(predicted, actualAccess);
  // 覆盖的真实量 = 54000+36000+18000+9000+6000(sku-009) = 123000；总量 150000
  assert.equal(cov.total, 150_000);
  assert.equal(cov.coveredCount, 123_000);
  assert.ok(Math.abs(cov.coverage - 0.82) < 1e-9);
  assert.ok(cov.missShare <= 0.2);
});

test('热点覆盖不足两成以上时判定不可接受', () => {
  const cov = hotspotCoverage(['nope-1', 'nope-2'], actualAccess);
  assert.ok(cov.missShare > 0.2);
});

test('空实际访问返回全覆盖缺口', () => {
  assert.deepEqual(hotspotCoverage(['a'], {}), { coverage: 0, missShare: 1, coveredCount: 0, total: 0 });
});

test('等成本预热工时按批算：20 键 × 500ms / 8 并发 = 1500ms', () => {
  assert.equal(warmupDuration({ keys: Array.from({ length: 20 }, (_, i) => `k${i}`), loadMsPerKey: 500, concurrency: 8 }), 1500);
});

test('不等成本按贪心分派取最慢槽', () => {
  // 4 槽，成本 [100, 200, 300, 400, 100]：分派后最大完工 = 400+100? 跑一遍断言确定性与上界
  const d = warmupDuration({ costs: [100, 200, 300, 400, 100], concurrency: 4 });
  assert.equal(d, 400); // 分派顺序：100→槽0,200→槽1,300→槽2,400→槽3,100→最空槽0(100) => 槽0=200，最大 400
});

test('并发数非法抛错', () => {
  assert.throws(() => warmupDuration({ keys: ['a'], concurrency: 0 }), /concurrency/);
});

test('预热时机：估计 1500ms 实测 1650ms（以实测为分母误差 9.1%），提前 5 分钟开始且留 5s 余量 → 过关', () => {
  const r = warmupTiming({
    eventAtMs: 0,
    startAtMs: -300_000,
    estimatedDurationMs: 1500,
    actualDurationMs: 1650,
    marginMs: 5000,
  });
  assert.ok(Math.abs(r.durationError - 150 / 1650) < 1e-9);
  assert.ok(r.durationError <= 0.2);
  assert.equal(r.ready, true);
  assert.equal(r.withinTolerance, true);
  assert.equal(r.ok, true);
  assert.ok(r.slackMs > 0);
});

test('预热开始太晚：实测完不成 → ready=false', () => {
  const r = warmupTiming({
    eventAtMs: 0,
    startAtMs: -1000,
    estimatedDurationMs: 1500,
    actualDurationMs: 1650,
    marginMs: 0,
  });
  assert.equal(r.ready, false);
  assert.equal(r.ok, false);
  assert.ok(r.slackMs < 0);
});

test('耗时估计偏差超过两成 → 时机闸门不过', () => {
  const r = warmupTiming({
    eventAtMs: 0,
    startAtMs: -60_000,
    estimatedDurationMs: 1000,
    actualDurationMs: 2000,
  });
  assert.equal(r.durationError, 0.5);
  assert.equal(r.withinTolerance, false);
  assert.equal(r.ok, false);
});

test('冷启动穿透：预热覆盖 82% 时仍有 18% 请求穿透', () => {
  const p = penetration({ totalRequests: 360_000, warmedShare: 0.82 });
  assert.ok(Math.abs(p.missShare - 0.18) < 1e-9);
  assert.equal(p.penetratingRequests, 64_800);
  assert.throws(() => penetration({ totalRequests: 1, warmedShare: 1.2 }), /warmedShare/);
});

test('键级互斥锁：第一个是 leader，后来者等待，释放后通知等待者', () => {
  const locks = createKeyLocks();
  const first = locks.acquire('sku-001');
  assert.deepEqual(first, { leader: true, wait: false, waiters: 0 });
  assert.equal(locks.held('sku-001'), true);
  const second = locks.acquire('sku-001');
  assert.equal(second.leader, false);
  assert.equal(second.wait, true);
  assert.equal(second.waiters, 1);
  const third = locks.acquire('sku-001');
  assert.equal(third.waiters, 2);
  const rel = locks.release('sku-001');
  assert.equal(rel.released, true);
  assert.equal(rel.waitersNotified, 2);
  assert.equal(locks.held('sku-001'), false);
  assert.equal(locks.release('sku-001').released, false);
  // 不同键互不影响
  assert.equal(locks.acquire('sku-002').leader, true);
});

test('逻辑过期：新鲜返回 fresh；逻辑过期触发刷新但给旧值；硬过期 miss', () => {
  const entry = { value: { price: 99 }, freshUntil: 1000, hardExpiresAt: 5000 };
  assert.equal(readLogical(entry, 999).action, 'fresh');
  const stale = readLogical(entry, 2000);
  assert.equal(stale.action, 'serve_stale_refresh');
  assert.equal(stale.refresh, true);
  assert.deepEqual(stale.value, { price: 99 });
  const refreshing = readLogical(entry, 2000, { refreshInFlight: true });
  assert.equal(refreshing.action, 'serve_stale');
  assert.equal(refreshing.refresh, false);
  assert.equal(readLogical(entry, 6000).action, 'expired_miss');
  assert.equal(readLogical(null, 1).action, 'miss');
});

test('两种击穿策略代价对照', () => {
  const mutex = breakdownTradeoff({ keyCount: 100, followersPerReload: 50, reloadMs: 80, strategy: 'mutex' });
  assert.equal(mutex.maxWaitMs, 80);
  assert.equal(mutex.waitersPerKey, 50);
  assert.equal(mutex.servesStale, false);
  const logical = breakdownTradeoff({ keyCount: 100, followersPerReload: 50, reloadMs: 80, strategy: 'logical' });
  assert.equal(logical.maxWaitMs, 0);
  assert.equal(logical.waitersPerKey, 0);
  assert.equal(logical.servesStale, true);
  assert.equal(logical.staleWindowMs, 80);
  assert.throws(() => breakdownTradeoff({ strategy: 'unknown' }), /strategy/);
});

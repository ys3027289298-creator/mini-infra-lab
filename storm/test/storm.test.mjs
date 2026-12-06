
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fixedPolicy, jitterPolicy, simulateReconnects,
  metricRows, createStatsTable, compareStorm,
} from '../src/storm.mjs';

// 确定性 PRNG（与 src 内同算法，测试自己持有种子）
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('固定退避：所有客户端第一轮落在同一个桶，峰值即全量', () => {
  const r = simulateReconnects({
    clients: 8, capacity: 100, binMs: 1000, horizonMs: 60000,
    policy: fixedPolicy({ baseMs: 1000 }),
  });
  assert.equal(r.peakArrivals, 8);
  assert.equal(r.peakAtMs, 1000);
  assert.equal(r.series.length, 1);
  assert.equal(r.recovered, 8);
  assert.equal(r.recoveryAtMs, 1000);
  assert.equal(r.overloadBins, 0); // 容量足够时不拒绝，但齐步本身就是峰值风险
});

test('手算两级退避：容量不足时被拒者第二轮在 3s 重试', () => {
  const r = simulateReconnects({
    clients: 4, capacity: 2, binMs: 1000, horizonMs: 60000,
    policy: fixedPolicy({ baseMs: 1000 }),
  });
  assert.deepEqual(r.series.map((s) => [s.t, s.arrivals, s.admitted, s.rejected]), [
    [1000, 4, 2, 2],
    [3000, 2, 2, 0],
  ]);
  assert.equal(r.totalArrivals, 6);
  assert.equal(r.totalRejected, 2);
  assert.equal(r.recoveryAtMs, 3000);
  assert.equal(r.fullyRecovered, true);
});

test('同步策略下拒绝反馈形成一轮轮几乎全量的波', () => {
  const r = simulateReconnects({
    clients: 10, capacity: 2, binMs: 1000, horizonMs: 60000,
    policy: fixedPolicy({ baseMs: 1000 }),
  });
  // 波次时刻 1s、3s、7s、15s、31s；每轮只挤进容量个，剩下的整批进入下一轮
  assert.deepEqual(r.series.map((s) => s.arrivals), [10, 8, 6, 4, 2]);
  assert.equal(r.series.map((s) => s.t).join(','), '1000,3000,7000,15000,31000');
  assert.equal(r.overloadBins, 4); // 到达数超过容量的桶
  assert.equal(r.recoveryAtMs, 31000);
});

test('窗口抖动把第一波摊到接近一分钟，且不产生拒绝', () => {
  const r = simulateReconnects({
    clients: 600, capacity: 1000, binMs: 1000, horizonMs: 120000,
    policy: jitterPolicy({ floorMs: 1000, spanMs: 60000, rand: rng(20261207) }),
  });
  assert.equal(r.totalRejected, 0);
  assert.equal(r.fullyRecovered, true);
  assert.ok(r.peakArrivals <= 30, `单秒峰值 ${r.peakArrivals}，摊开后应约 10`);
  assert.ok(r.spreadMs >= 50000, `摊开跨度只有 ${r.spreadMs}ms`);
  assert.ok(r.recoveryAtMs <= 60000, `恢复时刻 ${r.recoveryAtMs}`);
});

test('jitterPolicy 开启随轮次放大时，窗口随翻倍增长但受上限约束', () => {
  const p = jitterPolicy({ floorMs: 0, spanMs: 1000, scaleWithAttempt: true, maxMs: 3000, rand: () => 1 });
  assert.equal(p(0), 1000);
  assert.equal(p(1), 2000);
  assert.equal(p(2), 3000); // 2^2*1000=4000 被 maxMs 夹住
});

test('同一场抖动对比：抖动使网关峰值下降一个数量级以上、分钟内全部恢复', () => {
  const c = compareStorm({
    clients: 1200, capacity: 100, binMs: 1000, horizonMs: 180000,
    spreadWindowMs: 60000, seed: 20261207,
  });
  // 同步侧：第一秒 1200 全到，180s 内只挤进 7 波 * 100 = 700
  assert.equal(c.sync.peakArrivals, 1200);
  assert.equal(c.sync.fullyRecovered, false);
  assert.equal(c.sync.recoveryAtMs, null);
  assert.ok(c.sync.overloadBins >= 5);
  // 抖动侧：峰值 31（固定种子下），60s 内全部接入
  assert.equal(c.jittered.fullyRecovered, true);
  assert.equal(c.jittered.totalRejected, 0);
  assert.ok(c.jittered.recoveryAtMs < 90000);
  assert.ok(c.jittered.peakArrivals < c.sync.peakArrivals / 20);
  assert.ok(c.peakReduction >= 20, `峰值下降倍数 ${c.peakReduction}`);
});

test('对比结果确定性：同参数同种子两次运行一致', () => {
  const a = compareStorm({ clients: 500, capacity: 50, seed: 7 });
  const b = compareStorm({ clients: 500, capacity: 50, seed: 7 });
  assert.equal(a.sync.peakArrivals, b.sync.peakArrivals);
  assert.equal(a.jittered.peakArrivals, b.jittered.peakArrivals);
  assert.equal(a.jittered.recoveryAtMs, b.jittered.recoveryAtMs);
});

test('统计写成指标表行：峰值、过载桶、恢复时间都在', () => {
  const r = simulateReconnects({
    clients: 4, capacity: 2, binMs: 1000, horizonMs: 60000,
    policy: fixedPolicy({ baseMs: 1000 }),
  });
  const rows = metricRows(r, { strategy: 'fixed' });
  const names = rows.map((x) => x.metric);
  assert.ok(names.includes('reconnect_peak_arrivals'));
  assert.ok(names.includes('reconnect_overload_bins'));
  assert.ok(names.includes('reconnect_recovery_ms'));
  const peak = rows.find((x) => x.metric === 'reconnect_peak_arrivals');
  assert.equal(peak.value, 4);
  assert.equal(peak.labels.strategy, 'fixed');
});

test('createStatsTable 累积两次仿真并可按指标查询', () => {
  const table = createStatsTable();
  const sync = compareStorm({ clients: 300, capacity: 30, seed: 1 }).sync;
  const jit = compareStorm({ clients: 300, capacity: 30, seed: 1 }).jittered;
  table.insert(sync, { strategy: 'sync' });
  table.insert(jit, { strategy: 'jitter' });
  assert.equal(table.count, 12);
  const peaks = table.byMetric('reconnect_peak_arrivals');
  assert.equal(peaks.length, 2);
  assert.notEqual(peaks[0].value, peaks[1].value);
  assert.deepEqual(table.rows().map((r) => r.metric).slice(0, 2), [
    'reconnect_peak_arrivals', 'reconnect_peak_per_capacity',
  ]);
});

test('排到仿真窗口之外的事件计入 beyondHorizon 且不产生恢复', () => {
  const r = simulateReconnects({
    clients: 2, capacity: 1, binMs: 1000, horizonMs: 10000,
    policy: () => 999999999,
  });
  assert.equal(r.beyondHorizon, 2);
  assert.equal(r.series.length, 0);
  assert.equal(r.recovered, 0);
  assert.equal(r.recoveryAtMs, null);
  assert.equal(r.peakArrivals, 0);
  assert.equal(metricRows(r)[4].value, -1); // 恢复时间缺失写成 -1
});

test('参数缺失或非法时抛错', () => {
  assert.throws(() => simulateReconnects({}), /policy/);
  assert.throws(() => simulateReconnects({ policy: () => 1, clients: 0 }), RangeError);
  assert.throws(() => simulateReconnects({ policy: () => 1, capacity: 0 }), RangeError);
  assert.throws(() => simulateReconnects({ policy: () => 1, binMs: 0 }), RangeError);
});

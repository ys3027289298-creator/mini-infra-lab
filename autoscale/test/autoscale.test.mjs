
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectSpikes,
  aggregateMinute,
  spikeVisibility,
  evaluateAlert,
  desiredReplicas,
  budgetMaxReplicas,
  scaleDecision,
  canScale,
} from '../src/autoscale.mjs';

test('秒级尖峰检测：数字数组下标即秒', () => {
  const samples = [100, 100, 9000, 100];
  const r = detectSpikes(samples, { threshold: 500 });
  assert.equal(r.maxSecond, 9000);
  assert.equal(r.spikeCount, 1);
  assert.equal(r.spikes[0].t, 2);
  assert.equal(r.spikes[0].qps, 9000);
});

test('尖峰检测支持对象采样与空数组', () => {
  const r = detectSpikes([{ t: 0, qps: 1 }, { t: 1, qps: 2 }], { threshold: 2 });
  assert.equal(r.spikeCount, 1);
  assert.deepEqual(detectSpikes([]), { maxSecond: 0, spikes: [], spikeCount: 0 });
});

test('未给阈值时不产出尖峰列表', () => {
  assert.equal(detectSpikes([1, 2, 3]).spikeCount, 0);
});

test('分钟聚合是 60 个秒点的均值', () => {
  assert.equal(aggregateMinute([100, 200]), 150);
  assert.equal(aggregateMinute([]), 0);
});

test('分钟聚合掩盖秒级尖峰：59 个 100 + 1 个 9000', () => {
  const seconds = [...Array(59).fill(100), 9000];
  const v = spikeVisibility(seconds);
  assert.equal(v.peakSecond, 9000);
  assert.ok(Math.abs(v.minuteAvg - 14900 / 60) < 1e-9);
  assert.ok(v.concealRatio > 30); // 秒峰是分钟均值的 36 倍以上
});

test('告警：单秒越限且 confirm=1 立即触发', () => {
  const a = evaluateAlert([100, 100, 9000, 100], { threshold: 500, confirm: 1 });
  assert.equal(a.firing, true);
  assert.equal(a.firedAtIndex, 2);
});

test('告警：confirm=3 时单秒抖动不触发，连续 3 秒才触发', () => {
  const oneSpike = evaluateAlert([100, 9000, 100], { threshold: 500, confirm: 3 });
  assert.equal(oneSpike.firing, false);
  const streak = evaluateAlert([100, 600, 700, 800, 100], { threshold: 500, confirm: 3 });
  assert.equal(streak.firing, true);
  assert.equal(streak.firedAtIndex, 1); // 从下标 1 开始连续 3 个
});

test('告警 confirm 非法抛错', () => {
  assert.throws(() => evaluateAlert([1], { threshold: 1, confirm: 0 }), /confirm/);
});

test('目标副本：12000 qps / (1000 × 0.7) → 18', () => {
  assert.equal(desiredReplicas({ qps: 12_000, perReplicaRps: 1000, targetUtilization: 0.7 }), 18);
  assert.equal(desiredReplicas({ qps: 10, perReplicaRps: 1000, minReplicas: 3 }), 3);
  assert.throws(() => desiredReplicas({ qps: 1, perReplicaRps: 0 }), /perReplicaRps/);
  assert.throws(() => desiredReplicas({ qps: 1, perReplicaRps: 1, targetUtilization: 0 }), /targetUtilization/);
});

test('预算上限副本数向下取整', () => {
  assert.equal(budgetMaxReplicas({ budgetPerHour: 200, perReplicaHourCost: 8 }), 25);
  assert.equal(budgetMaxReplicas({ budgetPerHour: 100, perReplicaHourCost: 8 }), 12);
  assert.throws(() => budgetMaxReplicas({ budgetPerHour: -1, perReplicaHourCost: 8 }), /budget/);
});

test('扩容决策：预算与硬上限都够时按需求扩 14 台', () => {
  const d = scaleDecision({
    currentReplicas: 4,
    qps: 12_000,
    perReplicaRps: 1000,
    targetUtilization: 0.7,
    maxReplicas: 50,
    budgetPerHour: 200,
    perReplicaHourCost: 8,
  });
  assert.equal(d.wanted, 18);
  assert.equal(d.desired, 18);
  assert.equal(d.scaleOut, 14);
  assert.equal(d.scaleIn, 0);
  assert.equal(d.cappedBy, null);
  assert.equal(d.costPerHour, 144);
});

test('扩容决策：预算紧时被 budget 封顶到 12 台', () => {
  const d = scaleDecision({
    currentReplicas: 4,
    qps: 12_000,
    perReplicaRps: 1000,
    targetUtilization: 0.7,
    maxReplicas: 50,
    budgetPerHour: 100,
    perReplicaHourCost: 8,
  });
  assert.equal(d.wanted, 18);
  assert.equal(d.cap, 12);
  assert.equal(d.desired, 12);
  assert.equal(d.scaleOut, 8);
  assert.equal(d.cappedBy, 'budget');
  assert.equal(d.costPerHour, 96);
  assert.ok(d.costPerHour <= d.budgetPerHour);
});

test('扩容决策：硬上限比预算更紧时标 max_replicas', () => {
  const d = scaleDecision({
    currentReplicas: 2,
    qps: 12_000,
    perReplicaRps: 1000,
    maxReplicas: 10,
    budgetPerHour: 10_000,
    perReplicaHourCost: 8,
  });
  assert.equal(d.desired, 10);
  assert.equal(d.cappedBy, 'max_replicas');
  assert.equal(d.scaleOut, 8);
});

test('低负载时决策缩容', () => {
  const d = scaleDecision({
    currentReplicas: 20,
    qps: 1000,
    perReplicaRps: 1000,
    targetUtilization: 0.7,
    minReplicas: 2,
  });
  // 1000 / 700 = 1.43 → ceil 2，不低于 minReplicas 2
  assert.equal(d.desired, 2);
  assert.equal(d.scaleIn, 18);
  assert.equal(d.scaleOut, 0);
  assert.equal(d.costPerHour, null);
});

test('冷却期内不允许再次扩容', () => {
  assert.equal(canScale({ lastScaleAtMs: null, nowMs: 1000 }).allowed, true);
  const blocked = canScale({ lastScaleAtMs: 10_000, nowMs: 30_000, cooldownMs: 60_000 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.waitMs, 40_000);
  assert.equal(canScale({ lastScaleAtMs: 10_000, nowMs: 70_000, cooldownMs: 60_000 }).allowed, true);
});

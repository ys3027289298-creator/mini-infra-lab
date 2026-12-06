import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOLERANCE,
  RENEW_RATIO,
  percentile,
  p99,
  withinTolerance,
  planLeaseTtl,
  renewIntervalMs,
  retryBackoffMs,
  normInv,
  skewLimitForBudget,
  measureClockOverlap,
  mulberry32,
  stdDev,
} from '../src/policy.mjs';

test('percentile 最近秩口径可手算', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2); // ceil(0.5*4)=2
  assert.equal(percentile([1, 2, 3, 4], 0.99), 4); // ceil(3.96)=4
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
});

test('p99 对乱序样本先排序，且 n=100 时取第 99 个而非最大值', () => {
  assert.equal(p99([9000, 1, 2, 3]), 9000); // 小样本最近秩取到最大值，属口径定义
  const samples = [...Array(99).keys()].map((i) => i + 1).concat([1000]); // 1..99 + 卡死值
  assert.equal(p99(samples), 99); // 第 99 秩；max=1000 不决定 p99
});

test('planLeaseTtl: TTL = p99 + 余量，且严格大于 p99', () => {
  const r = planLeaseTtl({ samplesMs: [100, 200, 300, 400, 500], marginMs: 50 });
  // n=5, p99 rank=ceil(4.95)=5 → p99=500
  assert.equal(r.p99Ms, 500);
  assert.equal(r.marginMs, 50);
  assert.equal(r.ttlMs, 550);
  assert.equal(r.coversBound, true);
  assert.equal(r.strictlyAboveP99, true);
});

test('planLeaseTtl: 默认余量 = ceil(p99*0.25)', () => {
  const r = planLeaseTtl({ samplesMs: [420, 420, 420] });
  assert.equal(r.p99Ms, 420);
  assert.equal(r.marginMs, 105);
  assert.equal(r.ttlMs, 525);
});

test('planLeaseTtl: 真实事故样本集上 p99=420、卡死 max=9000 不参与定值', async () => {
  const { buildPipelineSamples } = await import('../src/scenario.mjs');
  const r = planLeaseTtl({ samplesMs: buildPipelineSamples(), marginRatio: 0.25 });
  assert.equal(r.p99Ms, 420);
  assert.equal(r.maxMs, 9000);
  assert.equal(r.marginMs, 105);
  assert.equal(r.ttlMs, 525);
});

test('字面严格不等式 TTL > p99 + M 需要 strictSlack', () => {
  const plain = planLeaseTtl({ samplesMs: [100], marginMs: 10 });
  assert.equal(plain.satisfiesStrictFormula, false); // ttl = 110 = p99+M
  const slack = planLeaseTtl({ samplesMs: [100], marginMs: 10, strictSlackMs: 1 });
  assert.equal(slack.ttlMs, 111);
  assert.equal(slack.satisfiesStrictFormula, true);
});

test('renewIntervalMs = TTL/3 向下取整', () => {
  assert.equal(renewIntervalMs(1000), 333);
  assert.equal(renewIntervalMs(525), 175);
  assert.equal(renewIntervalMs(3), 1);
  assert.equal(RENEW_RATIO, 1 / 3);
});

test('续约间隔在真实 TTL 扫掠上偏离 1/3 不超过两成', () => {
  for (let ttl = 60; ttl <= 100000; ttl += 37) {
    const r = renewIntervalMs(ttl);
    assert.ok(withinTolerance(r, ttl / 3, TOLERANCE), `ttl=${ttl} interval=${r}`);
  }
});

test('retryBackoffMs 是间隔的 1/4 且至少 1ms', () => {
  assert.equal(retryBackoffMs(175), 43);
  assert.equal(retryBackoffMs(1), 1);
});

test('两成容差判定', () => {
  assert.equal(withinTolerance(110, 100, 0.2), true); // +10%
  assert.equal(withinTolerance(120, 100, 0.2), true); // 边界
  assert.equal(withinTolerance(121, 100, 0.2), false);
  assert.equal(withinTolerance(80, 100, 0.2), true);
  assert.equal(withinTolerance(79, 100, 0.2), false);
});

test('normInv 与正态分位常识值一致', () => {
  assert.ok(Math.abs(normInv(0.975) - 1.959964) < 1e-4);
  assert.ok(Math.abs(normInv(0.99995) - 3.8906) < 1e-3);
  assert.equal(normInv(0.5), 0);
});

test('skewLimitForBudget: 预算越小比例越严，比例是 TTL 的小部分', () => {
  const strict = skewLimitForBudget({ ttlMs: 525, sigmaMs: 6, pOverlap: 1e-4 });
  const loose = skewLimitForBudget({ ttlMs: 525, sigmaMs: 6, pOverlap: 0.05 });
  assert.ok(strict.z > loose.z);
  assert.ok(strict.ratio > 0 && strict.ratio < 0.1);
  assert.ok(loose.ratio < strict.ratio); // 允许重叠概率越大，限值越宽
  assert.equal(strict.limitMs, strict.z * 6);
});

test('measureClockOverlap 固定种子可复现，且比例越松尾部越少见', () => {
  const a = measureClockOverlap({ ttlMs: 525, sigmaMs: 6, ratio: 0.02, trials: 20000, seed: 1 });
  const b = measureClockOverlap({ ttlMs: 525, sigmaMs: 6, ratio: 0.02, trials: 20000, seed: 1 });
  assert.equal(a.exceed, b.exceed);
  const tight = measureClockOverlap({ ttlMs: 525, sigmaMs: 6, ratio: 0.02, trials: 40000, seed: 2 });
  const wide = measureClockOverlap({ ttlMs: 525, sigmaMs: 6, ratio: 0.1, trials: 40000, seed: 2 });
  assert.ok(tight.overlapProbability > 0.05); // 10.5ms 界 ≈ 1.75σ
  assert.equal(wide.exceed, 0); // 52.5ms ≈ 8.75σ，4 万样本无超越
});

test('mulberry32 确定性序列', () => {
  const f1 = mulberry32(42);
  const f2 = mulberry32(42);
  const seq1 = [f1(), f1(), f1()];
  const seq2 = [f2(), f2(), f2()];
  assert.deepEqual(seq1, seq2);
  assert.ok(seq1.every((x) => x >= 0 && x < 1));
});

test('stdDev 总体标准差', () => {
  assert.equal(stdDev([0, 0, 0]), 0);
  assert.ok(Math.abs(stdDev([-1, 1]) - 1) < 1e-12);
});

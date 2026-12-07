
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  percentile, p99, meanMs, calibrateTtl, ttlVerdict, renewPoint, renewWindowMs,
  TTL_SAFETY_RATIO, RENEW_AFTER_RATIO,
} from '../src/policy.mjs';

const SAMPLES = [30_000, 45_000, 58_000, 120_000];

test('最近秩百分位取第 ceil(p*n) 个', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
});
test('百分位对空样本报错', () => {
  assert.throws(() => percentile([], 0.9), RangeError);
});
test('百分位对非法 p 报错', () => {
  assert.throws(() => percentile([1], 1.5), RangeError);
});
test('p99 取最近秩', () => {
  const s = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(p99(s), 99);
});
test('p99 不是平均值', () => {
  const s = [...Array.from({ length: 99 }, () => 1), 1000];
  assert.equal(p99(s), 1);
  assert.equal(meanMs(s) < 20, true);
});

// ---- TTL 标定 ----
test('TTL = p99 × 1.5', () => {
  const r = calibrateTtl(SAMPLES);
  assert.equal(r.longestMs, 120_000);
  assert.equal(r.ttlMs, 180_000);
  assert.equal(r.ratio, 1.5);
});
test('TTL 严格大于最长耗时', () => {
  assert.equal(calibrateTtl(SAMPLES).strictlyAboveLongest, true);
});
test('安全倍数小于等于 1 拒绝标定', () => {
  assert.throws(() => calibrateTtl(SAMPLES, { safetyRatio: 1 }), RangeError);
});
test('标定结果里带上平均值供对照', () => {
  assert.equal(calibrateTtl(SAMPLES).meanMs, (30_000 + 45_000 + 58_000 + 120_000) / 4);
});
test('卡死值不进 p99 但留在 max', () => {
  const s = [...Array.from({ length: 99 }, () => 45_000), 900_000];
  const r = calibrateTtl(s);
  assert.equal(r.longestMs, 45_000);
  assert.equal(r.maxMs, 900_000);
});

// ---- 事故 TTL 判定 ----
test('30s 的 TTL 对 58s 的 p99 不够', () => {
  const s = Array.from({ length: 100 }, (_, i) => 40_000 + i * 200);
  const v = ttlVerdict(30_000, s);
  assert.equal(v.sufficient, false);
  assert.equal(v.risk, 'duplicate_write');
});
test('按平均值估也会得出不够（30s vs 45s）', () => {
  const v = ttlVerdict(30_000, [40_000, 50_000]);
  assert.equal(v.ratioToMean, 30_000 / 45_000);
  assert.equal(v.sufficient, false);
});
test('比率大于 1 才算撑得住', () => {
  const s = [40_000, 50_000];
  const v = ttlVerdict(120_000, s);
  assert.equal(v.ratioToP99, 120_000 / 50_000);
  assert.equal(v.sufficient, true);
});
test('过长的 TTL 风险是接管慢', () => {
  const v = ttlVerdict(1_000_000, [40_000]);
  assert.equal(v.risk, 'slow_takeover');
});

// ---- 续期时机 ----
test('续期点在过期前 1/3 处', () => {
  const ttl = 90_000;
  assert.equal(renewPoint(0, ttl), 60_000);
  assert.equal(renewWindowMs(ttl), 30_000);
});
test('续期比例常量为 2/3', () => {
  assert.equal(RENEW_AFTER_RATIO, 2 / 3);
  assert.equal(TTL_SAFETY_RATIO, 1.5);
});
test('续期点随取得时刻平移', () => {
  assert.equal(renewPoint(10_000, 90_000), 70_000);
});

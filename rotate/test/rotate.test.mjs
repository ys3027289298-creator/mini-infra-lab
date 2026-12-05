
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  overlapDays,
  plan,
  withinTolerance,
  quantile,
  skewWindowMs,
  inWindow,
  verify,
  verifyBatch,
  chooseDistribution,
} from '../src/rotate.mjs';

const MIN = 60000;

test('重叠期按发布周期乘安全系数', () => {
  assert.equal(overlapDays({ publishDays: 10, cacheDays: 3 }), 15);
});
test('缓存周期更长时重叠期取缓存', () => {
  assert.equal(overlapDays({ publishDays: 2, cacheDays: 8 }), 12);
});
test('安全系数小于 1 或负周期非法', () => {
  assert.equal(overlapDays({ publishDays: 10, cacheDays: 3, factor: 0.9 }), null);
  assert.equal(overlapDays({ publishDays: -1, cacheDays: 3 }), null);
});
test('常规轮换计划不触顶且覆盖缓存', () => {
  const p = plan({ publishDays: 10, cacheDays: 3, sensitivity: 'medium' });
  assert.equal(p.ok, true);
  assert.equal(p.overlapDays, 15);
  assert.equal(p.capHit, false);
  assert.equal(p.cacheCovered, true);
});
test('高敏感密钥重叠期触顶', () => {
  const p = plan({ publishDays: 10, cacheDays: 3, sensitivity: 'high' });
  assert.equal(p.capHit, true);
  assert.equal(p.effectiveDays, 7);
});
test('触顶后可能罩不住缓存', () => {
  const p = plan({ publishDays: 2, cacheDays: 10, sensitivity: 'high' });
  assert.equal(p.capHit, true);
  assert.equal(p.cacheCovered, false);
});
test('非法输入与未知敏感级别被拒', () => {
  assert.equal(plan({ publishDays: -1, cacheDays: 3 }).ok, false);
  assert.equal(plan({ publishDays: 1, cacheDays: 1, sensitivity: 'ultra' }).reason, 'bad_sensitivity');
});
test('估计值在两成内合格', () => {
  assert.equal(withinTolerance(12, 10), true);
  assert.equal(withinTolerance(13, 10), false);
});
test('实际为零时只有估计也为零才合格', () => {
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(1, 0), false);
});
test('分位数取绝对值的最近秩', () => {
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9], 0.5), 5);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9], 0.99), 9);
  assert.equal(quantile([-9, 1], 0.5), 1);
});
test('空样本没有分位数', () => {
  assert.equal(quantile([], 0.99), null);
});
test('时间窗按偏差分位数放大', () => {
  assert.equal(skewWindowMs({ skewSamples: [3 * MIN] }), 8 * MIN);
  assert.equal(skewWindowMs(), 5 * MIN);
});
test('窗口边界闭区间', () => {
  assert.equal(inWindow(10, 5, 5), true);
  assert.equal(inWindow(11, 5, 5), false);
});
test('双活期内旧密钥仍可用', () => {
  const keys = new Map([
    ['old', { revokedAt: 20, skewHalfMs: 5 * MIN }],
    ['new', { skewHalfMs: 5 * MIN }],
  ]);
  assert.equal(verify({ keyId: 'old', timestamp: 10 }, keys, 10).ok, true);
  assert.equal(verify({ keyId: 'new', timestamp: 10 }, keys, 10).ok, true);
});
test('重叠期结束后旧密钥被拒', () => {
  const keys = new Map([['old', { revokedAt: 20, skewHalfMs: 5 * MIN }]]);
  const r = verify({ keyId: 'old', timestamp: 21 }, keys, 21);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'revoked');
});
test('过期优先于其他状态', () => {
  const keys = new Map([['k', { expiresAt: 20, skewHalfMs: 5 * MIN }]]);
  assert.equal(verify({ keyId: 'k', timestamp: 21 }, keys, 21).reason, 'expired');
});
test('未知密钥 401', () => {
  assert.equal(verify({ keyId: 'ghost', timestamp: 0 }, new Map(), 0).reason, 'unknown_key');
});
test('时钟快七分钟：固定窗误杀，按偏差分位数放大后放行', () => {
  const now = 10 * MIN;
  const ts = now + 7 * MIN;
  const narrow = new Map([['k', { skewHalfMs: 5 * MIN }]]);
  const wide = new Map([['k', { skewHalfMs: 8 * MIN }]]);
  assert.equal(verify({ keyId: 'k', timestamp: ts }, narrow, now).reason, 'timestamp_out_of_window');
  assert.equal(verify({ keyId: 'k', timestamp: ts }, wide, now).ok, true);
});
test('同一批请求重放两次鉴权结果一致', () => {
  const keys = new Map([
    ['old', { revokedAt: 20 * MIN, skewHalfMs: 8 * MIN }],
    ['new', { skewHalfMs: 5 * MIN }],
  ]);
  const batch = [
    { keyId: 'old', timestamp: 10 * MIN },
    { keyId: 'new', timestamp: 10 * MIN },
    { keyId: 'ghost', timestamp: 10 * MIN },
  ];
  const first = verifyBatch(batch, keys, 10 * MIN);
  const second = verifyBatch(batch, keys, 10 * MIN);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map((r) => r.status), [200, 200, 401]);
});
test('自动拉取凭低时延低暴露面胜出', () => {
  const r = chooseDistribution([
    { name: 'manual', latency: 30, exposure: 80 },
    { name: 'pull', latency: 5, exposure: 40 },
  ]);
  assert.equal(r.recommended, 'pull');
  assert.ok(r.ranked[0].score < r.ranked[1].score);
});
test('人工分发在两项都更优时胜出', () => {
  const r = chooseDistribution([
    { name: 'manual', latency: 10, exposure: 5 },
    { name: 'pull', latency: 20, exposure: 10 },
  ]);
  assert.equal(r.recommended, 'manual');
});
test('同分时按名字确定性排序', () => {
  const r = chooseDistribution([
    { name: 'pull', latency: 10, exposure: 10 },
    { name: 'manual', latency: 10, exposure: 10 },
  ]);
  assert.equal(r.ranked[0].name, 'manual');
  assert.equal(r.ranked[0].score, r.ranked[1].score);
});
test('空候选被拒', () => {
  assert.equal(chooseDistribution([]).ok, false);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mulberry32,
  jitteredBackoff,
  cohortWindow,
  classifyStatus,
  decideRetry,
  createCacheCounter,
  layerTimeout,
  layerBudget,
  amplify,
  rollout,
  simulate,
  comparePolicies,
  withinTolerance,
  replaySame,
  wastedRetries,
} from '../src/retrystorm.mjs';

test('确定性随机源：同种子序列一致', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});
test('确定性随机源：不同种子序列不同', () => {
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
});
test('抖动退避下界等于基准', () => {
  assert.equal(jitteredBackoff(1000, () => 0), 1000);
});
test('抖动退避上界小于两倍基准', () => {
  assert.ok(jitteredBackoff(1000, () => 0.999) < 2000);
});
test('抖动退避系数越界报错', () => {
  assert.throws(() => jitteredBackoff(1000, () => 1.5));
});
test('客户端规模越大抖动窗口越宽', () => {
  assert.ok(cohortWindow(1000) > cohortWindow(10));
});
test('抖动窗口不超过上限', () => {
  assert.equal(cohortWindow(1e9, { maxMs: 30000 }), 30000);
});
test('瞬时错误可重试：503', () => {
  assert.equal(classifyStatus(503).retryable, true);
});
test('参数与权限错误不重试', () => {
  assert.equal(classifyStatus(400).retryable, false);
  assert.equal(classifyStatus(401).retryable, false);
  assert.equal(classifyStatus(403).retryable, false);
});
test('熔断打开优先于一切，重试直接跳过', () => {
  const d = decideRetry({ code: 503, attempt: 0, breakerOpen: true, budgetLeft: 9 });
  assert.equal(d.retry, false);
  assert.equal(d.reason, 'breaker_open');
});
test('永久错误不消耗重试机会', () => {
  assert.equal(decideRetry({ code: 400, attempt: 0 }).reason, 'not_retryable');
});
test('链路预算耗尽不再重试', () => {
  assert.equal(decideRetry({ code: 503, attempt: 2, maxAttempts: 3, budgetLeft: 0 }).reason, 'budget_exhausted');
});
test('三层各三次最坏放大二十七倍', () => {
  assert.equal(amplify([3, 3, 3]), 27);
});
test('链路共享预算把放大压到三倍以内', () => {
  assert.ok(amplify([1, 1, 3]) <= 3);
});
test('缓存计数器惰性过期', () => {
  let t = 0;
  const c = createCacheCounter({ ttlMs: 100, now: () => t });
  c.incr('k');
  t = 50;
  assert.equal(c.get('k'), 1);
  t = 100;
  assert.equal(c.get('k'), 0);
});
test('全局预算按比例拦截重试', () => {
  const c = createCacheCounter({ ttlMs: 1000, now: () => 0 });
  c.incr('k', 2);
  assert.equal(c.allowRetry('k', 10, { maxRatio: 0.2 }).allow, false);
});
test('下层超时不超过上层剩余时间', () => {
  const r = layerTimeout(1000, 5000, { localCostMs: 100 });
  assert.equal(r.timeoutMs, 900);
});
test('剩余时间耗尽直接判定超时', () => {
  assert.equal(layerTimeout(50, 5000, { localCostMs: 100 }).ok, false);
});
test('链路超时预算逐层扣减', () => {
  const layers = layerBudget(1000, [10, 30, 60]);
  assert.equal(layers[0].timeoutMs, 100);
  assert.ok(layers[2].remainingMs < layers[0].remainingMs);
});
test('灰度路由同 key 永远落同一套策略', () => {
  const r1 = rollout('client-7', { canaryWeight: 0.5 });
  const r2 = rollout('client-7', { canaryWeight: 0.5 });
  assert.equal(r1, r2);
});
test('灰度路由只返回两套策略之一', () => {
  assert.ok(['canary', 'stable'].includes(rollout('x', { canaryWeight: 0.5 })));
});
test('仿真可重放：两次重放请求量完全相同', () => {
  const r = replaySame(() => simulate({ mode: 'hardened' }));
  assert.equal(r.same, true);
});
test('旧策略放大显著高于新策略', () => {
  const { naive, hardened } = comparePolicies();
  assert.ok(naive.totalAmplification > hardened.totalAmplification * 2);
});
test('新策略总放大压到三倍以内', () => {
  const h = simulate({ mode: 'hardened' });
  assert.ok(h.totalAmplification <= 3);
});
test('新策略峰值放大不超过三倍', () => {
  const h = simulate({ mode: 'hardened' });
  assert.ok(h.peakAmplification <= 3);
});
test('熔断打开后确实拦截了重试', () => {
  const h = simulate({ mode: 'hardened' });
  assert.ok(h.skippedBreaker > 0);
});
test('预算路径也能拦截重试', () => {
  const h = simulate({ mode: 'hardened', globalRetryRatio: 0.05 });
  assert.ok(h.skippedBudget > 0);
});
test('抖动打散后峰值远低于固定退避', () => {
  const { naive, hardened } = comparePolicies();
  assert.ok(hardened.peakPerSecond < naive.peakPerSecond / 2);
});
test('误差两成口径：边界内通过', () => {
  assert.equal(withinTolerance(110, 100, { ratio: 0.2 }), true);
  assert.equal(withinTolerance(121, 100, { ratio: 0.2 }), false);
});
test('无效重试占比：永久错误全部计入浪费', () => {
  const r = wastedRetries([400, 401, 503, 403, 500]);
  assert.equal(r.wasted, 3);
  assert.equal(r.ratio, 0.6);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runNaiveIncident, runHardenedWorld, checkHardened, SETTLEMENT_SAMPLES_MS, STORY,
} from '../src/scenario.mjs';

// ---- 事故复现 ----
test('事故链路同一笔结算被写两次', () => {
  const n = runNaiveIncident();
  assert.equal(n.count, 2);
  assert.equal(n.doubling, true);
});
test('事故链路金额翻倍', () => {
  assert.equal(runNaiveIncident().totalAmount, 200);
});
test('事故链路原因是 TTL 短于结算耗时', () => {
  assert.equal(runNaiveIncident().cause, 'ttl_30s < settlement_45s');
});
test('事故链路里 w1 在锁过期后仍写', () => {
  const n = runNaiveIncident();
  const w1write = n.events.find((e) => e.worker === 'w1' && e.action === 'write');
  assert.equal(w1write.at > STORY.oldTtlMs, true);
});
test('事故链路里 w2 在 w1 锁过期后取得锁', () => {
  const n = runNaiveIncident();
  const w2 = n.events.find((e) => e.worker === 'w2' && e.action === 'acquire');
  assert.equal(w2.ok, true);
});
test('同一批重放两次事故链路金额仍翻倍（不幂等）', () => {
  const a = runNaiveIncident();
  const b = runNaiveIncident();
  assert.equal(a.totalAmount, b.totalAmount);
  assert.equal(a.doubling, b.doubling);
});

// ---- 样本与标定 ----
test('样本 p99 排除卡死值', () => {
  const r = runHardenedWorld();
  assert.equal(r.ttlPlan.longestMs, STORY.p99Ms);
  assert.equal(r.ttlPlan.maxMs, 120_000);
});
test('标定 TTL 为 p99 的 1.5 倍', () => {
  const r = runHardenedWorld();
  assert.equal(r.ttlUsed, Math.ceil(STORY.p99Ms * 1.5));
});
test('样本均为正数', () => {
  assert.equal(SETTLEMENT_SAMPLES_MS.every((x) => x > 0), true);
});
test('事故 TTL 被判定为不足', () => {
  assert.equal(runHardenedWorld().verdict.sufficient, false);
});

// ---- 修复链路不变量 ----
test('全部硬化检查通过', () => {
  assert.equal(checkHardened(runHardenedWorld()).allPassed, true);
});
test('续期在过期前发生', () => {
  const r = runHardenedWorld();
  assert.equal(r.renewAt < r.ttlUsed, true);
});
test('续期点在 2/3 处', () => {
  const r = runHardenedWorld();
  assert.equal(Math.abs(r.renewAt / r.ttlUsed - 2 / 3) < 0.01, true);
});
test('同持有者重入被识别', () => {
  assert.equal(runHardenedWorld().reentrant.reentrant, true);
});
test('同一批结算只入账一次', () => {
  const r = runHardenedWorld();
  assert.equal(r.replay.first.applied, 3);
  assert.equal(r.replay.first.duplicates, 0);
});
test('重放两次结果一致', () => {
  assert.equal(runHardenedWorld().replay.identical, true);
});
test('退出兜底释放了一把锁且写库', () => {
  const r = runHardenedWorld();
  assert.equal(r.cleanup.drain.released, 1);
  assert.equal(r.cleanup.rows.length, 1);
});
test('缓存故障时单 worker', () => {
  const r = runHardenedWorld();
  assert.equal(r.degrade.mode, 'single_worker');
});

// ---- 策略对照纳入场景 ----
test('修复 TTL 下两种策略都正确', () => {
  const s = runHardenedWorld().strategies;
  assert.equal(s.grabFixed.correct, true);
  assert.equal(s.queueFixed.correct, true);
});
test('事故 TTL 下两种策略都重复写', () => {
  const s = runHardenedWorld().strategies;
  assert.equal(s.grabBroken.duplicates > 0, true);
  assert.equal(s.queueBroken.duplicates > 0, true);
});
test('策略对照表覆盖四种情形', () => {
  assert.equal(runHardenedWorld().strategies.comparison.length, 4);
});

// ---- 确定性 ----
test('两次运行产出相同的核验数字', () => {
  const a = runHardenedWorld();
  const b = runHardenedWorld();
  assert.equal(a.ttlUsed, b.ttlUsed);
  assert.equal(a.replay.first.total, b.replay.first.total);
  assert.deepEqual(checkHardened(a).checks, checkHardened(b).checks);
});

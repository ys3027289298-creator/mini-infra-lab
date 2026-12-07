
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGrabbing, runQueueing, compareStrategies, mulberry32 } from '../src/strategy.mjs';

test('随机源确定', () => {
  const a = mulberry32(1);
  const b = mulberry32(1);
  assert.equal(a(), b());
});

// ---- TTL 足够时：两种策略都正确 ----
test('TTL 足够时抢锁无重复', () => {
  assert.equal(runGrabbing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 60_000 }).correct, true);
});
test('TTL 足够时排队无重复', () => {
  assert.equal(runQueueing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 60_000 }).correct, true);
});

// ---- TTL 不足时：两种策略都会重复写 ----
test('TTL 短于任务时抢锁重复写', () => {
  const r = runGrabbing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 30_000, seed: 7 });
  assert.equal(r.correct, false);
  assert.equal(r.duplicates > 0, true);
});
test('TTL 短于任务时排队也重复写', () => {
  const r = runQueueing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 30_000 });
  assert.equal(r.correct, false);
  assert.equal(r.duplicates > 0, true);
});
test('策略选择救不了 TTL 标定：两策略在坏 TTL 下都不正确', () => {
  const g = runGrabbing({ batchMs: 45_000, ttlMs: 30_000 });
  const q = runQueueing({ batchMs: 45_000, ttlMs: 30_000 });
  assert.equal(g.correct, false);
  assert.equal(q.correct, false);
});

// ---- 吞吐与调用量口径 ----
test('同 TTL 下两种策略吞吐相同（吞吐由结算决定）', () => {
  const g = runGrabbing({ workers: 2, batches: 4, batchMs: 60_000, ttlMs: 90_000 });
  const q = runQueueing({ workers: 2, batches: 4, batchMs: 60_000, ttlMs: 90_000 });
  assert.equal(g.throughputPerSec, q.throughputPerSec);
});
test('抢锁的锁服务调用量高于排队', () => {
  const g = runGrabbing({ workers: 2, batches: 2, batchMs: 60_000, ttlMs: 90_000 });
  const q = runQueueing({ workers: 2, batches: 2, batchMs: 60_000, ttlMs: 90_000 });
  assert.equal(g.lockCallsPerBatch > q.lockCallsPerBatch, true);
});
test('抢锁策略有一次冲突就有重试', () => {
  const g = runGrabbing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 60_000 });
  assert.equal(g.retries > 0, true);
});
test('排队策略没有重试', () => {
  assert.equal(runQueueing({ workers: 2, batches: 2 }).retries, 0);
});
test('后来者在先来者完成前取得锁才计重复', () => {
  const g = runGrabbing({ workers: 2, batches: 2, batchMs: 45_000, ttlMs: 60_000 });
  for (const b of g.perBatch) {
    assert.equal(b.laterAcquire < b.winnerEnd, b.extraExecutions > 0);
  }
});

// ---- 对照结论 ----
test('有重复入账的策略被判 rejected', () => {
  const rows = compareStrategies({ scenarios: [{ mode: 'grab', throughputPerSec: 10, duplicates: 3 }] });
  assert.equal(rows[0].verdict, 'rejected_duplicate');
});
test('零重复入账的策略被判 acceptable', () => {
  const rows = compareStrategies({ scenarios: [{ mode: 'queue', throughputPerSec: 1, duplicates: 0 }] });
  assert.equal(rows[0].verdict, 'acceptable');
});
test('对照表保留吞吐数', () => {
  const rows = compareStrategies({ scenarios: [{ mode: 'grab', throughputPerSec: 2.5, duplicates: 0 }] });
  assert.equal(rows[0].throughputPerSec, 2.5);
});
test('确定性：同种子两次抢锁结果相同', () => {
  const a = runGrabbing({ workers: 2, batches: 3, batchMs: 45_000, ttlMs: 30_000, seed: 42 });
  const b = runGrabbing({ workers: 2, batches: 3, batchMs: 45_000, ttlMs: 30_000, seed: 42 });
  assert.equal(a.duplicates, b.duplicates);
  assert.equal(a.elapsedMs, b.elapsedMs);
});

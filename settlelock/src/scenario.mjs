// 结算锁事故的确定性时间线与核验数据。
//
// 两条时间线用固定虚拟时刻、固定种子，一次产出：
//   1. 事故链路（TTL=30s、一次结算 45s、无续期、无幂等）：
//      w1 t=0 取得锁，t=30 过期；w2 t=35 抢到锁；两边都在写同一批，
//      同一笔结算被算两次，金额翻倍。
//   2. 修复链路（TTL=63s=p99×1.5、2/3 处续期、重入带 holder、
//      退出兜底清理、缓存故障降级）：
//      同一批任务重放两次，结算数相同；溢出、重复入账为 0。
// 本文件不读墙钟、不发网络、不读文件；bench CLI 负���写 JSON。

import { createLockStore } from './store.mjs';
import { lockKey } from './lock.mjs';
import { createSession } from './session.mjs';
import { calibrateTtl, meanMs, p99, ttlVerdict, renewPoint } from './policy.mjs';
import { createLedger, createPlainLedger, runSettlement, settlementKey, replayTwice } from './settle.mjs';
import { createCleanupLog, createExitCleanup } from './cleanup.mjs';
import { chooseMode, degradeActions, throughputCompare } from './degrade.mjs';
import { runGrabbing, runQueueing, compareStrategies } from './strategy.mjs';

export const SCENARIO_SEED = 20261207;

// 实测结算耗时样本（毫秒）：200 个。
// 197 个常规 + 健康长尾 52–58s，外加 62s 与一个 120s 卡死值。
// p99 取最近秩第 198 个 = 58000；120000 进 max 不进 p99。
export const SETTLEMENT_SAMPLES_MS = Object.freeze(
  [...Array.from({ length: 197 }, (_, i) => 42_000 + ((i * 7919) % 9_000)), 58_000, 62_000, 120_000].sort((a, b) => a - b),
);


export const STORY = Object.freeze({
  resource: 'batch-2026-12-07',
  workers: ['w1', 'w2'],
  oldTtlMs: 30_000, // 事故配置：30 秒
  avgSettlementMs: 45_000, // 一次结算平均 45 秒（旧 TTL 的依据）
  p99Ms: 58_000, // 实测 p99（200 样本最近秩第 198 个）
});

// 事故链路：模拟两个 worker 在旧 TTL 下跑同一批结算。
// 返回逐时刻事件、重复入账笔数、翻倍金额。
export function runNaiveIncident() {
  const now = 0;
  const store = createLockStore({ ttlMs: STORY.oldTtlMs });
  // 事故时账本按「一行一次写」落库，没有业务幂等键：两次写就是两笔钱。
  const ledger = createPlainLedger();
  const key = settlementKey({ bizDate: '2026-12-07', statementId: 'S-0001' });
  const events = [];
  const batchMs = 45_000;

  // w1 t=0 取得锁。
  const g1 = store.acquire(lockKey(STORY.resource), 'w1', { at: 0 });
  events.push({ at: 0, worker: 'w1', action: 'acquire', ok: g1.ok, token: g1.token, expiresAt: g1.expiresAt });

  // r1 完成，t=45 写入；但锁 TTL=30s，t=30 已失效。
  // w2 t=35 取得锁（旧锁已过期），以为没人持有。
  const reacquire = store.acquire(lockKey(STORY.resource), 'w2', { at: 35_000 });
  events.push({ at: 35_000, worker: 'w2', action: 'acquire', ok: reacquire.ok, token: reacquire.token, expiresAt: reacquire.expiresAt });

  // w1 t=45 写入（它不知道自己已丢锁）。
  const w1 = ledger.append({ key, amount: 100 });
  events.push({ at: 45_000, worker: 'w1', action: 'write', duplicate: w1.duplicate, amount: 100 });
  // w2 t=50 写入同一笔。
  const w2 = ledger.append({ key, amount: 100 });
  events.push({ at: 50_000, worker: 'w2', action: 'write', duplicate: w2.duplicate, amount: 100 });

  return {
    story: 'naive',
    events,
    appliedSeqs: [w1.seq, w2.seq],
    duplicateWrites: ledger.count() - 1,
    totalAmount: ledger.total(),
    doubling: ledger.total() === 200,
    count: ledger.count(),
    settlementMs: batchMs,
    cause: 'ttl_30s < settlement_45s',
  };
}

// 修复链路：TTL 按 p99×1.5 标定、续期 2/3 处、重入带 holder、退出清理。
export function runHardenedWorld() {
  const samples = [...SETTLEMENT_SAMPLES_MS];
  const plan = calibrateTtl(samples);
  const ttlMs = plan.ttlMs; // 91500
  const store = createLockStore({ ttlMs });
  const holder = 'w1';
  const key = lockKey(STORY.resource);

  const g = store.acquire(key, holder, { at: 0 });
  const leases = [{ key, token: g.token }];
  const session = createSession({ store, leases, holder, ttlMs, startAt: 0 });

  const ledger = createLedger();
  const batch = [
    { bizDate: '2026-12-07', statementId: 'S-0001', amount: 100 },
    { bizDate: '2026-12-07', statementId: 'S-0002', amount: 250 },
    { bizDate: '2026-12-07', statementId: 'S-0003', amount: 75 },
  ];

  const steps = [
    { at: 0, action: 'acquire' },
    { at: Math.floor((ttlMs * 2) / 3), action: 'renew' }, // 2/3 处续期
    { at: Math.floor((ttlMs * 2) / 3) + 1, action: 'write' },
  ];
  for (const s of steps) {
    if (s.action === 'renew') session.tick(s.at);
    if (s.action === 'write') {
      const gate = session.guardWrite({ at: s.at });
      if (gate.allowed) for (const item of batch) ledger.append({ key: settlementKey(item), amount: item.amount });
    }
  }

  // 同持有者递归重入：识别出自己。重入 depth 默认 1，这里取两次。
  const r1 = store.acquire(key, holder, { at: 1 });
  const r2 = store.acquire(key, holder, { at: 2 });
  const reentrant = r2;

  const first = runSettlement(batch, ledger);
  // 重放：独立账本从头跑一遍。
  const replay = replayTwice(batch);

  // 进程异常退出：w2 在另一批上抢到锁但没来得及释放，退出兜底。
  const w2key = lockKey('batch-2026-12-08');
  const g2 = store.acquire(w2key, 'w2', { at: 0 });
  const cleanupRows = [];
  const cleanupLog = createCleanupLog({ recordCleanup: (row) => cleanupRows.push(row) });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 10_000, cleanupLog });
  exit.register(w2key, { holder: 'w2', token: g2.token });
  const drainSummary = exit.drain('process_exit:uncaughtException');

  // 缓存故障 → 单 worker 降级。
  const down = chooseMode({ ok: false, reason: 'cache_connection_refused' });
  const workers = [{ id: 'w1', priority: 2 }, { id: 'w2', priority: 2 }, { id: 'w3', priority: 1 }];
  const actions = degradeActions(workers);

  const throughput = throughputCompare({ workers: 3, batchMs: plan.longestMs, lockOverheadMs: 200 });

  // 两种等锁策略的对照：TTL 够（修复后）与 TTL 不够（事故配置）各跑一遍。
  // 两策略在「TTL 够」时都正确、在「TTL 不够」时都重复写，
  // 说明策略选择解决不了 TTL 标定问题——那是两件事。
  const grabFixed = runGrabbing({ workers: 2, batches: 4, batchMs: plan.longestMs, ttlMs, seed: SCENARIO_SEED });
  const queueFixed = runQueueing({ workers: 2, batches: 4, batchMs: plan.longestMs, ttlMs });
  const grabBroken = runGrabbing({ workers: 2, batches: 4, batchMs: 45_000, ttlMs: STORY.oldTtlMs, seed: SCENARIO_SEED });
  const queueBroken = runQueueing({ workers: 2, batches: 4, batchMs: 45_000, ttlMs: STORY.oldTtlMs });
  const comparison = compareStrategies({ scenarios: [grabFixed, queueFixed, grabBroken, queueBroken] });

  const p99Ms = p99(samples);

  return {
    story: 'hardened',
    ttlPlan: plan,
    ttlUsed: ttlMs,
    renewAt: renewPoint(0, ttlMs),
    renewals: session.renewals,
    reentrant,
    firstSettlement: { count: first.count, total: first.total, duplicates: first.duplicates.length },
    replay,
    cleanup: { drain: drainSummary, rows: cleanupRows },
    degrade: { mode: down.mode, actions, throughput },
    strategies: { grabFixed, queueFixed, grabBroken, queueBroken, comparison },
    verdict: ttlVerdict(STORY.oldTtlMs, samples),
    p99Ms,
    meanMs: meanMs(samples),
  };
}

// 汇总 runHardenedWorld 里所有必须成立的不变量，供测试与 bench 共同核验。
export function checkHardened(result) {
  return checkList(result);
}

function checkList(result) {
  const checks = [
    ['ttl_strictly_above_p99', result.ttlPlan.strictlyAboveLongest],
    ['ttl_ratio_is_1_5', Math.abs(result.ttlPlan.ratio - 1.5) < 1e-9],
    ['old_ttl_below_p99', result.verdict.sufficient === false],
    ['renew_before_expiry', result.renewAt < result.ttlUsed],
    ['renew_at_two_thirds', Math.abs(result.renewAt / result.ttlUsed - 2 / 3) < 0.01],
    ['reentrant_recognized', result.reentrant.reentrant === true],
    ['settled_once', result.replay.first.applied === 3 && result.replay.first.duplicates === 0],
    ['replay_identical', result.replay.identical],
    ['exit_release_ok', result.cleanup.drain.released === 1 && result.cleanup.drain.failed === 0],
    ['cleanup_logged', result.cleanup.rows.length === 1 && result.cleanup.rows[0].reason.startsWith('process_exit')],
    ['degrade_single_worker', result.degrade.actions.filter((a) => a.role === 'run').length === 1],
    ['grab_fixed_correct', result.strategies.grabFixed.correct],
    ['queue_fixed_correct', result.strategies.queueFixed.correct],
    ['grab_broken_duplicates', result.strategies.grabBroken.duplicates > 0],
    ['queue_broken_duplicates', result.strategies.queueBroken.duplicates > 0],
  ];
  return {
    allPassed: checks.every(([, ok]) => ok),
    checks: checks.map(([name, ok]) => ({ name, ok })),
  };
}

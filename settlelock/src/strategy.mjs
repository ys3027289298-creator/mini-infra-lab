// 两种等锁方式的对照：抢锁（冲突即退避重试）与排队（冲突即入队）。
//
// 题目要求两种做法各算一次吞吐和正确性。「正确性」不是有无报错，
// 而是同一批结算是否被第二个 worker 在第一个还没跑完时又执行了一遍——
// 那会让金额翻倍。
//
// 两种策略共用同一条正确性判据：
//   后来者取得锁的时刻 < 先来者完成时刻  ⇒ 重叠执行 ⇒ 重复写。
// 而「后来者何时能取得锁」由锁服务决定：
//   - 先来者在完成时显式释放 → 后来者在完成时刻之后取得（无重叠）；
//   - 先来者没续期，TTL 短于任务时长 → 锁在到期时刻就空了，
//     后来者在到期时刻取得（仍在跑，重叠）。
// 所以：TTL 够时两种策略都正确；TTL 不够时两种策略都重复写。
// 选策略解决不了 TTL 标定，两件事必须分开算。
//
// 吞吐口径统一：完成的批数 / 总耗时（虚拟秒）。
// 另算锁服务调用量：抢锁每次冲突都要重试，排队每次冲突只入队一次。
// 这就是两种策略真正的差别——吞吐由结算本身定，调用量与公平性由策略定。

// 确定性随机源（mulberry32）：抖动由固定种子产生，两次运行结果一致。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 模拟一批竞争的赢家：每批只有一个先来者，其他 worker 是后来者。
// 后来者的取得时刻：
//   ttl >= batchMs → 先来者完成时释放，后来者在其后取得（无重叠）
//   ttl <  batchMs → 锁在到期时刻空出，后来者此时取得（重叠）
function firstAcquireTime({ start, batchMs, ttlMs }) {
  return ttlMs >= batchMs ? start + batchMs : start + ttlMs;
}

function runContention({ mode, workers, batches, batchMs, ttlMs, retryBaseMs, retryBudget, seed }) {
  const rnd = mulberry32(seed);
  const perBatch = [];
  let lockCalls = 0;
  let duplicates = 0;
  let retries = 0;

  const parallel = Math.max(1, workers);
  for (let b = 0; b < batches; b++) {
    // 批次按 worker 容量并行排期；每批的竞争发生在同一个开跑时刻。
    const start = Math.floor(b / parallel) * batchMs;
    const winnerEnd = start + batchMs;
    const laterAcquire = firstAcquireTime({ start, batchMs, ttlMs });
    // 竞争同一批的后来者数 = 同时段在抢的 worker 数 - 1。
    const losers = Math.max(0, Math.min(workers, parallel) - 1);

    let extraExecutions = 0;
    for (let l = 0; l < losers; l++) {
      if (mode === 'grab') {
        // 抢锁：冲突后指数退避重试，直到能取得为止。
        let at = start + retryBaseMs;
        let tries = 0;
        while (at < laterAcquire && tries < retryBudget) {
          tries += 1;
          retries += 1;
          lockCalls += 1;
          at = Math.min(laterAcquire, at + retryBaseMs * 2 ** tries + Math.floor(rnd() * retryBaseMs));
        }
        lockCalls += 1; // 最后取得锁的那次调用
        // 取得时刻早于赢家完成 → 重叠执行，重复写。
        if (laterAcquire < winnerEnd) extraExecutions += 1;
      } else {
        // 排队：冲突只入队一次，由服务端在锁空出时授予。
        lockCalls += 1; // enqueue
        lockCalls += 1; // dequeue / grant
        if (laterAcquire < winnerEnd) extraExecutions += 1;
      }
    }
    // 先来者自己的一次取得。
    lockCalls += 1;

    duplicates += extraExecutions;
    perBatch.push({
      batch: b,
      start,
      winnerEnd,
      laterAcquire,
      extraExecutions,
    });
  }

  const elapsed = parallel > 0 ? Math.ceil(batches / parallel) * batchMs : 0;
  return {
    mode,
    batches,
    workers,
    ttlMs,
    batchMs,
    elapsedMs: elapsed,
    throughputPerSec: elapsed > 0 ? (batches * 1000) / elapsed : 0,
    lockCalls,
    lockCallsPerBatch: batches > 0 ? lockCalls / batches : 0,
    retries,
    duplicates,
    correct: duplicates === 0,
    // 重复执行的开票金额：每批基准 100，多执行一次就多算一笔。
    billingAmount: (batches + duplicates) * 100,
    perBatch,
  };
}

// 抢锁策略：冲突后按指数退避 + 确定性抖动重试。
export function runGrabbing({
  workers = 2, batches = 4, batchMs = 45_000, ttlMs = 30_000,
  retryBaseMs = 2_000, retryBudget = 5, seed = 0x5eed,
} = {}) {
  return runContention({ mode: 'grab', workers, batches, batchMs, ttlMs, retryBaseMs, retryBudget, seed });
}

// 排队策略：冲突只入队一次，服务端按 FIFO 授予，无重试。
export function runQueueing({
  workers = 2, batches = 4, batchMs = 45_000, ttlMs = 30_000,
} = {}) {
  return runContention({ mode: 'queue', workers, batches, batchMs, ttlMs, retryBaseMs: 2_000, retryBudget: 5, seed: 1 });
}

// 两种策略并排给结论：正确性优先于吞吐。
export function compareStrategies({ scenarios }) {
  return scenarios.map((s) => ({
    mode: s.mode,
    ttlMs: s.ttlMs,
    batchMs: s.batchMs,
    throughputPerSec: s.throughputPerSec,
    lockCallsPerBatch: s.lockCallsPerBatch,
    retries: s.retries,
    duplicates: s.duplicates,
    verdict: s.duplicates === 0 ? 'acceptable' : 'rejected_duplicate',
  }));
}


// 部署：滚动批次、健康门槛、并行度、回滚触发
export function rollingPlan(total, { batchSize = 2, maxUnavailable = 1 } = {}) {
  if (total <= 0 || batchSize <= 0) return [];
  const batches = [];
  let done = 0;
  while (done < total) {
    const size = Math.min(batchSize, total - done);
    batches.push({ from: done, size, healthyRequired: size - maxUnavailable });
    done += size;
  }
  return batches;
}

// 就绪判定：连续成功次数达到阈值才算就绪，避免抖动
export function isReady(probes, { need = 3 } = {}) {
  if (!probes?.length) return false;
  const tail = probes.slice(-need);
  return tail.length === need && tail.every(Boolean);
}

// 部署窗口：单批耗时乘批次数，加上健康检查等待
export function deployWindow(batches, { batchMs, probeMs = 0 } = {}) {
  if (!batches?.length || !(batchMs > 0)) return -1;
  return batches.length * (batchMs + probeMs);
}

// 回滚条件：错误率超过阈值或就绪数不足
export function shouldRollback({ errorRate, readyCount, desired }, { maxErrorRate = 0.05 } = {}) {
  if (errorRate > maxErrorRate) return { rollback: true, reason: 'error_rate' };
  if (readyCount < Math.ceil(desired / 2)) return { rollback: true, reason: 'not_ready' };
  return { rollback: false };
}

// 发布方式对比：原地替换（停旧起新）vs 并行部署（新旧同时跑、流量切换）。
// 两种方式各算一次不可用时长与资源占用，按这两项排序选一个：
// 前者省资源但切换期间那批实例不可用；后者平滑但要两版本能共存。
export function compareStrategies({
  instances = 0,
  batchSize = 1,
  drainMs = 0,   // 摘流量等待
  stopMs = 0,    // 旧实例退出
  startMs = 0,   // 新实例启动到就绪
  cutoverMs = 0, // 流量切换/预热
  teardownMs = 0,// 并行部署收尾旧环境
} = {}) {
  if (!(instances > 0) || !(batchSize > 0)) return [];
  const batches = Math.ceil(instances / batchSize);
  const perBatch = Math.min(batchSize, instances);
  const inPlaceDown = batches * (drainMs + stopMs + startMs + cutoverMs);
  const parallelDown = batches * cutoverMs;
  const dualRunMs = startMs + parallelDown + teardownMs;
  const rows = [
    {
      strategy: 'in_place',
      unavailableMs: inPlaceDown,
      lostCapacityInstanceMs: inPlaceDown * perBatch,
      peakLostCapacity: perBatch / instances,
      extraResourceInstanceMs: 0,
      peakExtraInstances: 0,
      coexists: false,
    },
    {
      strategy: 'parallel',
      unavailableMs: parallelDown,
      lostCapacityInstanceMs: parallelDown * perBatch,
      peakLostCapacity: 0,
      extraResourceInstanceMs: instances * dualRunMs,
      peakExtraInstances: instances,
      coexists: true,
    },
  ];
  rows.sort((a, b) =>
    a.unavailableMs - b.unavailableMs || a.extraResourceInstanceMs - b.extraResourceInstanceMs);
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

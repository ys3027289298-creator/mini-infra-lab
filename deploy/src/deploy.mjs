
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

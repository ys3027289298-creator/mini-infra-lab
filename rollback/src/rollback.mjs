
// 回滚：版本对比、数据兼容、分阶段、验证
export function canRollback({ fromVersion, toVersion, schemaBreaking }) {
  if (toVersion >= fromVersion) return { ok: false, reason: 'not_backward' };
  if (schemaBreaking) return { ok: false, reason: 'schema_breaking' };
  return { ok: true };
}

// 分阶段回滚：先停流量再切版本，避免新旧混跑
export function rollbackSteps({ instances, stages = 2 }) {
  if (instances <= 0 || stages <= 0) return [];
  const per = Math.ceil(instances / stages);
  const out = [];
  let done = 0;
  for (let s = 0; s < stages && done < instances; s++) {
    const size = Math.min(per, instances - done);
    out.push({ stage: s + 1, size, action: s === 0 ? 'drain' : 'switch' });
    done += size;
  }
  return out;
}

// 验证：回滚后关键指标要回到基线范围内
export function verifyRollback({ errorRate, baseline, tolerance = 0.01 }) {
  return { ok: Math.abs(errorRate - baseline) <= tolerance, delta: errorRate - baseline };
}

// 回滚耗时：按阶段数乘单阶段耗时估，超过总预算就先扩容量
export function estimateRollbackMs(stages, perStageMs) {
  if (stages <= 0 || perStageMs <= 0) return -1;
  return stages * perStageMs;
}

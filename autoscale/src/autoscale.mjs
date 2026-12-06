// 监控与自动扩容闭环。
// 事故里监控是分钟级聚合，看不出秒级尖峰；要加秒级采样，对关键指标设自动告警，
// 告警后自动扩容——决策要快，半夜人不一定能及时响应。
// 自动扩容必须有上限，上限由预算定出（预算允许的副本数与硬上限取小）。

// 秒级尖峰检测：samples 可以是数字数组（下标即秒）或 [{ t, qps }]
export function detectSpikes(samples, { threshold } = {}) {
  const rows = (samples ?? []).map((s, i) => (typeof s === 'number' ? { t: i, qps: s } : { ...s }));
  if (rows.length === 0) return { maxSecond: 0, spikes: [], spikeCount: 0 };
  const maxSecond = Math.max(...rows.map((r) => r.qps));
  const spikes = threshold === undefined
    ? []
    : rows.filter((r) => r.qps >= threshold).map((r) => ({ ...r }));
  return { maxSecond, spikes, spikeCount: spikes.length };
}

// 旧监控口径：把一分钟的秒点聚合成均值
export function aggregateMinute(secondValues) {
  if (!secondValues.length) return 0;
  return secondValues.reduce((a, v) => a + v, 0) / secondValues.length;
}

// 分钟聚合对秒级尖峰的掩盖倍数：秒级峰值 / 分钟均值。
// 一个 9000 的秒尖峰混在 59 个 100 里，分钟均值只有约 248，分钟监控完全无感。
export function spikeVisibility(secondValues) {
  if (!secondValues.length) return { minuteAvg: 0, peakSecond: 0, concealRatio: 0 };
  const minuteAvg = aggregateMinute(secondValues);
  const peakSecond = Math.max(...secondValues);
  return {
    minuteAvg,
    peakSecond,
    concealRatio: minuteAvg > 0 ? peakSecond / minuteAvg : Infinity,
  };
}

// 告警判定：连续 confirm 个秒点达到阈值才触发，过滤单次抖动；返回首次触发下标
export function evaluateAlert(seconds, { threshold, confirm = 1 } = {}) {
  if (!(confirm >= 1)) throw new Error('confirm must be >= 1');
  let streak = 0;
  let firedAtIndex = null;
  seconds.forEach((v, i) => {
    if (v >= threshold) {
      streak += 1;
      if (firedAtIndex === null && streak >= confirm) firedAtIndex = i - confirm + 1;
    } else {
      streak = 0;
    }
  });
  return { firing: firedAtIndex !== null, firedAtIndex, peak: seconds.length ? Math.max(...seconds) : 0 };
}

// 所需副本：qps 摊到「单副本能力 × 目标利用率」上，向上取整，不低于 minReplicas
export function desiredReplicas({ qps, perReplicaRps, targetUtilization = 0.7, minReplicas = 1 }) {
  if (!(perReplicaRps > 0)) throw new Error('perReplicaRps must be positive');
  if (!(targetUtilization > 0 && targetUtilization <= 1)) throw new Error('targetUtilization must be in (0,1]');
  const need = qps / (perReplicaRps * targetUtilization);
  return Math.max(minReplicas, Math.ceil(need));
}

// 预算上限：每副本每小时成本 × 副本数 ≤ 每小时预算，向下取整
export function budgetMaxReplicas({ budgetPerHour, perReplicaHourCost }) {
  if (!(budgetPerHour >= 0)) throw new Error('budgetPerHour must be >= 0');
  if (!(perReplicaHourCost > 0)) throw new Error('perReplicaHourCost must be positive');
  return Math.floor(budgetPerHour / perReplicaHourCost);
}

// 扩容决策：期望副本同时受硬上限 maxReplicas 和预算上限 budgetCap 封顶，
// 返回实际目标副本、扩/缩数量、被哪条上限截断、以及对应的小时成本。
export function scaleDecision(input = {}) {
  const {
    currentReplicas = 1,
    qps,
    perReplicaRps,
    targetUtilization = 0.7,
    minReplicas = 1,
    maxReplicas = Infinity,
    budgetPerHour = null,
    perReplicaHourCost = null,
  } = input;

  const wanted = desiredReplicas({ qps, perReplicaRps, targetUtilization, minReplicas });
  const hasBudget = budgetPerHour !== null && perReplicaHourCost !== null;
  const budgetCap = hasBudget ? budgetMaxReplicas({ budgetPerHour, perReplicaHourCost }) : Infinity;
  const cap = Math.min(maxReplicas, budgetCap);
  const desired = Math.min(wanted, cap);

  let cappedBy = null;
  if (wanted > cap) {
    if (maxReplicas < budgetCap) cappedBy = 'max_replicas';
    else if (budgetCap < maxReplicas) cappedBy = 'budget';
    else cappedBy = 'both';
  }

  return {
    currentReplicas,
    wanted,
    cap,
    desired,
    scaleOut: Math.max(0, desired - currentReplicas),
    scaleIn: Math.max(0, currentReplicas - desired),
    cappedBy,
    costPerHour: hasBudget ? Math.round(desired * perReplicaHourCost * 100) / 100 : null,
    budgetPerHour,
  };
}

// 扩容冷却：两次扩容之间至少隔 cooldownMs，避免抖动下反复扩缩；冷却中不决策
export function canScale({ lastScaleAtMs = null, nowMs, cooldownMs = 60000 }) {
  if (lastScaleAtMs === null) return { allowed: true, waitMs: 0 };
  const elapsed = nowMs - lastScaleAtMs;
  if (elapsed >= cooldownMs) return { allowed: true, waitMs: 0 };
  return { allowed: false, waitMs: cooldownMs - elapsed };
}

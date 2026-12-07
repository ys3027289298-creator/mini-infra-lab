// 中间层开销扣减：序列化、鉴权、查一次缓存，这些本层处理都要花时间。
// 下传截止点之前，先按中间层的实测耗时扣掉，并留 15% 余量吸收抖动。

export const DEFAULT_MARGIN_RATIO = 0.15;

// 汇总多次实测耗时：取 p95 作为扣减依据，偶发的快值不能代表真实开销
export function summarizeMeasurements(samples) {
  const xs = (samples ?? [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (xs.length === 0) return { count: 0, min: 0, median: 0, p95: 0, max: 0 };
  const quantile = (q) => {
    const pos = (xs.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return xs[lo];
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
  };
  return {
    count: xs.length,
    min: xs[0],
    median: quantile(0.5),
    p95: quantile(0.95),
    max: xs[xs.length - 1],
  };
}

// 扣减额 = 实测耗时 × (1 + 余量比例)，向上取整，保证不会少扣
export function overheadAllowance(measuredMs, { marginRatio = DEFAULT_MARGIN_RATIO } = {}) {
  const measured = Number(measuredMs);
  if (!Number.isFinite(measured) || measured <= 0) return 0;
  if (!(marginRatio >= 0)) throw new Error('marginRatio 必须是非负数');
  return Math.ceil(measured * (1 + marginRatio));
}

// 截止点与剩余预算的换算：统一传绝对截止点，每层直接比较 now，不用各自减预算
export function deadlineFromBudget(startedAt, budgetMs) {
  if (!(budgetMs >= 0)) throw new Error('budgetMs 必须是非负数');
  return startedAt + budgetMs;
}

export function budgetFromDeadline(deadline, now) {
  return Math.max(0, deadline - now);
}

// 核心传播：父截止点 deadline、本层当前时刻 now、本层实测开销 measuredOverheadMs。
// 下游截止点 = now + (父剩余 - 扣减额)，等价于把父截止点提前一个扣减额。
// 扣完已经没有时间，说明本层开销就会吃光预算，直接判定超时，不再发起下游调用。
export function propagateWithOverhead(deadline, now, {
  measuredOverheadMs = 0,
  marginRatio = DEFAULT_MARGIN_RATIO,
} = {}) {
  const remainingMs = budgetFromDeadline(deadline, now);
  const measured = Math.max(0, Number(measuredOverheadMs) || 0);
  const marginMs = Math.ceil(measured * marginRatio);
  const deductedMs = overheadAllowance(measured, { marginRatio });
  const budgetMs = remainingMs - deductedMs;
  if (budgetMs <= 0) {
    return {
      ok: false,
      reason: 'deadline_exceeded',
      deadline,
      now,
      remainingMs,
      measuredOverheadMs: measured,
      marginMs,
      deductedMs,
      budgetMs: 0,
    };
  }
  return {
    ok: true,
    downstreamDeadline: now + budgetMs,
    budgetMs,
    remainingMs,
    measuredOverheadMs: measured,
    marginMs,
    deductedMs,
  };
}

// 固定超时值也要被剩余时间夹住：下游自己配的期望超时不能超过父链路剩余时间
export function clampTimeoutToRemaining(deadline, now, desiredTimeoutMs) {
  const remainingMs = budgetFromDeadline(deadline, now);
  const timeoutMs = Math.max(0, Math.min(desiredTimeoutMs, remainingMs));
  return { timeoutMs, clamped: desiredTimeoutMs > remainingMs, remainingMs };
}

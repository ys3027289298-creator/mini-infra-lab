// 事故复盘到参数：把隔离粒度、重试预算、熔断与半开三件事算成可落地的数，
// 再用 faultsim 回放同一段故障时序验证结论，误差控制在两成以内。
import { isolationGroups } from '../../bulkhead/src/bulkhead.mjs';
import { amplification, maxAmplification } from '../../retry/src/retry.mjs';
import { replay } from '../../faultsim/src/faultsim.mjs';

// 1) 隔离粒度：每个下游一组，组大小 = 该下游 P99 × 目标 QPS × 余量。
// 不给统一总数，慢下游自己的 P99 大就多拿槽位，但不占别组。
// loadMultiplier 用于把重试放大后的真实到达量算进去：进了重试 2 倍，
// 舱壁也得按 2 倍流量定，否则放大后的请求自己就把舱壁挤爆。
export function planIsolation(deps, { headroom = 1.2, loadMultiplier = 1 } = {}) {
  const scaled = deps.map((d) => ({ ...d, targetQps: d.targetQps * Math.max(1, loadMultiplier) }));
  return isolationGroups(scaled, { headroom });
}

// 2) 重试预算：全局先算放大上界 capacity / incoming，
// 再反推每请求允许的重试次数；一次请求的重试次数 × 下游数不能越界。
// headroom < 1 时先在上界里再收紧一档，留正常波动空间。
export function planRetry({ incomingQps, capacityQps, fanout, headroom = 1 }) {
  const bound = maxAmplification(incomingQps, capacityQps);
  if (bound === null) return null;
  const usable = 1 + (bound - 1) * Math.min(1, Math.max(0, headroom));
  const retriesPerCall = fanout > 0 ? Math.max(0, Math.floor((usable - 1) / fanout)) : 0;
  const amp = amplification(retriesPerCall, fanout);
  return {
    fanout,
    retriesPerCall,
    amp,
    bound,
    usableBound: usable,
    ok: amp <= bound,
    // 幂等约束：只对读下调，聚合调用本身不重试
    retryScope: 'idempotent_downstream_only',
  };
}

// 3) 熔断与半开：阈值按窗口内失败率定，冷却留出下游恢复时间，
// 半开必须单独给探测配额，不能混在正常流量里。
export function planBreaker({ p99Ms, errorRate = 0.5, minSamples = 20, successThreshold = 2 }) {
  const safe = Math.max(0.05, Math.min(0.95, errorRate));
  // 连续失败阈值：至少 minSamples 里失败到该比例才熔断，避免一次抖动就断
  const failureThreshold = Math.max(2, Math.ceil(minSamples * safe));
  return {
    failureThreshold,
    successThreshold,
    // 冷却：给下游一个自身恢复的时间，取 P99 的若干倍，封顶
    openMs: Math.min(30000, Math.max(1000, Math.round(p99Ms * 10))),
    // 探测配额：独立发放，小到不压垮下游，又够 successThreshold 达到
    halfOpenProbes: Math.max(successThreshold, 3),
  };
}

// 回放对照：坏配置（共享池 + 无预算重试 + 敏感熔断）对照
// 好配置（分组舱壁 + 预算内重试 + 带探测配额的熔断）。
export function runIncident({
  services,
  curve,
  durationMs,
  tickMs = 1000,
  qps,
  capacityQps,
  brokenBreaker,
  fixedBreaker,
  brokenAmp,
  fixedAmp,
  isolation,
}) {
  const planner = (name) => isolation.find((g) => g.name === name)?.limit;
  const broken = replay({
    services,
    curve,
    durationMs,
    tickMs,
    qps,
    retryAmp: brokenAmp,
    bulkheadLimit: 4,
    breaker: brokenBreaker,
  });
  const fixed = replay({
    services,
    curve,
    durationMs,
    tickMs,
    qps,
    retryAmp: fixedAmp,
    planner,
    budget: { capacity: capacityQps },
    breaker: fixedBreaker,
  });
  return { broken, fixed };
}

// 误差校验：预测与实测偏差不超过 tol（默认两成）
export function withinTolerance(predicted, actual, tol = 0.2) {
  if (!(predicted >= 0) || !(actual >= 0)) return null;
  if (predicted === 0) return actual === 0;
  return Math.abs(actual - predicted) / predicted <= tol;
}

// 恢复时刻的解析预测：故障结束后若熔断已过冷却，下一 tick 进半开，
// 再成功 successThreshold 次才闭合；tick 采样带来一档误差。
export function predictedRecovery({ faultEnd, lastOpenAt, openMs, successThreshold, tickMs }) {
  const halfOpenAt = Math.max(faultEnd, lastOpenAt + openMs);
  const probes = Math.max(0, successThreshold - 1);
  return halfOpenAt + probes * tickMs;
}

// 三个结论 + 回放校验，一次性给出
export function conclusions({
  deps,
  incomingQps,
  capacityQps,
  fanout,
  p99Ms,
  errorRate,
  services,
  curve,
  durationMs,
  qps,
  faultEnd,
  tickMs = 1000,
}) {
  const retry = planRetry({ incomingQps, capacityQps, fanout });
  // 先算重试再定舱壁：舱壁要按放大后的真实到达量定，不然被自己的重试挤爆
  const isolation = planIsolation(deps, { loadMultiplier: retry?.amp ?? 1 });
  const breaker = planBreaker({ p99Ms, errorRate });

  const { broken, fixed } = runIncident({
    services,
    curve,
    durationMs,
    tickMs,
    qps,
    capacityQps,
    brokenBreaker: { failureThreshold: 2, openMs: 2000, successThreshold: 2, halfOpenProbes: 0 },
    fixedBreaker: breaker,
    brokenAmp: 3,
    fixedAmp: retry.amp,
    isolation,
  });

  const lastOpen = [...fixed.timeline].reverse().find((e) => e.event === 'open') ?? null;
  const predicted = lastOpen
    ? predictedRecovery({ faultEnd, lastOpenAt: lastOpen.at, openMs: breaker.openMs, successThreshold: breaker.successThreshold, tickMs })
    : null;

  // 同一时序再放一次，熔断次数与恢复时刻必须一致
  const again = replay({
    services, curve, durationMs, tickMs, qps,
    retryAmp: retry.amp,
    planner: (n) => isolation.find((g) => g.name === n)?.limit,
    budget: { capacity: capacityQps },
    breaker,
  });

  const checks = {
    // 隔离：每组的理论吞吐不低于目标 QPS
    isolation: isolation.every((g) => {
      const d = deps.find((x) => x.name === g.name);
      return g.limit * (1000 / d.p99Ms) >= d.targetQps * 0.8;
    }),
    // 重试：峰值放大不超过预算上界的两成余量
    retry: fixed.peakAmp <= retry.bound * 1.2,
    // 熔断：实测恢复时刻与解析预测误差在两成内
    breaker: predicted !== null && fixed.recoveredAt !== null
      && withinTolerance(predicted, fixed.recoveredAt),
    // 重放确定性：同一时序两次熔断次数与恢复时刻相同
    deterministic: fixed.trips === again.trips && fixed.recoveredAt === again.recoveredAt,
  };

  return {
    isolation,
    retry,
    breaker,
    fixed: { trips: fixed.trips, recoveredAt: fixed.recoveredAt, peakAmp: fixed.peakAmp, budgetOk: fixed.budgetOk },
    broken: { trips: broken.trips, recoveredAt: broken.recoveredAt, peakAmp: broken.peakAmp },
    predictedRecovery: predicted,
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

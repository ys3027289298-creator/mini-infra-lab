// 故障时序回放：给定服务拓扑与下游延迟曲线，确定性重放一次故障，
// 统计熔断次数、恢复时刻、放大倍数。时间用整数毫秒 tick；
// 回放里不用随机数，同一段时序重放两次结果逐字段相同。

// 可复现的伪随机：mulberry32，给需要概率的注入实验用（重放本身不依赖它）
export function seededRandom(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 延迟曲线：一段段 [from, to) 的额外延迟，按服务名分组
export function latencyAt(curve, service, t) {
  let extra = 0;
  for (const seg of curve ?? []) {
    if (seg.service !== service) continue;
    if (t >= seg.from && t < seg.to) extra += seg.addMs ?? 0;
  }
  return extra;
}

// 构建可回访的服务图：每个服务知道自己的下游
export function buildGraph(services) {
  const byName = new Map();
  for (const s of services) byName.set(s.name, { ...s, needs: s.needs ?? [] });
  return byName;
}

// 串行调用耗时：自身基线 + 每个下游按 P99 折算的耗时相加
export function serialLatency(graph, name, t, curve, seen = new Set()) {
  if (seen.has(name)) return 0;
  seen.add(name);
  const s = graph.get(name);
  if (!s) return 0;
  let total = (s.baseMs ?? 0) + latencyAt(curve, name, t);
  for (const d of s.needs) total += serialLatency(graph, d, t, curve, seen);
  return total;
}

// 一次回放：返回事件时间线、熔断次数（每次打开算一次）、恢复时刻、峰值放大
// 每 tick 的模型：
// 1) 到达量 = qps × retryAmp（重试放大），预算超限就裁剪回承载上限；
// 2) 每个服务的吞吐上限 = 舱壁并发 × 1000 / 该服务本 tick 的 P99 耗时；
//    到达超过吞吐的部分快速失败（排队满即拒）；
// 3) 自身耗时超过 timeoutMs 也算失败；
// 4) 下游处于 open 时，调用它的上游本 tick 也失败（串行传播）；
// 5) 熔断器按失败计数打开，open 期间不放行，冷却后只发 halfOpenProbes 个探测。
// 注意：让不用舱壁/不分组的场景显式传 bulkheadLimit 为共享池大小，
// 用 planner 只对指定下游收紧，对比两侧即可看出隔离收益。
export function replay({
  services,
  curve = [],
  durationMs = 60000,
  tickMs = 1000,
  qps = 100,
  retryAmp = 1,
  timeoutMs = 1000,
  bulkheadLimit = 10,
  planner,
  budget,
  breaker = {},
} = {}) {
  const graph = buildGraph(services);
  const states = new Map();
  const timeline = [];
  let trips = 0;
  let peakAmp = 0;
  let recoveredAt = null;
  let lastOpenAt = null;
  let hadOpen = false;
  let budgetOk = true;
  let rejected = 0;

  const tripState = (s, t) => {
    trips++;
    lastOpenAt = t;
    hadOpen = true;
    // 又熔断了一次，之前那次恢复不算数，要等最后这次之后重新闭合
    recoveredAt = null;
    s.openedAt = t;
    s.probes = 0;
    s.successStreak = 0;
    timeline.push({ at: t, service: s.name, event: 'open' });
  };

  // 舱壁尺寸：给了 planner 就按该下游 P99 与目标 QPS 算，否则用统一上限
  const limitOf = (s) => {
    if (!planner) return bulkheadLimit;
    const n = planner(s.name);
    return n && n > 0 ? n : 1;
  };

  for (const s of graph.values()) {
    states.set(s.name, { ...s, failures: 0, openedAt: -Infinity, state: 'closed', successStreak: 0, probes: 0 });
  }

  for (let t = 0; t <= durationMs; t += tickMs) {
    let offered = qps * retryAmp;
    peakAmp = Math.max(peakAmp, offered / qps);

    // 预算：到达量不能超过下游承载上限，超了就裁剪（重试不能把请求放大到打垮下游）
    let arr = offered;
    if (budget) {
      if (offered > budget.capacity) { budgetOk = false; arr = budget.capacity; }
    }

    // 先记录本 tick 各服务是否失败/是否放行，再传播到上游
    const failedThisTick = new Set();
    const openNow = new Set();

    for (const s of states.values()) {
      const cfg = { failureThreshold: 3, openMs: 5000, successThreshold: 2, halfOpenProbes: 2, ...breaker };

      if (s.state === 'open' && t - s.openedAt >= cfg.openMs) {
        s.state = 'half_open';
        s.successStreak = 0;
        s.probes = 0;
      }
      if (s.state === 'open') {
        openNow.add(s.name);
        failedThisTick.add(s.name);
        continue;
      }

      const admits = s.state === 'half_open' ? (s.probes < cfg.halfOpenProbes ? 1 : 0) : arr;
      if (s.state === 'half_open') s.probes++;

      const p99 = (s.baseMs ?? 0) + latencyAt(curve, s.name, t);
      const timeoutFail = p99 > timeoutMs;
      // 本 tick 的吞吐上限：并发 × 每秒能完成的轮次 × 本 tick 时长
      const throughput = s.state === 'half_open' ? cfg.halfOpenProbes : limitOf(s) * (1000 / Math.max(1, p99)) * (tickMs / 1000);
      const overflow = Math.max(0, admits - throughput);
      rejected += overflow;

      // 失败来源：自身超时、故障窗口、排队溢出、或某个下游本 tick 失败/熔断
      const fails = timeoutFail || curveFailsAt(curve, s.name, t) || overflow > 0
        || (s.needs ?? []).some((d) => failedThisTick.has(d) || openNow.has(d));

      // 只有真的被放行且失败的请求才计失败；探测配额用完的空 tick 不算
      if (fails && admits > 0) {
        s.failures++;
        s.successStreak = 0;
        failedThisTick.add(s.name);
        if (s.state === 'half_open' || s.failures >= cfg.failureThreshold) {
          s.state = 'open';
          tripState(s, t);
        }
      } else if (admits > 0) {
        s.failures = 0;
        if (s.state === 'half_open') {
          s.successStreak++;
          if (s.successStreak >= cfg.successThreshold) {
            s.state = 'closed';
            timeline.push({ at: t, service: s.name, event: 'closed' });
          }
        }
      }
      s.failures = Math.min(s.failures, cfg.failureThreshold);
    }

    const allClosed = [...states.values()].every((s) => s.state === 'closed');
    if (hadOpen && allClosed && recoveredAt === null) recoveredAt = t;
  }

  return { trips, recoveredAt, peakAmp, budgetOk, rejected, timeline };
}

// 某服务在某时刻是否落在故障窗口内（按 curve 的 fail 段）
export function curveFailsAt(curve, service, t) {
  for (const seg of curve ?? []) {
    if (seg.service !== service) continue;
    if (t >= seg.from && t < seg.to && seg.fail) return true;
  }
  return false;
}

// 隔离粒度对比：同一个慢下游，共享池 vs 分组舱壁，快下游还能拿到多少并发。
// 稳态下慢调用占住的槽位 = min(池大小, 到达量占比 × QPS × P99)。
export function slotOccupancy({ limit, share, qps, p99Ms }) {
  if (!(limit > 0) || !(qps > 0) || !(p99Ms > 0)) return 0;
  const held = Math.min(1, Math.max(0, share ?? 0)) * qps * (p99Ms / 1000);
  return Math.min(limit, held);
}

// 共享池：慢下游占槽位，快下游只剩残羹；分组后快下游拿满自己那组。
export function isolationOutcome({ sharedLimit, slowP99Ms, fastP99Ms, qps, slowShare }) {
  const slowSlots = slotOccupancy({ limit: sharedLimit, share: slowShare, qps, p99Ms: slowP99Ms });
  const sharedFastSlots = Math.max(0, sharedLimit - slowSlots);
  // 分组：慢组按自己的 P99 定尺寸，快组按自己的 P99 定尺寸，互不侵占
  const slowGroup = Math.max(1, Math.ceil((slowP99Ms / 1000) * qps * slowShare * 1.2));
  const fastGroup = Math.max(1, Math.ceil((fastP99Ms / 1000) * qps * (1 - slowShare) * 1.2));
  return {
    shared: { fastSlots: sharedFastSlots, slowSlots },
    grouped: { fastSlots: fastGroup, slowSlots: slowGroup },
    fastGain: fastGroup - sharedFastSlots,
  };
}

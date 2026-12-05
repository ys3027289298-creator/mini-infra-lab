
// fanout：首页并发聚合多个下游 —— 池子隔离、熔断、降级、排队监控

// 确定性随机源：同一段慢调用重放两次要给同样的失败范围，仿真不能用 Math.random
export function prng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 数一：池子大小 = 并发数 × 单次耗时 ÷ 目标响应时间
// 目标响应时间由「该下游在首页上的时间预算」定出，预算越紧池子越大
export function poolSize({ concurrency, latencyMs, budgetMs }) {
  if (!(concurrency > 0) || !(latencyMs > 0) || !(budgetMs > 0)) return 1;
  return Math.max(1, Math.ceil((concurrency * latencyMs) / budgetMs));
}

// 数二（上）：熔断阈值由「可接受的失败率」定出
// 能容忍的失败率越低，允许的连续失败次数越少
export function breakerThreshold({ acceptableFailureRate, min = 1 } = {}) {
  if (!(acceptableFailureRate > 0)) return min;
  return Math.max(min, Math.round(1 / acceptableFailureRate));
}

// 数二（下）：试探期由「下游恢复的典型耗时」定出
// 太短会反复打开关闭，太长会让恢复被延迟；取恢复耗时的 1/4 并夹在上下界之间
export function probePeriod(recoveryMs, { fraction = 0.25, minMs = 500, maxMs = 60000 } = {}) {
  if (!(recoveryMs > 0)) return minMs;
  return Math.min(maxMs, Math.max(minMs, Math.round(recoveryMs * fraction)));
}

// 数三：降级要返回「有意义的空」并带降级标记，
// 让上层能区别「真的没有推荐」（空态引导）和「推荐取不到」（稍后再试）
export function fallback(reason, { items = [] } = {}) {
  return { items, degraded: true, reason, hint: 'retry_later' };
}
export function normal(items) {
  return { items, degraded: false, hint: items.length ? 'ok' : 'empty_state' };
}
export function isDegraded(result) {
  return result?.degraded === true;
}

// 仿真：首页每个请求并发调用所有下游，池子满了就快速失败（不无限排队）
// mode 'shared' 共用一个池（没有隔离），'isolated' 每个下游独立池
export function simulate({ downstreams, slow, requests = 200, intervalMs = 10, mode = 'shared', poolLimit, seed = 1, breaker = null }) {
  const rand = prng(seed);
  const pools = new Map();
  const poolOf = (key) => {
    if (!pools.has(key)) pools.set(key, []);
    return pools.get(key);
  };
  const failures = Object.fromEntries(downstreams.map((d) => [d.name, 0]));
  let consecFails = 0;
  let openUntil = -1;
  for (let r = 0; r < requests; r++) {
    const t = r * intervalMs;
    for (const d of downstreams) {
      const isSlow = d.name === slow;
      // 熔断打开期间快速失败，不再占槽位
      if (isSlow && breaker && t < openUntil) { failures[d.name]++; continue; }
      const base = isSlow ? d.slowLatencyMs : d.latencyMs;
      const lat = base * (0.9 + 0.2 * rand()); // ±10% 抖动，种子定死所以可重放
      const pool = poolOf(mode === 'shared' ? '*' : d.name);
      const slot = pool.findIndex((until) => until <= t);
      if (slot === -1) {
        if (pool.length < poolLimit) {
          pool.push(t + lat);
        } else {
          failures[d.name]++;
          if (isSlow && breaker && ++consecFails >= breaker.threshold) openUntil = t + breaker.openMs;
        }
        continue;
      }
      pool[slot] = t + lat;
      if (isSlow && breaker) consecFails = 0;
    }
  }
  return { failures, mode };
}

// 隔离之后要监控每个池子的排队长度：持续大于零说明池子偏小
// 这个指标比响应时间更早暴露问题
export function queueWatch(samples, { window = 3 } = {}) {
  const tail = samples.slice(-window);
  const undersized = tail.length >= window && tail.every((n) => n > 0);
  return { undersized, last: samples.length ? samples[samples.length - 1] : 0 };
}

// 取舍：隔离细则资源占用高但故障不扩散，共用一个池则省资源但一个慢就全慢
// 按「下游的数量与关键程度」定：关键下游必须独立，非关键的可以共用
export function planPools(deps) {
  const dedicated = deps.filter((d) => d.critical).map((d) => d.name);
  const shared = deps.filter((d) => !d.critical).map((d) => d.name);
  return { dedicated, shared };
}

// 两种做法对照：进程内池隔离 vs 拆成独立服务
// 各算一次隔离度与改造成本（成本越低越好），按净值得分排序选一个
export function compareApproaches(approaches) {
  return approaches
    .map((a) => ({ ...a, score: a.isolation - a.cost }))
    .sort((x, y) => y.score - x.score);
}

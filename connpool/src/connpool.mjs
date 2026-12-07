
// 连接池：借还、会话重置、等待队列、超时、探活、容量、使用率
export function borrow(pool, now) {
  if (pool.idle.length) {
    const id = pool.idle[0];
    return { ok: true, id, idle: pool.idle.slice(1), used: [...pool.used, id] };
  }
  if (pool.used.length < pool.max) {
    const id = (pool.next ?? 1);
    return { ok: true, id, idle: pool.idle, used: [...pool.used, id], next: id + 1 };
  }
  return { ok: false, reason: "exhausted", wait: pool.used.length - pool.max + 1 };
}

// 归还：连接必须重置干净才能回池。判据只看「这次请求有没有设置过会话变量」：
// 设过就必须清理（执行一次 reset 语句，或直接把连接标记为脏销毁），
// 没设过则原样归还。不能只重置一部分，当前用户和租户标识漏一个就会串数据。
export function release(pool, id, session) {
  if (!pool.used.includes(id)) return { ok: false, reason: "not_borrowed" };
  const dirty = session != null && (session.user != null || session.tenant != null || session.vars?.length);
  if (dirty) {
    // 脏连接默认销毁：多一次重建开销，换的是不把别人的身份带回去
    // 选 reset 模式则改为执行清理语句，省一次建连但多一次往返
    if (pool.reset === "reset") {
      return { ok: true, id, reset: true, idle: [...pool.idle, id], used: pool.used.filter((x) => x !== id) };
    }
    return { ok: true, discarded: true, reason: "dirty_session", idle: pool.idle, used: pool.used.filter((x) => x !== id) };
  }
  return { ok: true, idle: [...pool.idle, id], used: pool.used.filter((x) => x !== id) };
}

// 超时：等太久要放弃。排队的超时不能超过整个请求的预算，
// 比较是小于等于：排队等到预算耗尽，超时就推到调用方那一层了。
export function waitTimeout(queueWaitMs, requestBudgetMs) {
  if (!(requestBudgetMs >= 0)) return { ok: false, reason: "bad_budget" };
  if (queueWaitMs > requestBudgetMs) {
    return { ok: false, reason: "wait_exceeds_budget", waitMs: queueWaitMs, budgetMs: requestBudgetMs, over: queueWaitMs - requestBudgetMs };
  }
  return { ok: true, waitMs: queueWaitMs, budgetMs: requestBudgetMs, left: requestBudgetMs - queueWaitMs };
}

export function deadline(start, now, budget) {
  return { expired: now - start >= budget, left: Math.max(0, budget - (now - start)) };
}

// 探活：空闲超过一定时长的连接要探一次。只探连通性不够——最轻的那条查询
// 不检查会话变量。探的时候读一次当前用户和租户，和默认值不同就是脏连接，直接销毁。
export function probe(session, { defaults = { user: null, tenant: null } } = {}) {
  const found = [];
  for (const k of Object.keys(defaults)) {
    if (session?.[k] !== undefined && session[k] !== defaults[k]) found.push(k);
  }
  if (session?.vars?.length) found.push("vars");
  return { dirty: found.length > 0, found };
}

// 扫描：空闲超过 maxIdle 的连接直接丢弃；还在合法空闲期内、
// 但超过 probeAfterMs 的连接要探一次，探出脏会话的同样丢弃。
export function sweep(idle, lastUsed, now, maxIdle, { sessions = {}, defaults, probeAfterMs } = {}) {
  const keep = [], drop = [];
  for (const id of idle) {
    const idleMs = now - (lastUsed[id] ?? 0);
    if (idleMs >= maxIdle) { drop.push(id); continue; }
    if (probeAfterMs !== undefined && idleMs >= probeAfterMs) {
      const p = probe(sessions[id], defaults ? { defaults } : undefined);
      if (p.dirty) drop.push(id);
      else keep.push(id);
      continue;
    }
    keep.push(id);
  }
  return { keep, drop };
}

// 上限：池子大小乘实例数不能超过数据库的连接上限；
// 还要留出运维和批处理的口子，留多少由批处理任务的并发定出。
export function poolSize({ dbMax, instances, batchConcurrency = 0, opsReserve = 0 }) {
  if (!(dbMax > 0) || !(instances > 0)) return { ok: false, reason: "bad_input" };
  const needed = batchConcurrency + opsReserve;
  const perInstance = Math.floor((dbMax - needed) / instances);
  if (perInstance < 1) {
    return { ok: false, reason: "no_room", dbMax, instances, needed, product: dbMax - needed };
  }
  const product = perInstance * instances;
  return { ok: true, size: perInstance, product, reserved: needed, headroom: dbMax - product - needed };
}

// 容量校验：已配的池子大小乘实例数是否越过上限（含要留的口子）。
// 乘积本身也不允许吃满上限——那样运维和批处理一个连接都挤不进来。
export function checkCapacity({ size, instances, dbMax, batchConcurrency = 0, opsReserve = 0 }) {
  const reserved = batchConcurrency + opsReserve;
  const product = size * instances;
  if (product >= dbMax) {
    return { ok: false, reason: "over_capacity", product, reserved, dbMax, over: product - dbMax };
  }
  if (product + reserved > dbMax) {
    return { ok: false, reason: "over_capacity", product, reserved, dbMax, over: product + reserved - dbMax };
  }
  return { ok: true, product, reserved, dbMax, headroom: dbMax - product - reserved };
}

// 使用率：要单独打点。打点的频率和借还对齐，否则采样落后于借还，
// 看到的曲线是锯齿而不是真实水位。满了才报错等于没有预警。
export function usage(pool, { warnAt = 0.8 } = {}) {
  const total = pool.used.length + pool.idle.length;
  const cap = Math.max(pool.max ?? 0, total);
  const ratio = cap > 0 ? pool.used.length / cap : 0;
  const level = ratio >= 1 ? "exhausted" : ratio >= warnAt ? "warn" : "ok";
  return { used: pool.used.length, idle: pool.idle.length, max: pool.max, ratio, level, sampledAt: pool.now ?? 0 };
}

// 打点频率：和借还频率对齐，窗口内至少采到每一次借还的峰值
export function sampleInterval(borrowPerSec, { align = 1, minMs = 1 } = {}) {
  if (!(borrowPerSec > 0)) return { ok: false, reason: "bad_rate" };
  return { ok: true, intervalMs: Math.max(minMs, Math.round(1000 / (borrowPerSec * align))) };
}

// 配置：连接池参数在服务启动时加载，加载后进缓存，改动要重启，重启线上要排期。
// 所以配置先校验再进缓存，不合规的直接拒绝，别等到上线才发现。
export function loadConfig(raw, limits = {}) {
  const issues = [];
  const size = raw?.size, max = raw?.dbMax, instances = raw?.instances;
  if (!(Number.isInteger(size) && size > 0)) issues.push("size");
  if (!(Number.isInteger(instances) && instances > 0)) issues.push("instances");
  if (max !== undefined) {
    const room = limits.batchConcurrency ?? raw?.batchConcurrency ?? 0;
    const ops = limits.opsReserve ?? raw?.opsReserve ?? 0;
    // 池子乘积本身也不能吃满上限
    if (size * instances >= max || size * instances + room + ops > max) issues.push("capacity");
  }
  if (raw?.waitMs !== undefined && raw?.budgetMs !== undefined && raw.waitMs > raw.budgetMs) issues.push("wait_over_budget");
  if (raw?.waitMs !== undefined && raw?.waitMs < 0) issues.push("wait_negative");
  if (issues.length) return { ok: false, issues };
  return { ok: true, config: Object.freeze({ ...raw }), cached: true, loadedAt: raw?.loadedAt ?? 0 };
}

// 压测：要复现串号就得压。并发至少到池子大小的两倍，倍数由连接被复用的概率定出：
// 并发小于池子大小时每请求几乎都能拿到新连接，复用根本不会发生。
export function stressConcurrency(poolMax, { reuseFactor = 2 } = {}) {
  if (!(poolMax > 0)) return { ok: false, reason: "bad_pool" };
  const min = poolMax * 2;
  const concurrency = Math.max(min, poolMax * reuseFactor);
  return { ok: true, concurrency, min };
}

// 重放：同一批请求重放两次要给同样的连接分配。
// 判定是按原始顺序逐条比对连接分配，对不上说明借还不固定；
// 排过序就掩盖了顺序差异，所以这里不能排序。
export function samePin(first, second) {
  const a = [...first].map(String), b = [...second].map(String);
  if (a.length !== b.length) return { ok: false, at: Math.min(a.length, b.length) + 1 };
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return { ok: false, at: i + 1, expect: a[i], actual: b[i] };
  }
  return { ok: true, stable: true };
}

// 成本：重置会话安全但多一次往返，销毁连接快但重建有开销，两条路各算一次延迟和风险。
export function cost({ rttMs = 1, connectMs = 10, resetMs = rttMs, discardMs = connectMs, perHour = 0 } = {}) {
  const reset = { ops: 1, latencyMs: resetMs, risk: "low", costPerHour: resetMs * perHour / 3600 };
  const discard = { ops: 2, latencyMs: resetMs + discardMs, risk: "rebuild", costPerHour: (resetMs + discardMs) * perHour / 3600 };
  return { reset, discard, slower: discard.latencyMs > reset.latencyMs ? "discard" : "reset" };
}

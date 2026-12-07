
// 重试风暴治理：抖动退避、错误分类、熔断联动、链路放大预算、逐层超时、灰度、可重放仿真
// 背景：一次下游超时在四十秒内演变成全站不可用，峰值请求量到正常值的 11 倍。
// 根子三条：等待时间怎么散开、总共能放多大、熔断了还试不试。

// 确定性随机源：仿真要可重放，同一个种子必须跑出同一条请求量曲线，不能直接用 Math.random
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 抖动退避：实际等待 = 基准 + 基准 * 随机系数，系数在零到一之间，故落点为 [base, 2*base)
// 固定退避会让首秒失败的那批客户端在次秒、第四秒、第八秒同时回来，打出整齐的波峰；
// 加抖动之后每批的回归时间被摊开。抖动宽度随同时失败的客户端规模增大（基数越大，窗口越宽）。
export function jitteredBackoff(baseMs, rand = Math.random) {
  const r = rand();
  if (!(r >= 0 && r <= 1)) throw new Error('rand 必须落在零到一之间');
  return baseMs + baseMs * r;
}

// 客户端规模定抖动窗口：同时失败的客户端越多，要摊开的窗口越宽，取对数避免无限增大
export function cohortWindow(cohortSize, { baseMs = 1000, maxMs = 30000 } = {}) {
  const w = baseMs * (1 + Math.log2(Math.max(1, cohortSize)));
  return Math.min(maxMs, w);
}

// 错误分类：判断依据是对端返回码，分类写死。只有瞬时性错误才该重试，
// 参数错误（400）、权限错误（401/403）重试多少次都不会成功。
export function classifyStatus(code) {
  if (code === 408 || code === 429 || code === 500 || code === 502 || code === 503 || code === 504) {
    return { retryable: true, kind: 'transient' };
  }
  if (code === 400 || code === 401 || code === 403 || code === 404 || code === 409 || code === 422) {
    return { retryable: false, kind: 'permanent' };
  }
  return { retryable: false, kind: 'unknown' };
}

// 重试决策：熔断与重试联动。熔断打开时重试直接跳过，否则对着墙撞。
// 优先级：熔断开 > 错误不可重试 > 预算耗尽 > 次数到 > 放行
export function decideRetry({ code, attempt, maxAttempts = 3, breakerOpen = false, budgetLeft = Infinity }) {
  if (breakerOpen) return { retry: false, reason: 'breaker_open' };
  const c = classifyStatus(code);
  if (!c.retryable) return { retry: false, reason: 'not_retryable', kind: c.kind };
  if (budgetLeft <= 0) return { retry: false, reason: 'budget_exhausted' };
  if (attempt + 1 >= maxAttempts) return { retry: false, reason: 'max_attempts' };
  return { retry: true, reason: 'ok' };
}

// 缓存计数器：预算计数写在缓存里，不走数据库，否则计数本身就是瓶颈。
// 固定窗口 + 过期惰性清理，Map 即缓存，无外部依赖。
export function createCacheCounter({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const cache = new Map();
  return {
    incr(key, n = 1) {
      const t = now();
      const hit = cache.get(key);
      if (!hit || t >= hit.expireAt) {
        cache.set(key, { count: n, expireAt: t + ttlMs });
        return n;
      }
      hit.count += n;
      return hit.count;
    },
    get(key) {
      const hit = cache.get(key);
      if (!hit || now() >= hit.expireAt) return 0;
      return hit.count;
    },
    // 全局重试预算：重试占原始请求的比例超过上限就拦，默认两成
    allowRetry(key, requestCount, { maxRatio = 0.2 } = {}) {
      const used = this.get(key);
      const limit = Math.max(1, Math.floor(requestCount * maxRatio));
      return { allow: used < limit, used, limit };
    },
  };
}

// 逐层收紧超时：下层超时不能超过上层剩余时间减去本层正常处理开销，否则上游早已放弃、下游还在算
export function layerTimeout(upstreamRemainingMs, desiredMs, { localCostMs = 0 } = {}) {
  const left = upstreamRemainingMs - localCostMs;
  if (left <= 0) return { ok: false, reason: 'deadline_exceeded', timeoutMs: 0 };
  return { ok: true, timeoutMs: Math.min(desiredMs, left), left };
}

// 整条链路的超时预算：每层分到的时间按其正常处理开销占比定出，剩余逐层传播
export function layerBudget(deadlineMs, costs) {
  const total = costs.reduce((a, b) => a + b, 0);
  let left = deadlineMs;
  return costs.map((cost) => {
    const share = total > 0 ? (cost / total) * deadlineMs : deadlineMs / costs.length;
    const timeoutMs = Math.min(share, left);
    left = Math.max(0, left - cost);
    return { cost, timeoutMs: Math.round(timeoutMs), remainingMs: Math.round(left) };
  });
}

// 链路放大倍数：各层各配重试次数时最坏情况是连乘。3 层各 3 次 => 27 倍。
// 放大倍数必须在链路层面控制（共享预算），而不是各层各配。
export function amplify(perLayerMaxAttempts) {
  return perLayerMaxAttempts.reduce((acc, n) => acc * n, 1);
}

// 灰度路由：改动跟着版本灰度，灰度期间新旧双套策略并存，按权重选策略。
// 同一个 key 永远落到同一套策略，保证灰度期间同一客户端的行为稳定。
export function rollout(key, { canaryWeight = 0.1, rand = Math.random } = {}) {
  let h = 2166136261;
  for (const ch of String(key)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  const pick = (h >>> 0) / 4294967296;
  return pick < canaryWeight ? 'canary' : 'stable';
}

// 仿真用的最小熔断器：失败到阈值打开，冷却后半开，半开期间成功即闭合
function createSimBreaker({ threshold = 3, coolMs = 5000, now }) {
  let state = 'closed';
  let failures = 0;
  let openedAt = -Infinity;
  return {
    get state() {
      if (state === 'open' && now() - openedAt >= coolMs) state = 'half_open';
      return state;
    },
    record(ok) {
      if (ok) {
        failures = 0;
        state = 'closed';
      } else {
        failures += 1;
        if (failures >= threshold) {
          state = 'open';
          openedAt = now();
        }
      }
    },
  };
}

// 可重放的事故仿真：下游在 failUntilMs 之前全量返回 503，之后恢复。
// naive  = 各层各配重试次数 + 固定退避（无抖动、无熔断、无链路预算）
// hardened = 抖动退避 + 熔断联动跳过 + 链路共享预算（总放大压到三倍以内）+ 全局缓存预算
export function simulate({
  roots = 1000,
  arrivalMs = 9000,
  layers = 3,
  failUntilMs = 12000,
  horizonMs = 40000,
  mode = 'naive',
  seed = 42,
  baseMs = 1000,
  maxAttempts = 3,
  chainCap = 3,
  breakerThreshold = 200,
  globalRetryRatio = 5,
} = {}) {
  const rand = mulberry32(seed);
  let now = 0;
  const clock = () => now;
  const breaker = createSimBreaker({ threshold: breakerThreshold, coolMs: 5000, now: clock });
  const globalBudget = createCacheCounter({ ttlMs: horizonMs + 1, now: clock });
  const chainUsed = new Map();

  const heap = [];
  const push = (ev) => {
    heap.push(ev);
    heap.sort((a, b) => a.at - b.at || a.seq - b.seq);
  };
  let seq = 0;
  const chains = new Map();

  const scheduleChain = (rootId, at, frontendAttempt) => {
    const attempts = new Array(layers).fill(0);
    chains.set(rootId, { attempts, frontendAttempt, done: false });
    push({ at, type: 'call', rootId, layer: 0, seq: seq++ });
  };
  for (let r = 0; r < roots; r++) {
    scheduleChain(r, Math.round((r / roots) * arrivalMs), 0);
  }

  let totalCalls = 0;
  const callTimes = [];
  let skippedBreaker = 0;
  let skippedBudget = 0;
  let failedChains = 0;

  while (heap.length) {
    const ev = heap.shift();
    if (ev.at > horizonMs) break;
    now = ev.at;

    if (ev.type === 'frontend') {
      const ch = chains.get(ev.rootId);
      if (!ch || ch.done) continue;
      scheduleChain(ev.rootId, now, ch.frontendAttempt + 1);
      continue;
    }

    totalCalls += 1;
    callTimes.push(now);
    const ch = chains.get(ev.rootId);
    const failed = now < failUntilMs;
    breaker.record(!failed);

    if (!failed) {
      if (ev.layer + 1 < layers) {
        push({ at: now, type: 'call', rootId: ev.rootId, layer: ev.layer + 1, seq: seq++ });
      } else {
        ch.done = true;
      }
      continue;
    }

    // 下游故障：按策略决定要不要重试
    if (mode === 'naive') {
      const attempt = ch.attempts[ev.layer];
      if (attempt + 1 < maxAttempts) {
        ch.attempts[ev.layer] = attempt + 1;
        const at = now + baseMs * Math.pow(2, attempt); // 固定 1s/2s/4s，全员同拍 => 整齐波峰
        push({ at, type: 'call', rootId: ev.rootId, layer: ev.layer, seq: seq++ });
      } else if (ev.layer === 0) {
        chainFailed(ev.rootId, now);
      }
    } else {
      const used = chainUsed.get(ev.rootId) || 0;
      const decision = decideRetry({
        code: 503,
        attempt: used,
        maxAttempts: chainCap,
        breakerOpen: breaker.state === 'open',
        budgetLeft: chainCap - used,
      });
      if (!decision.retry) {
        if (decision.reason === 'breaker_open') skippedBreaker += 1;
        if (decision.reason === 'budget_exhausted') skippedBudget += 1;
        if (ev.layer === 0) chainFailed(ev.rootId, now);
        continue;
      }
      const g = globalBudget.allowRetry('retry', roots, { maxRatio: globalRetryRatio });
      if (!g.allow) {
        skippedBudget += 1;
        if (ev.layer === 0) chainFailed(ev.rootId, now);
        continue;
      }
      globalBudget.incr('retry');
      chainUsed.set(ev.rootId, used + 1);
      const at = now + jitteredBackoff(baseMs, rand); // [base, 2*base) 抖动，波峰被打散
      push({ at, type: 'call', rootId: ev.rootId, layer: ev.layer, seq: seq++ });
    }
  }

  function chainFailed(rootId, at) {
    const ch = chains.get(rootId);
    failedChains += 1;
    // 前端在失败之后也会自动重试：双边重试叠加是放大的来源之一。
    // 新策略下前端重试同样要受熔断与全局预算约束，不能成为绕过预算的暗道。
    if (mode === 'hardened') {
      if (breaker.state === 'open') return;
      const g = globalBudget.allowRetry('retry', roots, { maxRatio: globalRetryRatio });
      if (!g.allow || ch.frontendAttempt >= 2) return;
      globalBudget.incr('retry');
    } else if (ch.frontendAttempt >= 2) {
      return;
    }
    const delay = mode === 'naive'
      ? baseMs * Math.pow(2, ch.frontendAttempt)
      : jitteredBackoff(baseMs, rand);
    push({ at: at + delay, type: 'frontend', rootId, seq: seq++ });
  }

  const buckets = new Map();
  for (const t of callTimes) {
    const b = Math.floor(t / 1000);
    buckets.set(b, (buckets.get(b) || 0) + 1);
  }
  const peakPerSecond = Math.max(0, ...buckets.values());
  const baselinePerSecond = roots / (arrivalMs / 1000);

  return {
    mode,
    seed,
    totalCalls,
    peakPerSecond,
    baselinePerSecond: Math.round(baselinePerSecond),
    peakAmplification: Number((peakPerSecond / baselinePerSecond).toFixed(2)),
    totalAmplification: Number((totalCalls / roots).toFixed(2)),
    skippedBreaker,
    skippedBudget,
    failedChains,
  };
}

// 两套策略对照跑：同一批根请求、同一个种子，只差策略本身
export function comparePolicies(opts = {}) {
  return {
    naive: simulate({ ...opts, mode: 'naive' }),
    hardened: simulate({ ...opts, mode: 'hardened' }),
  };
}

// 验收口径一：误差不超过两成
export function withinTolerance(measured, expected, { ratio = 0.2 } = {}) {
  if (expected === 0) return measured === 0;
  return Math.abs(measured - expected) / Math.abs(expected) <= ratio;
}

// 验收口径二：同一个串失败重放两次要给同样的请求量（确定性）
export function replaySame(makeRun) {
  const a = makeRun();
  const b = makeRun();
  return { same: a.totalCalls === b.totalCalls, first: a.totalCalls, second: b.totalCalls };
}

// 无效重试占比：混入参数/权限错误后，分类写死能砍掉多少永不成功的重试
export function wastedRetries(codes) {
  let total = 0;
  let wasted = 0;
  for (const code of codes) {
    total += 1;
    if (!classifyStatus(code).retryable) wasted += 1;
  }
  return { total, wasted, ratio: total === 0 ? 0 : wasted / total };
}

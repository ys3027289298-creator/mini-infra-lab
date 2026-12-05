
// 限流：令牌桶、漏桶、滑动窗口，各有适用场景
export function createTokenBucket({ capacity = 10, refillPerSec = 1, now = () => Date.now() } = {}) {
  let tokens = capacity;
  let last = now();
  return {
    take(n = 1) {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSec);
      last = t;
      if (tokens < n) return { ok: false, left: tokens, waitMs: Math.ceil(((n - tokens) / refillPerSec) * 1000) };
      tokens -= n;
      return { ok: true, left: tokens };
    },
    get tokens() { return tokens; },
  };
}

// 滑动窗口：按时间戳记，精确但内存随窗口内请求数增长
export function createSlidingWindow({ limit = 5, windowMs = 1000, now = () => Date.now() } = {}) {
  const hits = [];
  return {
    allow() {
      const t = now();
      while (hits.length && t - hits[0] >= windowMs) hits.shift();
      if (hits.length >= limit) return { ok: false, left: 0, retryAfter: windowMs - (t - hits[0]) };
      hits.push(t);
      return { ok: true, left: limit - hits.length };
    },
  };
}

// 分层：不同调用方给不同配额，按重要性分
export function tierQuota(tier, { defaultQuota = 100 } = {}) {
  const table = { free: 10, basic: 100, pro: 1000, internal: 100000 };
  return table[tier] ?? defaultQuota;
}

// 拒绝策略：超限返回 429 并给 Retry-After，不能直接断开
export function rejectResponse(waitMs) {
  return { status: 429, headers: { 'retry-after': String(Math.ceil(waitMs / 1000)) } };
}

// ===================================================================
// 事故链修复：多维度同时限 + 分布式全局额度 + 窗口对照 + 确定性重放
//
// 三条主线（对应线上事故的三个结论）：
//   1. 计数维度：按「用户标识」为主，来源 IP 仅作未登录兜底；并进一步同时按
//      用户 / IP / 接口三个维度计数，放行当且仅当所有维度都未超限（AND）。
//   2. 全局额度：8 个实例各自本地计数会把总额度放大 8 倍；正解是共享计数
//      （Redis 等），或按「当前实例数」动态均分，扩容后立即重算每份配额。
//   3. 窗口类型：固定窗口边界处最坏放过 2 倍流量；滑动窗口按时间戳精确计数。
//
// 本层所有判定都不读墙钟、不碰随机数：时间由 `at`/`now` 注入，随机只存在于
// 场景脚本的流量构造里且使用固定种子，因此同一串请求重放两次，决策序列与
// 拒绝次数完全一致。
// ===================================================================

// 三个计数维度：选择依据是「攻击者能轻易更换的标识有哪些」——
// 账号可以批量注册（换用户）、来源 IP 可以走代理池（换 IP）、接口可以换路径
// （换接口），所以三个维度都要同时限。
export const RATE_LIMIT_DIMENSIONS = Object.freeze(['user', 'ip', 'endpoint']);

// 数值类结论的允许误差带（题目约定两成）。
export const TOLERANCE = 0.2;

// 确定性伪随机数（mulberry32）：只用于构造可复现的事故流量，判定路径不使用。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 接口标识归一化：去掉 query/hash（同一接口的不同参数应落在同一个维度桶）。
export function normalizeEndpoint(value) {
  return String(value ?? '').split(/[?#]/)[0];
}

// 从请求里解析出本次要参与计数的维度键。
//   - 已登录：user 维度用用户标识 `u:<id>`；
//   - 未登录：user 维度退化为来源 IP `anon:<ip>`（IP 只作兜底）；
//   - ip 维度始终按来源 IP 单独计数（写字楼/校园网共用出口时是粗粒度backstop）；
//   - endpoint 维度按归一化后的接口路径计数。
// `wanted` 可限定只启用部分维度（用于对照旧策略：纯 IP 计数 / 纯用户计数）。
export function resolveRequestDimensions(req = {}, wanted = RATE_LIMIT_DIMENSIONS) {
  const wantedSet = new Set(wanted);
  const userId = req.userId ?? req.user_id ?? req.uid ?? null;
  const ip = req.ip ?? req.sourceIp ?? req.remoteIp ?? null;
  const endpoint = normalizeEndpoint(req.endpoint ?? req.route ?? req.path ?? req.url ?? null);
  const dims = [];
  const hasUser = userId != null && String(userId).trim() !== '';
  const hasIp = ip != null && String(ip).trim() !== '';
  const hasEndpoint = endpoint !== '' && endpoint != null;

  if (wantedSet.has('user')) {
    if (hasUser) dims.push({ dim: 'user', key: `u:${String(userId).trim()}` });
    else if (hasIp) dims.push({ dim: 'user', key: `anon:${String(ip).trim()}` });
  }
  if (wantedSet.has('ip') && hasIp) dims.push({ dim: 'ip', key: `ip:${String(ip).trim()}` });
  if (wantedSet.has('endpoint') && hasEndpoint) dims.push({ dim: 'endpoint', key: `ep:${endpoint}` });
  return dims;
}

// 滑动窗口计数存储：key -> { windowMs, hits:number[] }。
// 精确保留窗口内的每次请求时间戳（内存随窗口内请求数增长，这是滑动窗口的代价）。
// 多个实例注入同一个 store 实例即得到「共享计数」；生产环境把本实现换成
// Redis ZSET（或 Lua 多键事务）即可，接口形状不变。
export function createSlidingCounterStore() {
  const buckets = new Map(); // key -> { windowMs, hits }

  function bucketFor(key, windowMs) {
    let bucket = buckets.get(key);
    if (!bucket || bucket.windowMs !== windowMs) {
      bucket = { windowMs, hits: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  function prune(bucket, at) {
    // 与 createSlidingWindow 同一过期口径：at - hit >= windowMs 的时间戳移除。
    const cutoff = at - bucket.windowMs;
    while (bucket.hits.length && bucket.hits[0] <= cutoff) bucket.hits.shift();
  }

  return {
    // 只读当前窗口计数，不记录。
    count(key, windowMs, at) {
      const bucket = buckets.get(key);
      if (!bucket) return 0;
      prune(bucket, at);
      return bucket.hits.length;
    },
    // 记录一次已放行请求。
    record(key, windowMs, at) {
      const bucket = bucketFor(key, windowMs);
      prune(bucket, at);
      bucket.hits.push(at);
      return bucket.hits.length;
    },
    // 多维度 AND 事务：先对所有维度统一裁剪/判定，全部未超限才一起写入；
    // 任一维度超限则整请求拒绝、所有维度都不计数（与模块内既有
    // createSlidingWindow「放行才入窗」的口径一致，保证重放可复现）。
    // 单线程内这就是 Redis Lua 多键 check-and-add 的等价物。
    authorize(entries, at) {
      const prepared = entries.map((entry) => {
        const bucket = bucketFor(entry.key, entry.windowMs);
        prune(bucket, at);
        return { ...entry, count: bucket.hits.length };
      });
      const violated = prepared.filter((entry) => entry.count >= entry.limit);
      if (violated.length) {
        return {
          ok: false,
          violated: violated.map((entry) => ({
            dim: entry.dim ?? null,
            key: entry.key,
            limit: entry.limit,
            count: entry.count,
          })),
        };
      }
      for (const entry of prepared) {
        const bucket = bucketFor(entry.key, entry.windowMs);
        bucket.hits.push(at);
      }
      return {
        ok: true,
        counts: prepared.map((entry) => ({
          dim: entry.dim ?? null,
          key: entry.key,
          count: entry.count + 1,
          limit: entry.limit,
        })),
      };
    },
    // 调试/核验用：当前保留的时间戳总数与键列表。
    size() {
      let total = 0;
      for (const bucket of buckets.values()) total += bucket.hits.length;
      return total;
    },
    keys() {
      return [...buckets.keys()];
    },
    reset() {
      buckets.clear();
    },
  };
}

// 多维度限流器。
// dimensions 形如 { user: 20, ip: 400, endpoint: { limit: 600, windowMs: 60000 } }；
// 出现的维度键即启用的维度集合（对照实验可只给 { ip: 120 } 复现旧策略）。
// 判据：check(req,t).ok === true 当且仅当每个启用维度在各自滑动窗口内都未超限。
export function createMultiDimensionLimiter({
  dimensions = { user: 100, ip: 1000, endpoint: 10000 },
  windowMs = 60_000,
  now = () => Date.now(),
  store = createSlidingCounterStore(),
} = {}) {
  const configOf = (dim) => {
    const cfg = dimensions[dim];
    if (cfg == null) return null;
    if (typeof cfg === 'number') return { limit: cfg, windowMs };
    return { limit: cfg.limit, windowMs: cfg.windowMs ?? windowMs };
  };

  function check(req = {}, at = now()) {
    const wanted = Object.keys(dimensions);
    const resolved = resolveRequestDimensions(req, wanted);
    const entries = [];
    for (const { dim, key } of resolved) {
      const cfg = configOf(dim);
      if (!cfg) continue;
      if (!Number.isFinite(cfg.limit) || cfg.limit <= 0) {
        throw new Error(`维度 ${dim} 需要正整数 limit，收到 ${cfg.limit}`);
      }
      entries.push({ dim, key, limit: cfg.limit, windowMs: cfg.windowMs });
    }
    const verdict = store.authorize(entries, at);
    if (!verdict.ok) {
      return {
        ok: false,
        allowed: false,
        status: 429,
        rejectedBy: verdict.violated.map((v) => v.dim).filter(Boolean),
        violated: verdict.violated,
        at,
      };
    }
    return { ok: true, allowed: true, status: 200, rejectedBy: null, counts: verdict.counts, at };
  }

  return { check, allow: check, store, dimensions };
}

// 固定窗口限流器（单键，用于窗口对照实验）：按 floor(t/windowMs) 分桶，
// 实现最简单，但窗口边界两侧各能放满一次——边界邻域最坏放过 2*limit。
export function createFixedWindowLimiter({ limit, windowMs = 1000, now = () => Date.now() } = {}) {
  let bucketIndex = -1;
  let count = 0;
  return {
    allow(at = now()) {
      const index = Math.floor(at / windowMs);
      if (index !== bucketIndex) {
        bucketIndex = index;
        count = 0;
      }
      if (count >= limit) {
        return {
          ok: false,
          window: index,
          count,
          retryAfter: (index + 1) * windowMs - at,
        };
      }
      count += 1;
      return { ok: true, window: index, count };
    },
    get count() {
      return count;
    },
    get window() {
      return bucketIndex;
    },
  };
}

// 全局配额按实例数均分（最大余数法）：
// 先给每个实例 floor(G/n)，余下 rem = G mod n 份按实例 id 字典序确定性地 +1。
// 保证 Σquotas === G（不多分也不少分），且每份与理想份额 G/n 的相对误差
// 在 G >= 5n 时远小于两成（最坏约 1/(G/n) <= 20%）。
export function splitGlobalQuota(globalLimit, memberIds) {
  const ids = [...memberIds].map(String).sort(); // 排序保证零头分配可重放
  const n = ids.length;
  if (!Number.isInteger(globalLimit) || globalLimit < 0) {
    throw new Error('globalLimit 必须是非负整数');
  }
  if (n < 1) throw new Error('至少需要一个实例');

  const base = Math.floor(globalLimit / n);
  const remainder = globalLimit - base * n;
  const ideal = globalLimit / n;
  const quotas = {};
  const rows = ids.map((id, index) => {
    const quota = base + (index < remainder ? 1 : 0);
    quotas[id] = quota;
    return { id, quota, ideal, relError: ideal === 0 ? 0 : Math.abs(quota - ideal) / ideal };
  });
  return { globalLimit, instanceCount: n, ideal, remainder, quotas, rows, maxRelError: Math.max(...rows.map((r) => r.relError)) };
}

// 集群级单维全局配额实验台，三种分配模式：
//   - 'naive'  ：每个实例各自本地计数，每实例限额 = perInstanceLimit
//                （事故配置把「全局限 100」直接填成了每实例 100 → 总额度 8 倍）；
//   - 'split'  ：每实例限额取 splitGlobalQuota(G, 当前成员) 的结果，
//                成员变化后调 rebalance(nextIds) 立即按新实例数重算；
//   - 'shared' ：所有实例共用同一个滑动计数 store，全局只有一条 `global` 计数，
//                配置的 G 就是真实全局上限（推荐方案）。
// 追踪请求形状：{ t, instanceId }，与 runTrace 配套。
export function createGlobalCluster({
  globalLimit = 100,
  instanceIds = ['i0', 'i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7'],
  windowMs = 10_000,
  mode = 'shared',
  perInstanceLimit = globalLimit,
} = {}) {
  const sharedStore = createSlidingCounterStore();
  const localStores = new Map();
  let members = [...instanceIds];
  let plan = mode === 'split' ? splitGlobalQuota(globalLimit, members) : null;

  function localStore(id) {
    let store = localStores.get(id);
    if (!store) {
      store = createSlidingCounterStore();
      localStores.set(id, store);
    }
    return store;
  }

  function rebalance(nextIds) {
    if (Array.isArray(nextIds)) members = [...nextIds].map(String);
    if (mode === 'split') plan = splitGlobalQuota(globalLimit, members);
    return plan;
  }

  function check(req = {}, at = req.t) {
    const t = typeof at === 'number' ? at : Date.now();
    if (mode === 'shared') {
      const verdict = sharedStore.authorize(
        [{ dim: 'global', key: 'global', limit: globalLimit, windowMs }],
        t,
      );
      if (!verdict.ok) {
        return { ok: false, allowed: false, rejectedBy: ['global'], violated: verdict.violated, at: t };
      }
      return { ok: true, allowed: true, rejectedBy: null, count: verdict.counts[0].count, at: t };
    }

    const id = String(req.instanceId ?? members[0]);
    const limit = mode === 'naive' ? perInstanceLimit : (plan?.quotas[id] ?? 0);
    const store = localStore(id);
    const verdict = store.authorize(
      [{ dim: `local:${id}`, key: `local:${id}`, limit, windowMs }],
      t,
    );
    if (!verdict.ok) {
      return {
        ok: false,
        allowed: false,
        rejectedBy: [`local:${id}`],
        instanceId: id,
        violated: verdict.violated,
        at: t,
      };
    }
    return { ok: true, allowed: true, rejectedBy: null, instanceId: id, count: verdict.counts[0].count, at: t };
  }

  return {
    mode,
    check,
    allow: check,
    rebalance,
    get plan() {
      return plan;
    },
    get members() {
      return members;
    },
    sharedStore,
  };
}

// 把一串确定性请求喂给任意带 check(req, t) 的限流器，返回逐请求决策与汇总。
// 同一 trace 传给两个全新限流器各跑一遍，即可验证「重放两次拒绝次数相同」。
export function runTrace(limiter, trace) {
  const decisions = [];
  let admitted = 0;
  let rejected = 0;
  const rejectReasons = {};
  trace.forEach((req, index) => {
    const result = limiter.check(req, req.t);
    const ok = Boolean(result.ok ?? result.allowed);
    const rejectedBy = Array.isArray(result.rejectedBy) ? result.rejectedBy : result.rejectedBy ? [result.rejectedBy] : null;
    decisions.push({ index, t: req.t, ok, rejectedBy });
    if (ok) {
      admitted += 1;
    } else {
      rejected += 1;
      const reason = rejectedBy?.join('+') || 'unknown';
      rejectReasons[reason] = (rejectReasons[reason] || 0) + 1;
    }
  });
  return { decisions, admitted, rejected, rejectReasons };
}

// 数值容差判定：actual 与 expected 的相对误差是否在 tol（默认两成）以内。
export function withinTolerance(actual, expected, tol = TOLERANCE) {
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= tol + 1e-12;
}

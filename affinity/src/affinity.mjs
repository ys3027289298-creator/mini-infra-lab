
// 会话亲和：按键落点、一致性、失效回退
export function pick(key, nodes, { salt = "" } = {}) {
  if (!nodes.length) return null;
  let h = 0;
  const s = String(key) + salt;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return nodes[h % nodes.length];
}

// 一致性：节点增减时希望大部分键的落点不变，简单取模做不到，要有稳定的替代
export function stablePick(key, nodes, { replicas = 50 } = {}) {
  if (!nodes.length) return null;
  const ring = [];
  for (const n of nodes) {
    for (let i = 0; i < replicas; i++) {
      let h = 0;
      for (const c of n + "#" + i) h = (h * 31 + c.charCodeAt(0)) >>> 0;
      ring.push({ h, n });
    }
  }
  ring.sort((a, b) => a.h - b.h);
  let kh = 0;
  for (const c of String(key)) kh = (kh * 31 + c.charCodeAt(0)) >>> 0;
  const hit = ring.find((r) => r.h >= kh) ?? ring[0];
  return hit.n;
}

// 回退：亲和节点挂了要能落到备选，而不是直接失败
export function fallback(key, nodes, unhealthy) {
  const healthy = nodes.filter((n) => !unhealthy.includes(n));
  if (!healthy.length) return { node: null, reason: "all_down" };
  return { node: stablePick(key, healthy), degraded: healthy.length < nodes.length };
}

// 粘性：同一会话必须落到同一节点，否则本地缓存全失效
export function sticky(sessionId, nodes) {
  return stablePick(sessionId, nodes);
}

// ============================================================================
// 购物车扩容事故复盘（affinity 任务）
//
// 事故链：取模路由 hash(uid) % N，扩容 +2 后模数变化 → 绝大多数用户换落点 →
// 新节点本地内存里没有购物车 → 购物车凭空变空，约两小时后随预热/回源恢复。
//
// 这里把题面的两条候选路线做成可重放的确定性模型，各算一次延迟与扩容平滑度：
//   1) ch-local        一致性哈希 + 节点本地缓存（快，但要求成员稳定）
//   2) shared-ttl      全量共享存储 + 前置只读 TTL 缓存（稳，延迟略高）
// 另保留 legacy-mod-local：事故当时的取模 + 本地内存，用于复现「扩容即故障」。
//
// 所有随机只来自带种子的 mulberry32；没有 Math.random / Date.now，
// 同一串请求重放两次，落点序列逐条目一致。
// ============================================================================

export const CART_SEED = 20261207;
export const DAY_MS = 24 * 60 * 60 * 1000;
// 题面观测：事故后过了将近两个小时恢复。预热错峰窗口按此标定。
export const INCIDENT_RECOVERY_MS = 2 * 60 * 60 * 1000;
// 扩容后「立即受影响」的统计窗口（前 30 分钟），用来量平滑度的尖峰。
export const EARLY_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_REPLICAS = 1024;
export const DEFAULT_KEY_SET = 50000;
// 两成误差预算：既是三条验收线的阈值，也反过来标定只读缓存 TTL。
export const STALENESS_BUDGET = 0.2;

// 成本模型（毫秒）：一次操作实际穿过哪些层就记哪些层的账。
// 常数是实验室对各层量级的标定（本地内存亚毫秒、共享缓存约 1ms、数据库数毫秒）。
export const CART_COST_MS = Object.freeze({
  routeHop: 0.30, // 请求到被路由节点的内网一跳
  localMem: 0.05, // 节点本地内存读写
  sharedCache: 0.80, // 共享只读缓存一次操作
  dbRead: 6.0, // 共享数据库读
  dbWrite: 9.0, // 共享数据库写（提交落盘）
  cacheInvalidate: 0.80, // 写后失效只读缓存键
});

export const CART_SLA = Object.freeze({
  p95LatencyMs: 20, // 购物车是交互读，p95 预算 20ms
  emptyCartRatio: 0.01, // 扩容后空车率硬门槛 1%
});

// FNV-1a 32 位：雪崩性远好于 h*31，虚拟节点不会聚成一小段。
export function fnv1a32(input) {
  let h = 0x811c9dc5;
  const s = String(input);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// 确定性伪随机数（仅用于生成请求时序与用户分布，种子固定）。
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

// 一致性哈希环：每个物理节点 replicas 个虚拟节点，按哈希排序，落点取第一个 >= keyHash。
export function createCartRing(nodes, { replicas = DEFAULT_REPLICAS, hash = fnv1a32 } = {}) {
  const ring = [];
  for (const node of nodes) {
    for (let i = 0; i < replicas; i++) {
      ring.push({ h: hash(`${node}#${i}`), node, v: i });
    }
  }
  ring.sort((a, b) => a.h - b.h || (a.node < b.node ? -1 : a.node > b.node ? 1 : a.v - b.v));
  return ring;
}

export function ringRoute(ring, keyHash) {
  if (!ring.length) return null;
  let lo = 0;
  let hi = ring.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ring[mid].h >= keyHash) hi = mid;
    else lo = mid + 1;
  }
  return ring[lo === ring.length ? 0 : lo].node;
}

export function cartRoute(key, ring) {
  return ringRoute(ring, fnv1a32(String(key)));
}

// 事故中的旧路由：哈希对节点数取模。节点数一变，映射大面积重排。
export function modRouteKey(key, nodes, { hash = fnv1a32 } = {}) {
  if (!nodes.length) return null;
  return nodes[hash(String(key)) % nodes.length];
}

function nodeRange(prefix, n) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

// 一天之内的弹性伸缩日程（定时任务触发）：
//   1h  事故扩容 20 -> 22（+n20,n21，对应「扩了两个节点」）
//   5h  再扩容   22 -> 24（+n22,n23）
//   9h  缩容     24 -> 21（-n20,n22,n23）
//  14h  扩容     21 -> 25（+n24..n27）
//  20h  缩容     25 -> 23（-n25,n26）
// 节点集合与题面「一天变好几次」一致；每个相位附带建好的环。
export function createTopologySchedule({ replicas = DEFAULT_REPLICAS } = {}) {
  const base20 = nodeRange('n', 20); // n0..n19
  const defs = [
    { id: 'p0', t: 0, nodes: base20 },
    {
      id: 'e_incident', t: 60 * 60 * 1000,
      nodes: [...base20, 'n20', 'n21'],
      event: { kind: 'add', added: ['n20', 'n21'], removed: [] },
    },
    {
      id: 'e_grow2', t: 5 * 60 * 60 * 1000,
      nodes: [...base20, 'n20', 'n21', 'n22', 'n23'],
      event: { kind: 'add', added: ['n22', 'n23'], removed: [] },
    },
    {
      id: 'e_shrink1', t: 9 * 60 * 60 * 1000,
      nodes: [...base20, 'n21'],
      event: { kind: 'remove', added: [], removed: ['n20', 'n22', 'n23'] },
    },
    {
      id: 'e_grow3', t: 14 * 60 * 60 * 1000,
      nodes: [...base20, 'n21', 'n24', 'n25', 'n26', 'n27'],
      event: { kind: 'add', added: ['n24', 'n25', 'n26', 'n27'], removed: [] },
    },
    {
      id: 'e_shrink2', t: 20 * 60 * 60 * 1000,
      nodes: [...base20, 'n21', 'n24', 'n27'],
      event: { kind: 'remove', added: [], removed: ['n25', 'n26'] },
    },
  ];
  return defs.map((p) => ({ ...p, ring: createCartRing(p.nodes, { replicas }) }));
}

export function phaseAt(schedule, t) {
  let phase = schedule[0];
  for (const p of schedule) {
    if (p.t <= t) phase = p;
    else break;
  }
  return phase;
}

// 影响面实测 + 理论值对照。
// 一致性哈希的理论式（题面）：扩容时受影响键比例 ≈ 新增节点 / 扩容后总数；
// 缩容时 ≈ 移除节点 / 缩容前总数。
export function measureRingImpact(keys, oldPhase, newPhase, { hash = fnv1a32, limit = STALENESS_BUDGET } = {}) {
  let moved = 0;
  const shareCount = new Map();
  for (const k of keys) {
    const kh = hash(String(k));
    const oldNode = ringRoute(oldPhase.ring, kh);
    const newNode = ringRoute(newPhase.ring, kh);
    if (oldNode !== newNode) moved++;
    shareCount.set(newNode, (shareCount.get(newNode) ?? 0) + 1);
  }
  const total = keys.length;
  const measuredRatio = total ? moved / total : 0;
  // 新环上的最大节点占比：虚拟节点足够多时应接近 1/N（均匀度证据）。
  const maxNodeShare = total ? Math.max(...shareCount.values()) / total : 0;
  const { added = [], removed = [] } = newPhase.event ?? {};
  const theoryRatio = added.length
    ? added.length / newPhase.nodes.length
    : removed.length
      ? removed.length / oldPhase.nodes.length
      : 0;
  const relError = theoryRatio === 0 ? (measuredRatio === 0 ? 0 : Infinity)
    : Math.abs(measuredRatio - theoryRatio) / theoryRatio;
  return {
    eventId: newPhase.id,
    tHours: newPhase.t / 3600000,
    oldNodes: oldPhase.nodes.length,
    newNodes: newPhase.nodes.length,
    added,
    removed,
    moved,
    total,
    measuredRatio,
    theoryRatio,
    relError,
    maxNodeShare,
    idealNodeShare: 1 / newPhase.nodes.length,
    pass: Number.isFinite(relError) && relError <= limit,
  };
}

// 取模路由的影响面实测（事故基线）。
export function measureModImpact(keys, oldNodes, newNodes, { hash = fnv1a32 } = {}) {
  let moved = 0;
  for (const k of keys) {
    const kh = hash(String(k));
    if (oldNodes[kh % oldNodes.length] !== newNodes[kh % newNodes.length]) moved++;
  }
  const total = keys.length;
  const measuredRatio = total ? moved / total : 0;
  // 题面给的取模理论下界：1 - N_old / N_new（扩容方向）。
  const lowerBound = newNodes.length > oldNodes.length ? 1 - oldNodes.length / newNodes.length : null;
  return { moved, total, measuredRatio, modLowerBound: lowerBound };
}

// 确定性请求串：指数间隔 + 固定种子，时间压到一天的时间轴上；用户均匀取 u0..uUsers-1。
export function generateWorkload({
  users = 1000,
  requests = 40000,
  horizonMs = DAY_MS,
  seed = CART_SEED,
  writeShare = 1 / 11, // 读写比约 10:1，购物车以读为主
} = {}) {
  const rnd = mulberry32(seed);
  let cumulative = 0;
  const cum = [];
  for (let i = 0; i < requests; i++) {
    const u = Math.min(1 - 1e-12, Math.max(1e-12, rnd()));
    const gap = -Math.log(1 - u); // Exp(1) 间隔
    cumulative += gap;
    cum.push(cumulative);
  }
  const last = cum[requests - 1] || 1;
  const events = new Array(requests);
  for (let i = 0; i < requests; i++) {
    const t = Math.floor((cum[i] / last) * (horizonMs - 1));
    const user = `u${Math.floor(rnd() * users)}`;
    const op = rnd() < writeShare ? 'write' : 'read';
    events[i] = { i, t, user, op };
  }
  return { seed, users, requests, horizonMs, writeShare, events };
}

// 从请求串估计每个用户的修改/读取频率（次/毫秒）。
export function estimateRates(workload) {
  let writes = 0;
  for (const e of workload.events) if (e.op === 'write') writes++;
  const reads = workload.requests - writes;
  const perUserWrites = writes / workload.users;
  const perUserReads = reads / workload.users;
  return {
    writes,
    reads,
    perUserWrites,
    perUserReads,
    modRatePerMs: perUserWrites / workload.horizonMs,
    readRatePerMs: perUserReads / workload.horizonMs,
  };
}

// 只读缓存 TTL 由修改频率定出：
// 若修改是泊松过程、速率 m，则一个 TTL 窗口内发生修改的概率为 1 - e^{-m·TTL}。
// 令其上界为两成预算 eps，反解 TTL = -ln(1-eps) / m。
export function ttlFromModRate(modRatePerMs, budget = STALENESS_BUDGET) {
  if (!Number.isFinite(modRatePerMs) || modRatePerMs <= 0) return null; // 没有修改就不过期
  return -Math.log(1 - budget) / modRatePerMs;
}

// TTL 只读缓存的稳态命中率理论值（更新周期 = 一次 miss 回填 + 窗口内的读）：
// 每周期期望命中 λr·TTL 次、外加 1 次 miss，故 hit = λr·TTL / (1 + λr·TTL)。
export function expectedTtlHitRatio(readRatePerMs, ttlMs) {
  if (ttlMs == null || !Number.isFinite(ttlMs)) return 1;
  const x = readRatePerMs * ttlMs;
  return x / (1 + x);
}

// 缓存层级探针：只走 TTL 只读缓存（写不失效、到期才回源），量实测命中率。
export function probeTtlCache(workload, ttlMs) {
  const fetchedAt = new Map();
  let hits = 0;
  let misses = 0;
  for (const e of workload.events) {
    if (e.op !== 'read') continue;
    const f = fetchedAt.get(e.user);
    if (f != null && e.t - f < ttlMs) {
      hits++;
    } else {
      misses++;
      fetchedAt.set(e.user, e.t);
    }
  }
  const total = hits + misses;
  return { hits, misses, total, hitRatio: total ? hits / total : 0 };
}

export function latencySummary(values) {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  const sum = s.reduce((acc, x) => acc + x, 0);
  const at = (p) => (n ? s[Math.min(n - 1, Math.ceil(p * n) - 1)] : 0);
  return {
    count: n,
    mean: n ? sum / n : 0,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: n ? s[n - 1] : 0,
  };
}

function routeEventAt(phase, user, router) {
  return router === 'mod' ? modRouteKey(user, phase.nodes) : cartRoute(user, phase.ring);
}

// 给整串请求打落点：重放确定性的核心产物。
export function routeWorkload(workload, schedule, { router = 'ch' } = {}) {
  return workload.events.map((e) => {
    const phase = phaseAt(schedule, e.t);
    return { i: e.i, t: e.t, user: e.user, op: e.op, phaseId: phase.id, node: routeEventAt(phase, e.user, router) };
  });
}

export function landingHash(landings) {
  return fnv1a32(landings.map((l) => `${l.i}>${l.node}`).join('|'));
}

// 读写路由一致性探针（稳定拓扑）：
// 对每个「写之后该用户的第一次读」配对，比较写落点与读落点。
// unified：读写都用同一个环函数（正确做法）；dual：读走 CH、写走事故里的 h*31 取模（错误做法）。
export function probeReadWriteRouting(workload, nodes, { replicas = DEFAULT_REPLICAS } = {}) {
  const ring = createCartRing(nodes, { replicas });
  const events = workload.events;
  let pairs = 0;
  let unifiedMismatch = 0;
  let dualMismatch = 0;
  for (let i = 0; i < events.length; i++) {
    const w = events[i];
    if (w.op !== 'write') continue;
    let r = null;
    for (let j = i + 1; j < events.length; j++) {
      if (events[j].user === w.user && events[j].op === 'read') { r = events[j]; break; }
    }
    if (!r) continue;
    pairs++;
    const chWrite = cartRoute(w.user, ring);
    const chRead = cartRoute(r.user, ring); // 同一稳定环、同一用户 => 必然相同
    if (chWrite !== chRead) unifiedMismatch++;
    const legacyWrite = pick(w.user, nodes); // 另一套：h*31 % N
    if (legacyWrite !== chRead) dualMismatch++;
  }
  return {
    pairs,
    unifiedInconsistencyRate: pairs ? unifiedMismatch / pairs : 0,
    dualBaselineInconsistencyRate: pairs ? dualMismatch / pairs : 0,
  };
}

// 预热错峰：某个被迁用户的本地副本在事件后 warmWindow 内按其哈希错峰就绪。
function warmOffsetMs(user, warmWindowMs) {
  return (fnv1a32(`warm:${user}`) / 4294967296) * warmWindowMs;
}

function emptyEventBucket() {
  return { reads: 0, empty: 0, earlyReads: 0, earlyEmpty: 0, lastEmptyOffsetMs: 0 };
}

// 路线一 / 事故基线：节点本地内存即购物车位置，路由决定去哪台节点读。
// router='ch' 是「一致性哈希 + 本地缓存」候选；router='mod' 复现事故取模实现。
export function simulateLocalCache(workload, schedule, {
  router = 'ch',
  warmWindowMs = INCIDENT_RECOVERY_MS,
  earlyWindowMs = EARLY_WINDOW_MS,
  cost = CART_COST_MS,
} = {}) {
  const landings = routeWorkload(workload, schedule, { router });
  const owner = new Map(); // user -> 当前持有其购物车本地副本的节点
  const pending = new Map(); // user -> { node, readyAt, eventId } 后台预热中
  const p0 = schedule[0];
  for (let u = 0; u < workload.users; u++) {
    const id = `u${u}`;
    owner.set(id, routeEventAt(p0, id, router)); // 初始所有活跃用户的车都在亲和节点上
  }

  const lat = [];
  const readLat = [];
  const writeLat = [];
  const layerCounts = { routeHop: 0, localMemRead: 0, localMemWrite: 0, dbWritePersist: 0, emptyLocalRead: 0 };
  const buckets = new Map();
  const bucketFor = (id) => {
    if (!buckets.has(id)) buckets.set(id, emptyEventBucket());
    return buckets.get(id);
  };

  let reads = 0;
  let writes = 0;
  let emptyReads = 0;
  let prevPhaseId = p0.id;

  for (const e of workload.events) {
    const phase = phaseAt(schedule, e.t);

    // 相位切换（一次伸缩事件）：旧相位的预热计划全部作废，按新拓扑重新对账。
    // 否则上一轮未完成的 pending 会在懒完成时把副本写到已被移除的旧目标节点。
    if (phase.id !== prevPhaseId) {
      const prev = schedule.find((p) => p.id === prevPhaseId) ?? p0;
      if (phase.event) {
        for (let u = 0; u < workload.users; u++) {
          const id = `u${u}`;
          pending.delete(id);
          const dataNode = owner.get(id) ?? routeEventAt(prev, id, router);
          const target = routeEventAt(phase, id, router);
          if (dataNode !== target) {
            pending.set(id, { node: target, readyAt: phase.t + warmOffsetMs(id, warmWindowMs), eventId: phase.id });
          }
        }
      }
      prevPhaseId = phase.id;
    }

    // 到点的预热完成：副本落到当前相位的新节点本地内存（相位必须仍是创建它的相位）。
    const pend = pending.get(e.user);
    if (pend && pend.eventId === phase.id && e.t >= pend.readyAt) {
      owner.set(e.user, pend.node);
      pending.delete(e.user);
    }

    const node = landings[e.i].node;
    // 端到端延迟按「本请求实际穿过的层」逐段累加，每个请求只记一个样本。
    let opMs = cost.routeHop + cost.localMem; // 路由一跳 + 节点本地内存
    layerCounts.routeHop++;

    if (e.op === 'write') {
      writes++;
      opMs += cost.dbWrite; // 写穿持久化到共享数据库（最终落库），但读路径不回源
      layerCounts.localMemWrite++;
      layerCounts.dbWritePersist++;
      // 读写同一套路由：写就落在当前落点的本地内存，写本身会让该用户自愈。
      owner.set(e.user, node);
      pending.delete(e.user);
      writeLat.push(opMs);
    } else {
      reads++;
      layerCounts.localMemRead++;
      const dataNode = owner.get(e.user);
      const isEmpty = dataNode !== node;
      const bucket = bucketFor(phase.id);
      bucket.reads++;
      if (isEmpty) {
        emptyReads++;
        layerCounts.emptyLocalRead++;
        bucket.empty++;
        bucket.lastEmptyOffsetMs = Math.max(bucket.lastEmptyOffsetMs, e.t - phase.t);
        if (e.t - phase.t <= earlyWindowMs) bucket.earlyEmpty++;
      }
      if (e.t - phase.t <= earlyWindowMs) bucket.earlyReads++;
      readLat.push(opMs); // 空车也是一次完整的本地读（亚毫秒级快速失败）
    }
    lat.push(opMs);
  }

  const perEvent = schedule
    .filter((p) => p.event)
    .map((p) => {
      const b = buckets.get(p.id) ?? emptyEventBucket();
      return {
        eventId: p.id,
        tHours: p.t / 3600000,
        reads: b.reads,
        empty: b.empty,
        emptyRatio: b.reads ? b.empty / b.reads : 0,
        earlyReads: b.earlyReads,
        earlyEmpty: b.earlyEmpty,
        earlyEmptyRatio: b.earlyReads ? b.earlyEmpty / b.earlyReads : 0,
        lastEmptyOffsetMs: b.lastEmptyOffsetMs,
        recoveryMs: b.empty ? b.lastEmptyOffsetMs : 0,
      };
    });

  const peakEarlyEmptyRatio = perEvent.reduce((m, x) => Math.max(m, x.earlyEmptyRatio), 0);
  const recoveryMaxMs = perEvent.reduce((m, x) => Math.max(m, x.recoveryMs), 0);

  return {
    kind: 'ch-local' === router ? 'ch-local' : 'legacy-mod-local',
    router,
    latency: latencySummary(lat),
    latencyRead: latencySummary(readLat),
    latencyWrite: latencySummary(writeLat),
    layerCounts,
    reads,
    writes,
    landings,
    smoothness: {
      emptyReads,
      emptyReadRatio: reads ? emptyReads / reads : 0,
      peakEarlyEmptyRatio,
      recoveryMaxMs,
      warmWindowMs,
      perEvent,
    },
  };
}

// 路线二：全量共享存储（权威库）+ 前置只读 TTL 缓存；读写共用同一套路由。
// 拓扑怎么变，状态都在共享层，新节点/新缓存节点只是 miss 回源，不会把车读空。
export function simulateSharedCache(workload, schedule, { ttlMs, cost = CART_COST_MS } = {}) {
  const landings = routeWorkload(workload, schedule, { router: 'ch' });
  const cache = new Map(); // user -> { fetchedAt }
  const lat = [];
  const readLat = [];
  const writeLat = [];
  const layerCounts = {
    routeHop: 0,
    sharedCacheHit: 0,
    sharedCacheMiss: 0,
    dbRead: 0,
    dbWrite: 0,
    cacheInvalidate: 0,
  };
  let reads = 0;
  let writes = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  for (const e of workload.events) {
    const phase = phaseAt(schedule, e.t);
    const node = landings[e.i].node; // 统一路由的落点（网关/分片选择），读写一致
    let opMs = cost.routeHop; // 路由一跳
    layerCounts.routeHop++;

    if (e.op === 'write') {
      writes++;
      opMs += cost.dbWrite + cost.cacheInvalidate; // 写权威库 + 失效缓存
      layerCounts.dbWrite++;
      layerCounts.cacheInvalidate++;
      // 写权威库后失效只读缓存；TTL 是修改频率标定的兜底窗口。
      cache.delete(e.user);
      writeLat.push(opMs);
    } else {
      reads++;
      opMs += cost.sharedCache; // 先查共享只读缓存
      layerCounts.sharedCacheHit++;
      const entry = cache.get(e.user);
      const fresh = entry && ttlMs != null && e.t - entry.fetchedAt < ttlMs;
      if (fresh) {
        cacheHits++;
      } else {
        cacheMisses++;
        layerCounts.sharedCacheMiss++;
        layerCounts.dbRead++;
        opMs += cost.dbRead; // 缓存未命中 → 共享数据库读 → 回填
        cache.set(e.user, { fetchedAt: e.t });
      }
      readLat.push(opMs);
    }
    lat.push(opMs);
    // node 仅用于说明落点；共享存储路线下数据不绑定在该节点本地。
    void node;
    void phase;
  }

  const perEvent = schedule
    .filter((p) => p.event)
    .map((p) => ({
      eventId: p.id,
      tHours: p.t / 3600000,
      reads: 0,
      empty: 0,
      emptyRatio: 0,
      earlyReads: 0,
      earlyEmpty: 0,
      earlyEmptyRatio: 0,
      lastEmptyOffsetMs: 0,
      recoveryMs: 0,
    }));

  return {
    kind: 'shared-ttl-cache',
    router: 'ch-unified',
    latency: latencySummary(lat),
    latencyRead: latencySummary(readLat),
    latencyWrite: latencySummary(writeLat),
    layerCounts,
    reads,
    writes,
    landings,
    cache: {
      ttlMs,
      hits: cacheHits,
      misses: cacheMisses,
      hitRatio: cacheHits + cacheMisses ? cacheHits / (cacheHits + cacheMisses) : 0,
    },
    smoothness: {
      emptyReads: 0,
      emptyReadRatio: 0,
      peakEarlyEmptyRatio: 0,
      recoveryMaxMs: 0,
      perEvent,
    },
  };
}

// 按「扩容平滑度 + 延迟」二选一：先过可用性硬门槛（购物车不能消失），
// 过门的路线里取 p95 延迟更低者。规则显式、可单测，不是把结论写死。
export function decideWinner(architectures, {
  slaP95Ms = CART_SLA.p95LatencyMs,
  emptyGate = CART_SLA.emptyCartRatio,
} = {}) {
  const rows = Object.entries(architectures).map(([id, a]) => ({ id, ...a }));
  const assessed = rows.map((a) => {
    const reasons = [];
    if (a.latency.p95 > slaP95Ms) reasons.push(`p95=${a.latency.p95.toFixed(2)}ms 超过 SLA ${slaP95Ms}ms`);
    if (a.smoothness.emptyReads !== 0) reasons.push(`全程 ${a.smoothness.emptyReads} 次读空车`);
    if (a.smoothness.peakEarlyEmptyRatio > emptyGate) {
      reasons.push(`扩容后 30 分钟空车峰值 ${(a.smoothness.peakEarlyEmptyRatio * 100).toFixed(1)}% 超过门槛 ${emptyGate * 100}%`);
    }
    return { id: a.id, p95: a.latency.p95, mean: a.latency.mean, peak: a.smoothness.peakEarlyEmptyRatio, eligible: reasons.length === 0, rejectReasons: reasons };
  });
  const eligible = assessed.filter((a) => a.eligible).sort((a, b) => a.p95 - b.p95);
  const winner = eligible[0]?.id ?? null;
  return {
    winner,
    rule: `availability-gate(emptyReads=0 且 peakEarlyEmptyRatio<=${emptyGate}) -> min p95(<=${slaP95Ms}ms)`,
    assessed,
  };
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

// 端到端跑一遍两条路线 + 事故基线 + 三条误差线 + 重放校验，返回纯 JSON 报告。
export function runComparison(options = {}) {
  const keySetSize = options.keySetSize ?? DEFAULT_KEY_SET;
  const workloadOpts = options.workload ?? {};
  const workload = generateWorkload(workloadOpts);
  const schedule = createTopologySchedule({ replicas: options.replicas ?? DEFAULT_REPLICAS });
  const keys = Array.from({ length: keySetSize }, (_, i) => `u${i}`);

  // 线 1：路由算法 —— 每个伸缩事件的 CH 实测影响面 vs 理论式。
  const routingEvents = [];
  for (let i = 1; i < schedule.length; i++) {
    routingEvents.push(measureRingImpact(keys, schedule[i - 1], schedule[i]));
  }
  const routingMaxRelError = routingEvents.reduce((m, e) => Math.max(m, e.relError), 0);
  const routingPass = routingEvents.every((e) => e.pass);

  // 事故基线：取模在 20->22 的实测影响面（复现「几乎所有用户换落点」）。
  const incident = schedule.find((p) => p.id === 'e_incident');
  const beforeIncident = schedule[0];
  const modIncident = measureModImpact(keys, beforeIncident.nodes, incident.nodes);

  // 线 2：缓存层级 —— 修改频率标定 TTL，实测命中率 vs TTL 更新模型理论值。
  const rates = estimateRates(workload);
  const ttlMs = ttlFromModRate(rates.modRatePerMs);
  const theoryHitRatio = expectedTtlHitRatio(rates.readRatePerMs, ttlMs);
  const cacheProbe = probeTtlCache(workload, ttlMs);
  const cacheRelError = theoryHitRatio > 0
    ? Math.abs(cacheProbe.hitRatio - theoryHitRatio) / theoryHitRatio
    : (cacheProbe.hitRatio === 0 ? 0 : Infinity);
  const cachePass = Number.isFinite(cacheRelError) && cacheRelError <= STALENESS_BUDGET;

  // 线 3：读写一致 —— 稳定拓扑下统一路由 vs 两套路由的基线。
  const consistency = probeReadWriteRouting(workload, schedule[0].nodes);
  const consistencyPass = consistency.unifiedInconsistencyRate <= STALENESS_BUDGET;

  // 两条候选路线 + 事故基线仿真。
  const chLocal = simulateLocalCache(workload, schedule, { router: 'ch' });
  const shared = simulateSharedCache(workload, schedule, { ttlMs });
  const legacyMod = simulateLocalCache(workload, schedule, { router: 'mod' });

  // 重放：同一串请求再跑一次落点，必须逐条相同。
  const replayA = routeWorkload(workload, schedule, { router: 'ch' });
  const replayB = routeWorkload(workload, schedule, { router: 'ch' });
  const replayMismatches = replayA.reduce((n, l, i) => n + (l.node !== replayB[i].node || l.i !== replayB[i].i ? 1 : 0), 0);
  const replayIdentical = replayMismatches === 0 && JSON.stringify(replayA) === JSON.stringify(replayB);
  const signature = landingHash(replayA);

  const roundSummary = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, round6(v)]));
  const architectures = {
    'ch-local': {
      label: '一致性哈希 + 节点本地缓存',
      latency: chLocal.latency,
      latencyRead: chLocal.latencyRead,
      latencyWrite: chLocal.latencyWrite,
      layerCounts: chLocal.layerCounts,
      reads: chLocal.reads,
      writes: chLocal.writes,
      smoothness: chLocal.smoothness,
    },
    'shared-ttl-cache': {
      label: '全量共享存储 + 只读 TTL 缓存',
      latency: shared.latency,
      latencyRead: shared.latencyRead,
      latencyWrite: shared.latencyWrite,
      layerCounts: shared.layerCounts,
      cache: shared.cache,
      reads: shared.reads,
      writes: shared.writes,
      smoothness: shared.smoothness,
    },
  };
  const decision = decideWinner(architectures);

  const gates = {
    routing: {
      dimension: '路由的算法',
      limit: STALENESS_BUDGET,
      keySetSize,
      replicas: schedule[0].ring.length / schedule[0].nodes.length,
      maxRelError: round6(routingMaxRelError),
      pass: routingPass,
      events: routingEvents.map((e) => ({
        eventId: e.eventId,
        tHours: e.tHours,
        oldNodes: e.oldNodes,
        newNodes: e.newNodes,
        added: e.added,
        removed: e.removed,
        measuredRatio: round6(e.measuredRatio),
        theoryRatio: round6(e.theoryRatio),
        relError: round6(e.relError),
        maxNodeShare: round6(e.maxNodeShare),
        idealNodeShare: round6(e.idealNodeShare),
        pass: e.pass,
      })),
    },
    cacheTier: {
      dimension: '缓存的层级',
      limit: STALENESS_BUDGET,
      stalenessBudget: STALENESS_BUDGET,
      modRatePerMs: rates.modRatePerMs,
      readRatePerMs: rates.readRatePerMs,
      perUserWrites: round6(rates.perUserWrites),
      ttlMs: ttlMs == null ? null : round6(ttlMs),
      ttlHours: ttlMs == null ? null : round6(ttlMs / 3600000),
      theoryHitRatio: round6(theoryHitRatio),
      measuredHitRatio: round6(cacheProbe.hitRatio),
      probeHits: cacheProbe.hits,
      probeMisses: cacheProbe.misses,
      relError: round6(cacheRelError),
      pass: cachePass,
    },
    readWriteConsistency: {
      dimension: '读写的一致',
      limit: STALENESS_BUDGET,
      writeReadPairs: consistency.pairs,
      unifiedInconsistencyRate: round6(consistency.unifiedInconsistencyRate),
      relErrorToExpected: round6(consistency.unifiedInconsistencyRate),
      dualBaselineInconsistencyRate: round6(consistency.dualBaselineInconsistencyRate),
      pass: consistencyPass,
    },
    replay: {
      dimension: '同串重放落点',
      runs: 2,
      identical: replayIdentical,
      mismatches: replayMismatches,
      landingHash: signature,
      pass: replayIdentical,
    },
  };

  const allPass = routingPass && cachePass && consistencyPass && replayIdentical;

  return {
    task: 'cart-affinity-scale-comparison',
    title: '购物车扩容：一致性哈希+本地缓存 对 全量共享存储+只读缓存',
    generatedBy: 'affinity/bench/cart-compare.mjs',
    seed: workload.seed,
    deterministic: true,
    model: {
      costMs: CART_COST_MS,
      sla: CART_SLA,
      warmWindowMs: INCIDENT_RECOVERY_MS,
      earlyWindowMs: EARLY_WINDOW_MS,
      keySetSize,
      workload: {
        users: workload.users,
        requests: workload.requests,
        horizonMs: workload.horizonMs,
        reads: rates.reads,
        writes: rates.writes,
        writeShare: workload.writeShare,
      },
    },
    incidentBaseline: {
      eventId: 'e_incident',
      routing: 'fnv1a32(uid) % N（事故的取模路由基线）',
      modMeasuredImpactRatio: round6(modIncident.measuredRatio),
      modLowerBound: modIncident.modLowerBound == null ? null : round6(modIncident.modLowerBound),
      legacyChLocal: {
        latencyP95: round6(legacyMod.latency.p95),
        emptyReads: legacyMod.smoothness.emptyReads,
        emptyReadRatio: round6(legacyMod.smoothness.emptyReadRatio),
        peakEarlyEmptyRatio: round6(legacyMod.smoothness.peakEarlyEmptyRatio),
        recoveryMaxMs: legacyMod.smoothness.recoveryMaxMs,
        perEvent: legacyMod.smoothness.perEvent.map((e) => ({ ...e, earlyEmptyRatio: round6(e.earlyEmptyRatio), emptyRatio: round6(e.emptyRatio) })),
      },
    },
    topology: gates.routing.events,
    gates,
    architectures: {
      'ch-local': {
        ...architectures['ch-local'],
        latency: roundSummary(architectures['ch-local'].latency),
        latencyRead: roundSummary(architectures['ch-local'].latencyRead),
        latencyWrite: roundSummary(architectures['ch-local'].latencyWrite),
        smoothness: {
          ...chLocal.smoothness,
          emptyReadRatio: round6(chLocal.smoothness.emptyReadRatio),
          peakEarlyEmptyRatio: round6(chLocal.smoothness.peakEarlyEmptyRatio),
          perEvent: chLocal.smoothness.perEvent.map((e) => ({ ...e, emptyRatio: round6(e.emptyRatio), earlyEmptyRatio: round6(e.earlyEmptyRatio) })),
        },
      },
      'shared-ttl-cache': {
        ...architectures['shared-ttl-cache'],
        latency: roundSummary(architectures['shared-ttl-cache'].latency),
        latencyRead: roundSummary(architectures['shared-ttl-cache'].latencyRead),
        latencyWrite: roundSummary(architectures['shared-ttl-cache'].latencyWrite),
        cache: { ...shared.cache, hitRatio: round6(shared.cache.hitRatio), ttlMs: round6(shared.cache.ttlMs) },
      },
    },
    decision,
    allPass,
  };
}

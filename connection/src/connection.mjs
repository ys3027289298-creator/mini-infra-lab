// 连接复用：空闲回收、最大存活、探测分级、归还/借出校验、上限弹性、借出计数

export function shouldReap(conn, now, policy) {
  const { idleMs = 60000, maxAgeMs = 1800000 } = policy ?? {};
  if (now - conn.lastUsedAt > idleMs) return { reap: true, reason: "idle" };
  if (now - conn.createdAt > maxAgeMs) return { reap: true, reason: "aged" };
  return { reap: false };
}

// 探测分级：可复用连接必须经过一次往返确认；阈值由对端的空闲断开时间折算，
// 留两成保护带吸收「对端断开时间」的估计误差
export function probePolicy({ peerIdleCloseMs = 60000, skipRatio = 0.5, guardRatio = 0.2 } = {}) {
  if (!(peerIdleCloseMs > 0)) throw new Error("peerIdleCloseMs must be > 0");
  return {
    peerIdleCloseMs,
    skipMs: Math.floor(peerIdleCloseMs * skipRatio),
    discardMs: Math.ceil(peerIdleCloseMs * (1 + guardRatio)),
  };
}

// 分级：刚用完的跳过（上一次成功请求本身就是确认），放置过一段的探一次，
// 超过对端空闲断开时间的直接丢弃，不必再花往返
export function idleTier(idleMs, policy) {
  if (idleMs <= policy.skipMs) return "skip";
  if (idleMs <= policy.discardMs) return "probe";
  return "discard";
}

// 两段连接各有一条池：客户端→服务端、服务端→数据库；数据库那层对端断开更早，
// 阈值按各自的值单独配，不能共用一套
export function layerPolicies({ clientPeerIdleCloseMs = 60000, dbPeerIdleCloseMs = 10000 } = {}) {
  return {
    client: probePolicy({ peerIdleCloseMs: clientPeerIdleCloseMs }),
    db: probePolicy({ peerIdleCloseMs: dbPeerIdleCloseMs }),
  };
}

// 归还：坏连接不能再放回池子；空闲跨过阈值时必须探测，探测不过或无法探测都丢弃。
// lastUsedAt 是最后一次读写确认的时刻，归还时正常请求的 idle 接近 0，直接跳过探测。
export function release(pool, conn, ok, { now, policy, prober } = {}) {
  if (!ok) return { pool, discarded: true, probed: false, reason: "failed" };
  const t = now ?? conn.lastUsedAt ?? 0;
  if (!policy) {
    return { pool: [...pool, { ...conn, lastUsedAt: t }], discarded: false, probed: false, reason: "skip" };
  }
  const tier = idleTier(t - (conn.lastUsedAt ?? t), policy);
  if (tier === "discard") return { pool, discarded: true, probed: false, reason: "stale" };
  if (tier === "probe") {
    if (typeof prober !== "function") return { pool, discarded: true, probed: false, reason: "unverified" };
    if (!prober(conn)) return { pool, discarded: true, probed: true, reason: "probe_failed" };
  }
  return { pool: [...pool, { ...conn, lastUsedAt: t }], discarded: false, probed: tier === "probe", reason: tier };
}

// 借出：按最久未用优先（LRU）取，平手按 id 升序，保证同一批连接重放两次得到同样的借出结果。
// 空闲跨过阈值的必须先探测，探测失败就丢掉再取下一个。
export function borrow(pool, { now = 0, policy, prober, idOf = (c) => c.id } = {}) {
  const left = [...pool];
  const discarded = [];
  let probes = 0;
  while (left.length) {
    const key = (c) => c.lastUsedAt ?? -Infinity;
    let idx = 0;
    for (let i = 1; i < left.length; i++) {
      if (key(left[i]) < key(left[idx]) || (key(left[i]) === key(left[idx]) && idOf(left[i]) < idOf(left[idx]))) idx = i;
    }
    const cand = left[idx];
    left.splice(idx, 1);
    if (!policy) return { conn: cand, pool: left, discarded, probes, reason: "no_policy" };
    const tier = idleTier(now - (cand.lastUsedAt ?? now), policy);
    if (tier === "discard") {
      discarded.push({ id: idOf(cand), reason: "stale" });
      continue;
    }
    if (tier === "probe") {
      probes++;
      if (typeof prober !== "function") {
        discarded.push({ id: idOf(cand), reason: "unverified" });
        continue;
      }
      if (!prober(cand)) {
        discarded.push({ id: idOf(cand), reason: "probe_failed" });
        continue;
      }
    }
    return { conn: cand, pool: left, discarded, probes, reason: tier };
  }
  return { conn: null, pool: left, discarded, probes, reason: "empty" };
}

// 上限：池子满时归还的连接要丢弃，不然池子会无限长
export function admit(pool, conn, max) {
  if (pool.length >= max) return { pool, dropped: true, reason: "pool_full" };
  return { pool: [...pool, conn], dropped: false };
}

// 弹性范围：上限可以浮动，但封顶由下游能承受的连接数决定
export function elasticRange({ min = 1, configuredMax = Infinity, downstreamMax = Infinity } = {}) {
  const max = Math.min(configuredMax, downstreamMax);
  return { min: Math.min(min, max), max };
}

// 自适应当前上限：按并发（在借 + 排队）加余量算，固定值会把排队时间算进请求耗时
export function targetCap({ active = 0, queued = 0, min = 1, configuredMax = Infinity, downstreamMax = Infinity, headroom = 0.25 } = {}) {
  const range = elasticRange({ min, configuredMax, downstreamMax });
  if (range.max <= 0) return 0;
  const want = Math.ceil((active + queued) * (1 + headroom));
  return Math.max(range.min, Math.min(range.max, want));
}

// 探测时机：归还时探测发现早、坏连接存活为 0，但每次归还都要往返（探测率 1）；
// 借出时探测只探放置过一段的那部分（探测率 = 空闲占比），代价是坏连接在池里多存活一段。
// 两条指标：请求路径延迟、坏连接存活时间，再加一条探测率的开销。
export function strategyCost(strategy, { rttMs = 1, probeRate = 1, poolIdleMs = 0 } = {}) {
  const rate = Math.min(1, Math.max(0, probeRate));
  if (strategy === "release") {
    return { strategy, userLatencyMs: 0, probePerCheckout: 1, badSurvivalMs: 0 };
  }
  if (strategy === "borrow") {
    return { strategy, userLatencyMs: rttMs, probePerCheckout: rate, badSurvivalMs: poolIdleMs };
  }
  throw new Error(`unknown strategy: ${strategy}`);
}

// 两条指标各算一遍：请求路径延迟、坏连接存活时间不超过预算，且探测开销可接受，才选借出时探测
export function chooseProbeTiming({
  rttMs = 1, probeRate = 1, poolIdleMs = 0,
  maxUserLatencyMs = Infinity, maxBadSurvivalMs = Infinity, maxProbePerCheckout = Infinity,
} = {}) {
  const releaseCost = strategyCost("release", { rttMs, probeRate, poolIdleMs });
  const borrowCost = strategyCost("borrow", { rttMs, probeRate, poolIdleMs });
  const fits = (c) =>
    c.userLatencyMs <= maxUserLatencyMs &&
    c.badSurvivalMs <= maxBadSurvivalMs &&
    c.probePerCheckout <= maxProbePerCheckout;
  const borrowOk = fits(borrowCost);
  const releaseOk = fits(releaseCost);
  return { strategy: borrowOk ? "borrow" : "release", ok: borrowOk || releaseOk, release: releaseCost, borrow: borrowCost };
}

// 统计：借出与空闲之和应当等于创建总数，对不上就是泄漏
export function consistent(created, inUse, idle) {
  return { ok: created === inUse + idle, created, inUse, idle, diff: created - inUse - idle };
}

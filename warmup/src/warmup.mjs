// 缓存预热与击穿防护。
// 问题：零点开抢正好是冷启动，缓存里没有热点，请求全部穿透到数据库。
// 对策：活动前用最近的访问分布（活动前的浏览数据即可）识别热点，提前把热点数据加载进去；
// 预热要卡在活动开始前完成。同一个键过期时大量请求同时回源叫缓存击穿，
// 用互斥锁（部分请求等待）或逻辑过期（返回旧值、单个刷新者回源）解决。

// 相对误差（口径同 distribution）
export function relativeError(estimated, actual) {
  if (actual === 0) return estimated === 0 ? 0 : Infinity;
  return Math.abs(estimated - actual) / Math.abs(actual);
}

// 热点排序：按访问量降序；访问量相同按键名字典序，保证同一份数据每次排序结果一致
export function rankHotspots(access, { topN = Infinity, minShare = 0 } = {}) {
  const rows = (Array.isArray(access)
    ? access.map((r) => ({ key: r.key ?? r.name, count: r.count ?? r.requests ?? r.views ?? 0 }))
    : Object.entries(access).map(([key, count]) => ({ key, count })))
    .map((r) => ({ key: String(r.key), count: r.count }))
    .filter((r) => r.count > 0)
    .sort((a, b) => (b.count - a.count) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const total = rows.reduce((a, r) => a + r.count, 0);
  let cumulative = 0;
  const ranked = rows.map((r) => {
    const share = total > 0 ? r.count / total : 0;
    cumulative += share;
    return { key: r.key, count: r.count, share, cumulativeShare: cumulative };
  });
  const limited = Number.isFinite(topN) ? ranked.slice(0, topN) : ranked;
  return limited.filter((r) => r.share >= minShare);
}

// 热点覆盖：用预测热点集（如活动前浏览选出）去对零点真实访问，
// 返回覆盖率与漏到长尾的份额。盯住项要求识别误差不超过两成，即 missShare <= 0.2。
export function hotspotCoverage(predictedKeys, actualAccess) {
  const actualRows = Array.isArray(actualAccess)
    ? actualAccess.map((r) => [String(r.key ?? r.name), r.count ?? r.requests ?? 0])
    : Object.entries(actualAccess).map(([k, v]) => [String(k), v]);
  const actual = Object.fromEntries(actualRows);
  const total = Object.values(actual).reduce((a, c) => a + c, 0);
  if (total === 0) return { coverage: 0, missShare: 1, coveredCount: 0, total: 0 };
  const predicted = new Set(predictedKeys.map(String));
  const coveredCount = Object.entries(actual)
    .filter(([key]) => predicted.has(key))
    .reduce((a, [, count]) => a + count, 0);
  const coverage = coveredCount / total;
  return { coverage, missShare: 1 - coverage, coveredCount, total };
}

// 预热工时估算：
// - 等成本键：n 个键、每个 loadMsPerKey、concurrency 个加载槽，按批算
// - 不等成本：给 costs 数组，按确定性贪心把每个键分派到当前最早空闲的槽
export function warmupDuration({ keys, costs, loadMsPerKey = 20, concurrency = 4 } = {}) {
  if (!(concurrency > 0)) throw new Error('concurrency must be positive');
  if (costs) {
    const slots = new Array(concurrency).fill(0);
    for (const cost of costs) {
      let i = 0;
      for (let j = 1; j < slots.length; j++) if (slots[j] < slots[i]) i = j;
      slots[i] += cost;
    }
    return Math.max(...slots);
  }
  const n = Array.isArray(keys) ? keys.length : 0;
  return Math.ceil(n / concurrency) * loadMsPerKey;
}

// 预热时机判定：以实测耗时为准判断能否在活动开始前完成并留 marginMs 余量；
// 同时核对「估计耗时 vs 实测耗时」的误差不超过 tolerance（两成）。
export function warmupTiming({
  eventAtMs,
  startAtMs,
  estimatedDurationMs,
  actualDurationMs,
  marginMs = 0,
  tolerance = 0.2,
}) {
  const estimatedFinishAt = startAtMs + estimatedDurationMs;
  const actualFinishAt = startAtMs + actualDurationMs;
  const latestStartAt = eventAtMs - actualDurationMs - marginMs;
  const durationError = relativeError(estimatedDurationMs, actualDurationMs);
  const ready = actualFinishAt + marginMs <= eventAtMs;
  const withinTolerance = durationError <= tolerance;
  return {
    estimatedFinishAt,
    actualFinishAt,
    latestStartAt,
    slackMs: eventAtMs - actualFinishAt - marginMs,
    durationError,
    ready,
    withinTolerance,
    ok: ready && withinTolerance,
  };
}

// 冷启动穿透：warmedShare 是预热覆盖的访问份额，其余请求在开抢瞬间全部回源
export function penetration({ totalRequests, warmedShare }) {
  if (warmedShare < 0 || warmedShare > 1) throw new Error('warmedShare must be in [0,1]');
  const missShare = 1 - warmedShare;
  return { missShare, penetratingRequests: Math.round(totalRequests * missShare) };
}

// 击穿防护一：互斥锁（键级）。同一键过期时第一个调用者成为 leader 负责回源，
// 其余调用者拿到 wait=true 等待；释放后等待者再读缓存。代价是部分请求等待。
export function createKeyLocks() {
  const locks = new Map();
  return {
    acquire(key) {
      const k = String(key);
      const cur = locks.get(k);
      if (!cur) {
        locks.set(k, { held: true, waiters: 0 });
        return { leader: true, wait: false, waiters: 0 };
      }
      cur.waiters += 1;
      return { leader: false, wait: true, waiters: cur.waiters };
    },
    release(key) {
      const k = String(key);
      const cur = locks.get(k);
      if (!cur) return { released: false, waitersNotified: 0 };
      locks.delete(k);
      return { released: true, waitersNotified: cur.waiters };
    },
    held(key) { return locks.has(String(key)); },
    waiters(key) { return locks.get(String(key))?.waiters ?? 0; },
  };
}

// 击穿防护二：逻辑过期。条目带 freshUntil（逻辑过期）与 hardExpiresAt（物理过期）。
// 逻辑过期后物理未过期：返回旧值；若当前没有刷新在途，本请求负责触发一次异步回源。
// 代价是用户短暂读到旧数据，但请求不等待。
export function readLogical(entry, nowMs, { refreshInFlight = false } = {}) {
  if (!entry) return { action: 'miss', value: null, refresh: false };
  if (nowMs < entry.freshUntil) return { action: 'fresh', value: entry.value, refresh: false };
  if (nowMs < entry.hardExpiresAt) {
    return refreshInFlight
      ? { action: 'serve_stale', value: entry.value, refresh: false }
      : { action: 'serve_stale_refresh', value: entry.value, refresh: true };
  }
  return { action: 'expired_miss', value: null, refresh: false };
}

// 两种击穿策略的代价对照，供方案选型：互斥有等待、不返回旧值；逻辑过期零等待、短暂旧值
export function breakdownTradeoff({ keyCount, followersPerReload, reloadMs, strategy }) {
  if (strategy === 'mutex') {
    return {
      strategy,
      reloads: keyCount,
      waitersPerKey: followersPerReload,
      maxWaitMs: reloadMs,
      servesStale: false,
    };
  }
  if (strategy === 'logical') {
    return {
      strategy,
      reloads: keyCount,
      waitersPerKey: 0,
      maxWaitMs: 0,
      servesStale: true,
      staleWindowMs: reloadMs,
    };
  }
  throw new Error('strategy must be "mutex" or "logical"');
}

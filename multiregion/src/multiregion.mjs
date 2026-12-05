
// 地域路由：三层判定——驻留 > 一致性 > 就近。
// 读：强一致的回主区域（实体的主副本区域），其余才按就近，且要过滞后预算；
// 写：按实体标识粘到同一区域，跨步骤的整条链路沿用第一步的区域；
// 驻留：按数据分类（来源 + 用途）匹配，先于就近生效。
// 回放全部用整数毫秒和确定性哈希，同一串请求重放两次得到同样的区域与版本。

export const PRIORITY = { residency: 100, consistency: 50, proximity: 10 };

// 数据分类：由数据从哪来、用来干什么定，不看用户是谁
export function classify({ origin, purpose } = {}) {
  if (!origin || !purpose) return null;
  return `${origin}/${purpose}`;
}

// 驻留规则：命中分类且目标区域不在 allow 里就拒绝。
// 返回优先级，便于和就近（10）区分：冲突时驻留永远先判。
export function residencyGate(classification, targetRegion, rules = []) {
  for (const rule of rules) {
    if (!rule.match(classification)) continue;
    if (!rule.allow.includes(targetRegion)) {
      return { allow: false, reason: 'residency', priority: PRIORITY.residency, rule: rule.name ?? null };
    }
  }
  return { allow: true, priority: PRIORITY.proximity, rule: null };
}

// 某类数据允许落在的区域：逐条规则取交集，而不是命中一条就放行
export function allowedRegions(classification, regions = [], rules = []) {
  return regions.filter((r) => residencyGate(classification, r, rules).allow);
}

// FNV-1a：同一实体跨进程、跨重启都落到同一个区域
export function hashKey(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

// 写粘性：实体标识决定区域，和用户当前所在地无关
export function stickyRegion(entityId, regions = []) {
  if (!regions.length) return null;
  const names = [...regions].sort();
  return names[hashKey(String(entityId)) % names.length];
}

// 就近候选：按 RTT 取最近的健康区域，同耗时按名字定序保证可复现
export function nearestRegion(clientRegion, regions = [], cluster = {}, { healthyOnly = true } = {}) {
  const bad = new Set(cluster.unhealthy ?? []);
  const list = regions.filter((r) => !healthyOnly || !bad.has(r));
  if (!list.length) return null;
  let best = null;
  let bestRtt = Infinity;
  for (const r of list) {
    const v = cluster.rtt?.[clientRegion]?.[r] ?? cluster.defaultRttMs ?? 100;
    if (v < bestRtt || (v === bestRtt && (best === null || r < best))) {
      best = r;
      bestRtt = v;
    }
  }
  return best;
}

// 就近读的判定条件：本地读的 RTT 不超过主区域的一个比例，且没有额外滞后。
// 滞后预算的意思是「跨区读能容忍数据旧多少」，只在同一版本的写之间才有意义；
// 读己之写直接按版本判定，不走滞后预算。
export const NEARNESS = { ratio: 0.6 };

// 读路由：驻留先把可落地区域裁掉；强一致只回主副本区域；
// 其余在允许集合里按「就近延迟判定 + 滞后预算 + 读己之写」挑就近。
// req.primary 是该实体的主副本区域（主区域），由写粘性决定。
export function routeRead(req = {}, cluster = {}) {
  const { classification, consistency = 'eventual', clientRegion, primary, minVersion = 0 } = req;
  const regions = cluster.regions ?? [];
  const rules = cluster.residency ?? [];
  const allowed = allowedRegions(classification, regions, rules);
  const gate = residencyGate(classification, clientRegion, rules);
  const base = {
    allowed,
    allowedLocal: gate.allow,
    residencyBlocked: !gate.allow,
    priority: gate.allow ? PRIORITY.consistency : PRIORITY.residency,
  };

  if (!allowed.length) return { ok: false, reason: 'residency', ...base };
  if (!primary || !allowed.includes(primary)) {
    return { ok: false, reason: 'residency', attempted: primary ?? null, ...base };
  }

  const bad = new Set(cluster.unhealthy ?? []);
  const healthy = allowed.filter((r) => !bad.has(r));
  const rtt = (r) => cluster.rtt?.[clientRegion]?.[r] ?? cluster.defaultRttMs ?? 100;
  const lag = (r) => (cluster.lag ? cluster.lag(r, req) : 0);
  const seenAt = (r) => (cluster.versionAt ? cluster.versionAt(r, req) : Infinity);

  // 强一致：不管远近，只认主区域，副本滞后多少都不影响
  if (consistency === 'strong') {
    return { ok: true, region: primary, via: 'primary', lagMs: 0, priority: PRIORITY.consistency, ...base };
  }

  // 已经在主区域：本地就是最新的，没有跨区的必要
  if (clientRegion === primary && healthy.includes(primary)) {
    return { ok: true, region: primary, via: 'primary', lagMs: 0, priority: PRIORITY.consistency, ...base };
  }

  // 读己之写用版本判定，不用滞后预算：一笔刚写完（滞后 0）的读在预算内，
  // 但近区根本还没有那个版本，预算判定会放它过去，版本判定才拦得住。
  const rywBlocks = (r) => minVersion > 0 && seenAt(r) < minVersion;
  const budgetBlocks = (r) => minVersion === 0 && cluster.lagBudgetMs !== undefined
    && cluster.lagBudgetMs !== Infinity && lag(r) > cluster.lagBudgetMs;

  let best = null;
  for (const r of healthy) {
    if (r === primary) continue;
    // 读己之写：看不到自己刚写版本的区域不能选
    if (rywBlocks(r)) continue;
    // 数据新旧是另一个目标：滞后超预算就不算「就近可用」
    if (budgetBlocks(r)) continue;
    // 就近的意义是延迟：本地相对主区域的 RTT 要明显更低才值得跨区读
    const ratio = rtt(r) / rtt(primary);
    if (!(ratio <= (cluster.nearnessRatio ?? NEARNESS.ratio))) continue;
    if (!best || rtt(r) < rtt(best) || (rtt(r) === rtt(best) && r < best)) best = r;
  }
  if (best) {
    return { ok: true, region: best, via: 'near', lagMs: lag(best), priority: PRIORITY.proximity, ...base };
  }
  // 近区都被挡掉时回主区域：数据一定最新，只是牺牲了就近这个目标
  return { ok: true, region: primary, via: 'primary', lagMs: 0, priority: PRIORITY.consistency, ...base };
}

// 写路由：按实体标识粘到区域；多步骤链路必须带第一步定下的区域。
// 粘的依据是 entityId，不是请求方当前所在区域——出差用户的写也要回到实体自家的区域。
export function routeWrite(req = {}, cluster = {}) {
  const { classification, entity = null, chainId = null, step = 1, pinnedRegion = null } = req;
  const entityId = req.entityId ?? entity;
  if (!entityId) return { ok: false, reason: 'no_entity' };
  const regions = cluster.regions ?? [];
  const rules = cluster.residency ?? [];
  const allowed = allowedRegions(classification, regions, rules);
  if (!allowed.length) return { ok: false, reason: 'residency', allowed };
  if (step > 1 && !pinnedRegion) return { ok: false, reason: 'chain_unpinned', entityId, chainId };
  const home = pinnedRegion ?? (cluster.homeFor ? cluster.homeFor(entityId, allowed) : stickyRegion(entityId, allowed));
  if (!allowed.includes(home)) return { ok: false, reason: 'residency', attempted: home, allowed };
  return { ok: true, region: home, entityId, chainId, step, pinned: step > 1 };
}

// 整条链路一次算完：第一步定区域，后续每步沿用，不按当步用户所在地重算
export function routeChain(steps = [], cluster = {}) {
  const out = [];
  let pin = null;
  for (let i = 0; i < steps.length; i++) {
    const r = routeWrite({ ...steps[i], step: i + 1, pinnedRegion: pin }, cluster);
    if (!r.ok) return { ok: false, reason: r.reason, region: pin, steps: out };
    pin = r.region;
    out.push(r);
  }
  return { ok: true, region: pin, steps: out };
}

// 两种跨区域同步的对照：强同步把写延迟换成零滞后，
// 异步复制 + 读己之写把延迟留在本地，代价是读要先钉在写区域直到复制到达。
export function syncPlan(mode, { crossRegionRttMs = 90, replDelayMs = 200, processMs = 5 } = {}) {
  if (mode === 'sync') {
    return {
      mode,
      writeLatencyMs: processMs + crossRegionRttMs,
      maxStalenessMs: 0,
      readYourWrites: true,
      note: '写等对端确认；读在任何区域都能看到最新版本，代价是每次跨区写多一个 RTT',
    };
  }
  if (mode === 'async-ryw') {
    return {
      mode,
      writeLatencyMs: processMs,
      maxStalenessMs: replDelayMs,
      readYourWrites: 'pin-to-write-region-until-replicated',
      note: '写本地落盘即返回；读己之写期间把读钉在写区域，复制完成后才允许就近',
    };
  }
  return null;
}

// 回放：requests 按 at 排序，写按实体累加版本，各区域按复制延迟看到不同版本。
// 不用随机数：同一串请求两次回放，区域与版本逐字段相同。
export function replay(requests = [], cluster = {}, { mode = 'async' } = {}) {
  const regions = cluster.regions ?? [];
  const rules = cluster.residency ?? [];
  const delayOf = (home, target) => {
    if (mode === 'sync') return 0; // 强同步：写完即全网可见
    if (target === home) return 0;
    return cluster.replDelay?.[target] ?? cluster.defaultReplDelayMs ?? 200;
  };

  const log = new Map(); // entity -> [{ version, at, home }]
  const versionAt = (entity, region, now) => {
    let v = 0;
    for (const w of log.get(entity) ?? []) {
      if (region === w.home || now >= w.at + delayOf(w.home, region)) v = Math.max(v, w.version);
    }
    return v;
  };
  const stalenessAt = (entity, region, now) => {
    const ws = log.get(entity) ?? [];
    const last = ws.at(-1);
    if (!last || region === last.home) return 0;
    if (now >= last.at + delayOf(last.home, region)) return 0;
    return now - last.at; // 缺的那笔写有多旧，就是这次读的滞后
  };
  const homeOf = (entity, classification) => {
    const ws = log.get(entity);
    if (ws?.length) return ws.at(-1).home;
    const allowed = allowedRegions(classification, regions, rules);
    return cluster.homeFor ? cluster.homeFor(entity, allowed) : stickyRegion(entity, allowed);
  };

  const chains = new Map(); // chainId -> region
  const chainSeen = new Map(); // chainId -> { steps, regions:Set }
  const sessions = new Map(); // user -> { entity, version }
  const counters = new Map();
  const results = [];
  const metrics = {
    reads: 0, writes: 0, strong: 0, nearOffered: 0, nearServed: 0,
    residencyConflicts: 0, residencyResolved: 0, residencyViolations: 0,
    stale: 0, chains: 0, chainSticky: 0, chainSteps: 0, chainViolations: 0,
    rywChecked: 0, rywOk: 0, violations: 0,
  };

  const ordered = requests
    .map((r, i) => ({ ...r, _i: i }))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a._i - b._i);

  for (const req of ordered) {
    const now = req.at ?? 0;
    const classification = req.classification ?? classify(req.data) ?? 'unknown/unknown';
    const allowed = allowedRegions(classification, regions, rules);

    if (req.type === 'write') {
      metrics.writes++;
      let region;
      let pinned = false;
      if (req.chainId) {
        if (req.step > 1) {
          if (!chains.has(req.chainId)) {
            metrics.violations++;
            results.push({ at: now, type: 'write', entity: req.entity, region: null, version: 0, chainId: req.chainId, step: req.step, ok: false, reason: 'chain_unpinned' });
            continue;
          }
          region = chains.get(req.chainId);
          pinned = true;
        } else {
          region = homeOf(req.entity, classification);
        }
        if (!chains.has(req.chainId)) chains.set(req.chainId, region);
        const seen = chainSeen.get(req.chainId) ?? { steps: 0, regions: new Set() };
        seen.steps++;
        seen.regions.add(region);
        chainSeen.set(req.chainId, seen);
        metrics.chainSteps++;
      } else {
        region = homeOf(req.entity, classification);
      }

      if (!allowed.includes(region)) {
        metrics.residencyViolations++;
        results.push({ at: now, type: 'write', entity: req.entity, region: null, version: 0, chainId: req.chainId ?? null, step: req.step ?? null, ok: false, reason: 'residency' });
        continue;
      }

      const version = (counters.get(req.entity) ?? 0) + 1;
      counters.set(req.entity, version);
      const ws = log.get(req.entity) ?? [];
      ws.push({ version, at: now, home: region });
      log.set(req.entity, ws);
      if (req.user) sessions.set(req.user, { entity: req.entity, version });
      results.push({ at: now, type: 'write', entity: req.entity, region, version, chainId: req.chainId ?? null, step: req.step ?? null, pinned, ok: true });
      continue;
    }

    metrics.reads++;
    const home = homeOf(req.entity, classification);
    // 读己之写：只有本会话在本实体上写过，才需要钉住版本
    const wrote = mode === 'async-ryw' && req.user ? sessions.get(req.user) : null;
    const minVersion = wrote && wrote.entity === req.entity ? wrote.version : 0;

    const ctx = {
      ...cluster,
      regions,
      residency: rules,
      lag: (r) => stalenessAt(req.entity, r, now),
      versionAt: (r) => versionAt(req.entity, r, now),
    };
    const route = routeRead({
      classification,
      consistency: req.consistency ?? 'eventual',
      clientRegion: req.clientRegion,
      primary: home,
      minVersion,
      entityId: req.entity,
    }, ctx);

    const seen = route.ok ? versionAt(req.entity, route.region, now) : 0;
    const leaderVersion = versionAt(req.entity, home, now);

    const nearest = nearestRegion(req.clientRegion, regions, ctx);
    const conflict = nearest !== null && !allowed.includes(nearest);
    if (conflict) {
      metrics.residencyConflicts++;
      if (route.ok && allowed.includes(route.region)) metrics.residencyResolved++;
      else metrics.residencyViolations++;
    }
    if (!route.ok || !allowed.includes(route.region)) metrics.violations++;

    const consistency = req.consistency ?? 'eventual';
    if (consistency === 'strong') metrics.strong++;
    // 就近占比只看「本来可以就近」的读：驻留改道、回主区域、读己之写钉住都不进分母
    if (consistency !== 'strong' && minVersion === 0 && !conflict && req.clientRegion !== home) {
      metrics.nearOffered++;
      if (route.via === 'near') metrics.nearServed++;
    }
    if (seen < leaderVersion) metrics.stale++;
    if (minVersion > 0) {
      metrics.rywChecked++;
      if (seen >= minVersion) metrics.rywOk++;
    }

    results.push({
      at: now, type: 'read', entity: req.entity,
      region: route.ok ? route.region : null,
      version: seen, via: route.via ?? null,
      consistency, lagMs: route.lagMs ?? 0,
      ok: route.ok, reason: route.reason ?? null,
    });
  }

  for (const [id, seen] of chainSeen) {
    if (seen.steps < 2) continue;
    metrics.chains++;
    if (seen.regions.size === 1) metrics.chainSticky++;
    else metrics.chainViolations++;
  }

  const finalVersions = {};
  for (const [entity, version] of [...counters].sort(([a], [b]) => a.localeCompare(b))) finalVersions[entity] = version;

  return { results, metrics, finalVersions };
}

// 就近读的解析预测：假设读均匀落在两次写之间。
// 相位 ≤ 预算（缺的写还足够新）或 ≥ 复制延迟（已经复制到）时可就近，
// 两者重叠时取并集，所以比例 = 预算/写间隔 + (写间隔-复制延迟)/写间隔。
export function predictNearShare({ writeIntervalMs, replDelayMs = 200, stalenessBudgetMs = 50 } = {}) {
  if (!(writeIntervalMs > 0)) return 0;
  const byBudget = Math.min(1, Math.max(0, stalenessBudgetMs / writeIntervalMs));
  const byReplicated = Math.max(0, (writeIntervalMs - replDelayMs) / writeIntervalMs);
  return Math.min(1, byBudget + byReplicated);
}

// 与 incident/faultsim 相同的口径：预测与实测偏差不超过两成
export function withinTolerance(predicted, actual, tol = 0.2) {
  if (!(predicted >= 0) || !(actual >= 0)) return null;
  if (predicted === 0) return actual === 0;
  return Math.abs(actual - predicted) / predicted <= tol;
}

// 三个结论 + 两遍回放的确定性校验，一次性给出
export function conclusions({ requests, cluster, rywRequests = null, tolerance = 0.2 } = {}) {
  const first = replay(requests, cluster, { mode: 'async' });
  const again = replay(requests, cluster, { mode: 'async' });
  const m = first.metrics;
  const observed = {
    nearShare: m.nearOffered ? m.nearServed / m.nearOffered : 0,
    chainSticky: m.chains ? m.chainSticky / m.chains : 0,
    residencyResolved: m.residencyConflicts ? m.residencyResolved / m.residencyConflicts : 0,
    staleShare: m.reads ? m.stale / m.reads : 0,
  };
  const predicted = {
    nearShare: predictNearShare({
      writeIntervalMs: cluster.sim?.writeIntervalMs ?? cluster.sim?.writeInterval,
      replDelayMs: cluster.sim?.replDelayMs ?? cluster.replDelay?.[cluster.sim?.targetRegion] ?? 200,
      stalenessBudgetMs: cluster.lagBudgetMs ?? 50,
    }),
    // 写粘性与驻留优先级是规则本身的不变量，不是估计值
    chainSticky: 1,
    residencyResolved: 1,
  };
  const ryw = rywRequests ? replay(rywRequests, cluster, { mode: 'async-ryw' }) : null;
  const noRyw = rywRequests ? replay(rywRequests, cluster, { mode: 'async' }) : null;
  const deterministic = JSON.stringify(first.results) === JSON.stringify(again.results)
    && JSON.stringify(first.finalVersions) === JSON.stringify(again.finalVersions);

  const checks = {
    nearness: m.nearOffered > 0 && withinTolerance(predicted.nearShare, observed.nearShare, tolerance),
    stickiness: m.chains === 0 || withinTolerance(1, observed.chainSticky, tolerance),
    residency: m.residencyConflicts === 0 || withinTolerance(1, observed.residencyResolved, tolerance),
    deterministic,
    readYourWrites: ryw ? (ryw.metrics.rywChecked === 0 || ryw.metrics.rywOk === ryw.metrics.rywChecked) : true,
  };

  return {
    predicted, observed, metrics: m,
    finalVersions: first.finalVersions,
    results: first.results,
    ryw: ryw ? { metrics: ryw.metrics, results: ryw.results } : null,
    noRyw: noRyw ? { metrics: noRyw.metrics, results: noRyw.results } : null,
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

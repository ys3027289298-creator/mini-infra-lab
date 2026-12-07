
// 仲裁：多数派计算、读写法定人数、可用性判定
export function majority(total) {
  return Math.floor(total / 2) + 1;
}

// 法定人数：读加写要大于总数，否则可能读到旧值
export function quorum(total, { read = null, write = null } = {}) {
  const r = read ?? majority(total);
  const w = write ?? majority(total);
  return { read: r, write: w, safe: r + w > total, total };
}

// 可用：存活的副本数够不够组成仲裁
export function available(alive, total) {
  const need = majority(total);
  return { available: alive >= need, need, alive, total };
}

// 选主：多数派认同的那个才能当主，票数相同按 id 保证确定性
// total 传集群规模，threshold 可传配置里派生好的阈值（两者都给时以 threshold 为准）。
// 两者都省略时沿用旧行为（按收到的票数和算），只为兼容旧调用；
// 生产调用必须显式传其中一个，否则 7 节点里收到 3 票也会被当成多数派。
export function elect(votes, { total = null, threshold = null } = {}) {
  const sorted = Object.entries(votes).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
  if (!sorted.length) return null;
  const totalVotes = Object.values(votes).reduce((a, b) => a + b, 0);
  const need = threshold ?? majority(total ?? totalVotes);
  return { leader: sorted[0][0], votes: sorted[0][1], need, quorum: sorted[0][1] >= need };
}

// ---- 集群仲裁：阈值派生、仲裁位置、配置一致性 ----
// 变更记录把规模从 5 改成 7，阈值仍写 3。5 的多数派是 3，7 的是 4。
// 写死的 3 在 7 节点里只占 3/7：任一机房出事，两边都可能各凑 3 票选出主。
// 阈值不能写死，要由规模算出来，服务端启动时按节点列表算一次。

// 两张表合成一份配置：规模在一张，阈值在另一张。阈值缺省就按规模派生；
// 阈值存在但与派生值不一致，说明只改了其中一张表，拒绝启动。
// 节点列表从注册中心拉，规模、节点数、节点 id 三者要对得上。
export function loadClusterConfig(input = {}) {
  const cluster = input.cluster ?? {};
  const table = input.quorum ?? {};
  const registryNodes = input.registryNodes ?? null;
  const heartbeatMs = input.heartbeatMs ?? cluster.heartbeatMs ?? 50;
  const rawNodes = registryNodes ?? cluster.nodes ?? [];
  const ids = rawNodes
    .map((n) => (typeof n === 'string' ? n : n?.id))
    .filter((id) => id !== undefined && id !== null && id !== '');
  const size = cluster.size ?? ids.length;
  const issues = [];

  if (!Number.isInteger(size) || size < 1) issues.push('size_invalid');
  if (rawNodes.length !== ids.length) issues.push('node_id_missing');
  if (ids.length !== size) issues.push('size_nodes_mismatch');
  if (new Set(ids).size !== ids.length) issues.push('duplicate_node');
  if (registryNodes && cluster.nodes) {
    const a = [...ids].sort().join('\u0000');
    const b = [...cluster.nodes.map((n) => (typeof n === 'string' ? n : n?.id))].sort().join('\u0000');
    if (a !== b) issues.push('nodes_source_mismatch');
  }
  if (!(heartbeatMs > 0)) issues.push('heartbeat_invalid');

  const derived = Number.isInteger(size) && size > 0 ? majority(size) : null;
  const declared = table.threshold ?? null;
  if (declared !== null && declared !== derived) issues.push('threshold_mismatch');

  if (issues.length) return { ok: false, issues, refuse: true, derived, declared };
  return {
    ok: true,
    issues: [],
    config: Object.freeze({
      size,
      threshold: derived,
      nodes: Object.freeze(ids),
      heartbeatMs,
      rttLimitMs: heartbeatMs / 3,
    }),
  };
}

// 启动入口：校验不过就不启动，不要等到选举那一刻才发现票数不对。
export function bootCluster(input = {}) {
  const checked = loadClusterConfig(input);
  return { ...checked, booted: checked.ok };
}

// 两种做法各算一次：写死阈值（常数）与按规模派生。
// 写死省一次取整，前提是规模固定；扩容后阈值不变，多数派就不成立了。
// 派生多一步取整，但对奇偶规模都成立，且规模变化时自动跟着变。
export function thresholdPlan({ sizes = [5, 7], pinned = 3 } = {}) {
  const rows = sizes.map((size) => {
    const needed = majority(size);
    return { size, pinned, needed, pinnedValid: pinned === needed, derived: needed };
  });
  return {
    rows,
    pinnedFits: rows.every((r) => r.pinnedValid),
    // 派生阈值按定义等于该规模的多数派，任何规模都成立；它多的是那一次取整
    derivedFits: rows.every((r) => r.derived === r.needed),
    failingSizes: rows.filter((r) => !r.pinnedValid).map((r) => r.size),
  };
}

// 运行时的选主入口：阈值来自启动时校验过的配置，不再每处各写一个数。
// 票数来源超出配置的节点列表，说明注册中心与缓存还没对齐，拒绝本轮。
export function electUnder(config, votes) {
  if (!config?.threshold || !config?.nodes) return { ok: false, reason: 'no_config' };
  const ids = Object.keys(votes);
  const unknown = ids.filter((id) => !config.nodes.includes(id));
  if (unknown.length) return { ok: false, reason: 'unknown_voter', unknown };
  const r = elect(votes, { threshold: config.threshold });
  if (!r) return { ok: false, reason: 'no_votes' };
  return { ok: true, ...r };
}

// 仲裁节点位置：判据是到每个计票节点的往返延迟都严格小于心跳间隔的三分之一。
// 超线的票赶不上选举窗口，一轮被拖到超时后重选，反复几轮就是长时间无主。
export function arbiterPlacement({ links = [], heartbeatMs = 50, rttBudget = 1 / 3 } = {}) {
  if (!(heartbeatMs > 0) || !(rttBudget > 0)) return { ok: false, reason: 'bad_budget', limitMs: null };
  const limitMs = heartbeatMs * rttBudget;
  if (!links.length) return { ok: false, reason: 'no_links', limitMs };

  const measured = [];
  for (const l of links) {
    if (l?.id === undefined || typeof l.rttMs !== 'number' || !(l.rttMs >= 0)) {
      return { ok: false, reason: 'bad_measurement', limitMs, id: l?.id ?? null };
    }
    measured.push({ id: l.id, rttMs: l.rttMs });
  }
  const over = measured.filter((l) => !(l.rttMs < limitMs));
  const worstMs = Math.max(...measured.map((l) => l.rttMs));
  return {
    ok: over.length === 0,
    reason: over.length ? 'rtt_exceeds_limit' : 'ok',
    limitMs,
    worstMs,
    slackMs: limitMs - worstMs,
    over,
  };
}

// 分区选主：两个主机房各 hostNodes 个节点，互不可达；第三机房放仲裁。
// 每侧候选人凑 threshold 票（本地票 + 仲裁票）。本地不够时必须拿到仲裁票；
// 仲裁一次只应一票，同刻按机房 id 定序，避免两侧都当主。
// 仲裁往返超出选举窗口时票赶不上本轮，每轮等到 timeout 后重选，maxRounds 轮仍无主。
export function partitionElection({
  size = 7,
  threshold = null,
  hostNodes = 3,
  sides = ['a', 'b'],
  arbiterRttMs = 0,
  heartbeatMs = 50,
  maxRounds = 5,
} = {}) {
  const need = threshold ?? majority(size);
  if (!Number.isInteger(need) || need < 1) return { ok: false, reason: 'threshold_invalid' };
  if (!(heartbeatMs > 0) || !(maxRounds >= 1)) return { ok: false, reason: 'window_invalid' };
  if (!(arbiterRttMs >= 0)) return { ok: false, reason: 'rtt_invalid' };
  if (!Array.isArray(sides) || sides.length < 2) return { ok: false, reason: 'sides_invalid' };

  const timeoutMs = heartbeatMs / 3;
  const localVotes = hostNodes;

  // 本地票就够：两个机房各选各的，阈值写死造成的双主。
  if (localVotes >= need) {
    return {
      ok: true,
      threshold: need,
      timeoutMs,
      localVotes,
      leaders: [...sides],
      dualLeader: true,
      rounds: 1,
      noLeaderMs: 0,
      reason: 'dual_leader',
    };
  }

  // 本地不够，必须等仲裁票。往返延迟按口径对应选举窗口，达到窗口就赶不上本轮。
  if (!(arbiterRttMs < timeoutMs)) {
    return {
      ok: true,
      threshold: need,
      timeoutMs,
      localVotes,
      leaders: [],
      dualLeader: false,
      rounds: maxRounds,
      noLeaderMs: maxRounds * timeoutMs,
      reason: 'no_leader',
    };
  }

  const winner = [...sides].sort((a, b) => String(a).localeCompare(String(b)))[0];
  return {
    ok: true,
    threshold: need,
    timeoutMs,
    localVotes,
    leaders: [winner],
    dualLeader: false,
    rounds: 1,
    noLeaderMs: 0,
    reason: 'elected',
  };
}

// 运行时缓存：配置表与注册中心是两条刷新路径，到达时机不同步。
// 任何一条单独到达都不能改规模：要等另一条也到齐，合并后跑一次同样的检查，
// 通过才原子切换；检查不过就保留旧快照（fail-closed），不让半张表生效。
export function createConfigCache({ initial, heartbeatMs = 50 } = {}) {
  if (!initial?.ok || !initial.config) throw new Error('config cache requires a validated initial snapshot');
  let current = initial.config;
  const pending = { config: null, registry: null };

  return {
    get() { return current; },
    pending() { return { ...pending }; },
    submit(source, payload = {}) {
      if (source !== 'config' && source !== 'registry') {
        return { ok: false, applied: false, issues: ['unknown_source'], waiting: false };
      }
      pending[source] = payload;
      if (!pending.config || !pending.registry) {
        return { ok: true, applied: false, waiting: true, issues: [] };
      }
      const checked = loadClusterConfig({
        cluster: pending.config.cluster ?? {},
        quorum: pending.config.quorum ?? {},
        registryNodes: pending.registry.nodes ?? [],
        heartbeatMs,
      });
      if (!checked.ok) return { ...checked, applied: false, waiting: false };
      current = checked.config;
      pending.config = null;
      pending.registry = null;
      return { ...checked, applied: true, waiting: false };
    },
  };
}

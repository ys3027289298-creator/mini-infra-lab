// 时钟偏差守卫：所有节点定期与同一个时间源对时，对时结果落记录；
// 偏差超过 r·TTL 的节点拒绝参与（fail-closed：从没对过时也拒绝）。
//
// 为什么需要它：租约到期判定依赖时间。两个节点时钟有偏差时，可能一个认为
// 还没到期、另一个认为已经到期，锁的互斥窗口被时钟误差吃掉。比例 r 不由
// 感觉定，而由可接受重叠概率经 policy.skewLimitForBudget 反推。

import { CLOCK_SKEW_RATIO, stdDev } from './policy.mjs';

const MAX_SAMPLES_PER_NODE = 64;

export function createClockGuard({
  now = () => 0,
  ttlMs,
  maxSkewRatio = CLOCK_SKEW_RATIO,
  maxSkewMs,
  sourceId = 'time-source',
} = {}) {
  if (!(ttlMs > 0)) throw new RangeError('createClockGuard: ttlMs 必须为正数');
  const limitMs = maxSkewMs ?? maxSkewRatio * ttlMs;
  // nodeId -> Array<SyncSample>
  const records = new Map();
  const eventLog = [];

  function log(e) {
    const ev = { at: now(), ...e };
    eventLog.push(ev);
    return ev;
  }

  // 记录一次对时。nodeMs 是节点本地时钟读数，sourceMs 是同一时刻公共时间源
  // 读数，rttMs 是对时往返耗时；按 NTP 口径用 rtt/2 估计单向延迟做校正：
  //   offset = nodeMs - sourceMs - rttMs/2
  // 校正后的节点时钟 = sourceMs + offset（即节点相对时间源的偏差）。
  function recordSync(nodeId, { sourceMs, nodeMs, rttMs = 0, at } = {}) {
    if (!nodeId) throw new TypeError('recordSync: nodeId 必填');
    const offsetMs = nodeMs - sourceMs - rttMs / 2;
    const sample = {
      nodeId,
      at: at ?? now(),
      sourceMs,
      nodeMs,
      rttMs,
      offsetMs,
      absOffsetMs: Math.abs(offsetMs),
    };
    const list = records.get(nodeId) ?? [];
    list.push(sample);
    if (list.length > MAX_SAMPLES_PER_NODE) list.shift();
    records.set(nodeId, list);
    log({ type: 'clock_sync', nodeId, offsetMs, absOffsetMs: sample.absOffsetMs });
    return sample;
  }

  function syncStats(nodeId) {
    const list = records.get(nodeId);
    if (!list || list.length === 0) return null;
    const offsets = list.map((s) => s.offsetMs);
    return {
      nodeId,
      samples: list.length,
      meanOffsetMs: offsets.reduce((a, b) => a + b, 0) / offsets.length,
      stdOffsetMs: stdDev(offsets),
      maxAbsSkewMs: Math.max(...list.map((s) => s.absOffsetMs)),
      latestOffsetMs: list[list.length - 1].offsetMs,
    };
  }

  // 集群内任意两节点之间的最大成对时钟差（用各自最大绝对偏差上界估计）。
  function clusterPairwiseSkewMs() {
    let worst = 0;
    for (const id of records.keys()) {
      const st = syncStats(id);
      if (st) worst = Math.max(worst, st.maxAbsSkewMs * 2);
    }
    return worst;
  }

  // 参与资格判定。fit=false 时给出原因，调用方必须拒绝该节点加锁/处理。
  function checkNode(nodeId) {
    const st = syncStats(nodeId);
    if (!st) {
      return { fit: false, reason: 'unsynced', nodeId, skewMs: null, limitMs };
    }
    if (st.maxAbsSkewMs > limitMs) {
      return {
        fit: false,
        reason: 'clock_skew',
        nodeId,
        skewMs: st.maxAbsSkewMs,
        limitMs,
        ratio: st.maxAbsSkewMs / ttlMs,
        stats: st,
      };
    }
    return {
      fit: true,
      reason: 'ok',
      nodeId,
      skewMs: st.maxAbsSkewMs,
      limitMs,
      ratio: st.maxAbsSkewMs / ttlMs,
      stats: st,
    };
  }

  // 批量对时：nodes 为 [{ nodeId, offsetMs, rttMs? }]，sourceMs 固定为 t0，
  // nodeMs = sourceMs + offsetMs（场景里直接脚本化各节点时钟偏差）。
  function syncFleet(nodes, { sourceMs = now() } = {}) {
    return nodes.map((n) => recordSync(n.nodeId, {
      sourceMs,
      nodeMs: sourceMs + n.offsetMs,
      rttMs: n.rttMs ?? 0,
      at: n.at,
    }));
  }

  function snapshot() {
    return {
      ttlMs,
      limitMs,
      maxSkewRatio: limitMs / ttlMs,
      sourceId,
      nodes: [...records.keys()].map((id) => checkNode(id)),
      clusterPairwiseSkewMs: clusterPairwiseSkewMs(),
      events: eventLog.slice(),
    };
  }

  return {
    ttlMs,
    limitMs,
    recordSync,
    syncFleet,
    syncStats,
    checkNode,
    clusterPairwiseSkewMs,
    snapshot,
    eventLog,
  };
}

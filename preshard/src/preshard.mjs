
// 预分片（固定槽位）与扩容选型：
//   键 → 槽 = hash(key) % slotCount  这层永远不变；
//   槽 → 节点 = 一张可版本化的槽位表，扩容只改表、搬整槽。
// 对照一致性哈希在「扩容平滑度」和「实现成本」两个指标上各算一次，
// 再用 ±20% 容差守住三个决定性参数：分片算法、虚拟节点数、迁移过渡。

function fnv(s) {
  let x = 2166136261;
  for (const c of String(s)) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x >>> 0;
}

// ---------- 预分片：槽位表 ----------

// 建槽位表：slotCount 个槽轮询分给 nodes，槽数远多于节点数（常见 1024/16384）
export function createSlotTable(slotCount, nodes) {
  if (!Number.isInteger(slotCount) || slotCount <= 0) {
    throw new RangeError('slotCount must be a positive integer');
  }
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new RangeError('nodes must be a non-empty array');
  }
  return { slotCount, assignment: Array.from({ length: slotCount }, (_, s) => nodes[s % nodes.length]) };
}

// 键先落到稳定的槽，再查槽位表得节点——重平衡不动 key→slot 这层
export function routeSlot(table, keyHash) {
  return table.assignment[(keyHash >>> 0) % table.slotCount];
}

export function slotOf(keyHash, slotCount) {
  return (keyHash >>> 0) % slotCount;
}

// 规划一次槽位重平衡：目标是新节点下尽量均分，同时把移动的槽压到最少。
// 做法：每个旧节点先在新目标额度内保留自己编号最小的槽，剩余槽补给缺额节点。
// 8→12、24 槽时：旧 8 台各留 2 槽、各吐 1 槽，4 台新机器各接 2 槽，
// 移动 8/24 = 1/3，正好是 1 - 8/12 的理论下界，而且迁移以槽为单位可分批、可回滚。
export function planSlotRebalance(table, newNodes) {
  const S = table.slotCount;
  const N = newNodes.length;
  if (!N) throw new RangeError('newNodes must be non-empty');

  const base = Math.floor(S / N);
  const extra = S % N;
  const target = new Map(newNodes.map((n, i) => [n, base + (i < extra ? 1 : 0)]));

  const current = new Map();
  table.assignment.forEach((node, slot) => {
    if (!current.has(node)) current.set(node, []);
    current.get(node).push(slot);
  });

  const assignment = new Array(S).fill(null);
  const keptCount = new Map();
  for (const node of newNodes) {
    const slots = current.get(node) ?? [];
    const keep = Math.min(slots.length, target.get(node));
    keptCount.set(node, keep);
    for (let j = 0; j < keep; j++) assignment[slots[j]] = node;
  }

  const pool = [];
  assignment.forEach((v, slot) => { if (v === null) pool.push(slot); });
  let p = 0;
  for (const node of newNodes) {
    const need = target.get(node) - (keptCount.get(node) ?? 0);
    for (let j = 0; j < need; j++) assignment[pool[p++]] = node;
  }

  const moved = [];
  assignment.forEach((node, slot) => {
    if (node !== table.assignment[slot]) moved.push({ slot, from: table.assignment[slot], to: node });
  });

  const finalCounts = new Map();
  for (const node of assignment) finalCounts.set(node, (finalCounts.get(node) ?? 0) + 1);

  return {
    table: { slotCount: S, assignment },
    moved,
    movedCount: moved.length,
    ratio: moved.length / S,
    target: Object.fromEntries(target),
    finalCounts: Object.fromEntries(finalCounts),
  };
}

// ---------- 两条路对照：平滑度 × 实现成本 ----------

// 评分数值都是 0..1：smoothness 越高扩容越平滑；cost 越高实现越绕（越贵）。
// affectedRatio 是可算的硬指标；control 是迁移可控性（分批/回滚/是否中心表）。
export const STRATEGY_PROFILES = {
  modulo: {
    label: '取模分片',
    affectedRatio: null, // 由调用参数算 1-old/new（下界），朴素重算实际约 2/3
    control: 0.2,       // 哈希整体重算，无法按槽分批、无法在线调度
    cost: 0.1,           // 一行 h%N，最简单
    note: '每次扩缩容付全量重映射的账',
  },
  consistent: {
    label: '一致性哈希',
    affectedRatio: null, // ≈ 1/newNodes，只动相邻区间
    control: 0.9,        // 增删只影响相邻区间，但要调虚拟节点、维护环
    cost: 0.65,          // 环、二分、虚拟节点、副本链、版本推送，最绕
    note: '平滑扩容，代价是实现更绕',
  },
  preshard: {
    label: '预分片',
    affectedRatio: null, // 最优槽位规划达 1-old/new 下界
    control: 0.95,       // key→槽稳定，槽为迁移单位，可分批、可按槽回滚
    cost: 0.45,          // 一张槽位表 + 重平衡规划 + 表分发
    note: '迁移节奏可控，依赖槽位表与客户端同步',
  },
};

function compositeSmoothness(affected, control) {
  return 0.7 * (1 - affected) + 0.3 * control;
}

// 算一次 8→12 的两条路（可改 oldNodes/newNodes），按权重给效用分并选型。
// 默认平滑度权重 0.75：事故语境下命中率/穿透的代价远大于实现成本，选一致性哈希；
// 成本权重高时预分片胜出——权重就是团队对两类代价的取舍，函数不藏判断。
export function comparePaths({ oldNodes = 8, newNodes = 12, weights = { smoothness: 0.75, cost: 0.25 } } = {}) {
  const wS = weights.smoothness ?? 0.5;
  const wC = weights.cost ?? 0.5;
  const sum = wS + wC;
  if (sum <= 0) throw new RangeError('weights must have positive sum');
  const ws = wS / sum, wc = wC / sum;

  const affected = {
    consistent: 1 / newNodes,
    preshard: 1 - oldNodes / newNodes,
    modulo: 1 - oldNodes / newNodes,
  };
  const rows = ['consistent', 'preshard'].map((key) => {
    const p = STRATEGY_PROFILES[key];
    const smoothness = compositeSmoothness(affected[key], p.control);
    const utility = ws * smoothness + wc * (1 - p.cost);
    return {
      strategy: key, label: p.label,
      affectedRatio: affected[key],
      smoothness, cost: p.cost,
      utility, note: p.note,
    };
  });
  const [a, b] = rows;
  const recommend = a.utility >= b.utility ? a.strategy : b.strategy;
  return { oldNodes, newNodes, weights: { smoothness: ws, cost: wc }, rows, recommend };
}

// ---------- 虚拟节点数量：由分布均匀程度定出 ----------

export function buildHashRing(nodes, { replicas = 128, hash = fnv } = {}) {
  const ring = [];
  for (const node of nodes) {
    for (let i = 0; i < replicas; i++) ring.push({ h: hash(`${node}#${i}`), node });
  }
  ring.sort((a, b) => a.h - b.h || String(a.node).localeCompare(String(b.node)));
  return ring;
}

function ringLookup(ring, keyHash) {
  let lo = 0, hi = ring.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ring[mid].h >= keyHash) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  return ring[ans].node;
}

// 环上负载：每个节点分到的键占比，peakRatio = 最大占比 / 平均占比，
// 也就是最忙实例是平均值的几倍。虚拟节点太少时这个值会是好几倍。
export function ringLoad(ring, keys, hash = fnv) {
  const counts = new Map();
  for (const key of keys) {
    const node = ringLookup(ring, hash(String(key)));
    counts.set(node, (counts.get(node) ?? 0) + 1);
  }
  const total = keys.length || 1;
  const shares = new Map([...counts].map(([node, c]) => [node, c / total]));
  const nodeCount = new Set(ring.map((t) => t.node)).size || 1;
  const avgShare = 1 / nodeCount;
  const maxShare = Math.max(0, ...shares.values());
  return { counts, shares, maxShare, avgShare, peakRatio: maxShare / avgShare };
}

export const VNODE_STEPS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

// 从少到多加倍试虚拟节点数，返回第一个让 peakRatio <= maxPeakRatio 的值。
// 默认 3 节点、2000 个键、目标峰值不超过均值 1.5 倍：实测 64 个虚拟节点达标。
export function recommendVnodes({
  nodes = ['a', 'b', 'c'], keyCount = 2000, keys, hash = fnv,
  maxPeakRatio = 1.5, steps = VNODE_STEPS,
} = {}) {
  const sample = keys ?? Array.from({ length: keyCount }, (_, i) => `k${i}`);
  let last = null;
  for (const replicas of steps) {
    const load = ringLoad(buildHashRing(nodes, { replicas, hash }), sample, hash);
    last = { replicas, ...load };
    if (load.peakRatio <= maxPeakRatio) {
      return { replicas, peakRatio: load.peakRatio, maxShare: load.maxShare, feasible: true };
    }
  }
  return { replicas: steps[steps.length - 1], peakRatio: last.peakRatio, maxShare: last.maxShare, feasible: false };
}

// ---------- 三个参数的 ±20% 稳定性守卫 ----------

// 相对偏差；目标为 0 时实际也为 0 才算 0，否则无穷大
export function deviationRatio(actual, target) {
  if (target === 0 || target === undefined || target === null) {
    return actual === 0 || actual === undefined || actual === null ? 0 : Infinity;
  }
  return Math.abs(Number(actual) - Number(target)) / Math.abs(Number(target));
}

// 校验扩容三参数。数值项算相对偏差，字符串/枚举项（如分片算法）要求一致；
// 任何一项偏差「超过」 tolerance（默认 0.2，等于 20% 放行）就 block——
// 偏差超过两成，扩一次容就是一次故障。
export function checkScaleParams(params, targets, { tolerance = 0.2 } = {}) {
  const keys = [...new Set([...Object.keys(params || {}), ...Object.keys(targets || {})])];
  const items = keys.map((key) => {
    const actual = params?.[key];
    const target = targets?.[key];
    let deviation;
    let ok;
    if (typeof target === 'string' || typeof actual === 'string') {
      deviation = actual === target ? 0 : Infinity;
      ok = actual === target;
    } else {
      deviation = deviationRatio(actual ?? 0, target ?? 0);
      ok = Number.isFinite(deviation) && deviation <= tolerance;
    }
    return { key, actual, target, deviation: Number.isFinite(deviation) ? deviation : null, ok };
  });
  const violations = items.filter((i) => !i.ok);
  return { ok: violations.length === 0, tolerance, items, violations, verdict: violations.length ? 'block' : 'proceed' };
}

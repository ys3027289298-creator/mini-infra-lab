// reshard：缓存扩容（8 -> 12）的重分布全套机制。
//
// 对应事故链路：取模定位换模数 -> 几乎全量换落点 -> 新节点全冷 -> 穿透打满数据库；
// 修复四件事：
//   1. 落点算法：一致性哈希 + 虚拟节点（环结构给出“预测迁移占比”，键集回放给出实测）；
//   2. 热点搬运：按最近一段时间的访问频次选热点，切换前先搬到新落点；
//   3. 批次划分：按能容忍的穿透量把受影响键分批，逐批迁移、观察；
//   4. 容量均衡：虚拟节点数量由节点间负载方差定出，负载差收敛到两成以内。
// 另外对照“预分片 + 映射表”，各算迁移量与维护成本，按两个指标选型。
//
// 全部纯函数、确定性：没有 Math.random、不读墙钟；同一批键重放两次落点逐字段一致。

export const HASH_SPACE = 2 ** 32;
export const TOLERANCE = 0.2; // 题面：三者误差都不超过两成

// FNV-1a 32bit：跨进程/跨语言一致的确定性哈希。
// 不能用乘 31 那种简易哈希——`node#vn0`、`node#vn1` 只差一个字符，
// 乘 31 会让虚拟节点聚在窄区间，环的均衡性测不出来（与 hashring 模块同一教训）。
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// FNV 之后再过一次 Murmur3 fmix32 雪崩收尾，作为本模块所有落点的默认哈希。
// 原因：FNV-1a 对 `cache-0#vn0..vn511` 这种“长公共前缀 + 短后缀”的结构化键
// 雪崩不足，同一节点的虚拟节点会聚成窄带（实测 v=512 负载差仍有 40%）；
// fmix32 让输入的微小差异扩散到全部 32 位，虚拟节点才真正散开。
export function hash32(str) {
  let h = fnv1a(str);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

// 规划值与回放实测值的相对误差校验（predicted 为 0 时要求 actual 也为 0）。
export function withinTolerance(predicted, actual, tol = TOLERANCE) {
  if (!Number.isFinite(predicted) || !Number.isFinite(actual)) return false;
  if (predicted === 0) return actual === 0;
  return Math.abs(actual - predicted) / Math.abs(predicted) <= tol + 1e-12;
}

export function relError(predicted, actual) {
  if (predicted === 0) return actual === 0 ? 0 : Infinity;
  return Math.abs(actual - predicted) / Math.abs(predicted);
}

function lcm(a, b) {
  return (a * b) / gcd(a, b);
}
function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// ---------------------------------------------------------------------------
// 1) 落点算法 A：取模定位（事故中的旧方案）
//    nodes 为按索引排列的节点 id，nodes.length 就是模数。
// ---------------------------------------------------------------------------

export function moduloPlacement(key, nodes, hash = hash32) {
  if (!nodes || nodes.length === 0) throw new Error('moduloPlacement: 节点列表为空');
  return nodes[hash(key) % nodes.length];
}

// 取模换模数的“解析预测”：均匀哈希下 h mod N 与 h mod M 在 h mod lcm(N,M)
// 的一个周期里枚举即可，得到索引发生变化的余数占比。
// 8 -> 12：lcm=24，只有 8 个余数（r=0..7）两边相同，预测受影响比例 = 2/3。
export function moduloChangePrediction(oldNodeCount, newNodeCount) {
  const period = lcm(oldNodeCount, newNodeCount);
  let changed = 0;
  for (let r = 0; r < period; r++) {
    if (r % oldNodeCount !== r % newNodeCount) changed++;
  }
  return {
    period,
    changedResidues: changed,
    totalResidues: period,
    changedRatio: changed / period,
    stableRatio: (period - changed) / period,
  };
}

// ---------------------------------------------------------------------------
// 1) 落点算法 B：一致性哈希环 + 虚拟节点
// ---------------------------------------------------------------------------

// 虚拟节点的环上键名：节点 `cache-3` 的第 v 个副本写作 `cache-3#vn7`。
export function vnodeKey(node, v) {
  return `${node}#vn${v}`;
}

// 构建有序环。每条记录 { h, node, v }；排序加确定性 tie-break，
// 保证哈希碰撞（概率极低）或同 h 时两次构建顺序也一致。
export function createRing(nodes, { virtualNodes = 160, hash = hash32 } = {}) {
  if (!nodes || nodes.length === 0) return [];
  const ring = [];
  for (const node of nodes) {
    for (let v = 0; v < virtualNodes; v++) {
      ring.push({ h: hash(vnodeKey(node, v)), node, v });
    }
  }
  ring.sort((a, b) => {
    if (a.h !== b.h) return a.h - b.h;
    if (a.node !== b.node) return a.node < b.node ? -1 : 1;
    return a.v - b.v;
  });
  return ring;
}

// 路由：第一个哈希 >= keyHash 的环点；都没有就回到环首（环是首尾相接的）。
export function ringLookup(ring, keyHash) {
  if (ring.length === 0) return null;
  let lo = 0;
  let hi = ring.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ring[mid].h >= keyHash) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ring[ans];
}

export function ringPlace(ring, key, hash = hash32) {
  const entry = ringLookup(ring, hash(key));
  return entry ? entry.node : null;
}

// 每个环点“管辖”的哈希弧长：entry i 负责 (前一个环点.h, 自己.h]，
// 环首那段跨 2^32 边界。所有弧长之和恰为 HASH_SPACE。
export function ringArcLengths(ring) {
  const n = ring.length;
  const arcs = new Array(n);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      arcs[i] = ring[0].h + HASH_SPACE - ring[n - 1].h;
    } else {
      arcs[i] = ring[i].h - ring[i - 1].h;
    }
  }
  return arcs;
}

// 节点在环上的哈希空间占比（与键集无关的结构量）——落点迁移的“预测值”。
// 一次加一个节点时，该节点在新环上的弧占比就是这一步迁移比例的无偏预测。
export function nodeArcShare(ring, node) {
  const arcs = ringArcLengths(ring);
  let mine = 0;
  for (let i = 0; i < ring.length; i++) {
    if (ring[i].node === node) mine += arcs[i];
  }
  return mine / HASH_SPACE;
}

export function allNodeArcShares(ring, nodes) {
  const arcs = ringArcLengths(ring);
  const shares = new Map(nodes.map((n) => [n, 0]));
  for (let i = 0; i < ring.length; i++) {
    shares.set(ring[i].node, (shares.get(ring[i].node) ?? 0) + arcs[i] / HASH_SPACE);
  }
  return shares;
}

// ---------------------------------------------------------------------------
// 落点差异：旧映射 -> 新映射，受影响键（换落点的键）全集
// ---------------------------------------------------------------------------

export function placementMap(keys, placer) {
  const map = new Map();
  for (const k of keys) map.set(k, placer(k));
  return map;
}

export function diffPlacements(oldMap, newMap) {
  const moved = [];
  const byFrom = new Map();
  const byTo = new Map();
  for (const [key, to] of newMap) {
    const from = oldMap.get(key);
    if (from === undefined) throw new Error(`diffPlacements: 旧映射缺少键 ${key}`);
    if (from !== to) {
      moved.push({ key, from, to });
      byFrom.set(from, (byFrom.get(from) ?? 0) + 1);
      byTo.set(to, (byTo.get(to) ?? 0) + 1);
    }
  }
  const total = newMap.size;
  return {
    moved,
    movedCount: moved.length,
    total,
    ratio: total ? moved.length / total : 0,
    byFrom,
    byTo,
  };
}

// 同一批键用同一配置算两次落点，返回是否逐键一致（题面的确定性要求）。
export function replayPlacementTwice(keys, placerFactory) {
  const run = () => keys.map((k) => [k, placerFactory()(k)]);
  const first = run();
  const second = run();
  const equal =
    first.length === second.length &&
    first.every(([k, n], i) => second[i][0] === k && second[i][1] === n);
  return { equal, first, second };
}

// ---------------------------------------------------------------------------
// 4) 容量均衡：节点负载计数 + 方差/离散度 + 虚拟节点数选型
// ---------------------------------------------------------------------------

export function countLoads(ring, keys, hash = hash32) {
  const loads = new Map();
  for (const k of keys) {
    const node = ringPlace(ring, k, hash);
    loads.set(node, (loads.get(node) ?? 0) + 1);
  }
  return loads;
}

// 节点间负载的方差画像。spread = (max-min)/mean 即“负载差相对均值”，
// 题面要求改完后各节点负载差在两成以内，用 spread <= 0.2 判定。
export function loadStats(loads) {
  const values = [...loads.values()];
  const n = values.length;
  if (n === 0) return { nodes: 0, mean: 0, variance: 0, stddev: 0, cv: 0, min: 0, max: 0, spread: 0, maxDev: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  const mean = sum / n;
  const variance = values.reduce((a, v) => a + (v - mean) ** 2, 0) / n; // 总体方差
  const stddev = Math.sqrt(variance);
  const min = Math.min(...values);
  const max = Math.max(...values);
  return {
    nodes: n,
    mean,
    variance,
    stddev,
    cv: mean ? stddev / mean : 0,
    min,
    max,
    spread: mean ? (max - min) / mean : 0,
    maxDev: mean ? (max - mean) / mean : 0,
  };
}

// 虚拟节点数由节点间负载方差定出：扫一组候选副本数，选满足 spread 目标的最小 v。
// v 太小 -> 每个真实节点只有少量环点，环段长短悬殊、方差大；v 增大 -> 方差收敛。
export function planVirtualNodes(
  keys,
  nodes,
  {
    hash = hash32,
    maxSpread = TOLERANCE,
    candidates = [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512],
  } = {},
) {
  const curve = candidates.map((virtualNodes) => {
    const ring = createRing(nodes, { virtualNodes, hash });
    const loads = countLoads(ring, keys, hash);
    return { virtualNodes, ...loadStats(loads) };
  });
  const passing = curve.filter((c) => c.spread <= maxSpread);
  // 选最小的达标 v（虚拟节点越多环越均匀，但路由/构建成本线性涨，取够⽤的最小值）。
  const chosen = passing.length ? passing[0] : curve[curve.length - 1];
  return { chosen, curve, targetSpread: maxSpread, passed: passing.length > 0 };
}

// ---------------------------------------------------------------------------
// 2) 热点搬运：最近一段时间的访问频次统计 + 热点集合
// ---------------------------------------------------------------------------

// 频次表：键 -> 最近窗口内访问次数。
export function frequencyCounts(tape) {
  const freq = new Map();
  for (const k of tape) freq.set(k, (freq.get(k) ?? 0) + 1);
  return freq;
}

// 滑动时间窗频次统计：事件带确定性时间戳（注入 nowMs），
// snapshot(now) 只统计 [now-windowMs, now] 内的访问，对应“频次取最近一段时间”。
export class SlidingFrequencyWindow {
  constructor({ windowMs = 600_000 } = {}) {
    this.windowMs = windowMs;
    this.events = []; // [key, atMs]
  }
  record(key, atMs) {
    this.events.push([key, atMs]);
  }
  counts(nowMs) {
    const cutoff = nowMs - this.windowMs;
    const freq = new Map();
    for (const [k, at] of this.events) {
      if (at >= cutoff) freq.set(k, (freq.get(k) ?? 0) + 1);
    }
    return freq;
  }
  prune(nowMs) {
    const cutoff = nowMs - this.windowMs;
    this.events = this.events.filter(([, at]) => at >= cutoff);
  }
}

// 确定性 Zipf 频次模型：每个键至少有 baseline 次访问（切换窗里每个键都会被
// 首访一次的“冷启动底噪”），再叠加随排名幂律衰减的热点重复访问。
// 不用随机数；同一参数两次生成完全相同。
export function makeZipfFrequency(keyCount, { baseline = 1, scale = 30000, exponent = 1.4 } = {}) {
  const freq = new Map();
  for (let i = 0; i < keyCount; i++) {
    const hotRepeats = Math.round(scale * Math.pow(i + 1, -exponent));
    freq.set(`key-${i}`, baseline + hotRepeats);
  }
  return freq;
}

// 按频次降序选热点；三种口径互斥：
//   topK   —— 取频次最高的 K 个（数量由内存/搬运预算定）；
//   coverage —— 取到累计访问占比达到 target（如 0.95）为止（覆盖目标定数量）；
//   minCount —— 只取频次不低于阈值的。
// 同频次按键名字典序，保证确定性。
export function selectHotKeys(freq, { topK = null, coverage = null, minCount = 1 } = {}) {
  const entries = [...freq.entries()].filter(([, c]) => c >= minCount);
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (topK != null) return entries.slice(0, topK).map(([key, count]) => ({ key, count }));
  if (coverage != null) {
    const total = totalFrequency(freq);
    const out = [];
    let acc = 0;
    for (const [key, count] of entries) {
      out.push({ key, count });
      acc += count;
      if (total > 0 && acc / total >= coverage - 1e-12) break;
    }
    return out;
  }
  return entries.map(([key, count]) => ({ key, count }));
}

export function totalFrequency(freq) {
  let s = 0;
  for (const c of freq.values()) s += c;
  return s;
}

// 热点集合覆盖的访问量比例（规划值）。
export function hotCoverage(hot, freq) {
  const total = totalFrequency(freq);
  let sum = 0;
  for (const { key, count } of hot) sum += freq.get(key) ?? count ?? 0;
  return total ? sum / total : 0;
}

// 分层轮询磁带：第 r 轮依次放出所有频次 > r 的键。
// 性质：第 0 轮每个键恰好出现一次（冷启动首访波）；之后的轮次只含高频热点，
// 且热点在磁带中均匀散布。返回的数组就是一条确定性请求回放带。
// 实现按轮桶归集，复杂度 O(Σcount)=O(磁带长度)，不要写成 maxCount×键数 的扫描。
export function buildStratifiedTape(freq) {
  const rounds = new Map(); // round -> 该轮按键插入序排列的键
  let maxCount = 0;
  for (const [key, count] of freq) {
    for (let r = 0; r < count; r++) {
      let bucket = rounds.get(r);
      if (!bucket) {
        bucket = [];
        rounds.set(r, bucket);
      }
      bucket.push(key);
    }
    if (count > maxCount) maxCount = count;
  }
  const tape = [];
  for (let r = 0; r < maxCount; r++) {
    const bucket = rounds.get(r);
    if (bucket) tape.push(...bucket);
  }
  return tape;
}

// 下一个观察窗的频次估计：在统计窗频次上叠加确定性的窗口漂移
// （每个键一个由 FNV 决定的系数，模拟两个时间窗之间的访问波动，无随机数）。
export function driftFrequency(freq, { minFactor = 0.92, maxFactor = 1.08, ratio = 1 } = {}) {
  const out = new Map();
  for (const [key, count] of freq) {
    const u = hash32(`window-drift:${key}`) / HASH_SPACE; // [0,1)
    const factor = minFactor + (maxFactor - minFactor) * u;
    out.set(key, Math.max(0, Math.round(count * ratio * factor)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3) 批次划分：批数由“能容忍的穿透量”定出
// ---------------------------------------------------------------------------

// 为迁移键分批。moved 为 diffPlacements().moved（已含 from/to）。
// warmKeys 为切换前已搬好的热点键集合——它们不再产生冷穿透，不占批次穿透预算。
// 每个批的预测穿透量 = 批内未预热键在观察窗的频次权重之和；
// 贪心装填直到再加一个键会超过 budget（每窗允许的穿透事件数）或超过 maxBatchKeys。
// 键按频次降序处理（热点优先入批/优先迁），同频按键名，保证分批结果确定。
export function planBatches(
  moved,
  freq,
  {
    warmKeys = new Set(),
    budget = 1500,
    maxBatchKeys = 4000,
    windowRatio = 1,
  } = {},
) {
  const ordered = [...moved].sort((a, b) => {
    const ca = freq.get(a.key) ?? 0;
    const cb = freq.get(b.key) ?? 0;
    return cb - ca || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });

  const batches = [];
  let current = null;
  const estWeight = (key) => (freq.get(key) ?? 0) * windowRatio;
  const openBatch = () => ({
    index: batches.length,
    keys: [],
    predictedPenetration: 0,
    coldKeys: 0,
    warmedKeys: 0,
  });
  const pushBatch = () => {
    if (current && current.keys.length) batches.push(current);
    current = null;
  };

  for (const m of ordered) {
    const warmed = warmKeys.has(m.key);
    const weight = warmed ? 0 : estWeight(m.key);
    if (!current) current = openBatch();
    // 预算是主约束：再塞这个键会超过每批穿透预算，就先封批。
    // 已有键时才封（空批不封，避免单个超重键死循环；超重键单独成批，
    // 真实流程里它属于必须先预热的超热键）。
    const weightFull = current.keys.length > 0 && current.predictedPenetration + weight > budget;
    // 键数上限是兜底安全闸（默认很大，正常由预算先触发）。
    const sizeFull = current.keys.length >= maxBatchKeys;
    if (weightFull || sizeFull) {
      pushBatch();
      current = openBatch();
    }
    current.keys.push(m.key);
    if (warmed) current.warmedKeys++;
    else {
      current.coldKeys++;
      current.predictedPenetration += weight;
    }
  }
  pushBatch();

  return {
    batches,
    batchCount: batches.length,
    budget,
    maxBatchKeys,
    predictedPeakPenetration: Math.max(0, ...batches.map((b) => b.predictedPenetration)),
    totalPredictedPenetration: batches.reduce((s, b) => s + b.predictedPenetration, 0),
    movedCount: moved.length,
    warmedCount: moved.filter((m) => warmKeys.has(m.key)).length,
  };
}

// 用一条确定性回放带实测每个批的穿透事件数（切换窗口口径：
// 批内未预热键在带上的每次访问都计一次穿透——事故现场 DB 已被打满、
// 回填跟不上，冷键在观察窗内反复访问仍穿透；这正是批次预算要约束的量）。
export function measureBatchPenetration(batches, tape, warmKeys = new Set()) {
  const batchOf = new Map();
  batches.forEach((b, bi) => b.keys.forEach((k) => batchOf.set(k, bi)));
  const perBatch = batches.map(() => 0);
  let total = 0;
  for (const key of tape) {
    const bi = batchOf.get(key);
    if (bi === undefined) continue; // 非本批迁移键（稳定落点或不在迁移集）
    if (warmKeys.has(key)) continue; // 已预热，新节点上有副本
    perBatch[bi]++;
    total++;
  }
  return { perBatch, total, peak: Math.max(0, ...perBatch) };
}

// ---------------------------------------------------------------------------
// 缓存节点上的 LRU（常规 cache-aside 回放用；批次穿透账用上面的窗口口径）
// ---------------------------------------------------------------------------

export class LRUCache {
  constructor(capacity = 100000) {
    this.capacity = capacity;
    this.map = new Map(); // key -> value，插入序即 LRU 序
  }
  has(key) {
    return this.map.has(key);
  }
  get(key) {
    if (!this.map.has(key)) return false;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v); // 提到最近使用
    return true;
  }
  set(key, value = true) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  get size() {
    return this.map.size;
  }
}

// 常规 cache-aside 回放：返回命中/未命中计数。miss 时回填（set）。
// caches 为 Map<nodeId, LRUCache>；routing(key) 返回当前节点。
export function replayCache(tape, routing, caches, { fillOnMiss = true } = {}) {
  let hits = 0;
  let misses = 0;
  const missKeys = new Set();
  for (const key of tape) {
    const node = routing(key);
    let cache = caches.get(node);
    if (!cache) {
      cache = new LRUCache(1_000_000);
      caches.set(node, cache);
    }
    if (cache.get(key)) {
      hits++;
    } else {
      misses++;
      missKeys.add(key);
      if (fillOnMiss) cache.set(key);
    }
  }
  const total = hits + misses;
  return { hits, misses, total, hitRate: total ? hits / total : 0, missKeys: [...missKeys] };
}

// ---------------------------------------------------------------------------
// 对照路线 B：预分片 + 映射表
//   把键空间切成固定 S 个槽位（slotOf = hash(key) % S），
//   维护一张 slot -> node 的映射表；扩容只改表，落点逻辑就是查表。
// ---------------------------------------------------------------------------

export function slotOf(key, slotCount, hash = hash32) {
  return hash(key) % slotCount;
}

// 初始均衡建表：槽位按区间确定性分配给节点，节点数整除时每节点 exactly S/N 槽。
export function buildMappingTable(nodes, slotCount, { hash = hash32 } = {}) {
  const table = new Array(slotCount);
  for (let s = 0; s < slotCount; s++) {
    const idx = Math.min(nodes.length - 1, Math.floor((s * nodes.length) / slotCount));
    table[s] = nodes[idx];
  }
  return { slotCount, table, hash };
}

export function tablePlacement(tableObj, key) {
  return tableObj.table[slotOf(key, tableObj.slotCount, tableObj.hash)];
}

// 最小改动重平衡：旧节点保留尽量多的槽（按槽序保留前 target 个），
// 各旧节点超额的槽全部改派给新节点，新节点按均衡目标填满。
// 不存在旧节点之间互相倒槽——迁移量恰好等于新节点分得的槽数。
export function rebalanceTableMinMove(oldTableObj, oldNodes, newNodes, slotCount) {
  const oldTable = oldTableObj.table;
  const S = slotCount;
  const nNew = newNodes.length;
  const q = Math.floor(S / nNew);
  const r = S % nNew; // 前 r 个新节点目标 q+1 槽
  const target = new Map(newNodes.map((node, i) => [node, q + (i < r ? 1 : 0)]));

  // 收集每个旧节点当前持有的槽（保持槽序）。
  const owned = new Map(oldNodes.map((n) => [n, []]));
  oldTable.forEach((node, s) => {
    if (owned.has(node)) owned.get(node).push(s);
  });

  const next = oldTable.slice();
  const shedSlots = []; // 被旧节点让出的槽
  for (const node of oldNodes) {
    const slots = owned.get(node);
    const keep = target.get(node) ?? 0; // 旧节点在新均衡里的目标槽数
    // 保留前 keep 个槽（确定性），其余让出。
    for (let i = keep; i < slots.length; i++) shedSlots.push(slots[i]);
    for (let i = 0; i < Math.min(keep, slots.length); i++) next[slots[i]] = node;
  }

  // 把让出的槽分派给真正新增的节点：按各新节点的均衡目标容量轮转填满。
  const newNodeIds = newNodes.filter((n) => !oldNodes.includes(n));
  const capacity = new Map(newNodeIds.map((n) => [n, target.get(n) ?? 0]));
  const used = new Map(newNodeIds.map((n) => [n, 0]));
  let cursor = 0;
  for (const slot of shedSlots) {
    let placed = false;
    for (let tried = 0; tried < newNodeIds.length; tried++) {
      const candidate = newNodeIds[cursor % newNodeIds.length];
      cursor++;
      if ((used.get(candidate) ?? 0) < (capacity.get(candidate) ?? 0)) {
        next[slot] = candidate;
        used.set(candidate, (used.get(candidate) ?? 0) + 1);
        placed = true;
        break;
      }
    }
    if (!placed) throw new Error('rebalanceTableMinMove: 新节点目标容量不足以接收让出的槽');
  }

  const movedSlots = [];
  for (let s = 0; s < S; s++) if (next[s] !== oldTable[s]) movedSlots.push({ slot: s, from: oldTable[s], to: next[s] });
  return { table: next, movedSlots, movedSlotCount: movedSlots.length, movedSlotRatio: movedSlots.length / S, target };
}

// 映射表路线在键集上的实测迁移：比较新旧表对每个键的落点。
export function tableKeyDiff(keys, oldTableObj, newTableArray, { hash = hash32 } = {}) {
  const newObj = { slotCount: oldTableObj.slotCount, table: newTableArray, hash: oldTableObj.hash ?? hash };
  const oldMap = placementMap(keys, (k) => tablePlacement(oldTableObj, k));
  const newMap = placementMap(keys, (k) => tablePlacement(newObj, k));
  return diffPlacements(oldMap, newMap);
}

// ---------------------------------------------------------------------------
// 两条路线的迁移量 + 维护成本对照，按两个指标加权选型
// ---------------------------------------------------------------------------

// 维护成本模型：透明的确定性账（单位：维护成本分，数值越大越贵）。
// 常数是工程画像假设，和 lab 的故障画像一样可在 README/报告里逐条审计；
// 映射表那条“表项变更核对”随本次实际改动的槽位数变化。
export function maintenanceBreakdown(strategy, { movedSlotCount = 340 } = {}) {
  if (strategy === 'consistent') {
    return {
      strategy,
      label: '一致性哈希 + 虚拟节点',
      lineItems: [
        { item: '哈希契约：所有客户端/代理实现同一 FNV+vnodes 约定（一次性，按 20 次扩容摊销）', cost: 12 },
        { item: '每次扩容：生成环、按方差定虚拟节点数、校验均衡', cost: 30 },
        { item: '分批切换 + 观察 + 双次重放校验', cost: 30 },
        { item: '映射表存储/发布/订阅', cost: 0 },
        { item: '表版本不一致导致错路由的处置', cost: 0 },
        { item: '实现复杂度（环/二分/vnode/版本）折算', cost: 18 },
      ],
    };
  }
  return {
    strategy,
    label: '预分片 + 映射表',
    lineItems: [
      { item: '落点逻辑（hash%S + 查表）实现简单', cost: 10 },
      { item: '映射表（1024 槽）存配置中心、发布、各端 watch 应用', cost: 45 },
      { item: '每端原子应用表版本 + 生效校验', cost: 30 },
      { item: `表项变更核对（本次 ${movedSlotCount} 条 × 0.5 分）`, cost: movedSlotCount * 0.5 },
      { item: '预分片数 S 要预判未来规模，不够要再做一次槽位再分片', cost: 25 },
      { item: '槽位迁移/状态机/回滚工具', cost: 40 },
      { item: '表版本不一致错路由的期望处置成本', cost: 60 },
    ],
  };
}

export function maintenanceCost(strategy, ctx = {}) {
  const model = maintenanceBreakdown(strategy, ctx);
  const cost = model.lineItems.reduce((s, x) => s + x.cost, 0);
  return { strategy, label: model.label, cost, breakdown: model.lineItems };
}

// 两个指标都“越小越好”，用 best/value 归一为效率分（最优路线 = 1），
// 再按权重加权。weights 默认贴合本场景：迁移风险与表维护负担并重，
// 但题面明确采纳一致性路线、且本仓客户端同构、扩容频繁，维护权重略高。
export function chooseByTwoMetrics(rows, weights = { migration: 0.4, maintenance: 0.6 }) {
  const wm = weights.migration ?? 0.5;
  const wc = weights.maintenance ?? 0.5;
  const wsum = wm + wc || 1;
  const mig = Object.fromEntries(rows.map((r) => [r.key, r.migrationRatio]));
  const maint = Object.fromEntries(rows.map((r) => [r.key, r.maintenanceCost]));
  const bestMig = Math.min(...Object.values(mig));
  const bestMaint = Math.min(...Object.values(maint));
  const scored = rows.map((r) => {
    const migScore = r.migrationRatio > 0 ? bestMig / r.migrationRatio : 1;
    const maintScore = r.maintenanceCost > 0 ? bestMaint / r.maintenanceCost : 1;
    const total = (wm * migScore + wc * maintScore) / wsum;
    return {
      key: r.key,
      label: r.label,
      migrationRatio: r.migrationRatio,
      migrationKeys: r.migrationKeys,
      maintenanceCost: r.maintenanceCost,
      migrationScore: migScore,
      maintenanceScore: maintScore,
      totalScore: total,
    };
  });
  scored.sort((a, b) => b.totalScore - a.totalScore || a.key.localeCompare(b.key));
  return { weights: { migration: wm / wsum, maintenance: wc / wsum }, scored, chosen: scored[0].key };
}

// 权重敏感性：迁移权重从 0.1 扫到 0.9，看选型在什么权重区间成立。
export function weightSensitivity(rows, steps = 9) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const wm = i / (steps + 1);
    const decision = chooseByTwoMetrics(rows, { migration: wm, maintenance: 1 - wm });
    out.push({ migrationWeight: Number(wm.toFixed(2)), chosen: decision.chosen, scores: decision.scored.map((s) => ({ key: s.key, total: Number(s.totalScore.toFixed(4)) })) });
  }
  return out;
}

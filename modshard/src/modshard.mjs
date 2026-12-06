
// 取模分片：hash(key) mod 节点数。实现只有一行，但节点数一变，
// 桶号整体重算，几乎所有键都要换节点——这就是 8 台扩 12 台那次事故的根。

// FNV-1a：和 hashring 模块同一个稳定哈希。简单乘加哈希对相邻字符串
// 区分度太差，模拟出来的重映射比例会失真。
export function fnv1a(s) {
  let x = 2166136261;
  for (const c of String(s)) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x >>> 0;
}

// 取模路由：返回 0..nodeCount-1 的桶号，桶号直接对应下标节点
export function modRoute(keyHash, nodeCount) {
  if (!Number.isInteger(nodeCount) || nodeCount <= 0) {
    throw new RangeError('nodeCount must be a positive integer');
  }
  return (keyHash >>> 0) % nodeCount;
}

// 扩容影响面的理论下界：新增容量占新集群的比例 1 - old/new。
// 8 扩 12：1 - 8/12 = 1/3。这只是「填满 4 台新机器至少要迁走的键」，
// 按 h%N 实际重算时移动的键比它多（见 exactMovedRatio）。
export function affectedLowerBound(oldNodes, newNodes) {
  if (newNodes <= oldNodes) return 0;
  return 1 - oldNodes / newNodes;
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// 均匀哈希下的精确重映射比例：h%old 与 h%new 以 lcm(old,new) 为周期，
// 逐个余数枚举落点是否相同。8→12 的周期是 24，其中只有 8 个余数落点不变，
// 所以实际移动比例是 2/3——正是「下界 1/3，实际更高」。
export function exactMovedRatio(oldNodes, newNodes) {
  if (oldNodes === newNodes) return 0;
  const period = (oldNodes / gcd(oldNodes, newNodes)) * newNodes;
  let moved = 0;
  for (let r = 0; r < period; r++) {
    if (r % oldNodes !== r % newNodes) moved++;
  }
  return moved / period;
}

// 用一批真实键模拟重映射，返回实际移动的键数与比例
export function simulateRemap(keys, oldNodes, newNodes, hash = fnv1a) {
  let moved = 0;
  for (const k of keys) {
    if (modRoute(hash(k), oldNodes) !== modRoute(hash(k), newNodes)) moved++;
  }
  const total = keys.length;
  return { moved, total, ratio: total ? moved / total : 0 };
}

// 切换后的命中率估算：受影响比例 A 的键里，已主动迁移好的比例 M 仍命中，
// 剩下的在新节点上必然未命中。H' ≈ H * (1 - A*(1-M))。
// 这是容量规划用的估算，不是线上测量值。
export function hitRateAfterChange(hitRate, affectedRatio, migratedRatio = 0) {
  const a = Math.min(1, Math.max(0, affectedRatio));
  const m = Math.min(1, Math.max(0, migratedRatio));
  return hitRate * (1 - a * (1 - m));
}

// 数据库读放大：总请求速率不变时，穿透到 DB 的读流量与未命中率成正比。
// 命中率 0.9 → 0.6 时未命中率 0.1 → 0.4，DB 读正好翻 4 倍。
export function dbReadMultiplier(hitBefore, hitAfter) {
  const missBefore = 1 - hitBefore;
  const missAfter = 1 - hitAfter;
  if (missBefore <= 0) return missAfter > 0 ? Infinity : 1;
  return missAfter / missBefore;
}

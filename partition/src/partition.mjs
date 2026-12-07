
// 分区：按键分片、重平衡、隔离、容量
export function assign(key, count) {
  let h = 0;
  for (const c of String(key)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % Math.max(1, count);
}

// 重平衡：节点增减之后要重新分配，迁移量要尽量小
export function rebalance(keys, fromCount, toCount) {
  let moved = 0;
  for (const k of keys) if (assign(k, fromCount) !== assign(k, toCount)) moved++;
  return { moved, total: keys.length, ratio: keys.length ? moved / keys.length : 0 };
}

// 隔离：某个分区出问题不能拖垮全部，要能单独摘掉
export function isolate(partitions, badIndex) {
  return {
    active: partitions.map((p, i) => i !== badIndex),
    degraded: true,
    affected: partitions.length ? 1 / partitions.length : 0,
  };
}

// 容量：分区数量要够，单分区容量超过阈值会导致热点
export function capacity(total, partitions, { maxPerPartition = 100000 } = {}) {
  const each = partitions > 0 ? total / partitions : total;
  return { each, ok: each <= maxPerPartition, need: Math.ceil(total / maxPerPartition) };
}


// 恢复错峰：所有客户端在网络恢复后同时恢复，会再形成一次小高峰。
// 依据客户端标识做哈希，把每个客户端映射到一段时间窗口里（事故方案是十分钟），
// 恢复峰值就被整个窗口摊平。映射是确定性的：同一台设备每次落到同一个位置。

// FNV-1a 32 位哈希（模块独立，不跨模块引用）
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// 哈希归一化到 [0,1)
export function hashUnit(clientId, hash = fnv1a) {
  return (hash(String(clientId)) >>> 0) / 4294967296;
}

// 客户端标识 → 恢复窗口内的确定性偏移毫秒，范围 [0, windowMs)
export function recoveryOffset(clientId, { windowMs = 600000, hash = fnv1a } = {}) {
  if (!(windowMs > 0)) throw new RangeError('windowMs 必须为正数');
  return Math.floor(hashUnit(clientId, hash) * windowMs);
}

// 一批客户端的恢复计划：at = baseAt + offset，按偏移排序便于观察摊开程度
export function recoverySchedule(clientIds, { baseAt = 0, windowMs = 600000, hash = fnv1a } = {}) {
  return clientIds.map((id) => {
    const offsetMs = recoveryOffset(id, { windowMs, hash });
    return { client: id, offsetMs, at: baseAt + offsetMs };
  }).sort((a, b) => a.offsetMs - b.offsetMs);
}

// 把一组偏移按 bucketMs 分桶，返回非空桶和峰值桶计数
export function bucketLoad(offsets, bucketMs) {
  if (!(bucketMs > 0)) throw new RangeError('bucketMs 必须为正数');
  const counts = new Map();
  for (const off of offsets) {
    const b = Math.floor(off / bucketMs);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const buckets = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, count]) => ({ index, startMs: index * bucketMs, count }));
  const peak = buckets.reduce((m, b) => Math.max(m, b.count), 0);
  const peakIndex = buckets.find((b) => b.count === peak)?.index ?? -1;
  return { buckets, peak, peakIndex, occupied: buckets.length };
}

// 整个恢复窗口切成 bucketCount 个等宽桶，统计最大桶相对均匀期望的倍数
export function windowBalance(clientIds, { windowMs = 600000, bucketCount = 10, hash = fnv1a } = {}) {
  if (!(bucketCount > 0)) throw new RangeError('bucketCount 必须为正数');
  const offsets = clientIds.map((id) => recoveryOffset(id, { windowMs, hash }));
  const load = bucketLoad(offsets, windowMs / bucketCount);
  const total = clientIds.length;
  const ideal = total / bucketCount;
  return { ...load, ideal, maxRatio: ideal > 0 ? load.peak / ideal : 0 };
}

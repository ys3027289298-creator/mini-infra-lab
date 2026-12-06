
// 长连接保活抖动：心跳间隔本来是定时的，定时保活会在整点、整分附近形成小高峰。
// 给心跳间隔加小幅随机即可打散对齐，幅度不用大——太大反而会让探活误判断线。

// 抖动间隔：baseMs 在 [base*(1-ratio), base*(1+ratio)] 内均匀取值
export function jitteredInterval(baseMs, { ratio = 0.1, rand = Math.random } = {}) {
  if (!(baseMs > 0)) throw new RangeError('baseMs 必须为正数');
  if (!(ratio >= 0 && ratio < 1)) throw new RangeError('ratio 必须在 [0,1) 之间');
  const u = rand();
  if (typeof u !== 'number' || !Number.isFinite(u) || u < 0 || u > 1) {
    throw new RangeError('rand 必须返回 [0,1] 之间的数');
  }
  return Math.max(1, Math.round(baseMs * (1 - ratio + 2 * ratio * u)));
}

// 单条连接的一串心跳时刻：每一跳独立抖动，相邻间隔始终落在边界内
export function beatSequence({ startAt = 0, baseMs = 300000, ratio = 0.1, count = 10, rand = Math.random } = {}) {
  if (!(count >= 0)) throw new RangeError('count 不能为负');
  const times = [];
  let t = startAt;
  for (let i = 0; i < count; i++) {
    t += jitteredInterval(baseMs, { ratio, rand });
    times.push(t);
  }
  return times;
}

// 一批客户端从同一时刻开始保活，各自拿到一个带抖动的首轮心跳时刻
export function cohortBeats(clientIds, { startAt = 0, baseMs = 3600000, ratio = 0.1, rand = Math.random } = {}) {
  return clientIds.map((client) => {
    const intervalMs = jitteredInterval(baseMs, { ratio, rand });
    return { client, intervalMs, at: startAt + intervalMs };
  });
}

// 时刻按 bucketMs 分桶，返回每桶计数与峰值：用来量化整点高峰被打散的程度
export function peakPerBucket(times, bucketMs) {
  if (!(bucketMs > 0)) throw new RangeError('bucketMs 必须为正数');
  const counts = new Map();
  for (const t of times) {
    const b = Math.floor(t / bucketMs);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const buckets = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, count]) => ({ index, startMs: index * bucketMs, count }));
  const peak = buckets.reduce((m, b) => Math.max(m, b.count), 0);
  return { buckets, peak, occupied: buckets.length };
}

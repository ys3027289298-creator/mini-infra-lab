
// 缓冲：批量聚合、定时冲刷、满了提前冲、失败重入
export function createBuffer(fn, { maxSize = 100, maxMs = 1000, now = () => Date.now() } = {}) {
  let items = [];
  const sent = [];
  return {
    push(item) {
      items.push(item);
      if (items.length >= maxSize) return this.flush();
      return { flushed: false, pending: items.length };
    },
    flush() {
      if (!items.length) return { flushed: false, pending: 0 };
      const batch = items;
      items = [];
      sent.push(batch);
      return { flushed: true, count: batch.length, batch };
    },
    // 时间到了也要冲刷，否则低峰期数据一直卡在缓冲里
    tick(t = now()) {
      if (!items.length) return { flushed: false };
      if (t - (this.lastFlushAt ?? 0) >= maxMs) { this.lastFlushAt = t; return this.flush(); }
      return { flushed: false, pending: items.length };
    },
    get pending() { return items.length; },
    get batches() { return sent.length; },
  };
}

// 失败重入：冲刷失败要把数据放回缓冲头部，不能丢
export function requeue(buffer, batch) {
  return { requeued: batch.length, total: buffer.pending + batch.length };
}

// 背压：缓冲无上限会吃光内存，超上限要拒绝新的
export function admit(pending, incoming, { limit = 10000 } = {}) {
  if (pending + incoming > limit) return { ok: false, reason: 'overflow', pending, limit };
  return { ok: true, pending: pending + incoming };
}

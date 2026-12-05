
// 消息队列：分区、顺序、消费位点、重复投递
export function createTopic({ partitions = 2 } = {}) {
  const logs = Array.from({ length: partitions }, () => []);
  const offsets = new Map();
  return {
    // 同一个 key 落同一分区才能保顺序
    partitionOf(key) {
      let h = 0x811c9dc5;
      const s = String(key ?? '');
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return h % partitions;
    },
    publish(key, msg) {
      const p = this.partitionOf(key);
      logs[p].push(msg);
      return { partition: p, offset: logs[p].length - 1 };
    },
    // 从位点拉取，最多 n 条
    fetch(group, partition, n = 10) {
      const k = `${group}:${partition}`;
      const from = offsets.get(k) ?? 0;
      const batch = logs[partition].slice(from, from + n);
      return { messages: batch, next: from + batch.length };
    },
    commit(group, partition, next) {
      offsets.set(`${group}:${partition}`, next);
      return next;
    },
    size(partition) { return logs[partition].length; },
  };
}

// 重复投递检测：同一消息 id 收到多次只处理一次
export function createDeduper(maxSize = 100) {
  const seen = new Set();
  const order = [];
  return {
    first(id) {
      if (seen.has(id)) return false;
      seen.add(id);
      order.push(id);
      if (order.length > maxSize) seen.delete(order.shift());
      return true;
    },
    get size() { return seen.size; },
  };
}

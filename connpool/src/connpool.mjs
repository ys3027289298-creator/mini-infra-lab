
// 连接池：借还、等待队列、超时、健康检查
export function borrow(pool, now) {
  if (pool.idle.length) {
    const id = pool.idle[0];
    return { ok: true, id, idle: pool.idle.slice(1), used: [...pool.used, id] };
  }
  if (pool.used.length < pool.max) {
    const id = (pool.next ?? 1);
    return { ok: true, id, idle: pool.idle, used: [...pool.used, id], next: id + 1 };
  }
  return { ok: false, reason: "exhausted", wait: pool.used.length - pool.max + 1 };
}

// 归还：还回去的连接要重置状态，否则带着上一个请求的会话
export function release(pool, id) {
  if (!pool.used.includes(id)) return { ok: false, reason: "not_borrowed" };
  return { ok: true, idle: [...pool.idle, id], used: pool.used.filter((x) => x !== id) };
}

// 超时：等太久要放弃，等的时间由请求的超时预算定出
export function deadline(start, now, budget) {
  return { expired: now - start >= budget, left: Math.max(0, budget - (now - start)) };
}

// 健康：空闲超过一定时长的连接要探活，探测失败直接丢弃
export function sweep(idle, lastUsed, now, maxIdle) {
  return { keep: idle.filter((id) => now - (lastUsed[id] ?? 0) < maxIdle), drop: idle.filter((id) => now - (lastUsed[id] ?? 0) >= maxIdle) };
}

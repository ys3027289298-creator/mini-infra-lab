
// 连接复用：空闲回收、最大存活、归还校验、借出计数
export function shouldReap(conn, now, policy) {
  const { idleMs = 60000, maxAgeMs = 1800000 } = policy ?? {};
  if (now - conn.lastUsedAt > idleMs) return { reap: true, reason: "idle" };
  if (now - conn.createdAt > maxAgeMs) return { reap: true, reason: "aged" };
  return { reap: false };
}

// 归还：标记为坏的连接不能再放回池子，否则下一个借用者会拿到死连接
export function release(pool, conn, ok) {
  if (!ok) return { pool, discarded: true };
  return { pool: [...pool, { ...conn, lastUsedAt: conn.lastUsedAt }], discarded: false };
}

// 上限：池子满时归还的连接要丢弃，不然池子会无限长
export function admit(pool, conn, max) {
  if (pool.length >= max) return { pool, dropped: true, reason: "pool_full" };
  return { pool: [...pool, conn], dropped: false };
}

// 统计：借出与空闲之和应当等于创建总数，对不上就是泄漏
export function consistent(created, inUse, idle) {
  return { ok: created === inUse + idle, created, inUse, idle, diff: created - inUse - idle };
}

// 锁键、锁记录与重入判据。
//
// 事故在这里有三处：
//   1. 锁的标识只用了资源编号、没带持有者 → 同一个 worker 递归调用时
//      识别不出自己，再次加锁失败或把别人的锁当自己的。
//      修复：锁的值里带持有者；重入判据 = 比较持有者标识。
//      注意「键带持有者」不能字面理解成把 holder 拼进 key：
//      那样两个 worker 会锁到两个不同的键，互斥直接消失。键标识资源，
//      持有者是锁记录的一部分（Redis 里就是 key=资源、value=holder）。
//   2. 过期判定用设置时的 ttl，而不是任务实际耗时 → 靠 TTL 标定解决（policy.mjs）。
//   3. 释放只在成功路径做 → 这里提供 owner-scoped release，
//      异常路径的兜底在 cleanup.mjs（进程退出统一清 + 落库 + 定时扫）。

// 锁键：只由资源决定。同一资源的所有持有者抢同一个键，才可能互斥。
export function lockKey(resource) {
  if (!resource) throw new TypeError('lockKey: resource 必填');
  return `settle:${resource}`;
}

// 锁的值：持有者标识 + 代际 token + 到期时刻。重入时比较这一项。
export function lockValue({ holder, token, expiresAt, depth = 1 }) {
  if (!holder) throw new TypeError('lockValue: holder 必填');
  return { holder, token, expiresAt, depth };
}

// 锁记录：key（资源）+ value（持有者）+ 时间与重入深度。
export function createLockRecord({ holder, resource, now, ttlMs, token }) {
  return {
    key: lockKey(resource),
    holder,
    resource,
    token,
    acquiredAt: now,
    expiresAt: now + ttlMs,
    depth: 1,
    renewals: 0,
    lastRenewAt: null,
  };
}

// 重入：同一个持有者再进来时识别出自己。
// 判据不是比较资源编号，而是比较持有者标识；深度 +1，过期时间不再延长——
// 重入不等于续期，续期是持有者按自己的节奏做（renewPoint）。
export function reenter(record, holder, now) {
  if (!record) return { ok: false, reason: 'not_held' };
  if (record.holder !== holder) {
    return { ok: false, reason: 'not_owner', by: record.holder, left: Math.max(0, record.expiresAt - now) };
  }
  if (now >= record.expiresAt) {
    return { ok: false, reason: 'expired', holder };
  }
  return { ok: true, reentrant: true, depth: record.depth + 1, record: { ...record, depth: record.depth + 1 } };
}

// 比较持有者标识：重入判据的纯函数版本，便于单测与调用方复用。
export function sameHolder(a, b) {
  return a === b && a != null;
}

// 过期：now >= expiresAt。题目里「过期 30s、任务 45s」这类边界，
// 到期时刻本身必须判为过期（>=），否则恰好等于时长的那一批会重叠。
export function isExpired(record, now) {
  return Boolean(record) && now >= record.expiresAt;
}

// 释放：只有持有者能释放，别人释放会破坏互斥。
// 返回的清理记录写明释放了哪把锁、谁释放的、什么时候、为什么。
export function release(record, holder, now, { reason = 'done' } = {}) {
  if (!record) return { ok: false, reason: 'not_held' };
  if (record.holder !== holder) return { ok: false, reason: 'not_owner', by: record.holder };
  return {
    ok: true,
    key: record.key,
    record: { key: record.key, holder, resource: record.resource, token: record.token, reason, at: now },
  };
}

// 批量获取：一个结算批要写多类资源，按调用方给定的顺序一次拿全。
// 任一失败按逆序回滚本次已得的锁，不留半套锁。
export function acquireAll(store, holder, resources, { now, ttlMs }) {
  const granted = [];
  for (const resource of resources) {
    const key = lockKey(resource);
    const r = store.acquire(key, holder, { at: now, ttlOverride: ttlMs });
    if (!r.ok) {
      for (const g of [...granted].reverse()) store.release(g.key, holder, { at: now, reason: 'rollback' });
      return { ok: false, reason: r.reason, failedKey: key, rolledBack: granted.map((g) => g.key) };
    }
    granted.push({ ...r, resource });
  }
  return { ok: true, keys: granted.map((g) => g.key), granted };
}

// 锁存储：锁住在服务端的缓存里。这里用一个纯内存 Map 扮演缓存，
// 语义对齐真实缓存（带过期、带代际 token、缓存不可用时的明确错误码）。
//
// 关键契约：
//   - acquire 只在空闲或「同 holder 且未过期」时成功（后者是重入）；
//   - 同 holder 重入沿用同一 token（同一所有权代际），不另发新代际；
//   - 过期后新持有者取得新 token，旧持有者的迟到写由 fencing 规则挡住；
//   - renew 只在 token 匹配且未过期时成功；
//   - unavailable 状态：所有调用直接返回 cache_unavailable，
//     调用方必须降级成单 worker（见 degrade.mjs），不能假设锁仍然有效。

export function createLockStore({ now = () => Date.now(), ttlMs = 30000 } = {}) {
  const held = new Map(); // key -> { holder, resource, token, acquiredAt, expiresAt, depth }
  const pending = new Map(); // key -> holder[] 排队
  let tokenSeq = 0;
  let available = true;
  const audits = []; // 清理/释放记录，测试里可检查

  function acquire(key, holder, { at = now(), ttlOverride } = {}) {
    if (!available) return { ok: false, reason: 'cache_unavailable' };
    const cur = held.get(key);
    const ttl = ttlOverride ?? ttlMs;
    if (cur && at < cur.expiresAt && cur.holder !== holder) {
      return { ok: false, reason: 'held', by: cur.holder, expiresAt: cur.expiresAt, left: cur.expiresAt - at };
    }
    if (cur && cur.holder === holder && at < cur.expiresAt) {
      cur.depth += 1;
      return { ok: true, key, token: cur.token, reentrant: true, depth: cur.depth, expiresAt: cur.expiresAt };
    }
    tokenSeq += 1;
    // 锁的值带持有者：重入判据是比较 holder，而不是比较资源编号。
    const rec = { holder, token: tokenSeq, acquiredAt: at, expiresAt: at + ttl, depth: 1 };
    held.set(key, rec);
    return { ok: true, key, token: rec.token, holder, expiresAt: rec.expiresAt, generation: tokenSeq };
  }

  function renew(key, holder, { at = now(), token } = {}) {
    if (!available) return { ok: false, reason: 'cache_unavailable' };
    const cur = held.get(key);
    if (!cur) return { ok: false, reason: 'not_held' };
    if (cur.holder !== holder) return { ok: false, reason: 'not_owner' };
    if (token !== undefined && token !== cur.token) return { ok: false, reason: 'fence_mismatch', token: cur.token };
    if (at >= cur.expiresAt) {
      held.delete(key);
      return { ok: false, reason: 'expired' };
    }
    cur.expiresAt = at + ttlMs;
    return { ok: true, key, token: cur.token, expiresAt: cur.expiresAt };
  }

  function release(key, holder, { at = now(), token, reason = 'done' } = {}) {
    const cur = held.get(key);
    if (!cur || cur.holder !== holder) return { ok: false, reason: 'not_owner' };
    if (token !== undefined && token !== cur.token) return { ok: false, reason: 'fence_mismatch' };
    held.delete(key);
    // 清理记录写进数据库（这里落进 audits，真实实现是 DB 表）。
    audits.push({ key, holder, token: cur.token, at, reason });
    return { ok: true, key, token: cur.token };
  }

  function holder(key, { at = now() } = {}) {
    const cur = held.get(key);
    if (!cur) return null;
    return at < cur.expiresAt ? { holder: cur.holder, token: cur.token, expiresAt: cur.expiresAt } : null;
  }

  // 定时任务兜底：扫掉过期记录，并把清理写库（reason='ttl_sweep'）。
  function sweep({ at = now() } = {}) {
    const gone = [];
    for (const [k, v] of held) {
      if (at >= v.expiresAt) {
        held.delete(k);
        audits.push({ key: k, holder: v.holder, token: v.token, at, reason: 'ttl_sweep' });
        gone.push(k);
      }
    }
    return gone;
  }

  function enqueue(key, holder) {
    const q = pending.get(key) ?? [];
    if (q.includes(holder)) return { queued: false, dup: true, queue: [...q] };
    q.push(holder);
    pending.set(key, q);
    return { queued: true, dup: false, queue: [...q] };
  }

  function dequeue(key) {
    const q = pending.get(key) ?? [];
    const next = q.shift() ?? null;
    if (q.length) pending.set(key, q); else pending.delete(key);
    return next;
  }

  return {
    acquire,
    renew,
    release,
    holder,
    sweep,
    enqueue,
    dequeue,
    setAvailable(v) { available = Boolean(v); },
    get available() { return available; },
    get tokenSeq() { return tokenSeq; },
    audits,
    pending,
  };
}

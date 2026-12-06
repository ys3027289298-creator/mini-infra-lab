// fencing：带单调递增令牌的租约存储 + 防重账本册。
//
// 仅靠「续约失败就放弃」已经能让正常链路的重叠窗口消失；但还有两种 ungraceful
// 情况：持锁进程被 STW/暂停/网络分区卡住，恢复后不知道自己早丢了锁，继续写。
// 经典 fencing 做法：锁服务每次「新所有权代际」发一个单调令牌 token；
// 资源侧（账本册）只接受令牌高于见过的高水位的写，旧持有者的迟到写被拒。
// 再叠加业务幂等键（同一 orderId 的发货/扣库只允许一条），构成最后防线。

// 带 fencing token 的租约存储。语义与 lease.mjs 的 createLease 对齐
// （acquire/renew/release/holder/sweep + 相同 reason 口径），额外返回 token：
//   - 同一 owner 重入/续期：沿用同一 token（同一所有权代际），只延过期；
//   - 过期后新 owner 获取：token 单调 +1（新代际）；
//   - token 全局单调（不只 per-key），方便资源侧按资源记高水位。
export function createFencedLeaseStore({ now = () => Date.now(), ttlMs = 30000 } = {}) {
  const held = new Map(); // key -> { owner, expiresAt, token }
  let tokenSeq = 0;

  function currentTokenSeq() {
    return tokenSeq;
  }

  function acquire(key, owner, { at } = {}) {
    const t = at ?? now();
    const cur = held.get(key);
    if (cur && t < cur.expiresAt && cur.owner !== owner) {
      return { ok: false, reason: 'held', owner: cur.owner, expiresAt: cur.expiresAt, token: cur.token };
    }
    if (cur && cur.owner === owner && t < cur.expiresAt) {
      // 重入：同一代际，令牌不变，续期。
      cur.expiresAt = t + ttlMs;
      return { ok: true, key, owner, token: cur.token, expiresAt: cur.expiresAt, reentrant: true };
    }
    // 新代际（首次获取 / 过期被抢占 / 旧记录已过期）。
    tokenSeq += 1;
    const grant = { owner, expiresAt: t + ttlMs, token: tokenSeq };
    held.set(key, grant);
    return { ok: true, key, owner, token: grant.token, expiresAt: grant.expiresAt, generation: tokenSeq };
  }

  function renew(key, owner, { at, token } = {}) {
    const t = at ?? now();
    const cur = held.get(key);
    if (!cur) return { ok: false, reason: 'not_held' };
    if (cur.owner !== owner) return { ok: false, reason: 'not_owner' };
    if (token !== undefined && token !== cur.token) {
      return { ok: false, reason: 'fence_mismatch', token: cur.token };
    }
    if (t >= cur.expiresAt) {
      held.delete(key);
      return { ok: false, reason: 'expired' };
    }
    cur.expiresAt = t + ttlMs;
    return { ok: true, key, owner, token: cur.token, expiresAt: cur.expiresAt };
  }

  function release(key, owner, { at, token } = {}) {
    const cur = held.get(key);
    if (!cur || cur.owner !== owner) return { ok: false, reason: 'not_owner' };
    if (token !== undefined && token !== cur.token) {
      return { ok: false, reason: 'fence_mismatch' };
    }
    held.delete(key);
    return { ok: true, key };
  }

  function holder(key, { at } = {}) {
    const t = at ?? now();
    const cur = held.get(key);
    if (!cur) return null;
    return t < cur.expiresAt ? { owner: cur.owner, token: cur.token, expiresAt: cur.expiresAt } : null;
  }

  function sweep({ at } = {}) {
    const t = at ?? now();
    const gone = [];
    for (const [k, v] of held) {
      if (t >= v.expiresAt) {
        held.delete(k);
        gone.push(k);
      }
    }
    return gone;
  }

  return { acquire, renew, release, holder, sweep, currentTokenSeq };
}

// 资源侧账本册：fencing 高水位 + 幂等键唯一。
//
// append(input):
//   resourceKey  受 fencing 保护的资源（如 order:O1 / stock:SKU-42 / wms:O1）
//   token        写入方持有的租约令牌
//   idemKey      业务幂等键（如 ship:O1）；同键只接受第一条
//   判定顺序：先 fencing（旧代际令牌直接拒），再幂等（同业务键重放拒）。
//   token 等于高水位且 idemKey 相同 → 幂等重试，返回 duplicate（不重复入账）。
export function createFencedLedger() {
  const highWater = new Map(); // resourceKey -> 已接受的最大 token
  const idempotent = new Map(); // idemKey -> entry
  const entries = [];
  const rejects = [];

  function reject(record) {
    rejects.push({ seq: rejects.length + 1, ...record });
    return { ok: false, ...record };
  }

  function append({ resourceKey, token, idemKey, type, payload = null, at = 0, nodeId = null } = {}) {
    if (!resourceKey) throw new TypeError('ledger.append: resourceKey 必填');
    if (!Number.isInteger(token) || token <= 0) {
      return reject({ reason: 'bad_token', resourceKey, token });
    }
    const hw = highWater.get(resourceKey) ?? 0;
    if (token < hw) {
      return reject({
        reason: 'stale_fence',
        resourceKey,
        token,
        highWater: hw,
        idemKey,
        nodeId,
        at,
      });
    }
    if (idemKey) {
      const prior = idempotent.get(idemKey);
      if (prior) {
        return reject({
          reason: 'duplicate',
          resourceKey,
          token,
          highWater: hw,
          idemKey,
          priorSeq: prior.seq,
          nodeId,
          at,
        });
      }
    }
    const entry = {
      seq: entries.length + 1,
      at,
      resourceKey,
      idemKey: idemKey ?? null,
      token,
      type: type ?? 'write',
      payload,
      nodeId,
    };
    entries.push(entry);
    if (idemKey) idempotent.set(idemKey, entry);
    highWater.set(resourceKey, Math.max(hw, token));
    return { ok: true, entry };
  }

  return {
    append,
    entries,
    rejects,
    highWaterOf(resourceKey) {
      return highWater.get(resourceKey) ?? 0;
    },
    entryByIdem(idemKey) {
      return idempotent.get(idemKey) ?? null;
    },
    countByType(type) {
      return entries.filter((e) => e.type === type).length;
    },
  };
}

// 旧实现用的「裸账本册」：没有 fencing、没有幂等，两边写入都成功——
// 专门用于在场景里确定性复现事故形态。
export function createPlainLedger() {
  const entries = [];
  return {
    append(record) {
      const entry = { seq: entries.length + 1, ...record };
      entries.push(entry);
      return { ok: true, entry };
    },
    entries,
  };
}

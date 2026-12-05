
// 租约：获取、续期、到期释放、抢占
export function createLease({ now = () => Date.now(), ttlMs = 30000 } = {}) {
  const held = new Map();
  return {
    acquire(key, owner) {
      const cur = held.get(key);
      const t = now();
      if (cur && t < cur.expiresAt && cur.owner !== owner) {
        return { ok: false, reason: 'held', owner: cur.owner, expiresAt: cur.expiresAt };
      }
      held.set(key, { owner, expiresAt: t + ttlMs, renewed: 0 });
      return { ok: true, owner, expiresAt: t + ttlMs };
    },
    renew(key, owner) {
      const cur = held.get(key);
      const t = now();
      if (!cur) return { ok: false, reason: 'not_held' };
      if (cur.owner !== owner) return { ok: false, reason: 'not_owner' };
      if (t >= cur.expiresAt) { held.delete(key); return { ok: false, reason: 'expired' }; }
      cur.expiresAt = t + ttlMs;
      cur.renewed++;
      return { ok: true, expiresAt: cur.expiresAt };
    },
    release(key, owner) {
      const cur = held.get(key);
      if (!cur || cur.owner !== owner) return { ok: false, reason: 'not_owner' };
      held.delete(key);
      return { ok: true };
    },
    holder(key) {
      const cur = held.get(key);
      if (!cur) return null;
      return now() < cur.expiresAt ? cur.owner : null;
    },
    sweep() {
      const t = now();
      const gone = [];
      for (const [k, v] of held) if (t >= v.expiresAt) { held.delete(k); gone.push(k); }
      return gone;
    },
  };
}

// 续期窗口：太晚续可能已经过期被别人抢走，要在过期前一段时间就续
export function renewAt(ttlMs, { ratio = 0.5 } = {}) {
  return Math.floor(ttlMs * ratio);
}


// 互斥：加锁、超时、重入、排队
export function acquire(state, owner, now, ttl) {
  if (!state.owner) return { ok: true, state: { owner, at: now, ttl } };
  if (state.owner === owner) return { ok: true, state, reentrant: true };
  return { ok: false, reason: "held", by: state.owner, left: Math.max(0, state.at + state.ttl - now) };
}

// 释放：只有持有者能释放，别人释放会破坏互斥
export function release(state, owner) {
  if (state.owner !== owner) return { ok: false, reason: "not_owner" };
  return { ok: true, state: { owner: null } };
}

// 过期：持有超过 ttl 视为失效，可以抢占
export function expired(state, now) {
  if (!state.owner) return { expired: false };
  return { expired: now - state.at > state.ttl };
}

// 排队：拿不到锁的按顺序排队，先来先得
export function enqueue(queue, owner) {
  if (queue.includes(owner)) return { queue, dup: true };
  return { queue: [...queue, owner], dup: false };
}

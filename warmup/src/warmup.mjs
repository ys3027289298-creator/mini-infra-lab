
// 预热：权重爬坡、就绪判定、超时、回滚
export function weight(elapsedMs, { rampMs = 30000 } = {}) {
  if (rampMs <= 0) return 1;
  return Math.min(1, Math.max(0, elapsedMs / rampMs));
}

// 就绪：预热期间可以接流量但只能按权重接，不是完全不可用
export function ready(state, now) {
  // startedAt 为 0 是合法时间戳，不能用假值判断
  if (state.startedAt === undefined || state.startedAt === null) return { ready: false, reason: "not_started" };
  const w = weight(now - state.startedAt, state);
  return { ready: w > 0, weight: w };
}

// 超时：预热迟迟不完成要回滚，超时时间由预期的预热耗时定出
export function timeout(state, now) {
  const cap = state.rampMs * 3;
  return { timedOut: now - state.startedAt > cap, cap };
}

// 回滚：预热失败要把流量撤回，不能留一半
export function rollback(state) {
  return { ...state, weight: 0, rolledBack: true };
}

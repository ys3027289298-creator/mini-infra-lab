
// 重试预算：总额共享、按比例扣减、耗尽后不再重试
export function create(total) {
  let left = total;
  return {
    take(cost = 1) {
      if (left < cost) return { ok: false, left, need: cost };
      left -= cost;
      return { ok: true, left };
    },
    refund(cost = 1) { left += cost; return { left }; },
    get left() { return left; },
    get exhausted() { return left <= 0; },
  };
}

// 共享：一次请求里对多个下游的重试共用一份预算，否则每个都重试会放大成倍
export function share(budget, downstreams) {
  const per = Math.max(1, Math.floor(budget / Math.max(1, downstreams)));
  return { per, total: per * downstreams, note: downstreams > 1 ? "shared" : "single" };
}

// 判定：只有可重试的错误才消耗预算，业务错误不该重试
export function shouldRetry(kind, attempt, { maxAttempts = 3 } = {}) {
  if (!["timeout", "unavailable", "reset"].includes(kind)) return { retry: false, reason: "not_retryable" };
  if (attempt >= maxAttempts) return { retry: false, reason: "max_attempts" };
  return { retry: true };
}

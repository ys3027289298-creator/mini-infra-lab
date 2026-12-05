
// 限流：令牌桶、漏桶、滑动窗口，各有适用场景
export function createTokenBucket({ capacity = 10, refillPerSec = 1, now = () => Date.now() } = {}) {
  let tokens = capacity;
  let last = now();
  return {
    take(n = 1) {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSec);
      last = t;
      if (tokens < n) return { ok: false, left: tokens, waitMs: Math.ceil(((n - tokens) / refillPerSec) * 1000) };
      tokens -= n;
      return { ok: true, left: tokens };
    },
    get tokens() { return tokens; },
  };
}

// 滑动窗口：按时间戳记，精确但内存随窗口内请求数增长
export function createSlidingWindow({ limit = 5, windowMs = 1000, now = () => Date.now() } = {}) {
  const hits = [];
  return {
    allow() {
      const t = now();
      while (hits.length && t - hits[0] >= windowMs) hits.shift();
      if (hits.length >= limit) return { ok: false, left: 0, retryAfter: windowMs - (t - hits[0]) };
      hits.push(t);
      return { ok: true, left: limit - hits.length };
    },
  };
}

// 分层：不同调用方给不同配额，按重要性分
export function tierQuota(tier, { defaultQuota = 100 } = {}) {
  const table = { free: 10, basic: 100, pro: 1000, internal: 100000 };
  return table[tier] ?? defaultQuota;
}

// 拒绝策略：超限返回 429 并给 Retry-After，不能直接断开
export function rejectResponse(waitMs) {
  return { status: 429, headers: { 'retry-after': String(Math.ceil(waitMs / 1000)) } };
}

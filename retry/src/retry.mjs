// 重试预算：全局算，不能让重试本身变成放大器。
//
// 放大系数 amp = 1 + 每个请求的平均重试次数 × 每次重试覆盖的下游数。
// 下游承载上限为 capacity，进来的原始请求为 total，要求 total × amp ≤ capacity。
// 反解出 amp 的上界，再把上界摊回「单请求重试次数」和「下游数」。

// 一个请求的放大系数。retries 是每个下游平均重试次数，fanout 是下游数。
export function amplification(retriesPerCall, fanout) {
  if (!(retriesPerCall >= 0) || !(fanout >= 0)) return null;
  return 1 + retriesPerCall * fanout;
}

// 反解放大系数上界：total × amp ≤ capacity
export function maxAmplification(total, capacity) {
  if (!(total > 0) || !(capacity > 0)) return null;
  return capacity / total;
}

// 全局预算：给定下游数与每请求允许的重试次数，算放大系数并判定是否超限。
// 例：3 个下游、每请求 1 次重试 -> amp 4；若下游只能承受 3 倍，则超了。
export function retryBudget({ total, capacity, fanout, retriesPerCall }) {
  const amp = amplification(retriesPerCall, fanout);
  const bound = maxAmplification(total, capacity);
  if (amp === null || bound === null) return null;
  return {
    amp,
    bound,
    ok: amp <= bound,
    headroom: bound - amp,
  };
}

// 在放大系数上界内，每请求最多能重试几次（向下取整）。fanout 至少为 1。
export function allowedRetries(total, capacity, fanout) {
  const bound = maxAmplification(total, capacity);
  if (bound === null || !(fanout > 0)) return null;
  return Math.max(0, Math.floor((bound - 1) / fanout));
}

// 重试次数预算：按单请求计量。一次请求的尝试次数 = 1 + 重试次数，
// 乘下游数不能超过总预算（总预算以「下游调用次数」计）。
export function withinAttemptBudget({ maxAttempts, fanout, retriesPerCall }) {
  if (!(maxAttempts >= 1) || !(fanout >= 0) || !(retriesPerCall >= 0)) return null;
  const attempts = (1 + retriesPerCall) * fanout;
  return { attempts, budget: maxAttempts, ok: attempts <= maxAttempts };
}

// 重试退避：指数 + 抖动，上限封顶。抖动用注入的 rng，重放可复现。
export function backoffMs(attempt, { baseMs = 10, capMs = 1000, jitter = 0.1, rand = Math.random } = {}) {
  if (!(attempt >= 0)) return null;
  const raw = Math.min(capMs, baseMs * 2 ** attempt);
  const spread = raw * jitter;
  return Math.round(raw - spread / 2 + rand() * spread);
}

// 只对幂等且可重试的状态码重试，与 proxy 的策略对齐
export function shouldRetry({ method, status }) {
  const idempotent = ['GET', 'HEAD', 'PUT', 'DELETE'].includes(String(method ?? '').toUpperCase());
  if (!idempotent) return false;
  return status === 502 || status === 503 || status === 504 || status === 'timeout';
}

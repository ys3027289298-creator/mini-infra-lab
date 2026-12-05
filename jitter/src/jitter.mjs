
// 抖动：退避策略、抖动比例、上限、多客户端去同步
export function backoff(attempt, { baseMs = 100, maxMs = 30000 } = {}) {
  return Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
}

// 全抖动：在零到上限之间随机，能把所有客户端彻底打散
export function full(limit, rand = Math.random) {
  return Math.floor(rand() * limit);
}

// 等抖动：只在最后一段随机，保留退避的整体递增
export function equal(limit, { ratio = 0.5, rand = Math.random } = {}) {
  const base = limit * (1 - ratio);
  return Math.floor(base + rand() * limit * ratio);
}

// 去同步：多个客户端用同一个基准退避会同时重连，加抖动之后到达时间被摊开
export function spread(clients, attempt, { baseMs = 100 } = {}) {
  const limit = backoff(attempt, { baseMs });
  return clients.map((c, i) => ({ client: c, delayMs: equal(limit, { rand: () => ((i + 1) / (clients.length + 1)) }) }));
}

// 上限：抖动后不能超过最大等待，否则用户等太久
export function clamp(delay, maxMs) {
  return Math.min(maxMs, Math.max(0, delay));
}

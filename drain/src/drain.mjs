
// 优雅下线：停止接新请求、等待在途、超时强杀、状态上报
export function nextState(state, event, ctx = {}) {
  if (state === 'serving' && event === 'shutdown') return { state: 'draining', acceptNew: false };
  if (state === 'draining' && event === 'inflight_zero') return { state: 'stopped' };
  if (state === 'draining' && event === 'timeout') return { state: 'forced', inflight: ctx.inflight ?? 0 };
  return { state };
}

// 等待：在途请求为零才算排空，长连接要单独算
export function drained(ctx) {
  const inflight = (ctx.requests ?? 0) + (ctx.streams ?? 0);
  return { drained: inflight === 0, inflight };
}

// 超时：等待有上限，超了要么强杀要么延长，延长要有次数限制
export function extend(waitedMs, { maxWaitMs = 30000, stepMs = 10000, extended = 0, maxExtend = 1 } = {}) {
  if (waitedMs < maxWaitMs) return { action: 'wait', remaining: maxWaitMs - waitedMs };
  if (extended < maxExtend) return { action: 'extend', newLimit: maxWaitMs + stepMs, extended: extended + 1 };
  return { action: 'force' };
}

// 摘流量：下线前要先从负载均衡里摘掉，否则还有新请求进来
export function deregister(order = ['lb', 'app', 'db']) {
  return { steps: order.map((s) => `stop_${s}`), reversed: [...order].reverse().map((s) => `stop_${s}`) };
}

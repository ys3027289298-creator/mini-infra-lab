
// 健康检查：分级探针、依赖检查、超时、状态聚合
export function aggregate(checks) {
  // 任何一个 down 就是 down，任何一个 degraded 就是 degraded
  if (!checks?.length) return 'unknown';
  if (checks.some((c) => c.state === 'down')) return 'down';
  if (checks.some((c) => c.state === 'degraded')) return 'degraded';
  return 'up';
}

// 依赖检查：并行跑但要有总超时，慢依赖不能拖垮整个探针
export async function withTimeout(fn, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkDependencies(deps, { timeoutMs = 100, probe } = {}) {
  const results = await Promise.all(deps.map(async (d) => {
    try {
      const r = await withTimeout(() => probe(d), timeoutMs);
      return { name: d.name, state: r === false ? 'down' : 'up' };
    } catch { return { name: d.name, state: 'down' }; }
  }));
  return { overall: aggregate(results), results };
}

// 存活与就绪要分开：存活看进程，就绪看依赖
export function liveness() { return { state: 'up' }; }
export function readiness(depReport) { return { state: depReport.overall }; }

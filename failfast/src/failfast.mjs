
// 快速失败：前置检查、短路、状态缓存、恢复探测
export function check(deps) {
  const down = Object.entries(deps ?? {}).filter(([, v]) => !v).map(([k]) => k);
  return { ok: down.length === 0, down };
}

// 短路：已知不可用的依赖直接拒，不要每次都去试
export function shortCircuit(state, now) {
  if (!state.downUntil) return { block: false };
  return now < state.downUntil ? { block: true, until: state.downUntil } : { block: false, expired: true };
}

// 恢复探测：熔断之后要有探针，探针成功才放流量
export function probe(state, result) {
  if (!state.downUntil) return { ...state };
  return result.ok ? { ...state, downUntil: null, healthy: true } : { ...state, attempts: (state.attempts ?? 0) + 1 };
}

// 代价：失败的代价远高于等待，所以不确定时宁可先拒
export function preferFail(costFail, costWait) {
  return { preferFail: costFail < costWait };
}

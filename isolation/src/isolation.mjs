
// 隔离：故障域划分、爆炸半径、降级、依赖隔离
export function blastRadius(failed, total) {
  if (!(total > 0)) return { ratio: 0, affected: 0 };
  return { ratio: failed / total, affected: failed };
}

// 舱壁：每个依赖一个独立池，一个慢不会拖垮全部
export function bulkhead(pools) {
  const out = {};
  for (const [name, { size, used }] of Object.entries(pools)) {
    out[name] = { size, used, free: Math.max(0, size - used), saturated: used >= size };
  }
  return out;
}

// 降级：依赖不可用时返回什么，要有默认值而不是抛错
export function degrade(name, deps) {
  const d = deps[name];
  if (!d) return { mode: 'fail', reason: 'unknown_dep' };
  if (d.circuit === 'open') return { mode: 'fallback', value: d.fallback ?? null };
  if (d.slow) return { mode: 'timeout_cap', capMs: d.capMs ?? 1000 };
  return { mode: 'normal' };
}

// 共享：两个服务共用一个线程池等于没有隔离，要把「是否有共享资源」显式列出来
export function sharedResources(services) {
  const seen = new Map();
  const shared = [];
  for (const s of services) {
    for (const r of s.uses ?? []) {
      if (seen.has(r)) shared.push({ resource: r, between: [seen.get(r), s.name] });
      else seen.set(r, s.name);
    }
  }
  return shared;
}

// 优先级：资源紧张时先保核心链路
export function protect(services, { core = ['login', 'pay'] } = {}) {
  const kept = services.filter((s) => core.includes(s.name));
  return { kept: kept.map((s) => s.name), dropped: services.filter((s) => !core.includes(s.name)).map((s) => s.name) };
}

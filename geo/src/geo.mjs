
// 地域路由：就近选择、故障转移、数据驻留约束
export function nearest(clientRegion, regions) {
  const r = regions.find((x) => x.region === clientRegion && x.healthy !== false);
  if (r) return { region: r.region, exact: true };
  // 没有同区域的，按配置的顺序取第一个健康的
  const fallback = regions.find((x) => x.healthy !== false);
  return fallback ? { region: fallback.region, exact: false } : null;
}

// 数据驻留：某些数据不许出境，只能在指定区域处理
export function residency(dataRegion, targetRegion, rules = []) {
  for (const rule of rules) {
    if (!rule.match(dataRegion)) continue;
    if (!rule.allow.includes(targetRegion)) {
      return { ok: false, reason: 'residency', allowed: rule.allow };
    }
  }
  return { ok: true };
}

// 故障转移：主区域不健康才切，且要限制切走的比例，避免所有流量压到一个备区
export function failover(regions, { maxShift = 0.5 } = {}) {
  const healthy = regions.filter((x) => x.healthy !== false);
  if (!healthy.length) return { ok: false, reason: 'none_healthy' };
  const weights = healthy.map((r) => r.weight ?? 1);
  const sum = weights.reduce((a, b) => a + b, 0);
  let shifted = 0;
  const out = healthy.map((r, i) => {
    const share = weights[i] / sum;
    if (share > maxShift) { shifted += share - maxShift; return { ...r, share: maxShift }; }
    return { ...r, share };
  });
  return { ok: true, plan: out, shifted };
}

// 延迟：跨区访问的耗时约等于网络往返加处理耗时，选区域要按总耗时而不是只有网络
export function cost(rtt, processMs, weight = { rtt: 1, process: 1 }) {
  return rtt * weight.rtt + processMs * weight.process;
}

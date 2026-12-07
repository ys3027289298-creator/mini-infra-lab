
// 热点缓存：命中、预热、淘汰、一致性
export function hit(map, key) {
  if (!map.has(key)) return { hit: false };
  const e = map.get(key);
  return { hit: true, value: e.value, at: e.at };
}

// 预热：冷启动要按历史访问量预热，预热的数量由内存预算定出
export function warmup(history, budget) {
  const count = new Map();
  for (const k of history) count.set(k, (count.get(k) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, budget).map(([k]) => k);
}

// 淘汰：满了淘汰最久未用的，访问要更新时间戳
export function evict(map, cap, now) {
  if (map.size <= cap) return { evicted: [] };
  const order = [...map.entries()].sort((a, b) => a[1].at - b[1].at);
  const n = map.size - cap;
  return { evicted: order.slice(0, n).map(([k]) => k) };
}

// 一致：缓存的值要和源一致，不一致时以源为准并回写
export function reconcile(cached, source) {
  if (source === undefined) return { action: "drop" };
  if (cached === source) return { action: "keep" };
  return { action: "write", value: source };
}

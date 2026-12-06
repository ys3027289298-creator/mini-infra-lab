
// 会话亲和：按键落点、一致性、失效回退
export function pick(key, nodes, { salt = "" } = {}) {
  if (!nodes.length) return null;
  let h = 0;
  const s = String(key) + salt;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return nodes[h % nodes.length];
}

// 一致性：节点增减时希望大部分键的落点不变，简单取模做不到，要有稳定的替代
export function stablePick(key, nodes, { replicas = 50 } = {}) {
  if (!nodes.length) return null;
  const ring = [];
  for (const n of nodes) {
    for (let i = 0; i < replicas; i++) {
      let h = 0;
      for (const c of n + "#" + i) h = (h * 31 + c.charCodeAt(0)) >>> 0;
      ring.push({ h, n });
    }
  }
  ring.sort((a, b) => a.h - b.h);
  let kh = 0;
  for (const c of String(key)) kh = (kh * 31 + c.charCodeAt(0)) >>> 0;
  const hit = ring.find((r) => r.h >= kh) ?? ring[0];
  return hit.n;
}

// 回退：亲和节点挂了要能落到备选，而不是直接失败
export function fallback(key, nodes, unhealthy) {
  const healthy = nodes.filter((n) => !unhealthy.includes(n));
  if (!healthy.length) return { node: null, reason: "all_down" };
  return { node: stablePick(key, healthy), degraded: healthy.length < nodes.length };
}

// 粘性：同一会话必须落到同一节点，否则本地缓存全失效
export function sticky(sessionId, nodes) {
  return stablePick(sessionId, nodes);
}

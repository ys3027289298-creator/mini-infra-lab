
// 负载均衡：轮询、加权、最少连接、一致性哈希
export function roundRobin(n, state = { i: 0 }) {
  if (n <= 0) return -1;
  const idx = state.i % n;
  state.i = (state.i + 1) % n;
  return idx;
}

export function weighted(servers, cursor) {
  const total = servers.reduce((a, s) => a + (s.weight ?? 1), 0);
  if (!total) return null;
  let p = cursor % total;
  for (const s of servers) {
    p -= s.weight ?? 1;
    if (p < 0) return s;
  }
  return servers[servers.length - 1];
}

export function leastConn(servers) {
  const up = servers.filter((s) => s.up !== false);
  if (!up.length) return null;
  return up.reduce((a, b) => ((b.conn ?? 0) < (a.conn ?? 0) ? b : a));
}

// 一致性哈希：加节点只影响相邻的一段，不像取模那样全搬
export function hashKey(key, ring) {
  if (!ring?.length) return null;
  let h = 0x811c9dc5;
  const s = String(key);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  const sorted = [...ring].sort((a, b) => a.hash - b.hash);
  const point = h % 10000;
  return sorted.find((r) => r.hash >= point) ?? sorted[0];
}

// 虚拟节点：一个物理节点映射多个点，让分布更均匀
export function buildRing(nodes, { vnodes = 3 } = {}) {
  const ring = [];
  for (const n of nodes) {
    for (let i = 0; i < vnodes; i++) {
      let h = 0x811c9dc5;
      const s = `${n.id}#${i}`;
      for (let j = 0; j < s.length; j++) { h ^= s.charCodeAt(j); h = Math.imul(h, 16777619) >>> 0; }
      ring.push({ id: n.id, hash: h % 10000 });
    }
  }
  return ring;
}

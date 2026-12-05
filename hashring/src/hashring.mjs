
// 一致性哈希：环构建、虚拟节点、路由、增删节点的影响面
export function createRing(nodes, { replicas = 100, hash } = {}) {
  const ring = [];
  for (const n of nodes) {
    for (let i = 0; i < replicas; i++) {
      ring.push({ hash: hash(`${n}#${i}`), node: n });
    }
  }
  ring.sort((a, b) => a.hash - b.hash);
  return ring;
}

// 路由：找第一个大于等于键哈希的节点，没有就回到环首
export function lookup(ring, keyHash) {
  if (!ring.length) return null;
  let lo = 0, hi = ring.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ring[mid].hash >= keyHash) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  return ring[ans].node;
}

// 影响面：加一个节点之后有多少键会换主，比例约等于新节点占比
export function impact(nodes, newNode, keys, hash) {
  const before = createRing(nodes, { hash });
  const after = createRing([...nodes, newNode], { hash });
  let moved = 0;
  for (const k of keys) {
    if (lookup(before, hash(k)) !== lookup(after, hash(k))) moved++;
  }
  return { moved, total: keys.length, ratio: keys.length ? moved / keys.length : 0 };
}

// 均衡度：虚拟节点太少会导致分布不均，用最大占比衡量
export function balance(ring, keys, hash) {
  const count = new Map();
  for (const k of keys) {
    const n = lookup(ring, hash(k));
    count.set(n, (count.get(n) ?? 0) + 1);
  }
  const total = keys.length || 1;
  return { max: Math.max(0, ...count.values()) / total, nodes: count.size };
}

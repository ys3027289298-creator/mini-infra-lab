
// 副本与故障接管：一台节点挂了，它在环上的区间由顺时针下一台接管，
// 接管者自己的一份 + 挂掉的一份，压力翻倍。副本就放在环上的下一个位置，
// 让接管者手里本来就有数据；副本数按能接受的同时故障数定；
// 副本也覆盖不了时，缓存层直接返回未命中，绝不穿透到数据库。

function fnv(s) {
  let x = 2166136261;
  for (const c of String(s)) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x >>> 0;
}

// 建环：每个物理节点放 replicas 个虚拟节点，token 按哈希排序
export function buildRing(nodes, { replicas = 128, hash = fnv } = {}) {
  const ring = [];
  for (const node of nodes) {
    for (let i = 0; i < replicas; i++) {
      ring.push({ h: hash(`${node}#${i}`), node });
    }
  }
  ring.sort((a, b) => a.h - b.h || String(a.node).localeCompare(String(b.node)));
  return ring;
}

// 环上第一个哈希 >= keyHash 的 token 下标，没有就回到环首（下标 0）
export function successorIndex(ring, keyHash) {
  if (!ring.length) return -1;
  let lo = 0, hi = ring.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ring[mid].h >= keyHash) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  return ans;
}

// 副本链：从键的主落点开始沿环顺时针收集 distinct 物理节点，
// 第一个是主，后面 copies-1 个就是放在环上下一个位置的副本。
export function replicaChain(ring, keyHash, { copies = 3 } = {}) {
  if (!ring.length || copies <= 0) return [];
  const start = successorIndex(ring, keyHash);
  const chain = [];
  const seen = new Set();
  for (let step = 0; step < ring.length && chain.length < copies; step++) {
    const token = ring[(start + step) % ring.length];
    if (!seen.has(token.node)) {
      seen.add(token.node);
      chain.push(token.node);
    }
  }
  return chain;
}

// 故障路由：沿副本链跳过 dead 集合里的节点，返回第一个存活副本及其角色
export function routeWithFailover(chain, dead = new Set()) {
  const deadSet = dead instanceof Set ? dead : new Set(dead);
  for (let i = 0; i < chain.length; i++) {
    if (!deadSet.has(chain[i])) {
      return { node: chain[i], index: i, role: i === 0 ? 'primary' : 'replica', alive: true };
    }
  }
  return { node: null, index: -1, role: null, alive: false };
}

// 覆盖判定：链上还有任意一个存活副本，这份数据就可读
export function coverage(chain, dead = new Set()) {
  const deadSet = dead instanceof Set ? dead : new Set(dead);
  const alive = chain.filter((n) => !deadSet.has(n));
  return { covered: alive.length > 0, alive, deadOnChain: chain.filter((n) => deadSet.has(n)) };
}

// 要扛住 f 台同时故障，至少需要 f+1 份拷贝（主 + f 个副本）
export function copiesForFailures(failures) {
  if (!Number.isInteger(failures) || failures < 0) throw new RangeError('failures must be a non-negative integer');
  return failures + 1;
}

// copies 份拷贝是否扛得住 f 台同时故障：f < copies 时至少剩一份
export function survivesFailures(copies, failures) {
  return copies > failures;
}

// 覆盖不了时的降级决策：直接返回未命中，penetrateDb=false，
// 回源还是返回空交给上层决定——缓存层不允许把流量压给数据库。
export function degradeDecision(routed) {
  if (routed?.alive) return { action: 'serve', node: routed.node, penetrateDb: false };
  return { action: 'return_miss', node: null, penetrateDb: false, reason: 'no_replica' };
}

// 读路径：按故障链找存活副本并取数；所有副本都不可用时返回降级未命中，
// fetch 一次都不会被调用，从结构上保证不穿透。
export async function readReplicated(ring, keyHash, dead, fetch, { copies = 3 } = {}) {
  const chain = replicaChain(ring, keyHash, { copies });
  const routed = routeWithFailover(chain, dead);
  const decision = degradeDecision(routed);
  if (decision.action === 'return_miss') {
    return { hit: false, degraded: true, reason: 'no_replica', chain, tried: [] };
  }
  try {
    const value = await fetch(routed.node);
    if (value === undefined || value === null) {
      return { hit: false, degraded: false, node: routed.node, role: routed.role, chain };
    }
    return { hit: true, value, node: routed.node, role: routed.role, chain, degraded: false };
  } catch (err) {
    return { hit: false, degraded: true, reason: err?.message ?? String(err), chain, node: routed.node };
  }
}

// 接管负载估算：挂掉节点的份额由下一台接管，接管者总份额 = 自己的 + 挂掉的。
// 均匀分片时各占 1/N，一台挂后接管者份额 2/N，正好是平均值的 2 倍。
export function takeoverLoad({ ownShare, failedShares = [] }) {
  const taken = failedShares.reduce((a, s) => a + s, 0);
  const share = ownShare + taken;
  return { share, multiplier: ownShare > 0 ? share / ownShare : Infinity };
}


// 客户端拓扑映射：客户端缓存了「键（或槽/环）到节点」的映射。
// 服务端扩缩容后版本号推进并推送；客户端不能收到新版就立刻全切，
// 否则切换瞬间新映射指向的节点还没数据，产生一批必然未命中。
// 做法是新旧两份映射并存一个过渡窗口，窗口长度按客户端数量定出。

// 并存窗口：客户端越多，推送传播与慢客户端收敛越慢，窗口要越长。
// baseMs 是保底，perClientMs 是每个客户端摊到的传播预算，maxMs 封顶。
export function overlapWindowMs(clientCount, { baseMs = 2000, perClientMs = 50, maxMs = 120000 } = {}) {
  const n = Math.max(0, Math.floor(Number(clientCount) || 0));
  return Math.min(maxMs, baseMs + n * perClientMs);
}

// 版本推送载荷：客户端只认版本号单调前进的映射
export function pushNotification(version, { issuedAt = 0 } = {}) {
  return { type: 'topology_mapping', version, issuedAt };
}

export function isNewerVersion(next, current) {
  return Number(next) > Number(current);
}

// 一份映射快照：version 单调，route(key) 返回该版本下键应去的节点。
// 用函数而不是逐键表：一致性哈希/槽位表的映射是算出来的，不是全量键表。
export function createMapping(version, route, { issuedAt = 0 } = {}) {
  if (typeof route !== 'function') throw new TypeError('route must be a function');
  return { version: Number(version), route, issuedAt };
}

// 客户端缓存状态：current 是新映射，previous 在并存窗口内保留旧映射
export function createClientCache() {
  return { current: null, previous: null, appliedVersions: [] };
}

// 应用新版本：旧版本（含同版本重复推送）一律拒绝；当前映射挪进 previous，
// 并记下并存截止时刻。now 由调用方传入，方便测试与计时。
export function applyMapping(cache, mapping, now, overlapMs) {
  if (!cache || typeof cache !== 'object') throw new TypeError('cache required');
  if (cache.current && !isNewerVersion(mapping.version, cache.current.version)) {
    return { applied: false, reason: 'stale_version', version: mapping.version, current: cache.current.version };
  }
  const windowMs = overlapMs ?? overlapWindowMs(cache.clientCount ?? 0);
  cache.previous = cache.current ? { mapping: cache.current, until: now + windowMs } : null;
  cache.current = mapping;
  cache.appliedVersions.push(mapping.version);
  return {
    applied: true,
    version: mapping.version,
    overlapUntil: cache.previous ? cache.previous.until : null,
    windowMs: cache.previous ? windowMs : 0,
  };
}

// 窗口到期后清掉旧映射；幂等
export function expireOverlap(cache, now) {
  if (cache.previous && now >= cache.previous.until) {
    cache.previous = null;
    return { expired: true };
  }
  return { expired: false };
}

// 解析键的落点：并存窗口内同时给出新映射主选和旧映射备选
export function resolveMapping(cache, key, now) {
  if (!cache.current) return { node: null, legacyNode: null, overlapping: false };
  const node = cache.current.route(key);
  const overlapping = Boolean(cache.previous && now < cache.previous.until);
  const legacyNode = overlapping ? cache.previous.mapping.route(key) : null;
  return { node, legacyNode, overlapping };
}

// 平滑读路径：先按新映射读；新节点未命中且仍在并存窗口，就回旧映射节点再读一次。
// 这样切换那一刻数据还在旧节点上的键不会必然穿透。fetch(node) 返回值或抛错都按未命中处理。
export async function smoothRead(cache, key, now, fetch) {
  const resolved = resolveMapping(cache, key, now);
  const tried = [];
  const tryNode = async (node, role) => {
    tried.push({ node, role });
    try {
      const value = await fetch(node);
      if (value !== undefined && value !== null) return { hit: true, value, node, role };
    } catch {
      // 节点故障/读取错误与未命中走同一条平滑回退路径
    }
    return null;
  };
  const primary = await tryNode(resolved.node, 'current');
  if (primary) return { ...primary, tried, overlap: resolved.overlapping };
  if (resolved.overlapping && resolved.legacyNode !== resolved.node) {
    const legacy = await tryNode(resolved.legacyNode, 'legacy');
    if (legacy) return { ...legacy, tried, overlap: true, fellBack: true };
  }
  return { hit: false, value: null, node: resolved.node, tried, overlap: resolved.overlapping };
}

// 用取模构造一个映射快照，方便复现 8→12 那种版本切换
export function moduloMapping(version, nodeCount, nodes, { hash = (s) => {
  let x = 2166136261;
  for (const c of String(s)) { x ^= c.charCodeAt(0); x = Math.imul(x, 16777619) >>> 0; }
  return x >>> 0;
} } = {}) {
  const list = nodes ?? Array.from({ length: nodeCount }, (_, i) => `n${i}`);
  return createMapping(version, (key) => list[hash(String(key)) % nodeCount]);
}

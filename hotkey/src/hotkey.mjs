
// 热点键：某个键的访问量再大，一致性哈希也只能把它放在一台上，
// 环解决不了单点热点。办法是给热点键加随机后缀，复制成多份打散到多台；
// 读取的扇出与合并封在 createHotKeyReader 里，调用方拿到的就是一个值。

// 与其它模块一致的 FNV-1a，用于后缀到节点的确定性路由
function hash(s) {
  let x = 2166136261;
  for (const c of String(s)) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x >>> 0;
}

// 热点发现：一个键占总访问量的比例超过 minShare 就算热点。
// 用占比而不是「超过均值 N 倍」：均值本身被热点抬高，会漏判。
export function findHotKeys(counts, { minShare = 0.1, minCount = 1 } = {}) {
  const entries = counts instanceof Map ? [...counts.entries()] : Object.entries(counts);
  const total = entries.reduce((acc, [, c]) => acc + Number(c || 0), 0);
  if (total <= 0) return [];
  return entries
    .map(([key, count]) => ({ key: String(key), count: Number(count || 0), share: Number(count || 0) / total }))
    .filter((k) => k.count >= minCount && k.share >= minShare)
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// 打散：逻辑键 hot 变成 hot#0 .. hot#width-1 共 width 个分片键
export function scatterSuffixes(key, width) {
  if (!Number.isInteger(width) || width <= 0) {
    throw new RangeError('width must be a positive integer');
  }
  return Array.from({ length: width }, (_, i) => `${key}#${i}`);
}

// 随机选一个后缀：单次读只打一个副本时用，rng 可注入以便测试
export function pickSuffixIndex(width, rng = Math.random) {
  return Math.min(width - 1, Math.max(0, Math.floor(rng() * width)));
}

// 后缀落点表：route 把后缀键映射成节点，一眼看清打散到了哪几台
export function scatterRoute(key, width, route) {
  return scatterSuffixes(key, width).map((suffix, index) => ({ index, suffix, node: route(suffix) }));
}

// 确定性分布：每个节点分到多少个后缀，峰值后缀占比是多少。
// 后缀均匀时，随机选后缀的读负载就按这个比例摊开。
export function suffixDistribution(key, width, route) {
  const rows = scatterRoute(key, width, route);
  const counts = new Map();
  for (const r of rows) counts.set(r.node, (counts.get(r.node) ?? 0) + 1);
  const perNode = [...counts.values()];
  return {
    rows,
    counts: new Map(counts),
    nodeCount: counts.size,
    maxSuffixShare: width ? Math.max(...perNode.map((c) => c / width)) : 0,
  };
}

// 合并多个分片的读结果。partials 每项：{ suffix, shard, hit, value, version? }
//   'replica'：每个后缀是同一份值的副本，取版本最新者（缓存副本可能先后有新旧）
//   'first'  ：取第一个命中的分片，适合没有版本号的场景
//   'slices' ：每个后缀存的是一段数组切片，按后缀顺序拼接成完整结果
export function mergeReads(partials, { strategy = 'replica' } = {}) {
  const list = [...(partials || [])];
  const hits = list.filter((p) => p && p.hit);
  if (!hits.length) {
    return { hit: false, value: null, sources: [], missing: list.map((p, i) => p?.suffix ?? i) };
  }
  if (strategy === 'slices') {
    const value = hits.flatMap((p) => (Array.isArray(p.value) ? p.value : [p.value]));
    return {
      hit: true,
      value,
      sources: hits.map((p) => p.suffix),
      missing: list.filter((p) => !p.hit).map((p) => p?.suffix),
    };
  }
  if (strategy === 'first') {
    const p = hits[0];
    return { hit: true, value: p.value, chosen: p.suffix, sources: [p.suffix], partial: list.length > 1 };
  }
  const best = hits.reduce((acc, p) => {
    const va = acc.version === undefined || acc.version === null ? -Infinity : acc.version;
    const vb = p.version === undefined || p.version === null ? -Infinity : p.version;
    return vb > va ? p : acc;
  });
  return {
    hit: true,
    value: best.value,
    chosen: best.suffix,
    sources: hits.map((p) => p.suffix),
    staleCopies: hits.length - 1,
  };
}

// 热点键读写器：合并逻辑在读取路径内部，业务代码只调 readHot，不自己拼分片。
//   route(suffix) -> 节点；get(suffix) -> 值（未命中返回 undefined/null）；
//   set(suffix, value) 写所有后缀副本。
export function createHotKeyReader({ route, get, set, width = 4, merge = 'replica' } = {}) {
  if (typeof route !== 'function' || typeof get !== 'function') {
    throw new TypeError('route and get are required');
  }

  async function readHot(key, { mode = 'fanout', rng = Math.random } = {}) {
    const suffixes = scatterSuffixes(key, width);
    if (mode === 'one') {
      const suffix = suffixes[pickSuffixIndex(width, rng)];
      const value = await get(suffix);
      return { hit: value !== undefined && value !== null, value, suffix, node: route(suffix), mode };
    }
    // 扇出：单个分片出错或未命中只按 miss 参与合并，不拖垮整个热点读
    const partials = await Promise.all(
      suffixes.map(async (suffix) => {
        try {
          const value = await get(suffix);
          return { suffix, shard: route(suffix), hit: value !== undefined && value !== null, value };
        } catch (err) {
          return { suffix, shard: route(suffix), hit: false, error: err?.message ?? String(err) };
        }
      }),
    );
    return { ...mergeReads(partials, { strategy: merge }), mode, partials };
  }

  // 写热点键：所有后缀副本都要写，否则打散后读到的是旧/空副本
  async function writeHot(key, value) {
    const suffixes = scatterSuffixes(key, width);
    if (typeof set === 'function') {
      await Promise.all(suffixes.map((suffix) => set(suffix, value)));
    }
    return { key, width, suffixes };
  }

  return { readHot, writeHot, width };
}

// 模拟 N 次热点访问按随机后缀落到节点的负载，返回峰值占比，验证打散效果
export function simulateHotLoad(key, width, route, requests, { rng = Math.random } = {}) {
  const counts = new Map();
  for (let i = 0; i < requests; i++) {
    const suffix = `${key}#${pickSuffixIndex(width, rng)}`;
    const node = route(suffix);
    counts.set(node, (counts.get(node) ?? 0) + 1);
  }
  const total = requests || 1;
  const shares = [...counts.values()].map((c) => c / total);
  return { counts: Object.fromEntries(counts), nodeCount: counts.size, maxShare: Math.max(0, ...shares) };
}

// 便捷路由：用 FNV 把后缀哈希到 nodes 里的某一台（测试与示例用）
export function moduloRoute(nodes) {
  if (!nodes.length) throw new RangeError('nodes must not be empty');
  return (suffix) => nodes[hash(suffix) % nodes.length];
}

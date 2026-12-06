// 限流阈值：不能拍脑袋，要按下游承载能力倒推。
// 做法是从数据库连接数往上算：DB 连接 → 数据层并发 → 应用线程 → 网关并发，
// 每层算出能承受的并发，取最小值作为整条链路的阈值；最小值通常就在数据库那一层。
// 加缓存后命中请求不占 DB 连接，链路能承受的并发随之抬高；冷启动时命中率约为 0。

// 相对误差（口径同 distribution）：|估计-实测| / 实测
export function relativeError(estimated, actual) {
  if (actual === 0) return estimated === 0 ? 0 : Infinity;
  return Math.abs(estimated - actual) / Math.abs(actual);
}

// 数据库层并发上限：连接数要扣掉预留（管理连接、批处理、健康检查），不能全给业务
export function dbConcurrency({ connections, reserve = 0.1 } = {}) {
  if (!(connections > 0)) throw new Error('connections must be positive');
  if (reserve < 0 || reserve >= 1) throw new Error('reserve must be in [0,1)');
  return Math.floor(connections * (1 - reserve));
}

// 连接数换算可持续 QPS：每条连接上的一次查询平均占用 holdMs（Little 定律）
export function qpsFromConnections(concurrency, holdMs) {
  if (!(holdMs > 0)) throw new Error('holdMs must be positive');
  return concurrency / (holdMs / 1000);
}

// 并发阈值换算成限流 QPS：阈值并发 / 单请求耗时
export function thresholdQps(threshold, latencyMs) {
  if (!(latencyMs > 0)) throw new Error('latencyMs must be positive');
  return threshold / (latencyMs / 1000);
}

// 单层能力的最小化工具：给一批层的并发上限，返回最紧的那层
export function tightestLayer(layers) {
  if (!Array.isArray(layers) || layers.length === 0) return null;
  return layers.reduce((worst, layer) => (layer.concurrency < worst.concurrency ? layer : worst));
}

// 核心倒推：从 DB 连接数逐层向上算，取整条链路的最小并发阈值。
// cacheHitRate 是缓存命中率：总请求中只有 (1-h) 回源占 DB 连接，
// 所以 DB 约束折算到「总入口并发」口径为 dbCeiling / (1-h)。
export function deriveChainThreshold(input = {}) {
  const {
    dbConnections,
    dbReserve = 0.1,
    appWorkers,
    gatewayConcurrency,
    cacheHitRate = 0,
  } = input;
  if (!(dbConnections > 0)) throw new Error('dbConnections must be positive');
  if (!(appWorkers > 0)) throw new Error('appWorkers must be positive');
  if (!(gatewayConcurrency > 0)) throw new Error('gatewayConcurrency must be positive');
  if (cacheHitRate < 0 || cacheHitRate >= 1) throw new Error('cacheHitRate must be in [0,1)');

  const dbCeiling = dbConcurrency({ connections: dbConnections, reserve: dbReserve });
  const dbEquivalentTotal = cacheHitRate === 0 ? dbCeiling : dbCeiling / (1 - cacheHitRate);

  // database 层是「回源口径」；其余三层是「总入口并发口径」，阈值在后者里取 min
  const layers = [
    { name: 'database', limit: dbCeiling, scope: 'miss', basis: `connections=${dbConnections},reserve=${dbReserve}` },
    { name: 'database_equiv', limit: dbEquivalentTotal, scope: 'total', basis: `dbCeiling/(1-hit=${cacheHitRate})` },
    { name: 'app', limit: appWorkers, scope: 'total', basis: 'worker_threads' },
    { name: 'gateway', limit: gatewayConcurrency, scope: 'total', basis: 'gateway_concurrency' },
  ];
  const totalLayers = layers.filter((l) => l.scope === 'total');
  const bottleneck = tightestLayer(totalLayers.map((l) => ({ name: l.name, concurrency: l.limit })));

  return {
    threshold: Math.floor(bottleneck.concurrency),
    bottleneck: bottleneck.name,
    dbCeiling,
    dbEquivalentTotal: Math.round(dbEquivalentTotal * 1000) / 1000,
    layers: layers.map((l) => ({ ...l, limit: Math.round(l.limit * 1000) / 1000 })),
  };
}

// 来源校准：倒推阈值要和全链路压测实测承载对一遍，误差不超过两成才能作为限流值
export function calibrateThreshold(derived, measured, { tolerance = 0.2 } = {}) {
  const error = relativeError(derived, measured);
  return { derived, measured, error, withinTolerance: error <= tolerance };
}

// 限流动作：阈值内放行；超过阈值的请求进入排队或拒绝（排队见 queue 模块）。
// 这里给一个确定性的准入判定，避免阈值被当成软建议。
export function admitByThreshold({ inFlight, threshold }) {
  if (!(threshold > 0)) throw new Error('threshold must be positive');
  if (inFlight >= threshold) return { admit: false, reason: 'over_threshold', overflow: inFlight - threshold + 1 };
  return { admit: true, left: threshold - inFlight };
}

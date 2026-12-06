// 流量分布：大促容量要按接口分别估，不能只看总量三倍。
// 事故教训：日常峰值在白天，流量分散在几十个接口；零点开抢几乎全部集中在两个接口。
// 总量三倍没错，错在分布——同一个总量压到两个接口上，单接口并发是白天的几十倍。

// 相对误差：估计值相对实测值；实测为 0 时，估计也为 0 才算零误差，否则视为无穷大
export function relativeError(estimated, actual) {
  if (actual === 0) return estimated === 0 ? 0 : Infinity;
  return Math.abs(estimated - actual) / Math.abs(actual);
}

// 归一化份额：入参可以是 { endpoint, requests } 数组，也可以是 { 接口: 权重 } 映射。
// 权重用请求数、访问量或已有份额都可以，出来的都是同一口径的占比。
export function normalizeShares(entries) {
  const rows = [];
  for (const e of entries) {
    const endpoint = e.endpoint ?? e.name ?? e.key;
    if (endpoint === undefined || endpoint === null) continue;
    rows.push({ endpoint: String(endpoint), weight: e.share ?? e.requests ?? e.count ?? 0 });
  }
  const total = rows.reduce((a, r) => a + r.weight, 0);
  if (!(total > 0)) return { shares: {}, total: 0 };
  const shares = {};
  for (const r of rows) shares[r.endpoint] = r.weight / total;
  return { shares, total };
}

// 口径一致性：两份分布必须基于同一时间窗、同一组接口，否则占比不能直接比较。
// 白天几十个接口的分布和零点两个接口的分布，口径不同，正是本次事故的根因。
export function sameCaliber(a, b) {
  const issues = [];
  if (a.windowSec !== b.windowSec) issues.push(`window:${a.windowSec}!=${b.windowSec}`);
  const endpointsOf = (x) => [...(x.endpoints ?? Object.keys(x.shares ?? {}))].map(String).sort();
  const ea = endpointsOf(a).join('|');
  const eb = endpointsOf(b).join('|');
  if (ea !== eb) issues.push('endpoints_mismatch');
  return { ok: issues.length === 0, issues };
}

// 分布校准：逐接口比「规划用份额」与「实测份额」，取最大相对误差。
// 盯项要求误差不超过两成（0.2），由调用方配合 tolerance 判定。
export function distributionCalibration(estimatedShares, actualShares, { tolerance = 0.2 } = {}) {
  const endpoints = new Set([...Object.keys(estimatedShares), ...Object.keys(actualShares)]);
  const perEndpoint = {};
  let maxError = 0;
  for (const ep of endpoints) {
    const err = relativeError(estimatedShares[ep] ?? 0, actualShares[ep] ?? 0);
    perEndpoint[ep] = err;
    if (err > maxError) maxError = err;
  }
  return { maxError, perEndpoint, withinTolerance: maxError <= tolerance };
}

// 题给式子：单接口所需容量单位 = 预估请求数 / 活动时长(秒) / 单机处理能力(req/s)。
// 量纲上这是「需要多少台单机的处理能力」，也就是该接口的机器数下限。
export function capacityUnits({ requests, durationSec, nodeRps }) {
  if (!(durationSec > 0)) throw new Error('durationSec must be positive');
  if (!(nodeRps > 0)) throw new Error('nodeRps must be positive');
  return requests / durationSec / nodeRps;
}

// 机器数只能向上取整，再加可选余量比例；减 1e-9 吸收浮点噪声，
// 避免 33.000000000000004 这种表示误差把恰好整数的结果多算一台
export function machinesNeeded(units, { safety = 0 } = {}) {
  if (!(safety >= 0)) throw new Error('safety must be >= 0');
  return Math.ceil(units * (1 + safety) - 1e-9);
}

// Little 定律：真实在途并发 = 到达速率(qps) × 单请求耗时(秒)
export function inFlightConcurrency({ qps, latencySec }) {
  if (!(latencySec >= 0)) throw new Error('latencySec must be >= 0');
  return qps * latencySec;
}

// 最坏下游：下游变慢 slowdown 倍（慢一倍传 2），单机有效能力同比例掉下来。
// 不能按平均值估——下游抖动或慢查询出现时，平均能力不代表零点的真实能力。
export function worstCaseNodeRps(nodeRps, slowdown = 1) {
  if (!(slowdown > 0)) throw new Error('slowdown must be positive');
  return nodeRps / slowdown;
}

// 集中度：流量最大的前 k 个接口合计份额，量化「压到两个接口」的程度
export function concentration(shares, k = 2) {
  return Object.values(shares).sort((a, b) => b - a).slice(0, k).reduce((a, s) => a + s, 0);
}

// 同一接口在两种口径下的速率倍数（事件零点口径 / 白天峰值口径），回答「几十倍」
export function endpointGrowthRatio(planA, endpoint, planB) {
  const a = planA.endpoints.find((e) => e.endpoint === endpoint);
  const b = planB.endpoints.find((e) => e.endpoint === endpoint);
  if (!a || !b || !(b.qps > 0)) return null;
  return a.qps / b.qps;
}

// 规范化 JSON：对象键排序后序列化，让重放比较不受键顺序影响
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// 分接口容量方案。纯函数：不读时钟、不用随机数，同一份流量重放必须给出同一结论。
// distribution 支持映射或 [{endpoint, share|requests}]；输出按接口名排序，保证稳定。
export function planPerEndpoint(spec) {
  const {
    totalRequests,
    durationSec,
    distribution,
    nodeRps,
    downstreamSlowdown = 1,
    safety = 0,
  } = spec;
  if (!(totalRequests >= 0)) throw new Error('totalRequests must be >= 0');
  const { shares } = Array.isArray(distribution)
    ? normalizeShares(distribution)
    : { shares: distribution ?? {} };
  const effectiveNodeRps = worstCaseNodeRps(nodeRps, downstreamSlowdown);

  const endpoints = Object.keys(shares).sort().map((endpoint) => {
    const share = shares[endpoint];
    const requests = totalRequests * share;
    const qps = requests / durationSec;
    const normalUnits = capacityUnits({ requests, durationSec, nodeRps });
    const worstUnits = capacityUnits({ requests, durationSec, nodeRps: effectiveNodeRps });
    return {
      endpoint,
      share,
      requests,
      qps,
      normalUnits,
      worstUnits,
      machinesNormal: machinesNeeded(normalUnits, { safety }),
      machinesWorst: machinesNeeded(worstUnits, { safety }),
    };
  });

  const sumKey = (key) => endpoints.reduce((acc, e) => acc + e[key], 0);
  return {
    totalRequests,
    durationSec,
    nodeRps,
    downstreamSlowdown,
    effectiveNodeRps,
    safety,
    totalQps: totalRequests / durationSec,
    endpoints,
    totalMachinesNormal: sumKey('machinesNormal'),
    totalMachinesWorst: sumKey('machinesWorst'),
  };
}

// 重放两次同一规格，返回是否逐字段一致以及两份结论。容量结论必须可复现。
export function replayDeterministic(spec, planner = planPerEndpoint) {
  const first = planner(spec);
  const second = planner(spec);
  return { same: canonicalJson(first) === canonicalJson(second), first, second };
}

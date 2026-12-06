
// 重连风暴仿真：把「两分钟网络抖动 → 几十万客户端同时断网 → 固定退避齐步重连
// → 网关过载拒绝 → 下一轮更齐更大 → 三小时不可用」做成可重复的离散时间模型。
// 用它量化：不加抖动的峰值是全量，加下限抖动后峰值降到约三十分之一量级。

// 确定性 PRNG（模块独立，与 seed 模块里的 mulberry32 同算法）
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 事故中的旧策略：固定翻倍，第一次 1s、第二次 2s……没有任何随机
export function fixedPolicy({ baseMs = 1000, maxMs = Number.MAX_SAFE_INTEGER } = {}) {
  return (attempt) => Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.floor(attempt)));
}

// 修复后的策略：正文公式 wait = floorMs + U × spanMs。
// spanMs 由「请求能被摊开的程度」定出：给 60s 窗口，第一波就摊到接近一分钟。
// 后续轮次把窗口随基准翻倍放大，但始终保留 floorMs 这个秒级下限。
export function jitterPolicy({
  baseMs = 1000,
  floorMs = 1000,
  spanMs = 60000,
  scaleWithAttempt = false,
  maxMs = 300000,
  rand = Math.random,
} = {}) {
  return (attempt) => {
    const n = Math.max(0, Math.floor(attempt));
    const span = scaleWithAttempt
      ? Math.min(maxMs, spanMs * 2 ** n)
      : Math.min(maxMs, spanMs);
    const u = rand();
    return Math.max(floorMs, Math.floor(floorMs + span * u));
  };
}

// 离散时间仿真。时间按 binMs 分桶；每个桶里网关最多接入 capacity 个请求，
// 超出的客户端被拒绝，按 policy 算出下一次等待并排入未来的桶。
export function simulateReconnects(opts = {}) {
  const {
    clients = 1000,
    capacity = 100,
    binMs = 1000,
    horizonMs = 3 * 3600000,
    disconnectAt = 0,
    disconnectSpreadMs = 0,
    policy,
    rand = Math.random,
  } = opts;
  if (typeof policy !== 'function') throw new Error('simulateReconnects 需要 policy(attempt, clientId, index)');
  if (!(clients > 0)) throw new RangeError('clients 必须为正数');
  if (!(capacity > 0)) throw new RangeError('capacity 必须为正数');
  if (!(binMs > 0)) throw new RangeError('binMs 必须为正数');

  const binCount = Math.ceil(horizonMs / binMs);
  const bins = Array.from({ length: binCount }, () => []);
  const failures = new Array(clients).fill(0);

  const schedule = (i, atMs) => {
    const b = Math.floor(atMs / binMs);
    if (b >= 0 && b < binCount) {
      bins[b].push(i);
      return true;
    }
    return false;
  };

  let beyondHorizon = 0;
  for (let i = 0; i < clients; i++) {
    const spread = disconnectSpreadMs > 0 ? Math.floor(rand() * disconnectSpreadMs) : 0;
    const discAt = disconnectAt + spread;
    const delay = policy(0, `c${i}`, i);
    if (!schedule(i, discAt + delay)) beyondHorizon++;
  }

  const series = [];
  let totalArrivals = 0;
  let totalAdmitted = 0;
  let totalRejected = 0;
  let peakArrivals = 0;
  let peakBin = -1;
  let overloadBins = 0;
  let firstArrivalMs = null;
  let lastArrivalMs = null;
  let recoveryAtMs = null;

  for (let b = 0; b < binCount; b++) {
    const arrivals = bins[b];
    if (arrivals.length === 0) continue;
    const t = b * binMs;
    const n = arrivals.length;
    const admitted = Math.min(n, capacity);
    const rejected = n - admitted;

    totalArrivals += n;
    totalAdmitted += admitted;
    totalRejected += rejected;
    if (n > peakArrivals) { peakArrivals = n; peakBin = b; }
    if (n > capacity) overloadBins++;
    if (firstArrivalMs === null) firstArrivalMs = t;
    lastArrivalMs = t;

    series.push({ t, arrivals: n, admitted, rejected });

    // 被拒绝的客户端进入下一轮退避；成功接入的不再出现
    for (let k = admitted; k < n; k++) {
      const i = arrivals[k];
      failures[i] += 1;
      const delay = policy(failures[i], `c${i}`, i);
      schedule(i, t + delay);
    }

    if (recoveryAtMs === null && totalAdmitted >= clients) recoveryAtMs = t;
  }

  return {
    clients,
    capacity,
    binMs,
    horizonMs,
    series,
    peakArrivals,
    peakBin,
    peakAtMs: peakBin >= 0 ? peakBin * binMs : null,
    overloadBins,
    totalArrivals,
    totalAdmitted,
    totalRejected,
    recovered: totalAdmitted,
    unrecovered: clients - totalAdmitted,
    beyondHorizon,
    firstArrivalMs,
    lastArrivalMs,
    spreadMs: firstArrivalMs === null ? 0 : lastArrivalMs - firstArrivalMs,
    recoveryAtMs,
    fullyRecovered: totalAdmitted >= clients,
  };
}

// 把仿真结果写成指标表行：复盘里「重连的统计写进数据库的指标表」
export function metricRows(report, labels = {}) {
  const tags = { ...labels };
  const num = (v) => (Number.isFinite(v) ? v : -1);
  return [
    { metric: 'reconnect_peak_arrivals', value: report.peakArrivals, labels: tags },
    { metric: 'reconnect_peak_per_capacity', value: Number((report.peakArrivals / report.capacity).toFixed(4)), labels: tags },
    { metric: 'reconnect_overload_bins', value: report.overloadBins, labels: tags },
    { metric: 'reconnect_total_rejected', value: report.totalRejected, labels: tags },
    { metric: 'reconnect_recovery_ms', value: num(report.recoveryAtMs), labels: tags },
    { metric: 'reconnect_unrecovered', value: report.unrecovered, labels: tags },
  ];
}

// 内存指标表：insert 一次仿真的统计，之后按指标名查询（对应数据库指标表的最小模型）
export function createStatsTable() {
  const rows = [];
  return {
    insert(report, labels) {
      const rs = metricRows(report, labels);
      rows.push(...rs);
      return rs.length;
    },
    rows() { return rows.map((r) => ({ metric: r.metric, value: r.value, labels: { ...r.labels } })); },
    byMetric(name) { return rows.filter((r) => r.metric === name).map((r) => ({ ...r, labels: { ...r.labels } })); },
    get count() { return rows.length; },
  };
}

// 同一场抖动下对比两种策略，返回两份报告与峰值下降倍数
export function compareStorm(options = {}) {
  const {
    clients = 30000,
    capacity = 1000,
    binMs = 1000,
    horizonMs = 4 * 3600000,
    seed = 20261207,
    spreadWindowMs = 60000,
    floorMs = 1000,
  } = options;

  const sync = simulateReconnects({
    clients, capacity, binMs, horizonMs,
    policy: fixedPolicy({ baseMs: floorMs }),
    rand: mulberry32(seed),
  });
  const jittered = simulateReconnects({
    clients, capacity, binMs, horizonMs,
    policy: jitterPolicy({ floorMs, spanMs: spreadWindowMs, rand: mulberry32(seed ^ 0x9e3779b9) }),
    rand: mulberry32(seed + 1),
  });

  return {
    sync,
    jittered,
    peakReduction: jittered.peakArrivals > 0 ? sync.peakArrivals / jittered.peakArrivals : Infinity,
    recoverySpeedup: sync.recoveryAtMs === null
      ? (jittered.fullyRecovered ? Infinity : null)
      : (jittered.recoveryAtMs ?? Infinity) / Math.max(1, sync.recoveryAtMs),
  };
}

// 租约策略集中地：TTL 标定、续约间隔、时钟偏差比例、两成容差。
//
// 事故链里三条必须盯住的参数规则都在这里，场景、实现、测试共用同一份定义，
// 避免「约定靠自觉」：
//   1. 租约时长  TTL  = p99(一次发货处理耗时) + 余量 M
//      （用 p99 而不是 max：max 可能是一个卡死的请求，按 max 定值租约会长到不可用）
//   2. 续约间隔  R    = TTL / 3
//      （三分之一留出两次失败重试的余地；续约失败必须放弃，见 session.mjs）
//   3. 时钟偏差  δ    ≤ r · TTL，r 由可接受重叠概率反推；超标节点拒绝参与
// 三条规则的实现偏差都用 TOLERANCE = 0.2（两成带）做 conformance 核验。

export const TOLERANCE = 0.2;

// 续约间隔占租约的比例：1/3。
export const RENEW_RATIO = 1 / 3;
// 一个续约轮次内的尝试次数：1 次正式续约 + 2 次失败重试。
export const RENEW_MAX_ATTEMPTS = 3;
export const RENEW_MAX_RETRIES = RENEW_MAX_ATTEMPTS - 1;
// 重试退避 = 间隔的 1/4，保证整轮续约（含两次重试）在租约到期前完成。
export const RETRY_BACKOFF_RATIO = 0.25;

// 时钟策略默认值：偏差上限取 TTL 的 5%（「很小一部分」的工程默认）。
export const CLOCK_SKEW_RATIO = 0.05;
// 标定时钟比例时可接受的重叠概率预算（万分之一量级）。
export const CLOCK_OVERLAP_BUDGET = 0.0001;

// TTL 余量相对 p99 的比例（场景标定用）：M = ceil(p99 * 0.25)。
export const TTL_MARGIN_RATIO = 0.25;

// 全局统一加锁顺序约定的版本标识：所有锁键规范化后按 UTF-16 码元升序。
export const LOCK_ORDER_CONVENTION = 'code-unit-ascending-v1';

// 确定性伪随机数（mulberry32）：场景里的耗时样本、时钟误差、乱序键集合
// 都用固定种子构造，保证 bench 产物与重放决策序列可逐字节复现。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 最近秩百分位（nearest-rank）：p ∈ (0,1]，返回升序样本中第 ceil(p*n) 个。
// 不做线性插值，保证不同实现/语言下数字一致、可手算核验。
export function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || sortedAsc.length === 0) {
    throw new RangeError('percentile: 样本不能为空');
  }
  if (!(p > 0 && p <= 1)) throw new RangeError('percentile: p 必须在 (0,1]');
  const rank = Math.min(sortedAsc.length, Math.max(1, Math.ceil(p * sortedAsc.length)));
  return sortedAsc[rank - 1];
}

export function p99(samplesMs) {
  return percentile([...samplesMs].map(Number).sort((a, b) => a - b), 0.99);
}

// 两成容差判定：actual 相对 expected 的相对偏差 ≤ tol（默认 20%）。
export function withinTolerance(actual, expected, tol = TOLERANCE) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= tol + 1e-12;
}

// 租约时长标定。
//
// 题目原式：TTL 必须大于「处理耗时的 p99 + 余量」。工程上把推荐值取为
//   recommendedTtlMs = p99Ms + marginMs
// 其中 marginMs 是显式余量（默认 p99 的 25%），因此 TTL 严格大于 p99，
// 且对 p99 附近的健康长尾留了缓冲；卡死请求（max）不参与定值。
// 返回里同时给出 satisfiesStrictRule：调用方若要字面满足 TTL > p99 + M，
// 可把 ttlMs 设为 plannedTtlMs + strictSlackMs（默认 0，毫秒时钟下取 1）。
export function planLeaseTtl({
  samplesMs,
  p = 0.99,
  marginMs,
  marginRatio = TTL_MARGIN_RATIO,
  ttlMs,
  strictSlackMs = 0,
} = {}) {
  const sorted = [...samplesMs].map(Number).sort((a, b) => a - b);
  const p99Ms = percentile(sorted, p);
  const margin = marginMs ?? Math.ceil(p99Ms * marginRatio);
  const plannedTtlMs = p99Ms + margin;
  const resolvedTtlMs = ttlMs ?? plannedTtlMs + strictSlackMs;
  return {
    p99Ms,
    marginMs: margin,
    maxMs: sorted[sorted.length - 1],
    plannedTtlMs,
    ttlMs: resolvedTtlMs,
    // 规则核验：配置的 TTL 覆盖「p99 + 余量」下界，且严格大于 p99。
    coversBound: resolvedTtlMs >= plannedTtlMs,
    strictlyAboveP99: resolvedTtlMs > p99Ms,
    // 字面不等式 TTL > p99 + M（strictSlackMs > 0 时为真）。
    satisfiesStrictFormula: resolvedTtlMs > p99Ms + margin,
  };
}

// 续约间隔：TTL / 3，向下取整（间隔只能更短，不能更长）。
export function renewIntervalMs(ttlMs, { ratio = RENEW_RATIO } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('renewIntervalMs: ttlMs 必须为正数');
  }
  return Math.floor(ttlMs * ratio);
}

// 重试退避：间隔的 1/4。
export function retryBackoffMs(renewInterval, { ratio = RETRY_BACKOFF_RATIO } = {}) {
  return Math.max(1, Math.floor(renewInterval * ratio));
}

// 标准正态分位函数（Acklam 有理逼近，相对误差 ~1e-9），供时钟比例标定用。
export function normInv(p) {
  if (!(p > 0 && p < 1)) throw new RangeError('normInv: p 必须在 (0,1)');
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
    3.754408661907416e+00];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q, r;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= phigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

// 由「可接受重叠概率」反推时钟偏差比例。
//
// 模型（写进 README 的显式假设）：周期对时并校正后，节点残余时钟误差
// X ~ N(0, σ²)，σ 由对时样本残差估计。当 |X| 超过策略留给时钟的切片
// r·TTL 时，本地到期判定可能与锁服务端判定错开，记为一次时钟重叠事件：
//   P(|X| > r·TTL) = 2·(1 - Φ(r·TTL/σ)) ≤ pOverlap
// ⇒ r = σ · z(1 - pOverlap/2) / TTL，限制值 limitMs = r·TTL。
export function skewLimitForBudget({ ttlMs, sigmaMs, pOverlap = CLOCK_OVERLAP_BUDGET } = {}) {
  if (!(ttlMs > 0) || !(sigmaMs >= 0)) throw new RangeError('skewLimitForBudget 参数非法');
  const z = normInv(1 - pOverlap / 2);
  const limitMs = z * sigmaMs;
  return { z, limitMs, ratio: limitMs / ttlMs, pOverlap };
}

// 确定性蒙特卡洛核验：按给定比例 r 生成 trials 个正态残余误差（Box-Muller +
// 固定种子），统计 |X| > r·TTL 的经验比例。供 bench 扫掠与 conformance 用。
export function measureClockOverlap({
  ttlMs,
  sigmaMs,
  ratio,
  trials = 20000,
  seed = 0x5eed,
} = {}) {
  const rnd = mulberry32(seed);
  const bound = ratio * ttlMs;
  let exceed = 0;
  let generated = 0;
  while (generated < trials) {
    // Box-Muller 一次产出两个标准正态
    const u1 = Math.max(rnd(), 1e-12);
    const u2 = rnd();
    const radius = Math.sqrt(-2 * Math.log(u1));
    const x1 = radius * Math.cos(2 * Math.PI * u2) * sigmaMs;
    const x2 = radius * Math.sin(2 * Math.PI * u2) * sigmaMs;
    if (Math.abs(x1) > bound) exceed += 1;
    generated += 1;
    if (generated < trials) {
      if (Math.abs(x2) > bound) exceed += 1;
      generated += 1;
    }
  }
  return { ratio, boundMs: bound, trials, exceed, overlapProbability: exceed / trials };
}

// 从对时样本估计残余标准差（总体标准差，样本数 < 2 时返回 0）。
export function stdDev(values) {
  if (values.length === 0) return 0;
  const mean = values.reduce((s, x) => s + x, 0) / values.length;
  const variance = values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

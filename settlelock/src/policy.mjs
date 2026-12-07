// 结算锁策略集中地：TTL 标定、续期时机、比值核验。
//
// 事故里两个数：过期的键设 30s，一次结算平均 45s。
// 过期短于任务时长，锁会在任务做完之前失效；另一个 worker 拿到锁，
// 两边同时跑同一批数据。后果不是报错，是同一笔结算被算两次、金额翻倍。
//
// 规则：
//   1. TTL 必须严格大于任务的最长耗时；最长耗时取实测 p99，不取平均值。
//   2. 推荐 TTL = p99 × 1.5；比值大于 1 才说明锁撑得住。
//   3. 续期由持有者自己做，时机在过期前的三分之一处（时间轴已过 2/3）。
//   4. 短 TTL 的后果是重复写，长 TTL 的后果是失败任务等得久——
//      一边是错，一边是慢，不在一个量级，所以宁可长。

// TTL 相对 p99 的推荐倍数。必须大于 1。
export const TTL_SAFETY_RATIO = 1.5;

// 续期发生在过期前的 1/3 处：持有到 2/3 时续，剩 1/3 做失败收尾。
export const RENEW_AFTER_RATIO = 2 / 3;
export const RENEW_WINDOW_RATIO = 1 / 3;

// 最近秩百分位（nearest-rank）：p ∈ (0,1]，取升序样本第 ceil(p·n) 个。
// 不做线性插值，保证不同实现下数字一致、可手算核验。
export function percentile(samplesAsc, p) {
  if (!Array.isArray(samplesAsc) || samplesAsc.length === 0) {
    throw new RangeError('percentile: 样本不能为空');
  }
  if (!(p > 0 && p <= 1)) throw new RangeError('percentile: p 必须在 (0,1]');
  const rank = Math.min(samplesAsc.length, Math.max(1, Math.ceil(p * samplesAsc.length)));
  return samplesAsc[rank - 1];
}

export function p99(samplesMs) {
  return percentile([...samplesMs].map(Number).sort((a, b) => a - b), 0.99);
}

export function meanMs(samplesMs) {
  if (!samplesMs.length) return 0;
  return samplesMs.reduce((a, b) => a + Number(b), 0) / samplesMs.length;
}

// TTL 标定：按 p99 而不是平均值，再乘 1.5。
// 平均值会被大量快请求拉低，按平均值定 TTL 恰好把「正常但偏慢」的批次漏掉。
// 返回的 ratio 就是 TTL/p99；1.5 是设计值，实测是否 >1 由 ttlVerdict 判。
export function calibrateTtl(samplesMs, { safetyRatio = TTL_SAFETY_RATIO, p = 0.99 } = {}) {
  if (!(safetyRatio > 1)) throw new RangeError('calibrateTtl: safetyRatio 必须大于 1');
  const sorted = [...samplesMs].map(Number).sort((a, b) => a - b);
  const longestMs = percentile(sorted, p);
  const ttlMs = Math.ceil(longestMs * safetyRatio);
  return {
    samples: sorted.length,
    p,
    safetyRatio,
    longestMs,
    meanMs: meanMs(sorted),
    maxMs: sorted[sorted.length - 1],
    ttlMs,
    ratio: longestMs > 0 ? ttlMs / longestMs : Infinity,
    // 规则要求严格大于：等于 p99 也不够。
    strictlyAboveLongest: ttlMs > longestMs,
  };
}

// 对已有配置做一次判定。事故配置 ttl=30s、p99≈63s 时：
// ratio≈0.476、sufficient=false、risk='duplicate_write'。
export function ttlVerdict(ttlMs, samplesMs, { p = 0.99 } = {}) {
  const sorted = [...samplesMs].map(Number).sort((a, b) => a - b);
  const longestMs = percentile(sorted, p);
  const avg = meanMs(sorted);
  const ratio = longestMs > 0 ? ttlMs / longestMs : Infinity;
  return {
    ttlMs,
    longestMs,
    meanMs: avg,
    // 按平均值估会得出「30s 对 45s」；按 p99 估更差。两把尺子都看。
    ratioToP99: ratio,
    ratioToMean: avg > 0 ? ttlMs / avg : Infinity,
    sufficient: ttlMs > longestMs,
    // 一边是慢一边是错：短租约重复写，长租约接管慢。
    risk: ttlMs <= longestMs ? 'duplicate_write' : 'slow_takeover',
  };
}

// 续期时刻：取得锁后经过 TTL 的 2/3 时续期，留 1/3 给失败收尾。
export function renewPoint(acquiredAt, ttlMs) {
  return acquiredAt + Math.floor(ttlMs * RENEW_AFTER_RATIO);
}

// 续期窗口长度 = TTL/3。续期失败必须在这个窗口里放弃，不能拖到过期。
export function renewWindowMs(ttlMs) {
  return Math.floor(ttlMs * RENEW_WINDOW_RATIO);
}


// 密钥轮换：双活重叠期、时钟偏差时间窗、双活鉴权、分发方式选择
//
// 背景：轮换时立刻作废旧密钥会让走发布流程换密钥的合作方 401；
// 合作方还有客户端缓存（进程不重启不重读）和服务器时钟偏差。
// 三个数要一起定：重叠期长度、缓存覆盖、时间窗宽度。

const MIN = 60000;

// 重叠期：同时覆盖对方的发布周期和客户端缓存过期时间，再乘安全系数
// 只覆盖发布周期不够——缓存周期更长的那家仍会在重叠期结束后带着旧密钥敲门
export function overlapDays({ publishDays, cacheDays, factor = 1.5 }) {
  if (publishDays < 0 || cacheDays < 0 || factor < 1) return null;
  return Math.max(publishDays, cacheDays) * factor;
}

// 按敏感级别给重叠期封顶：重叠期越长切换越平滑，但旧密钥的泄漏窗口也越长
// 永久共存（无限重叠期）等于作废了轮换本身，所以必须有上限
const SENSITIVITY_CAP_DAYS = { high: 7, medium: 30, low: 90 };

export function plan({ publishDays, cacheDays, factor = 1.5, sensitivity = 'medium' }) {
  const days = overlapDays({ publishDays, cacheDays, factor });
  if (days === null) return { ok: false, reason: 'bad_input' };
  const cap = SENSITIVITY_CAP_DAYS[sensitivity];
  if (cap === undefined) return { ok: false, reason: 'bad_sensitivity' };
  const capped = Math.min(days, cap);
  return {
    ok: true,
    overlapDays: days,
    capDays: cap,
    effectiveDays: capped,
    // 触顶说明给定发布/缓存周期下泄漏窗口已不可接受，应换更快的分发方式而不是硬延长
    capHit: days > cap,
    // 缓存覆盖：有效重叠期必须完整罩住一次缓存过期，否则同一家合作方还会零星 401
    cacheCovered: capped >= cacheDays,
  };
}

// 估计落在 ±两成以内即视为合格（三个数的结论都按这个口径验收）
export function withinTolerance(estimated, actual, ratio = 0.2) {
  if (actual === 0) return estimated === 0;
  return Math.abs(estimated - actual) / actual <= ratio;
}

// 时钟偏差分位数：取绝对值的最近秩分位数，偏差样本来自各合作方服务器与我方时钟的差值
export function quantile(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0 || p < 0 || p > 1) return null;
  const sorted = samples.map(Math.abs).sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1];
}

// 时间窗：基础 ±5 分钟，再按对方时钟偏差的分位数放大；只给固定 5 分钟会误杀时钟快的合作方
export function skewWindowMs({ baseHalfMs = 5 * MIN, skewSamples = [], p = 0.99 } = {}) {
  const skew = quantile(skewSamples, p) ?? 0;
  return baseHalfMs + skew;
}

// 时间戳是否落在放大后的窗口内（闭区间）
export function inWindow(ts, now, halfMs) {
  return Math.abs(ts - now) <= halfMs;
}

// 双活鉴权：重叠期内新旧密钥都认，过期/撤销的不认
// 纯函数，now 由调用方传入——同一批请求重放两次必须得到同样的鉴权结果
export function verify(request, keys, now) {
  const key = keys.get(request.keyId);
  if (!key) return { ok: false, status: 401, reason: 'unknown_key' };
  if (key.revokedAt !== undefined && key.revokedAt !== null && now >= key.revokedAt) {
    return { ok: false, status: 401, reason: 'revoked' };
  }
  if (key.expiresAt !== undefined && key.expiresAt !== null && now >= key.expiresAt) {
    return { ok: false, status: 401, reason: 'expired' };
  }
  if (!inWindow(request.timestamp, now, key.skewHalfMs ?? 5 * MIN)) {
    return { ok: false, status: 401, reason: 'timestamp_out_of_window' };
  }
  return { ok: true, status: 200 };
}

// 整批请求的鉴权结果；对同一批请求重复调用结果必须一致
export function verifyBatch(requests, keys, now) {
  return requests.map((r) => ({ keyId: r.keyId, ...verify(r, keys, now) }));
}

// 两种分发方式对照，按更换时延与暴露面两项排序选一个：
// - 人工分发：简单但换得慢，密钥经人手流转暴露面大
// - 密钥服务自动拉取：快但要给服务授权，授权本身构成暴露面
// 两个指标都是越小越好的抽象量（单位自行统一，通常用天/相对分）
export function chooseDistribution(candidates, { wLatency = 0.6, wExposure = 0.4 } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return { ok: false, reason: 'empty' };
  const latMax = Math.max(...candidates.map((c) => c.latency));
  const expMax = Math.max(...candidates.map((c) => c.exposure));
  const ranked = candidates
    .map((c) => ({
      name: c.name,
      score: (latMax === 0 ? 0 : (wLatency * c.latency) / latMax)
        + (expMax === 0 ? 0 : (wExposure * c.exposure) / expMax),
    }))
    // 同分时按名字确定性打破平局，保证重放/重复调用排序稳定
    .sort((a, b) => (a.score === b.score ? (a.name < b.name ? -1 : 1) : a.score - b.score));
  return { ok: true, ranked, recommended: ranked[0].name };
}

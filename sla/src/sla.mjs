
// SLA：可用性、错误预算、窗口内达标判定
export function availability(okSamples, totalSamples) {
  if (totalSamples <= 0) return -1;
  return okSamples / totalSamples;
}

// 错误预算：按目标可用性算出允许的失败数
export function errorBudget(samples, target) {
  if (samples < 0 || target <= 0 || target > 1) return null;
  return Math.floor(samples * (1 - target));
}

// 达标判定：失败数不超预算就算达标
export function withinSLA(failures, samples, target) {
  const budget = errorBudget(samples, target);
  if (budget === null) return null;
  return { ok: failures <= budget, budget, failures, left: budget - failures };
}

// 停机时间换算：可用性目标对应的年停机分钟
export function allowedDowntimeMinutes(periodMinutes, target) {
  if (periodMinutes < 0 || target <= 0 || target > 1) return -1;
  return periodMinutes * (1 - target);
}

// 连续达标：滚动窗口内每个点都达标才算
export function rollingStatus(points, target) {
  return points.map((p) => ({ at: p.at, ok: p.failures <= errorBudget(p.samples, target) }));
}

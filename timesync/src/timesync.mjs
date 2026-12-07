
// 时间同步：偏移、抖动、单调、校正
export function offset(local, remote) {
  return { ms: remote - local };
}

// 抖动：多次测量的偏移波动，波动大的要重新测
export function jitter(samples) {
  if (samples.length < 2) return { ms: 0 };
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const varSum = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
  return { ms: Math.sqrt(varSum) };
}

// 单调：本地时间可能回拨，回拨要能检出
export function monotonic(prev, now) {
  return { backwards: now < prev, delta: now - prev };
}

// 校正：一次校正的幅度要限制，跳太多会把定时任务跳乱
export function clamp(delta, max = 1000) {
  return { apply: Math.max(-max, Math.min(max, delta)), clamped: Math.abs(delta) > max };
}

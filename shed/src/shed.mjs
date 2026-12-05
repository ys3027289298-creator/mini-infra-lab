
// 过载保护：负载判定、分级降级、请求分类、恢复
export function load(metrics, { cpuHigh = 0.8, queueHigh = 100 } = {}) {
  const cpu = metrics.cpu ?? 0;
  const queue = metrics.queue ?? 0;
  if (cpu >= cpuHigh && queue >= queueHigh) return { level: 'critical', cpu, queue };
  if (cpu >= cpuHigh || queue >= queueHigh) return { level: 'high', cpu, queue };
  if (cpu >= cpuHigh * 0.7) return { level: 'elevated', cpu, queue };
  return { level: 'normal', cpu, queue };
}

// 分级降级：轻度过载先砍最不重要的，重度过载才砍核心
export function shed(level, request, { tiers = ['background', 'optional', 'normal', 'critical'] } = {}) {
  const rank = { normal: 0, elevated: 1, high: 2, critical: 3 }[level] ?? 0;
  const idx = tiers.indexOf(request.tier ?? 'normal');
  if (idx < 0) return { accept: true };
  // 砍伐等级就是「从最外层开始砍几档」：接受条件是该请求的档位不低于砍伐等级。
  return { accept: idx >= rank, reason: idx >= rank ? 'ok' : 'shed' };
}

// 恢复：负载降下来之后要慢慢恢复，不能一下子全放进来
export function recover(currentLevel, targetLevel, { step = 1 } = {}) {
  const order = ['normal', 'elevated', 'high', 'critical'];
  const c = order.indexOf(currentLevel), t = order.indexOf(targetLevel);
  if (t < 0 || c < 0) return { level: currentLevel };
  if (t >= c) return { level: currentLevel, changed: false };
  return { level: order[Math.max(t, c - step)], changed: true };
}

// 百分比：过载时只放行一部分，按请求的哈希取模，避免同一用户被反复拒
export function sample(request, rate, { hash } = {}) {
  if (rate >= 1) return { accept: true };
  if (rate <= 0) return { accept: false, reason: 'shed' };
  const h = hash ? hash(request.key) : 0;
  return { accept: (h % 100) < rate * 100, reason: (h % 100) < rate * 100 ? 'ok' : 'shed' };
}

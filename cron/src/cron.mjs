
// 定时任务：下一次触发、错过补偿、并发互斥、时区
export function nextRun(intervalMs, lastAt, now) {
  if (!(intervalMs > 0)) return null;
  if (now < lastAt + intervalMs) return lastAt + intervalMs;
  // 要返回未来的下一次，不是已经错过的那个点
  const missed = Math.floor((now - lastAt) / intervalMs) + 1;
  return lastAt + missed * intervalMs;
}

// 错过多次：默认只补一次，补太多次会打爆下游
export function catchUp(intervalMs, lastAt, now, { maxCatchUp = 1 } = {}) {
  if (!(intervalMs > 0) || lastAt >= now) return [];
  const missed = Math.floor((now - lastAt) / intervalMs);
  const n = Math.min(missed, maxCatchUp);
  const out = [];
  for (let i = 1; i <= n; i++) out.push(lastAt + i * intervalMs);
  return out;
}

// 互斥：上一次没跑完不该再起一个
export function canStart(runningSince, now, { lockMs } = {}) {
  if (runningSince == null) return { ok: true };
  if (lockMs && now - runningSince > lockMs) return { ok: true, reason: 'lock_expired' };
  return { ok: false, reason: 'still_running' };
}

// 时区偏移：按时区调整触发点，跨夏令时会差一小时
export function shiftForZone(baseMs, offsetMinutes) {
  return baseMs - offsetMinutes * 60000;
}

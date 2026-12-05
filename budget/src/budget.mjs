
// 资源预算：分配、超支判定、预警阈值、追加
export function allocate(total, shares) {
  const sum = Object.values(shares).reduce((a, b) => a + b, 0);
  if (sum <= 0) return { ok: false, reason: 'bad_shares' };
  const out = {};
  let given = 0;
  const keys = Object.keys(shares);
  keys.forEach((k, i) => {
    // 最后一份吃掉舍入误差，保证加起来正好等于总额
    const v = i === keys.length - 1 ? total - given : Math.floor((shares[k] / sum) * total);
    out[k] = v;
    given += v;
  });
  return { ok: true, alloc: out, total };
}

// 超支：用到八成要预警，用满要拦
export function level(used, limit, { warnAt = 0.8 } = {}) {
  if (limit <= 0) return { level: 'blocked', ratio: Infinity };
  const ratio = used / limit;
  if (ratio >= 1) return { level: 'blocked', ratio, over: used - limit };
  if (ratio >= warnAt) return { level: 'warn', ratio, remaining: limit - used };
  return { level: 'ok', ratio, remaining: limit - used };
}

// 追加：追加之后上限变化，但已用的不变，剩下的按新上限算
export function topUp(limit, extra) {
  if (!(extra > 0)) return { ok: false, reason: 'bad_amount' };
  return { ok: true, limit: limit + extra };
}

// 周期：预算按周期重置，重置时刻之后已用清零
export function rollover(used, periodStart, now, periodMs) {
  if (!(periodMs > 0)) return { used, reset: false };
  const cycles = Math.floor((now - periodStart) / periodMs);
  return cycles > 0 ? { used: 0, reset: true, cycles } : { used, reset: false, cycles: 0 };
}

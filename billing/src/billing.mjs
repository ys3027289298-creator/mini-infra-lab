// 结算制度：折扣、闲置、汇率、摊销的口径必须提前写死，不能月底临时拍板

// 预留实例折扣：usage 按用量分（大部门占优），even 平均分（护小部门），
// 两种都讲得通，但必须选一种写进制度
export function riDiscount(discount, usage, policy = 'usage') {
  const depts = Object.keys(usage);
  if (depts.length === 0) return { ok: false, reason: 'no_dept' };
  const weights = policy === 'even'
    ? Object.fromEntries(depts.map((d) => [d, 1]))
    : usage;
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  if (sum <= 0) return { ok: false, reason: 'bad_weights' };
  const alloc = {};
  for (const d of depts) alloc[d] = discount * (weights[d] / sum);
  return { ok: true, policy, alloc };
}

// 闲置判定：连续 idleDays 天零调用即为闲置，天数阈值跟着业务周期走
export function idleStatus(callsPerDay, idleDays) {
  if (!(idleDays > 0)) return { ok: false, reason: 'bad_threshold' };
  let streak = 0;
  for (let i = callsPerDay.length - 1; i >= 0 && callsPerDay[i] === 0; i--) streak++;
  return { ok: true, idle: streak >= idleDays, streak };
}

// 闲置成本挂创建方——谁建的谁付费，清理闲置才有动力
export function idleCharge(resource) {
  return { chargeTo: resource.createdBy, amount: resource.cost, reclaim: true };
}

// 海外资源换算：结算日汇率还是交易日汇率必须事先定死，金额大时两个口径差得可观
export function fxConvert(amount, rates, basis = 'settle') {
  const rate = basis === 'trade' ? rates.tradeRate : rates.settleRate;
  if (!(amount >= 0) || !(rate > 0)) return { ok: false, reason: 'bad_rate' };
  return { ok: true, basis, rate, converted: amount * rate };
}

// 商务折扣按账期给、账单按月出：折扣摊销到每个月；
// 除不尽的零头进单独挂账科目，不摊回任何部门
export function amortize(discount, months) {
  if (!(months > 0) || discount < 0) return { ok: false, reason: 'bad_input' };
  const cents = Math.round(discount * 100);
  const baseCents = Math.floor(cents / months);
  return {
    ok: true,
    monthly: Array(months).fill(baseCents / 100),
    roundingAccount: (cents - baseCents * months) / 100,
  };
}

// 可解释性：真正决定账对不对的只有三件事——标签继承、日志保留、闲置判定；
// 任一处偏差超过两成，账单就没法向任何人解释
export function explainable(errors, { threshold = 0.2 } = {}) {
  const offenders = Object.entries(errors)
    .filter(([, v]) => v > threshold)
    .map(([k]) => k);
  return { explainable: offenders.length === 0, offenders, threshold };
}

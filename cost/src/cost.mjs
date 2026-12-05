
// 成本归因：按维度拆、固定与变动、单价、异常增长
export function split(total, shares) {
  const sum = Object.values(shares).reduce((a, b) => a + b, 0);
  if (sum <= 0) return {};
  const out = {};
  for (const [k, v] of Object.entries(shares)) out[k] = total * (v / sum);
  return out;
}

// 固定与变动：固定部分不随用量变，摊到单位成本上会随量下降
export function unitCost({ fixed, variable, volume }) {
  if (!(volume > 0)) return { unit: null, reason: 'no_volume' };
  const total = fixed + variable * volume;
  return { total, unit: total / volume };
}

// 归因：成本涨了要能拆成「量涨了」还是「单价涨了」还是「结构变了」
export function attribute(before, after) {
  const dQ = (after.qty - before.qty) * before.price;
  const dP = (after.price - before.price) * before.qty;
  const mix = (after.qty - before.qty) * (after.price - before.price);
  return { volume: dQ, price: dP, mix, total: after.qty * after.price - before.qty * before.price };
}

// 异常：成本增速超过用量增速说明单位成本在恶化
export function abnormal(costGrowth, usageGrowth, { tolerance = 0.05 } = {}) {
  return { bad: costGrowth - usageGrowth > tolerance, gap: costGrowth - usageGrowth };
}

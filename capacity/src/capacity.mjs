
// 容量规划：按增长外推、余量、扩容点、多资源取瓶颈
export function project(current, growthPerMonth, months) {
  const out = [];
  let v = current;
  for (let i = 1; i <= months; i++) { v = v * (1 + growthPerMonth); out.push(Math.round(v)); }
  return out;
}

// 余量：不能按平均用量规划，要按峰值加余量
export function headroom(peak, { safety = 0.3 } = {}) {
  return { need: Math.ceil(peak * (1 + safety)) };
}

// 扩容点：按「预计到达上限的月份」倒推，要留出采购与部署时间
export function expandAt(series, limit, { leadMonths = 2 } = {}) {
  for (let i = 0; i < series.length; i++) {
    if (series[i] >= limit) return { month: i + 1, startBy: Math.max(1, i + 1 - leadMonths) };
  }
  return { month: null, startBy: null };
}

// 瓶颈：多种资源里最先到顶的那个决定整体容量
export function bottleneck(resources) {
  let worst = null;
  for (const [name, { used, limit }] of Object.entries(resources)) {
    if (!(limit > 0)) continue;
    const r = used / limit;
    if (!worst || r > worst.ratio) worst = { name, ratio: r };
  }
  return worst;
}

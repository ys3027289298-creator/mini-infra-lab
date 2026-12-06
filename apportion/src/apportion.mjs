// 待分摊池：无标签资源的成本池。核心教训——分摊权重必须用实际消耗，
// 不能用标签统计出来的用量，否则无标签部门在分子分母同时为零，
// 分母剔零后池子只摊给有标签的部门，越规范记录的部门摊得越多

// 按权重分池子：权重为零的部门不进分母，账单 = 自有成本 + 池子 × 权重占比
function divide(pool, weights, own) {
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  const out = {};
  for (const dept of new Set([...Object.keys(own), ...Object.keys(weights)])) {
    const ratio = sum > 0 ? (weights[dept] || 0) / sum : 0;
    out[dept] = (own[dept] || 0) + pool * ratio;
  }
  return out;
}

// 旧口径（出错的那版）：用量从标签统计，没打标签的资源统计为零
export function settleByTag(pool, own, taggedUsage) {
  return divide(pool, taggedUsage, own);
}

// 新口径：实际消耗取自访问日志和计费明细，两个数据源都与标签无关
export function settle(pool, own, actualUsage) {
  return divide(pool, actualUsage, own);
}

// 标签继承：资源未显式打标时，有效标签由最近的祖先节点决定，
// 而不是依赖创建者记得填；整条链都没有标签才落进待分摊池。
// chain 从根到资源排列，元素为 null 表示该节点未打标
export function inheritTag(chain) {
  for (let i = chain.length - 1; i >= 0; i--) {
    const tag = chain[i] && chain[i].tag;
    if (tag != null) return { tag, from: i, inherited: i < chain.length - 1 };
  }
  return { tag: null, from: -1, inherited: false };
}

// 标签变更历史：每次变更留一条按天粒度的记录。
// 历史账单不回溯改，但要能回答「归属是哪一天变的」
export function tagHistory() {
  const events = [];
  return {
    change(day, dept) {
      events.push({ day, dept });
    },
    // 某一天的有效归属：不晚于该天的最后一条变更
    ownerAt(day) {
      let owner = null;
      for (const e of events) {
        if (e.day > day) break;
        owner = e.dept;
      }
      return owner;
    },
    // 归属发生变化的日期清单，月底对账直接用
    changeDays() {
      return events.map((e) => e.day);
    },
  };
}

// 共享资源（数据库、缓存）落不到单个部门，只能按调用量分；调用量来自访问日志
export function sharedByCalls(cost, calls) {
  const total = Object.values(calls).reduce((a, b) => a + b, 0);
  if (total <= 0) return { ok: false, reason: 'no_calls' };
  const alloc = {};
  for (const [dept, n] of Object.entries(calls)) alloc[dept] = cost * (n / total);
  return { ok: true, alloc };
}

// 日志保留期与月度快照：日志只存 7 天时，季度账单只有最后一周有明细支撑。
// 要么保留期覆盖整个结算周期，要么按月做汇总快照；快照保得住天数，保不住天级精度
export function logCoverage({ periodDays, retentionDays, snapshotMonths = 0, daysPerMonth = 30 }) {
  if (!(periodDays > 0) || retentionDays < 0 || snapshotMonths < 0) {
    return { ok: false, reason: 'bad_input' };
  }
  const snapshotDays = snapshotMonths * daysPerMonth;
  const covered = Math.min(periodDays, retentionDays + snapshotDays);
  return {
    ok: true,
    covered,
    gap: periodDays - covered,
    fullCoverage: covered >= periodDays,
    dayPrecisionDays: Math.min(periodDays, retentionDays),
  };
}

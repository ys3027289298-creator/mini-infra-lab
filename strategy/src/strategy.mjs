// 保障路线选型与复盘闭环（第 6 轮大促容量的收口模块）。
// 两条候选路线对照：
//   1) worst  按最坏情况估：下游按最慢、分布按最集中估，机器一次配足。
//      简单、活动中不需要决策，但资源成本高。
//   2) tiered 分级预案：基础容量 + 多级预案，按触发条件逐级启用。
//      资源省，但活动中要快速做决策、下发开关，半夜没人时风险大。
// 两条路各算一次「资源成本」与「决策复杂度」，按这两个指标选型。
// 最后用验收闸门盯住三件事：分布口径、限流来源、预热时机，误差都不超过两成；
// 同一份流量重放两次必须得到同样的容量结论。复盘要定位错的是哪个假设，
// 并把修正写进下一次容量方案——这次错的是流量分布假设，不是总量。

export function relativeError(estimated, actual) {
  if (actual === 0) return estimated === 0 ? 0 : Infinity;
  return Math.abs(estimated - actual) / Math.abs(actual);
}

// 路线资源成本（保障窗口内）：
// 基础机器全额计费；预案层级按 standbyFactor 计费——
// 1 = 提前全额预留，0.25 之类 = 少量待命/按需，0 = 纯弹性。
export function routeCost(route) {
  const { baseMachines = 0, machineHourCost = 0, hours = 1, tiers = [] } = route ?? {};
  const base = baseMachines * machineHourCost * hours;
  const tierBreakdown = tiers.map((t) => ({
    id: t.id,
    machines: t.machines,
    standbyFactor: t.standbyFactor ?? 1,
    cost: t.machines * machineHourCost * hours * (t.standbyFactor ?? 1),
  }));
  const tierCost = tierBreakdown.reduce((a, t) => a + t.cost, 0);
  const machineHours = baseMachines * hours + tiers.reduce((a, t) => a + t.machines * hours, 0);
  return { base, tiers: tierBreakdown, tierCost, total: base + tierCost, machineHours };
}

// 决策复杂度（0~100，越高越难）：活动中需要的决策点数、人工动作数、
// 对自动化的依赖缺口、开关下发延迟。静态最坏方案活动中几乎零决策，分值低。
export function decisionComplexity(c = {}) {
  const {
    decisionPoints = 0,   // 活动中要做的判断/切换次数（如每级预案的触发判定+启用）
    manualActions = 0,   // 必须人工执行的动作数
    switchLagSec = 0,    // 开关下发延迟（秒）
    automation = 1,      // 0 全人工 ~ 1 全自动
  } = c;
  const score = decisionPoints * 8
    + manualActions * 12
    + (1 - automation) * 30
    + Math.min(20, switchLagSec / 10);
  return Math.round(Math.min(100, score) * 10) / 10;
}

// 并排核算两条路线并选型。
// 两个指标分别按「本批最大值」归一到 [0,1]（成本越低越好、复杂度越低越好），
// 加权得总分，总分低者胜；权重是团队的政策选择，默认各半。
// 给了 budget 时，超预算路线直接出局；两条都超则返回 chosen=null。
export function compareRoutes(routes, { costWeight = 0.5, complexityWeight = 0.5, budget = null } = {}) {
  if (Math.abs(costWeight + complexityWeight - 1) > 1e-9) {
    throw new Error('costWeight + complexityWeight must equal 1');
  }
  const rows = routes.map((r) => {
    const cost = routeCost(r);
    const complexity = decisionComplexity(r.complexity ?? {});
    return { id: r.id, name: r.name ?? r.id, cost: cost.total, complexity, breakdown: cost };
  });

  const maxCost = Math.max(...rows.map((r) => r.cost));
  const maxComplexity = Math.max(...rows.map((r) => r.complexity));
  for (const r of rows) {
    const costNorm = maxCost > 0 ? r.cost / maxCost : 0;
    const complexityNorm = maxComplexity > 0 ? r.complexity / maxComplexity : 0;
    r.costNorm = Math.round(costNorm * 1e6) / 1e6;
    r.complexityNorm = Math.round(complexityNorm * 1e6) / 1e6;
    r.score = Math.round((costWeight * costNorm + complexityWeight * complexityNorm) * 1e6) / 1e6;
    r.withinBudget = budget === null || r.cost <= budget;
  }

  const feasible = rows.filter((r) => r.withinBudget);
  const ranked = [...feasible].sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    rows: [...rows].sort((a, b) => (a.id < b.id ? -1 : 1)),
    ranked,
    chosen: ranked.length ? ranked[0].id : null,
    weights: { costWeight, complexityWeight },
    budget,
  };
}

// 验收闸门：三个盯项的误差都 ≤ 0.2，且重放结论一致，才算容量方案过关
export function acceptanceGate(checks = {}) {
  const { distributionError, thresholdError, warmupTimingError, replaySame } = checks;
  const item = (label, error) => ({
    label,
    error: Number.isFinite(error) ? Math.round(error * 1000) / 1000 : error,
    ok: Number.isFinite(error) && error <= 0.2,
  });
  const items = {
    distribution: item('分布口径', distributionError),
    limitSource: item('限流来源', thresholdError),
    warmupTiming: item('预热时机', warmupTimingError),
    replay: { label: '重放一致性', ok: replaySame === true },
  };
  return { pass: Object.values(items).every((i) => i.ok), items };
}

// 复盘：逐条假设把「当时的预测」与「实际」对一遍，误差超过 tolerance 的就是错假设
export function identifyFailedAssumptions(assumptions = [], { tolerance = 0.2 } = {}) {
  return assumptions.map((a) => {
    const error = relativeError(a.predicted, a.actual);
    return {
      id: a.id,
      statement: a.statement,
      predicted: a.predicted,
      actual: a.actual,
      error: Number.isFinite(error) ? Math.round(error * 1000) / 1000 : error,
      wrong: error > tolerance,
    };
  });
}

// 闭环：把复盘结论（patch 为要修正的容量规格字段）写进下一次方案，版本号 +1，
// 并登记教训 id。下一次容量方案必须带着这条修正，否则复盘白做。
export function carryLessonIntoPlan(plan, lesson) {
  if (!lesson || !lesson.patch) throw new Error('lesson.patch is required');
  return {
    ...plan,
    ...lesson.patch,
    revision: (plan.revision ?? 1) + 1,
    lessons: [...(plan.lessons ?? []), lesson.id ?? 'lesson'],
  };
}

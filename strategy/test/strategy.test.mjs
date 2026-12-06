
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  relativeError,
  routeCost,
  decisionComplexity,
  compareRoutes,
  acceptanceGate,
  identifyFailedAssumptions,
  carryLessonIntoPlan,
} from '../src/strategy.mjs';
import { planPerEndpoint, distributionCalibration, replayDeterministic } from '../../distribution/src/distribution.mjs';
import { deriveChainThreshold, calibrateThreshold } from '../../threshold/src/threshold.mjs';
import { rankHotspots, hotspotCoverage, warmupTiming } from '../../warmup/src/warmup.mjs';

// ---------- strategy 模块自身的单元测试 ----------

test('相对误差', () => {
  assert.equal(relativeError(200, 100), 1);
  assert.equal(relativeError(0, 0), 0);
  assert.equal(relativeError(1, 0), Infinity);
});

test('路线成本：基础全额 + 预案按待命系数', () => {
  const c = routeCost({
    baseMachines: 62,
    machineHourCost: 10,
    hours: 2,
    tiers: [
      { id: 't1', machines: 16, standbyFactor: 0.5 },
      { id: 't2', machines: 14, standbyFactor: 0.25 },
    ],
  });
  assert.equal(c.base, 1240);
  assert.equal(c.tierCost, 230); // 16*10*2*0.5=160；14*10*2*0.25=70
  assert.equal(c.total, 1470);
  assert.equal(c.machineHours, 62 * 2 + 16 * 2 + 14 * 2);
});

test('预案缺省待命系数为 1（提前全额预留）', () => {
  assert.equal(routeCost({ baseMachines: 1, machineHourCost: 1, hours: 1, tiers: [{ machines: 2 }] }).total, 3);
});

test('决策复杂度：静态最坏方案几乎为 0，分级预案高', () => {
  const staticPlan = decisionComplexity({ decisionPoints: 0, manualActions: 0, switchLagSec: 0, automation: 1 });
  const tiered = decisionComplexity({ decisionPoints: 6, manualActions: 2, switchLagSec: 8, automation: 0.6 });
  assert.equal(staticPlan, 0);
  assert.equal(tiered, 84.8);
  assert.ok(tiered > 50);
  // 封顶 100
  assert.equal(decisionComplexity({ decisionPoints: 100, manualActions: 100, automation: 0 }), 100);
});

const worstRoute = {
  id: 'worst',
  name: '按最坏情况估',
  baseMachines: 62,
  machineHourCost: 10,
  hours: 2,
  complexity: { decisionPoints: 0, manualActions: 0, switchLagSec: 0, automation: 1 },
};
const tieredRoute = {
  id: 'tiered',
  name: '分级预案',
  baseMachines: 32,
  machineHourCost: 10,
  hours: 2,
  tiers: [
    { id: 'tier1', machines: 16, standbyFactor: 0.5 },
    { id: 'tier2', machines: 14, standbyFactor: 0.25 },
  ],
  complexity: { decisionPoints: 6, manualActions: 2, switchLagSec: 8, automation: 0.6 },
};

test('两条路各算一次成本与复杂度（事故形状的数字）', () => {
  const cmp = compareRoutes([worstRoute, tieredRoute]);
  const worst = cmp.rows.find((r) => r.id === 'worst');
  const tiered = cmp.rows.find((r) => r.id === 'tiered');
  assert.equal(worst.cost, 1240);
  assert.equal(worst.complexity, 0);
  assert.equal(tiered.cost, 870); // 640 + 160 + 70
  assert.equal(tiered.complexity, 84.8);
});

test('等权按两指标选型：半夜无人快速决策 → 选最坏估计', () => {
  const cmp = compareRoutes([worstRoute, tieredRoute]);
  assert.equal(cmp.chosen, 'worst');
  const worst = cmp.rows.find((r) => r.id === 'worst');
  const tiered = cmp.rows.find((r) => r.id === 'tiered');
  assert.ok(worst.score < tiered.score);
});

test('成本权重压倒一切时选更便宜的分级预案（证明两个指标都参与）', () => {
  const cmp = compareRoutes([worstRoute, tieredRoute], { costWeight: 0.9, complexityWeight: 0.1 });
  assert.equal(cmp.chosen, 'tiered');
});

test('权重之和必须为 1', () => {
  assert.throws(() => compareRoutes([worstRoute, tieredRoute], { costWeight: 0.6, complexityWeight: 0.3 }), /equal 1/);
});

test('预算硬约束：最坏路线超预算出局，分级预案中标', () => {
  const cmp = compareRoutes([worstRoute, tieredRoute], { budget: 1000 });
  const worst = cmp.rows.find((r) => r.id === 'worst');
  assert.equal(worst.withinBudget, false);
  assert.equal(cmp.chosen, 'tiered');
});

test('两条路都超预算时 chosen=null', () => {
  const cmp = compareRoutes([worstRoute, tieredRoute], { budget: 500 });
  assert.equal(cmp.chosen, null);
  assert.equal(cmp.ranked.length, 0);
});

test('验收闸门：三项误差 ≤ 两成且重放一致 → 通过', () => {
  const gate = acceptanceGate({ distributionError: 0.167, thresholdError: 0.071, warmupTimingError: 0.091, replaySame: true });
  assert.equal(gate.pass, true);
  assert.equal(gate.items.distribution.ok, true);
  assert.equal(gate.items.limitSource.ok, true);
  assert.equal(gate.items.warmupTiming.ok, true);
  assert.equal(gate.items.replay.ok, true);
});

test('验收闸门：任一盯项超两成或重放不一致 → 不通过', () => {
  assert.equal(acceptanceGate({ distributionError: 0.21, thresholdError: 0.07, warmupTimingError: 0.09, replaySame: true }).pass, false);
  assert.equal(acceptanceGate({ distributionError: 0.1, thresholdError: 0.25, warmupTimingError: 0.09, replaySame: true }).pass, false);
  assert.equal(acceptanceGate({ distributionError: 0.1, thresholdError: 0.07, warmupTimingError: 0.3, replaySame: true }).pass, false);
  assert.equal(acceptanceGate({ distributionError: 0.1, thresholdError: 0.07, warmupTimingError: 0.09, replaySame: false }).pass, false);
});

test('复盘：逐条假设核对，超两成的标记为错假设', () => {
  const review = identifyFailedAssumptions([
    { id: 'total_volume', statement: '总量按白天峰值三倍', predicted: 360_000, actual: 360_000 },
    { id: 'distribution_caliber', statement: '零点分布沿用白天口径', predicted: 0.02, actual: 0.55 },
  ]);
  assert.equal(review[0].wrong, false);
  assert.equal(review[1].wrong, true);
  assert.ok(review[1].error > 0.9);
});

test('教训写入下一次方案：版本递增、字段修正、教训登记', () => {
  const plan = { revision: 1, distribution: { grab: 0.02 } };
  const next = carryLessonIntoPlan(plan, { id: 'pm6-distribution', patch: { distribution: { grab: 0.55 } } });
  assert.equal(next.revision, 2);
  assert.deepEqual(next.lessons, ['pm6-distribution']);
  assert.deepEqual(next.distribution, { grab: 0.55 });
  // 原对象不被原地修改
  assert.equal(plan.revision, 1);
  assert.throws(() => carryLessonIntoPlan(plan, {}), /patch/);
});

// ---------- 端到端：把七个模块串成这次零点事故的完整容量结论 ----------

const actualMidnight = { grab: 0.55, order: 0.35, search: 0.07, pay: 0.03 };
// 活动前浏览数据校准出的规划份额（与单测同一组，最大误差在 pay ≈ 16.7%）
const calibratedEstimate = { grab: 0.56, order: 0.34, search: 0.075, pay: 0.025 };
// 旧方案错用的白天口径（同一组接口上的白天份额）
const oldDaytimeCaliber = { grab: 0.02, order: 0.03, search: 0.18, pay: 0.05 };

const calibratedSpec = {
  totalRequests: 360_000,
  durationSec: 60,
  distribution: calibratedEstimate,
  nodeRps: 200,
  downstreamSlowdown: 2,
};

test('端到端-分布：校准口径下最坏分接口容量合计 62 台，热接口 grab 34 台', () => {
  const plan = planPerEndpoint(calibratedSpec);
  assert.equal(plan.totalMachinesWorst, 62);
  assert.equal(plan.totalMachinesNormal, 32);
  const grab = plan.endpoints.find((e) => e.endpoint === 'grab');
  assert.equal(grab.machinesWorst, 34);
});

test('端到端-重放：同一份流量重放两次容量结论完全相同', () => {
  const replay = replayDeterministic(calibratedSpec);
  assert.equal(replay.same, true);
  assert.deepEqual(replay.first, replay.second);
  // 第三次再跑仍然一致
  assert.equal(replayDeterministic(calibratedSpec).same, true);
});

test('端到端-三盯项闸门全部达标（误差均 ≤ 两成）', () => {
  // 1) 分布口径：校准份额 vs 零点实测份额
  const distCal = distributionCalibration(calibratedEstimate, actualMidnight);
  assert.ok(distCal.maxError <= 0.2);

  // 2) 限流来源：DB 连接倒推的冷启动阈值 180 vs 全链路压测实测 168
  const chain = deriveChainThreshold({
    dbConnections: 200, dbReserve: 0.1, appWorkers: 480,
    gatewayConcurrency: 2000, cacheHitRate: 0,
  });
  const limitCal = calibrateThreshold(chain.threshold, 168);
  assert.equal(chain.threshold, 180);
  assert.ok(limitCal.error <= 0.2);

  // 3) 预热时机：工时估计 1500ms / 实测 1650ms，且提前 5 分钟开始留 5s 余量
  const timing = warmupTiming({
    eventAtMs: 0, startAtMs: -300_000,
    estimatedDurationMs: 1500, actualDurationMs: 1650, marginMs: 5000,
  });
  assert.equal(timing.ok, true);
  assert.ok(timing.durationError <= 0.2);

  // 预热热点覆盖（浏览选 top5 对零点真实访问）
  const actualAccess = {
    'sku-001': 54_000, 'sku-002': 36_000, 'sku-003': 18_000, 'sku-004': 9_000,
    'sku-009': 6_000, 'sku-010': 6_000, 'sku-005': 3_000, 'long-tail': 18_000,
  };
  const hot = rankHotspots([
    { key: 'sku-001', views: 90_000 }, { key: 'sku-002', views: 60_000 },
    { key: 'sku-003', views: 30_000 }, { key: 'sku-004', views: 15_000 },
    { key: 'sku-009', views: 12_000 }, { key: 'sku-010', views: 12_000 },
    { key: 'sku-005', views: 8_000 },
  ], { topN: 5 }).map((r) => r.key);
  const cov = hotspotCoverage(hot, actualAccess);
  assert.ok(cov.missShare <= 0.2);

  const gate = acceptanceGate({
    distributionError: distCal.maxError,
    thresholdError: limitCal.error,
    warmupTimingError: timing.durationError,
    replaySame: replayDeterministic(calibratedSpec).same,
  });
  assert.equal(gate.pass, true);
});

test('端到端-反例：旧白天口径的分布误差远超两成，闸门拦下旧方案', () => {
  const oldDist = distributionCalibration(oldDaytimeCaliber, actualMidnight);
  assert.ok(oldDist.maxError > 0.2);
  const gate = acceptanceGate({
    distributionError: oldDist.maxError,
    thresholdError: 0.07,
    warmupTimingError: 0.09,
    replaySame: true,
  });
  assert.equal(gate.pass, false);
  assert.equal(gate.items.distribution.ok, false);
});

test('端到端-复盘闭环：错的是分布假设，修正后进下一次方案，热接口机器从 1 变 34', () => {
  const review = identifyFailedAssumptions([
    { id: 'total_volume', statement: '总量=白天峰值×3', predicted: 360_000, actual: 360_000 },
    { id: 'distribution_caliber', statement: '零点分布沿用白天口径（grab 份额）', predicted: 0.02, actual: 0.55 },
  ]);
  const wrong = review.filter((a) => a.wrong).map((a) => a.id);
  assert.deepEqual(wrong, ['distribution_caliber']);

  const oldPlanSpec = {
    totalRequests: 360_000, durationSec: 60, nodeRps: 200,
    downstreamSlowdown: 1, distribution: oldDaytimeCaliber,
  };
  const oldPlan = planPerEndpoint(oldPlanSpec);
  const oldGrab = oldPlan.endpoints.find((e) => e.endpoint === 'grab');
  assert.equal(oldGrab.machinesWorst, 1); // 0.02 份额 → 120 qps / 200 = 0.6 → 1 台

  const nextPlan = carryLessonIntoPlan(
    { revision: 1, ...oldPlanSpec },
    { id: 'postmortem-round6', patch: { distribution: calibratedEstimate, downstreamSlowdown: 2 } },
  );
  assert.equal(nextPlan.revision, 2);
  const newPlan = planPerEndpoint(nextPlan);
  const newGrab = newPlan.endpoints.find((e) => e.endpoint === 'grab');
  assert.equal(newGrab.machinesWorst, 34);
  // 下一次方案自身同样满足重放确定性
  assert.equal(replayDeterministic(nextPlan).same, true);
});

test('端到端-选型结论：用修正后的容量数字核算两条路线并选出最坏估计', () => {
  const plan = planPerEndpoint(calibratedSpec);
  const cmp = compareRoutes([
    {
      id: 'worst', name: '按最坏情况估',
      baseMachines: plan.totalMachinesWorst, // 62
      machineHourCost: 10, hours: 2,
      complexity: { decisionPoints: 0, manualActions: 0, switchLagSec: 0, automation: 1 },
    },
    {
      id: 'tiered', name: '分级预案',
      baseMachines: plan.totalMachinesNormal, // 32
      machineHourCost: 10, hours: 2,
      tiers: [
        { id: 'tier1', machines: 16, standbyFactor: 0.5 },
        { id: 'tier2', machines: 14, standbyFactor: 0.25 },
      ],
      complexity: { decisionPoints: 6, manualActions: 2, switchLagSec: 8, automation: 0.6 },
    },
  ]);
  assert.equal(cmp.rows.find((r) => r.id === 'worst').cost, 1240);
  assert.equal(cmp.rows.find((r) => r.id === 'tiered').cost, 870);
  assert.equal(cmp.chosen, 'worst');
});

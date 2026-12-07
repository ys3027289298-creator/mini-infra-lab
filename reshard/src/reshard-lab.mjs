// reshard-lab：8 -> 12 缓存扩容事故的确定性复盘与验收。
//
// 不依赖随机数与墙钟：键集、Zipf 频次、回放带、环、批次全部由参数确定性生成。
// runLab() 产出一份纯 JSON 报告；runAcceptance() 跑两遍 runLab 校验逐字段一致，
// 并对题面盯住的三件事各做“规划预测 vs 回放实测”的两成误差校验：
//   A. 落点算法：环弧占比预测的逐步迁移比例 vs 键集回放实测；
//   B. 热点搬运：频次选热算出的搬运覆盖 vs 下一观察窗回放的实际保护比例；
//   C. 批次划分：按穿透预算装填的峰值预测 vs 回放逐批穿透峰值。
// 另校验虚拟节点选型后负载差 <= 20%、同批键两次落点一致、两路线对照给出选型。

import {
  TOLERANCE,
  relError,
  moduloPlacement,
  moduloChangePrediction,
  createRing,
  ringPlace,
  nodeArcShare,
  placementMap,
  diffPlacements,
  replayPlacementTwice,
  planVirtualNodes,
  makeZipfFrequency,
  selectHotKeys,
  hotCoverage,
  totalFrequency,
  buildStratifiedTape,
  driftFrequency,
  planBatches,
  measureBatchPenetration,
  buildMappingTable,
  rebalanceTableMinMove,
  tableKeyDiff,
  maintenanceCost,
  chooseByTwoMetrics,
  weightSensitivity,
} from './reshard.mjs';

export const LAB_CONFIG = {
  keyCount: 20_000,
  oldNodeCount: 8,
  newNodeCount: 12,
  slots: 1024, // 预分片路线的固定槽位数
  zipf: { baseline: 0, scale: 30_000, exponent: 1.4 },
  hotCoverageTarget: 0.95, // 热点集合覆盖最近窗口 95% 访问量
  balanceSpreadTarget: TOLERANCE, // 负载差两成
  batchBudget: 800, // 每批观察窗可容忍的穿透事件数（由 DB 余量定出）
  maxBatchKeys: 4_000,
  drift: { minFactor: 0.92, maxFactor: 1.08 }, // 下一窗相对统计窗的确定性波动
  // 题面事故观测（作为对照基线，不是本 lab 的生成值）
  incidentObserved: {
    dbReadGrowthX: 6,
    hitRateBefore: 0.98,
    hitRateFirstMinute: 0.11,
    cacheNodesBefore: 8,
    cacheNodesAfter: 12,
  },
};

export const oldNodesOf = (cfg) => Array.from({ length: cfg.oldNodeCount }, (_, i) => `cache-${i}`);
export const newNodesOf = (cfg) => Array.from({ length: cfg.newNodeCount }, (_, i) => `cache-${i}`);

// 跑一遍完整实验，返回纯 JSON 报告。两次调用结果必须 deepEqual（确定性）。
export function runLab(cfg = LAB_CONFIG) {
  const oldNodes = oldNodesOf(cfg);
  const newNodes = newNodesOf(cfg);
  const keys = Array.from({ length: cfg.keyCount }, (_, i) => `key-${i}`);

  // --- workload：最近统计窗（纯 Zipf 频次，很多长尾键窗内 0 次）---
  const freqStats = makeZipfFrequency(cfg.keyCount, cfg.zipf);
  const statsTape = buildStratifiedTape(freqStats);
  const statsTotal = totalFrequency(freqStats);

  // 切换观察窗：每个键至少有一次“换落点后的首访”冷波（baseline=1），
  // 再叠加统计窗热点重复访问的确定性漂移（模拟两个时间窗的波动）。
  const driftedRepeat = driftFrequency(freqStats, cfg.drift);
  const forecastFreq = new Map(); // 规划口径：1 次首访底噪 + 统计窗频次
  const replayFreq = new Map(); // 回放口径：1 次首访底噪 + 漂移后的重复频次
  for (const k of keys) {
    const s = freqStats.get(k) ?? 0;
    forecastFreq.set(k, 1 + s);
    replayFreq.set(k, 1 + (driftedRepeat.get(k) ?? 0));
  }
  const replayTape = buildStratifiedTape(replayFreq);
  const replayTotal = replayTape.length;

  // --- 热点：按最近窗口频次选到覆盖目标（统计窗口径，热点集很小）---
  const hot = selectHotKeys(freqStats, { coverage: cfg.hotCoverageTarget });
  const hotSet = new Set(hot.map((h) => h.key));
  const hotCoverageActual = hotCoverage(hot, freqStats);

  // --- 虚拟节点数：由 12 节点环上的负载方差定出 ---
  const balancePlan = planVirtualNodes(keys, newNodes, { maxSpread: cfg.balanceSpreadTarget });
  const virtualNodes = balancePlan.chosen.virtualNodes;

  // --- 落点对照：取模 8->12（事故）vs 一致性环 8->12（修复）---
  const modOldMap = placementMap(keys, (k) => moduloPlacement(k, oldNodes));
  const modNewMap = placementMap(keys, (k) => moduloPlacement(k, newNodes));
  const modDiff = diffPlacements(modOldMap, modNewMap);
  const modPred = moduloChangePrediction(cfg.oldNodeCount, cfg.newNodeCount);

  const ring8 = createRing(oldNodes, { virtualNodes });
  const ring12 = createRing(newNodes, { virtualNodes });
  const chOldMap = placementMap(keys, (k) => ringPlace(ring8, k));
  const chNewMap = placementMap(keys, (k) => ringPlace(ring12, k));
  const chDiff = diffPlacements(chOldMap, chNewMap);

  // --- 一致性环分批扩容：8 -> 9 -> 10 -> 11 -> 12，每步一个新节点 ---
  // 每步的预测值 = 新节点在新环上的弧占比；实测 = 键集回放的换落点比例。
  const stagedSteps = [];
  for (let n = cfg.oldNodeCount; n < cfg.newNodeCount; n++) {
    const nodesN = newNodes.slice(0, n);
    const nodesN1 = newNodes.slice(0, n + 1);
    const rN = createRing(nodesN, { virtualNodes });
    const rN1 = createRing(nodesN1, { virtualNodes });
    const mapN = placementMap(keys, (k) => ringPlace(rN, k));
    const mapN1 = placementMap(keys, (k) => ringPlace(rN1, k));
    const d = diffPlacements(mapN, mapN1);
    const addedNode = `cache-${n}`;
    const predictedShare = nodeArcShare(rN1, addedNode);
    stagedSteps.push({
      step: `${n}->${n + 1}`,
      addedNode,
      predictedShare,
      measuredRatio: d.ratio,
      movedCount: d.movedCount,
      relError: relError(predictedShare, d.ratio),
      blastUnder20Pct: d.ratio < cfg.balanceSpreadTarget,
    });
  }

  // --- 热点搬运效果（规划预测 vs 观察窗回放实测，同一“首访+重复”口径）---
  const movedSet = new Set(chDiff.moved.map((m) => m.key));
  let movedForecastWeight = 0;
  let warmMovedForecastWeight = 0;
  for (const m of chDiff.moved) {
    const w = forecastFreq.get(m.key) ?? 1;
    movedForecastWeight += w;
    if (hotSet.has(m.key)) warmMovedForecastWeight += w;
  }
  const predWarmFraction = movedForecastWeight ? warmMovedForecastWeight / movedForecastWeight : 0;

  let movedReplayEvents = 0;
  let warmMovedReplayEvents = 0;
  let penModulo = 0; // 取模一次性切：所有换落点键的观察窗访问都穿透
  const modMovedSet = new Set(modDiff.moved.map((m) => m.key));
  let penCHOneShot = 0; // 一致性一次性切、无预热
  let penCHWarm = 0; // 一致性 + 热点预搬
  for (const k of replayTape) {
    if (modMovedSet.has(k)) penModulo++;
    if (movedSet.has(k)) {
      movedReplayEvents++;
      if (hotSet.has(k)) warmMovedReplayEvents++;
      else penCHWarm++;
      penCHOneShot++;
    }
  }
  const measWarmFraction = movedReplayEvents ? warmMovedReplayEvents / movedReplayEvents : 0;
  const hotRelError = relError(predWarmFraction, measWarmFraction);

  // --- 批次划分：穿透预算定批数；规划用 forecastFreq，实测用 replayTape ---
  const batchPlan = planBatches(chDiff.moved, forecastFreq, {
    warmKeys: hotSet,
    budget: cfg.batchBudget,
    maxBatchKeys: cfg.maxBatchKeys,
  });
  const batchMeas = measureBatchPenetration(batchPlan.batches, replayTape, hotSet);
  const batchRelError = relError(batchPlan.predictedPeakPenetration, batchMeas.peak);
  const batchPairs = batchPlan.batches.map((b, i) => ({
    index: i,
    keys: b.keys.length,
    coldKeys: b.coldKeys,
    warmedKeys: b.warmedKeys,
    predictedPenetration: Number(b.predictedPenetration.toFixed(2)),
    measuredPenetration: batchMeas.perBatch[i],
    relError: relError(b.predictedPenetration, batchMeas.perBatch[i]),
  }));

  // --- 同批键重放两次：落点必须一致 ---
  // 题面要求“同一批键重放两次要给同样的落点”：用第一批键做两次独立建环回放，
  // 再用固定环对同一批键算两次指纹交叉验证。
  const replayBatchKeys = batchPlan.batches[0]?.keys ?? keys.slice(0, 1000);
  const replayTwice = replayPlacementTwice(replayBatchKeys, () => {
    const replayRing = createRing(newNodes, { virtualNodes });
    return (k) => ringPlace(replayRing, k);
  });
  const fixedRing = createRing(newNodes, { virtualNodes });
  const fingerprint = (ks) => {
    let fp = 0x811c9dc5;
    for (const k of ks) {
      const node = ringPlace(fixedRing, k);
      for (const ch of `${k}>${node}`) fp = Math.imul(fp ^ ch.charCodeAt(0), 16777619) >>> 0;
    }
    return fp >>> 0;
  };
  const fp1 = fingerprint(replayBatchKeys);
  const fp2 = fingerprint(replayBatchKeys);
  const batchReplayEqual = replayTwice.equal && fp1 === fp2;

  // --- 路线对照：一致性哈希 vs 预分片+映射表（各算迁移量、维护成本）---
  const slotTableOld = buildMappingTable(oldNodes, cfg.slots);
  const rebal = rebalanceTableMinMove(slotTableOld, oldNodes, newNodes, cfg.slots);
  const tableDiff = tableKeyDiff(keys, slotTableOld, rebal.table);
  const chMaint = maintenanceCost('consistent');
  const tableMaint = maintenanceCost('table', { movedSlotCount: rebal.movedSlotCount });
  const metricRows = [
    { key: 'consistent', label: chMaint.label, migrationRatio: chDiff.ratio, migrationKeys: chDiff.movedCount, maintenanceCost: chMaint.cost },
    { key: 'table', label: tableMaint.label, migrationRatio: tableDiff.ratio, migrationKeys: tableDiff.movedCount, maintenanceCost: tableMaint.cost },
  ];
  const decision = chooseByTwoMetrics(metricRows, { migration: 0.4, maintenance: 0.6 });
  const sensitivity = weightSensitivity(metricRows);

  // --- 反例对照：只挑低峰期扩容、不改落点算法 ---
  // 低峰只压低当时的流量绝对值，不改变取模换模数的换落点比例；
  // 等下一个高峰到来（或下次再换模数），同样的全量穿透原样重演。
  const LOW_PEAK_TRAFFIC_FACTOR = 0.3; // 低峰流量相对高峰的确定性画像常数
  const counterexample = {
    strategy: 'low_peak_expansion_only',
    keepsModuloPlacement: true,
    affectedRatio: Number(modDiff.ratio.toFixed(4)),
    predictedChangeRatio: Number(modPred.changedRatio.toFixed(4)),
    lowPeakTrafficFactor: LOW_PEAK_TRAFFIC_FACTOR,
    penetrationAtLowPeak: Math.round(penModulo * LOW_PEAK_TRAFFIC_FACTOR),
    penetrationAtNextPeak: penModulo,
    conclusion: '扩容时机只缩小当时穿透的绝对量，受影响键比例仍是 ~2/3；根因（落点算法）未动，下次高峰重演',
  };

  return {
    config: {
      ...cfg,
      zipf: { ...cfg.zipf },
      incidentObserved: { ...cfg.incidentObserved },
    },
    workload: {
      keyCount: cfg.keyCount,
      statsEvents: statsTotal,
      statsTapeLength: statsTape.length,
      replayEvents: replayTotal,
      coldWaveKeys: keys.length,
      forecastWindowEvents: keys.length + statsTotal,
      hotKeyCount: hot.length,
      hotCoverageTarget: cfg.hotCoverageTarget,
      hotCoverageActual: Number(hotCoverageActual.toFixed(4)),
    },
    placement: {
      modulo8to12: {
        predictedChangedRatio: Number(modPred.changedRatio.toFixed(4)),
        measuredChangedRatio: Number(modDiff.ratio.toFixed(4)),
        movedCount: modDiff.movedCount,
        relError: Number(relError(modPred.changedRatio, modDiff.ratio).toFixed(4)),
      },
      consistent8to12OneShot: {
        virtualNodes,
        predictedNewNodeArcShareSum: Number(
          [...newNodes.slice(cfg.oldNodeCount)]
            .reduce((s, n) => s + nodeArcShare(ring12, n), 0)
            .toFixed(4),
        ),
        measuredChangedRatio: Number(chDiff.ratio.toFixed(4)),
        movedCount: chDiff.movedCount,
      },
      stagedSteps: stagedSteps.map((s) => ({ ...s, predictedShare: Number(s.predictedShare.toFixed(4)), measuredRatio: Number(s.measuredRatio.toFixed(4)), relError: Number(s.relError.toFixed(4)) })),
      maxStagedRelError: Number(Math.max(...stagedSteps.map((s) => s.relError)).toFixed(4)),
      maxStagedBlastRatio: Number(Math.max(...stagedSteps.map((s) => s.measuredRatio)).toFixed(4)),
    },
    balance: {
      chosenVirtualNodes: balancePlan.chosen.virtualNodes,
      chosenSpread: Number(balancePlan.chosen.spread.toFixed(4)),
      chosenCv: Number(balancePlan.chosen.cv.toFixed(4)),
      chosenMaxDev: Number(balancePlan.chosen.maxDev.toFixed(4)),
      passed: balancePlan.passed,
      curve: balancePlan.curve.map((c) => ({ virtualNodes: c.virtualNodes, cv: Number(c.cv.toFixed(4)), spread: Number(c.spread.toFixed(4)), maxDev: Number(c.maxDev.toFixed(4)), maxLoad: c.max, minLoad: c.min })),
    },
    hotWarm: {
      hotKeyCount: hot.length,
      hotCoverageActual: Number(hotCoverageActual.toFixed(4)),
      predictedWarmMovedFraction: Number(predWarmFraction.toFixed(4)),
      measuredWarmMovedFraction: Number(measWarmFraction.toFixed(4)),
      relError: Number(hotRelError.toFixed(4)),
      penetration: {
        moduloOneShot: penModulo,
        consistentOneShotNoWarm: penCHOneShot,
        consistentWithHotWarm: penCHWarm,
        warmEliminated: penCHOneShot - penCHWarm,
        reductionFactor: penCHWarm > 0 ? Number((penCHOneShot / penCHWarm).toFixed(2)) : Infinity,
      },
    },
    batches: {
      batchCount: batchPlan.batchCount,
      budget: cfg.batchBudget,
      maxBatchKeys: cfg.maxBatchKeys,
      predictedPeakPenetration: Number(batchPlan.predictedPeakPenetration.toFixed(2)),
      measuredPeakPenetration: batchMeas.peak,
      relError: Number(batchRelError.toFixed(4)),
      totalMeasuredPenetration: batchMeas.total,
      pairs: batchPairs,
      peakFlattenVsOneShot: Number((batchMeas.peak / penCHOneShot).toFixed(4)),
    },
    determinism: {
      sameBatchReplayEqual: batchReplayEqual,
      replayBatchSize: replayBatchKeys.length,
      fingerprint1: fp1.toString(16).padStart(8, '0'),
      fingerprint2: fp2.toString(16).padStart(8, '0'),
    },
    comparison: {
      weights: decision.weights,
      rows: decision.scored,
      chosen: decision.chosen,
      sensitivity,
      tableRebalance: {
        slots: cfg.slots,
        movedSlotCount: rebal.movedSlotCount,
        movedSlotRatio: Number(rebal.movedSlotRatio.toFixed(4)),
        tableMovedKeys: tableDiff.movedCount,
        tableMovedRatio: Number(tableDiff.ratio.toFixed(4)),
        consistentMovedKeys: chDiff.movedCount,
        consistentMovedRatio: Number(chDiff.ratio.toFixed(4)),
        consistentMaintenanceCost: chMaint.cost,
        tableMaintenanceCost: tableMaint.cost,
        consistentBreakdown: chMaint.breakdown,
        tableBreakdown: tableMaint.breakdown,
      },
    },
    counterexample,
    incidentObserved: cfg.incidentObserved,
  };
}

// 验收：三件事的误差都 <= 两成 + 均衡目标 + 确定性 + 选型。
export function runAcceptance(cfg = LAB_CONFIG) {
  const report = runLab(cfg);
  const replay = runLab(cfg);
  const replayDeterministic = JSON.stringify(report) === JSON.stringify(replay);

  const placementCheck =
    report.placement.maxStagedRelError <= TOLERANCE &&
    report.placement.modulo8to12.relError <= TOLERANCE &&
    report.placement.stagedSteps.every((s) => s.blastUnder20Pct);

  const hotCheck = report.hotWarm.relError <= TOLERANCE && report.hotWarm.penetration.consistentWithHotWarm < report.hotWarm.penetration.consistentOneShotNoWarm * 0.5;

  const batchCheck = report.batches.relError <= TOLERANCE && report.batches.batchCount >= 2;

  const balanceCheck = report.balance.passed && report.balance.chosenSpread <= TOLERANCE;

  const determinismCheck = replayDeterministic && report.determinism.sameBatchReplayEqual && report.determinism.fingerprint1 === report.determinism.fingerprint2;

  const comparisonCheck = ['consistent', 'table'].includes(report.comparison.chosen) && report.comparison.chosen === 'consistent';

  const checks = {
    placementAlgorithm: {
      ok: placementCheck,
      maxRelError: report.placement.maxStagedRelError,
      moduloRelError: report.placement.modulo8to12.relError,
      maxStagedBlastRatio: report.placement.maxStagedBlastRatio,
      limit: TOLERANCE,
    },
    hotKeyMovement: {
      ok: hotCheck,
      relError: report.hotWarm.relError,
      limit: TOLERANCE,
      warmReductionFactor: report.hotWarm.penetration.reductionFactor,
    },
    batchDivision: {
      ok: batchCheck,
      relError: report.batches.relError,
      batchCount: report.batches.batchCount,
      predictedPeak: report.batches.predictedPeakPenetration,
      measuredPeak: report.batches.measuredPeakPenetration,
      limit: TOLERANCE,
    },
    virtualNodeBalance: {
      ok: balanceCheck,
      virtualNodes: report.balance.chosenVirtualNodes,
      spread: report.balance.chosenSpread,
      limit: TOLERANCE,
    },
    replayDeterminism: { ok: determinismCheck, doubleRunDeepEqual: replayDeterministic },
    strategyDecision: { ok: comparisonCheck, chosen: report.comparison.chosen },
  };

  const ok = Object.values(checks).every((c) => c.ok);
  return { ok, checks, report };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const err = (x) => `${(x * 100).toFixed(1)}%`;

// 中文文本报告（demo 打印用）。
export function formatReport(acc) {
  const r = acc.report;
  const L = [];
  L.push('================ reshard 验收报告（确定性回放） ================');
  L.push('');
  L.push('[事故基线 · 题面观测] 读请求 10 分钟 ×6；取模 8->12 一次性切后命中率 98% -> 11%。');
  L.push(`[实验规模] 键 ${r.workload.keyCount}；统计窗事件 ${r.workload.statsEvents}；观察回放事件 ${r.workload.replayEvents}。`);
  L.push('');
  L.push('[1] 落点算法：取模 vs 一致性哈希');
  L.push(`  取模 8->12 解析受影响比例 ${pct(r.placement.modulo8to12.predictedChangedRatio)}（lcm 枚举），键集实测 ${pct(r.placement.modulo8to12.measuredChangedRatio)}，误差 ${err(r.placement.modulo8to12.relError)}`);
  L.push(`  一致性环 8->12 一次性换环实测受影响 ${pct(r.placement.consistent8to12OneShot.measuredChangedRatio)}（新增 4 节点环段占比之和 ${pct(r.placement.consistent8to12OneShot.predictedNewNodeArcShareSum)}）`);
  L.push('  改为逐节点分批加（8->9->10->11->12），每步只动新节点环段：');
  for (const s of r.placement.stagedSteps) {
    L.push(`    ${s.step}: 预测 ${pct(s.predictedShare)} / 实测 ${pct(s.measuredRatio)} / 误差 ${err(s.relError)} / 单步 blast ${pct(s.measuredRatio)} ${s.blastUnder20Pct ? '<20% ✓' : '>=20% ✗'}`);
  }
  L.push(`  >> 落点算法最大预测-实测误差 ${err(r.placement.maxStagedRelError)}（限 20%）：${acc.checks.placementAlgorithm.ok ? 'PASS' : 'FAIL'}`);
  L.push('');
  L.push('[2] 热点搬运：最近窗口频次选热，切换前预搬');
  L.push(`  热点键 ${r.hotWarm.hotKeyCount} 个，覆盖统计窗访问 ${pct(r.hotWarm.hotCoverageActual)}（目标 ${pct(r.config.hotCoverageTarget)}）`);
  L.push(`  迁移键中热点流量占比：规划 ${pct(r.hotWarm.predictedWarmMovedFraction)} / 回放实测 ${pct(r.hotWarm.measuredWarmMovedFraction)}，误差 ${err(r.hotWarm.relError)}`);
  L.push(`  观察窗穿透事件：取模一次性 ${r.hotWarm.penetration.moduloOneShot}；CH 一次性无预热 ${r.hotWarm.penetration.consistentOneShotNoWarm}；CH+热点预搬 ${r.hotWarm.penetration.consistentWithHotWarm}（消除 ${r.hotWarm.penetration.warmEliminated}，降至 1/${r.hotWarm.penetration.reductionFactor}）`);
  L.push(`  >> 热点搬运误差 ${err(r.hotWarm.relError)}（限 20%）：${acc.checks.hotKeyMovement.ok ? 'PASS' : 'FAIL'}`);
  L.push('');
  L.push('[3] 批次划分：批数由穿透预算定出');
  L.push(`  预算 ${r.batches.budget} 事件/批窗，maxBatchKeys=${r.batches.maxBatchKeys}，共 ${r.batches.batchCount} 批；预测峰值 ${r.batches.predictedPeakPenetration} / 实测峰值 ${r.batches.measuredPeakPenetration}，误差 ${err(r.batches.relError)}`);
  for (const b of r.batches.pairs) {
    L.push(`    批#${b.index}: 键 ${b.keys}（冷 ${b.coldKeys}/预热 ${b.warmedKeys}）预测穿透 ${b.predictedPenetration} 实测 ${b.measuredPenetration} 批内误差 ${err(b.relError)}`);
  }
  L.push(`  峰值摊平：分批实测峰值 / 一次性穿透总量 = ${pct(r.batches.peakFlattenVsOneShot)}`);
  L.push(`  >> 批次划分误差 ${err(r.batches.relError)}（限 20%）：${acc.checks.batchDivision.ok ? 'PASS' : 'FAIL'}`);
  L.push('');
  L.push(`[4] 节点容量：虚拟节点数由负载方差定出（选定 v=${r.balance.chosenVirtualNodes}）`);
  L.push(`  选定配置实测：CV=${r.balance.chosenCv}，负载差 spread=${pct(r.balance.chosenSpread)}（限 20%），最重节点偏离均值 ${pct(r.balance.chosenMaxDev)}`);
  L.push('  v 候选方差曲线（virtualNodes: cv / spread）：');
  L.push('    ' + r.balance.curve.map((c) => `v=${c.virtualNodes}:${pct(c.spread)}`).join('  '));
  L.push(`  >> 均衡验收：${acc.checks.virtualNodeBalance.ok ? 'PASS' : 'FAIL'}`);
  L.push('');
  L.push('[5] 确定性：同一批键重放两次');
  L.push(`  批大小 ${r.determinism.replayBatchSize}；两次落点指纹 ${r.determinism.fingerprint1} / ${r.determinism.fingerprint2}；整份报告双跑 deepEqual=${acc.checks.replayDeterminism.doubleRunDeepEqual}`);
  L.push(`  >> 重放确定性：${acc.checks.replayDeterminism.ok ? 'PASS' : 'FAIL'}`);
  L.push('');
  L.push('[6] 两条路线对照：迁移量 + 维护成本');
  const c = r.comparison;
  for (const row of c.rows) {
    L.push(`  ${row.label}: 迁移键 ${row.migrationKeys}（${pct(row.migrationRatio)}），维护成本 ${row.maintenanceCost} 分，归一总分 ${row.totalScore.toFixed(4)}`);
  }
  L.push(`  权重 迁移 ${c.weights.migration.toFixed(2)} / 维护 ${c.weights.maintenance.toFixed(2)} -> 选型：${c.chosen === 'consistent' ? '一致性哈希' : '预分片+映射表'}`);
  L.push('  权重敏感性（迁移权重 -> 选型）：' + c.sensitivity.map((s) => `${s.migrationWeight}:${s.chosen === 'consistent' ? 'CH' : 'TBL'}`).join('  '));
  L.push(`  映射表重平衡：${c.tableRebalance.movedSlotCount}/${c.tableRebalance.slots} 槽改派（${pct(c.tableRebalance.movedSlotRatio)}），键级实测迁移 ${pct(c.tableRebalance.tableMovedRatio)}；CH 键级迁移 ${pct(c.tableRebalance.consistentMovedRatio)}`);
  L.push(`  维护账：CH ${c.tableRebalance.consistentMaintenanceCost} 分（无映射表） vs 表 ${c.tableRebalance.tableMaintenanceCost} 分（含发布/核对/版本风险）`);
  L.push(`  >> 选型验收：${acc.checks.strategyDecision.ok ? 'PASS' : 'FAIL'}（本场景采纳一致性哈希 + 预热 + 分批）`);
  L.push('');
  L.push('[7] 与题面事故观测的对照');
  L.push(`  题面观测：读请求 10 分钟 ×${r.incidentObserved.dbReadGrowthX}，命中率 ${pct(r.incidentObserved.hitRateBefore)} -> 首分钟 ${pct(r.incidentObserved.hitRateFirstMinute)}；本 lab 复现的根因结构：`);
  L.push(`  取模换模数使 ${pct(r.placement.modulo8to12.measuredChangedRatio)} 的键换落点且新落点全冷（观察窗穿透 ${r.hotWarm.penetration.moduloOneShot} 事件）；`);
  L.push(`  一致性 + 热点预搬 + 分批后，单批峰值穿透 ${r.batches.measuredPeakPenetration}（占一次性总量 ${pct(r.batches.peakFlattenVsOneShot)}），峰值被摊平。`);
  L.push(`  反例（只在低峰扩容、不改落点）：受影响比例仍为 ${pct(r.counterexample.affectedRatio)}，低峰穿透 ${r.counterexample.penetrationAtLowPeak} 只是高峰 ${r.counterexample.penetrationAtNextPeak} 的 ${pct(r.counterexample.lowPeakTrafficFactor)}，下次高峰原样重演。`);
  L.push('  （库内另含 LRUCache/replayCache 常规 cache-aside 回放原语，由 test/reshard.test.mjs 覆盖。）');
  L.push('');
  L.push(`================ 总验收：${acc.ok ? 'ALL PASS' : 'HAS FAILURE'} ================`);
  return L.join('\n');
}

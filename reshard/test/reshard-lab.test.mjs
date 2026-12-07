import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLab, runAcceptance, formatReport, LAB_CONFIG } from '../src/reshard-lab.mjs';
import { withinTolerance, TOLERANCE } from '../src/reshard.mjs';

// 完整验收：demo 与 CI 都跑这一份。runAcceptance 内部会双跑 runLab 校验确定性。
test('runAcceptance 全部检查通过（三项误差 <=20% + 均衡 + 确定性 + 选型）', () => {
  const acc = runAcceptance();
  if (!acc.ok) {
    console.log(formatReport(acc));
  }
  assert.equal(acc.ok, true, '验收应全部通过');
  for (const [name, check] of Object.entries(acc.checks)) {
    assert.equal(check.ok, true, `检查项 ${name} 应通过: ${JSON.stringify(check)}`);
  }
});

test('落点算法：取模预测与实测吻合，CH 逐步扩容每步 blast < 20% 且误差 <=20%', () => {
  const { report: r } = runAcceptance();
  assert.ok(withinTolerance(r.placement.modulo8to12.predictedChangedRatio, r.placement.modulo8to12.measuredChangedRatio, TOLERANCE));
  assert.ok(r.placement.modulo8to12.measuredChangedRatio > 0.6); // 8->12 取模约 2/3 换落点
  assert.ok(r.placement.maxStagedRelError <= TOLERANCE);
  assert.ok(r.placement.maxStagedBlastRatio < 0.2);
  assert.equal(r.placement.stagedSteps.length, 4); // 8->9->10->11->12
  for (const s of r.placement.stagedSteps) {
    assert.ok(s.measuredRatio < 0.2, `${s.step} 单步受影响 ${s.measuredRatio} < 20%`);
    assert.ok(s.relError <= TOLERANCE, `${s.step} 预测误差 ${s.relError} <= 20%`);
  }
});

test('热点搬运：频次选热覆盖目标，规划/实测误差 <=20%，预搬大幅削减穿透', () => {
  const r = runLab();
  assert.ok(r.hotWarm.hotKeyCount > 0);
  assert.ok(Math.abs(r.hotWarm.hotCoverageActual - LAB_CONFIG.hotCoverageTarget) < 0.01);
  assert.ok(r.hotWarm.relError <= TOLERANCE);
  const p = r.hotWarm.penetration;
  assert.ok(p.consistentWithHotWarm < p.consistentOneShotNoWarm * 0.5);
  assert.ok(p.reductionFactor >= 2);
  // 取模事故的穿透量显著高于修复后的 CH+预热
  assert.ok(p.moduloOneShot > p.consistentOneShotNoWarm * 1.2);
});

test('批次划分：批数由穿透预算定出，逐批预测/实测误差 <=20%，峰值被摊平', () => {
  const r = runLab();
  assert.ok(r.batches.batchCount >= 5, `应由预算切出多批，实际 ${r.batches.batchCount}`);
  assert.ok(r.batches.relError <= TOLERANCE);
  for (const b of r.batches.pairs) {
    assert.ok(b.relError <= TOLERANCE, `批#${b.index} 误差 ${b.relError}`);
  }
  // 实测峰值贴着预算（漂移在两成内）
  assert.ok(r.batches.measuredPeakPenetration <= r.batches.budget * 1.2);
  // 分批峰值相对一次性总量被摊到很小比例
  assert.ok(r.batches.peakFlattenVsOneShot < 0.2);
  // 每批预测穿透不超过预算（装箱不变量；允许浮点容差）
  for (const b of r.batches.pairs) {
    assert.ok(b.predictedPenetration <= r.batches.budget + 1e-6, `批#${b.index} 预测 ${b.predictedPenetration} <= 预算 ${r.batches.budget}`);
  }
});

test('虚拟节点：数量由方差曲线选出，选定配置负载差 <= 20%', () => {
  const r = runLab();
  assert.equal(r.balance.passed, true);
  assert.ok(r.balance.chosenSpread <= TOLERANCE, `spread=${r.balance.chosenSpread}`);
  assert.ok(r.balance.chosenVirtualNodes >= 1);
  // 候选曲线覆盖从极少副本到多副本，且 v=1 的失衡远大于选定值
  assert.ok(r.balance.curve[0].spread > r.balance.chosenSpread * 2);
});

test('确定性：整份报告双跑逐字段一致，同批键两次落点指纹相同', () => {
  const a = runLab();
  const b = runLab();
  assert.deepEqual(a, b);
  assert.equal(a.determinism.sameBatchReplayEqual, true);
  assert.equal(a.determinism.fingerprint1, a.determinism.fingerprint2);
  // 报告是纯 JSON 数据（可序列化，供产物与外部校验消费）
  assert.doesNotThrow(() => JSON.stringify(a));
});

test('两路线对照：迁移量与维护成本都算出，按两指标选型为一致性哈希', () => {
  const acc = runAcceptance();
  const c = acc.report.comparison;
  assert.equal(c.chosen, 'consistent');
  assert.equal(c.rows.length, 2);
  const ch = c.rows.find((x) => x.key === 'consistent');
  const tb = c.rows.find((x) => x.key === 'table');
  assert.ok(ch.migrationRatio > 0 && ch.maintenanceCost > 0);
  assert.ok(tb.migrationRatio > 0 && tb.maintenanceCost > 0);
  // 两条路迁移量同量级（都是 8->12 的重平衡），维护成本表路线明显更高
  assert.ok(Math.abs(ch.migrationRatio - tb.migrationRatio) < 0.1);
  assert.ok(tb.maintenanceCost > ch.maintenanceCost * 2);
  assert.ok(c.sensitivity.length === 9);
  // 映射表最小改动只动 340/1024 槽且全部是旧节点->新节点
  assert.equal(c.tableRebalance.movedSlotCount, 340);
});

test('反例“只在低峰扩容”不改变受影响比例，只缩小当时绝对穿透量', () => {
  const r = runLab();
  const c = r.counterexample;
  assert.equal(c.strategy, 'low_peak_expansion_only');
  assert.equal(c.keepsModuloPlacement, true);
  assert.ok(c.affectedRatio > 0.6); // 取模 8->12 的 ~2/3 不因选在低峰而改变
  assert.equal(c.penetrationAtLowPeak, Math.round(c.penetrationAtNextPeak * c.lowPeakTrafficFactor));
  assert.ok(c.penetrationAtNextPeak > c.penetrationAtLowPeak);
});

test('自定义小配置也能跑完并产出完整结构（参数化）', () => {
  const small = runLab({ ...LAB_CONFIG, keyCount: 1500, batchBudget: 200, maxBatchKeys: 500 });
  assert.equal(small.placement.stagedSteps.length, 4);
  assert.ok(small.batches.batchCount >= 1);
  assert.ok(small.determinism.sameBatchReplayEqual);
  assert.equal(small.config.keyCount, 1500);
});

test('formatReport 包含三项验收结论与总验收', () => {
  const acc = runAcceptance();
  const text = formatReport(acc);
  assert.ok(text.includes('落点算法最大预测-实测误差'));
  assert.ok(text.includes('热点搬运误差'));
  assert.ok(text.includes('批次划分误差'));
  assert.ok(text.includes('总验收：ALL PASS'));
  assert.ok(text.includes('一致性哈希'));
});

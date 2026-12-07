import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeMeasurements,
  overheadAllowance,
  deadlineFromBudget,
  budgetFromDeadline,
  propagateWithOverhead,
  clampTimeoutToRemaining,
  createConfigTable,
  oldStackView,
  boundLayerTimeout,
  propagate,
  remaining,
} from '../src/deadline.mjs';

test('实测开销汇总取 p95，偶发快值不会低估扣减', () => {
  const s = summarizeMeasurements([120, 150, 180, 200, 9999]);
  assert.equal(s.count, 5);
  assert.equal(s.min, 120);
  assert.ok(s.p95 >= 200);
  assert.equal(s.max, 9999);
});

test('空样本汇总为零且不报错', () => {
  assert.deepEqual(summarizeMeasurements([]), { count: 0, min: 0, median: 0, p95: 0, max: 0 });
});

test('15% 余量扣减额向上取整：200ms 实测扣 230ms', () => {
  assert.equal(overheadAllowance(200), 230);
  assert.equal(overheadAllowance(100, { marginRatio: 0.15 }), 115);
  assert.equal(overheadAllowance(0), 0);
});

test('自定义余量比例生效', () => {
  assert.equal(overheadAllowance(100, { marginRatio: 0.2 }), 120);
  assert.throws(() => overheadAllowance(100, { marginRatio: -1 }), /marginRatio/);
});

test('截止点与剩余预算可以互相换算，统一传时间点不用每层减预算', () => {
  assert.equal(deadlineFromBudget(1000, 5000), 6000);
  assert.equal(budgetFromDeadline(6000, 1000), 5000);
  assert.equal(budgetFromDeadline(1000, 2000), 0);
});

test('传播时扣掉本层实测开销和余量，下传截止点提前 230ms', () => {
  const r = propagateWithOverhead(10000, 0, { measuredOverheadMs: 200 });
  assert.equal(r.ok, true);
  assert.equal(r.deductedMs, 230);
  assert.equal(r.marginMs, 30);
  assert.equal(r.budgetMs, 9770);
  assert.equal(r.downstreamDeadline, 9770);
});

test('本层已经花掉的时间同样从剩余里扣', () => {
  const r = propagateWithOverhead(10000, 8000, { measuredOverheadMs: 200 });
  assert.equal(r.ok, true);
  assert.equal(r.remainingMs, 2000);
  assert.equal(r.budgetMs, 1770);
  assert.equal(r.downstreamDeadline, 9770);
});

test('开销吃光剩余时间时判定 deadline_exceeded，不再下传', () => {
  const r = propagateWithOverhead(1000, 0, { measuredOverheadMs: 900 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'deadline_exceeded');
  assert.equal(r.budgetMs, 0);
});

test('已经过期的截止点传播直接失败', () => {
  const r = propagateWithOverhead(500, 600, { measuredOverheadMs: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'deadline_exceeded');
});

test('下游固定超时被父链路剩余时间夹住', () => {
  const r = clampTimeoutToRemaining(10000, 9900, 30000);
  assert.equal(r.timeoutMs, 100);
  assert.equal(r.clamped, true);
  const ok = clampTimeoutToRemaining(100000, 0, 500);
  assert.equal(ok.timeoutMs, 500);
  assert.equal(ok.clamped, false);
});

test('配置表保存 10/30/60 三层各自的超时且合计 100000ms', () => {
  const table = createConfigTable();
  assert.equal(table.get('entry').timeoutMs, 10000);
  assert.equal(table.get('middle').timeoutMs, 30000);
  assert.equal(table.get('bottom').timeoutMs, 60000);
  assert.equal(table.sumTimeoutMs, 100000);
  const view = oldStackView(table);
  assert.deepEqual(view.byLayer, { entry: 10000, middle: 30000, bottom: 60000 });
});

test('配置表校验拒绝非正超时和非法余量', () => {
  const bad = createConfigTable([{ layer: 'x', timeoutMs: 0 }]);
  assert.equal(bad.validate().ok, false);
  const badMargin = createConfigTable([{ layer: 'x', timeoutMs: 10, marginRatio: 2 }]);
  assert.equal(badMargin.validate().ok, false);
  assert.equal(createConfigTable().validate().ok, true);
});

test('任一下层的有效超时不能超过父链路剩余时间', () => {
  const bound = boundLayerTimeout(10000, 9770, 60000);
  assert.equal(bound.remainingMs, 230);
  assert.equal(bound.effectiveTimeoutMs, 230);
  assert.equal(bound.boundByDeadline, true);
});

test('原有 deadline 原语与新链路共存且行为不变', () => {
  assert.equal(remaining(1000, 400), 600);
  assert.equal(propagate(1000, 0, { localCost: 200 }).deadline, 800);
});

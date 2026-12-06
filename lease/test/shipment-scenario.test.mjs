import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLeaseScenario, buildLeaseScenario, STORY } from '../src/scenario.mjs';

test('事故场景：全部 conformance 检查通过', () => {
  const r = runLeaseScenario();
  const failed = r.checks.filter((c) => !c.ok);
  assert.equal(r.pass, true, `失败检查: ${failed.map((c) => c.name).join('；')}`);
  assert.ok(r.checks.length >= 10);
});

test('headline：naive 复现双发货，全硬化链路同一订单只出一次货', () => {
  const r = runLeaseScenario();
  assert.equal(r.headline.naive.shipments, 2);
  assert.equal(r.headline.naive.wmsOutbound, 2);
  assert.equal(r.headline.naive.stockAfter, STORY.initialStock - 2 * STORY.qty);
  assert.equal(r.headline.naive.overlapMs, 130);

  assert.equal(r.headline.fixed.shipments, 1);
  assert.equal(r.headline.fixed.wmsOutbound, 1);
  assert.equal(r.headline.fixed.stockAfter, STORY.initialStock - STORY.qty);
  assert.equal(r.headline.fixed.aAborted, true);
  assert.equal(r.headline.fixed.aGatedWrites, 3);
  assert.equal(r.headline.fixed.clockDenied, 2);
  assert.equal(r.headline.fixed.fenceRejected, 2);
  assert.equal(r.headline.fixed.replayDuplicates, 3);
});

test('续约失败放弃的时间线：A 在 t=265 abort，abort 早于其提交时刻', () => {
  const r = buildLeaseScenario();
  const h = r.hardened;
  assert.equal(h.aStatus, 'aborted');
  assert.equal(h.aAbortAt, 265);
  assert.ok(h.aAbortAt < 300); // 早于 A 的提交尝试
  assert.deepEqual(h.aGatedReasons, ['lease_aborted', 'lease_aborted', 'lease_aborted']);
  assert.equal(h.locksReleasedAfterAbort, true);
  // A 的会话事件里能看到 3 轮 renew_failed（每轮一次聚合事件）与 abort；
  // renewCall 实际被两把锁各调用一次（3 轮 × 2 键 = 6 次）。
  const types = h.sessionEventsA.map((e) => e.type);
  assert.ok(types.includes('abort'));
  assert.equal(types.filter((t) => t === 'renew_failed').length, 3);
  assert.equal(h.renewCalls, 6);
});

test('B 健康续约成功并完成三阶段提交；C 重放全部幂等 duplicate', () => {
  const r = buildLeaseScenario();
  const h = r.hardened;
  assert.equal(h.bCommittedWrites, 3);
  assert.equal(h.bRenewOkCount, 2);
  assert.deepEqual(h.bWriteOutcomes, ['written', 'written', 'written']);
  assert.equal(h.cOutcomes.length, 3);
  assert.ok(h.cOutcomes.every((w) => w.outcome === 'rejected' && w.reason === 'duplicate'));
  // 账本册里只有 B 的 3 条入账；拒绝记录包含 stale_fence 与 duplicate
  assert.equal(h.ledgerEntries, 3);
  const reasons = h.ledgerRejects.map((x) => x.reason);
  assert.ok(reasons.includes('stale_fence'));
  assert.ok(reasons.filter((x) => x === 'duplicate').length === 3);
});

test('时钟与顺序子实验的关键数字', () => {
  const r = buildLeaseScenario();
  assert.equal(r.clockExperiment.allRoguesRefused, true);
  assert.equal(r.clockExperiment.allHealthyAdmitted, true);
  assert.ok(r.clockExperiment.defaultWithin20PctOfDerived);
  assert.equal(r.orderingExperiment.abbaNaive.deadlocked, true);
  assert.equal(r.orderingExperiment.abbaOrdered.completed, true);
  assert.equal(r.orderingExperiment.sweep.violations, 0);
  assert.equal(r.orderingExperiment.sweep.sets, 60);
});

test('确定性重放：两次独立构建的决策序列与 headline 深相等', () => {
  const r1 = buildLeaseScenario();
  const r2 = buildLeaseScenario();
  assert.deepEqual(r1.decisionTrace, r2.decisionTrace);
  assert.deepEqual(r1.headline, r2.headline);
  const wrapped = runLeaseScenario();
  assert.equal(wrapped.replay.identicalTrace, true);
  assert.equal(wrapped.replay.identicalHeadline, true);
});

test('场景结果可 JSON 序列化（bench 产物契约）', () => {
  const r = runLeaseScenario();
  const text = JSON.stringify(r);
  assert.ok(text.length > 5000);
  const parsed = JSON.parse(text);
  assert.equal(parsed.pass, true);
  assert.equal(parsed.headline.fixed.shipments, 1);
});

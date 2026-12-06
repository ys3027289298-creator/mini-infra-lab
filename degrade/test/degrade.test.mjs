
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCore,
  buildChecklist,
  switchTiming,
  drillReport,
  createSwitchBoard,
} from '../src/degrade.mjs';

const features = [
  { id: 'order', name: '下单交易', tier: 'core' },
  { id: 'pay', name: '支付', core: true },
  { id: 'recommend', name: '推荐流', tier: 'optional', releaseCpu: 40, releaseMemoryMb: 2048, releaseRps: 3000 },
  { id: 'comment', name: '评论区', tier: 'optional', releaseCpu: 20, releaseMemoryMb: 1024, releaseRps: 800 },
  { id: 'decor', name: '活动页装饰', tier: 'background', releaseCpu: 10, releaseMemoryMb: 512, releaseRps: 200 },
];

test('核心功能判定', () => {
  assert.equal(isCore({ tier: 'core' }), true);
  assert.equal(isCore({ core: true }), true);
  assert.equal(isCore({ tier: 'optional' }), false);
});

test('清单区分核心与可关项并汇总可释放资源', () => {
  const c = buildChecklist(features);
  assert.deepEqual(c.core.map((x) => x.id), ['order', 'pay']);
  assert.deepEqual(c.switches.map((x) => x.id), ['recommend', 'comment', 'decor']);
  assert.deepEqual(c.releasable, { cpu: 70, memoryMb: 3584, rps: 4000 });
  // 开关项带上各自释放量
  assert.equal(c.switches[0].releaseCpu ?? c.switches[0].cpu, 40);
  assert.equal(c.switches[0].cpu, 40);
});

test('空清单安全', () => {
  const c = buildChecklist([]);
  assert.deepEqual(c.switches, []);
  assert.deepEqual(c.releasable, { cpu: 0, memoryMb: 0, rps: 0 });
});

test('开关时效：提前 2 分钟下发、延迟 8 秒，雪崩前 112 秒生效', () => {
  const r = switchTiming({ issuedAtMs: -120_000, deliveryDelayMs: 8_000, avalancheAtMs: 0 });
  assert.equal(r.effectiveAtMs, -112_000);
  assert.equal(r.marginMs, 112_000);
  assert.equal(r.inTime, true);
});

test('开关下发延迟 180 秒：生效时雪崩已开始', () => {
  const r = switchTiming({ issuedAtMs: -60_000, deliveryDelayMs: 180_000, avalancheAtMs: 0 });
  assert.equal(r.effectiveAtMs, 120_000);
  assert.equal(r.marginMs, -120_000);
  assert.equal(r.inTime, false);
});

test('预留 leadMs 后判定更严格', () => {
  const r = switchTiming({ issuedAtMs: -10_000, deliveryDelayMs: 5_000, avalancheAtMs: 0, leadMs: 8_000 });
  // 生效于 -5000，要求再提前 8000 → margin = -3000
  assert.equal(r.inTime, false);
});

test('演练报告：以实际释放量为结论，兑现率可算', () => {
  const checklist = buildChecklist(features);
  const report = drillReport(checklist, {
    recommend: { cpu: 38, memoryMb: 2000, rps: 2900 },
    comment: { cpu: 19, memoryMb: 1000, rps: 760 },
    decor: { cpu: 9, memoryMb: 500, rps: 190 },
  });
  assert.deepEqual(report.actual, { cpu: 66, memoryMb: 3500, rps: 3850 });
  assert.deepEqual(report.planned, { cpu: 70, memoryMb: 3584, rps: 4000 });
  assert.ok(Math.abs(report.realization.cpu - 66 / 70) < 1e-9);
  assert.equal(report.allSwitchesWork, true);
  assert.equal(report.items[0].worked, true);
});

test('演练发现某个开关实际没释放 → allSwitchesWork=false', () => {
  const checklist = buildChecklist(features);
  const report = drillReport(checklist, {
    recommend: { cpu: 38, memoryMb: 2000, rps: 2900 },
    comment: { cpu: 0, memoryMb: 0, rps: 0 }, // 开关下发了但功能没关掉
    decor: { cpu: 9, memoryMb: 500, rps: 190 },
  });
  assert.equal(report.allSwitchesWork, false);
  assert.equal(report.items[1].worked, false);
});

test('未上报测量的开关按 0 释放处理', () => {
  const checklist = buildChecklist(features);
  const report = drillReport(checklist, {});
  assert.equal(report.actual.cpu, 0);
  assert.equal(report.allSwitchesWork, false);
});

test('开关板：下发后按延迟生效，不发版即可关闭非核心功能', () => {
  let t = 0;
  const board = createSwitchBoard({ checklist: buildChecklist(features), deliveryDelayMs: 5000, now: () => t });
  assert.equal(board.isOn('recommend'), true);
  const issued = board.issue('recommend', false, { at: 0 });
  assert.equal(issued.ok, true);
  assert.equal(issued.effectiveAtMs, 5000);
  assert.equal(board.pump(4999).applied, 0);
  assert.equal(board.isOn('recommend'), true); // 延迟未到
  const pump = board.pump(5000);
  assert.equal(pump.applied, 1);
  assert.equal(board.isOn('recommend'), false); // 已生效
});

test('开关板：核心功能不可关闭，清单外 id 拒绝', () => {
  const board = createSwitchBoard({ checklist: buildChecklist(features) });
  assert.deepEqual(board.issue('order', false), { ok: false, reason: 'core_protected' });
  assert.deepEqual(board.issue('pay', false), { ok: false, reason: 'core_protected' });
  assert.deepEqual(board.issue('unknown', false), { ok: false, reason: 'unknown_switch' });
  // 核心状态恒开
  assert.equal(board.isOn('order'), true);
});

test('开关板：恢复动作也走同一下发通道', () => {
  const board = createSwitchBoard({ checklist: buildChecklist(features), deliveryDelayMs: 1000 });
  board.issue('comment', false, { at: 0 });
  board.pump(1000);
  assert.equal(board.isOn('comment'), false);
  board.issue('comment', true, { at: 2000 });
  board.pump(2999);
  assert.equal(board.isOn('comment'), false);
  board.pump(3000);
  assert.equal(board.isOn('comment'), true);
});

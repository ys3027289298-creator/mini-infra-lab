
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextPhase, isTerminal, dualWriteWindowMs, windowCoversCopy, writeTargets,
  sampleRatioFor, planSample, compareSamples, verifyDecision, createMigration,
} from '../src/migration.mjs';

function memStore(init = {}) {
  const data = new Map(Object.entries(init));
  return { data, get: async (k) => (data.has(k) ? data.get(k) : undefined), set: async (k, v) => { data.set(k, v); } };
}

test('状态机沿合法事件推进，非法事件保持原态', () => {
  assert.equal(nextPhase('planned', 'begin'), 'dual_write');
  assert.equal(nextPhase('dual_write', 'copy_start'), 'migrating');
  assert.equal(nextPhase('migrating', 'copy_done'), 'verifying');
  assert.equal(nextPhase('verifying', 'verify_pass'), 'cutover');
  assert.equal(nextPhase('cutover', 'finish'), 'done');
  assert.equal(nextPhase('cutover', 'rollback'), 'migrating');
  assert.equal(nextPhase('planned', 'finish'), 'planned');
  assert.equal(nextPhase('done', 'begin'), 'done');
  assert.equal(isTerminal('done'), true);
  assert.equal(isTerminal('aborted'), true);
});

test('双写窗口由迁移耗时定出且覆盖拷贝', () => {
  assert.equal(dualWriteWindowMs(10000), 12000);
  assert.equal(dualWriteWindowMs(10000, { safety: 0 }), 10000);
  assert.ok(windowCoversCopy(dualWriteWindowMs(10000), 10000));
  assert.equal(windowCoversCopy(9999, 10000), false);
  assert.throws(() => dualWriteWindowMs(-1), RangeError);
});

test('各阶段写入目标符合双写过渡设计', () => {
  assert.deepEqual(writeTargets('planned'), ['old']);
  assert.deepEqual(writeTargets('dual_write'), ['old', 'new']);
  assert.deepEqual(writeTargets('migrating'), ['old', 'new']);
  assert.deepEqual(writeTargets('verifying'), ['new']);
  assert.deepEqual(writeTargets('done'), ['new']);
  assert.deepEqual(writeTargets('aborted'), []);
});

test('抽样比例按重要度递增，核心数据全量', () => {
  assert.equal(sampleRatioFor('low'), 0.01);
  assert.equal(sampleRatioFor('normal'), 0.05);
  assert.equal(sampleRatioFor('high'), 0.2);
  assert.equal(sampleRatioFor('critical'), 1);
  assert.equal(sampleRatioFor(0.5), 0.5);
  assert.equal(sampleRatioFor('unknown'), 0.05);
});

test('确定性抽样的数量接近设定比例且可复现', () => {
  const keys = Array.from({ length: 400 }, (_, i) => 'k' + i);
  assert.equal(planSample(keys, 'critical').length, 400);
  const low = planSample(keys, 'low');
  const normal = planSample(keys, 'normal');
  const high = planSample(keys, 'high');
  assert.ok(low.length >= 1 && low.length <= 10, `low=${low.length}`);
  assert.ok(normal.length >= 10 && normal.length <= 30, `normal=${normal.length}`);
  assert.ok(high.length >= 60 && high.length <= 120, `high=${high.length}`);
  assert.deepEqual(planSample(keys, 'normal'), planSample(keys, 'normal'));
});

test('抽样比对能找出不一致的键', () => {
  const report = compareSamples([
    { key: 'a', oldValue: 1, newValue: 1 },
    { key: 'b', oldValue: 2, newValue: 999 },
    { key: 'c', oldValue: 'x', newValue: 'x' },
  ]);
  assert.equal(report.sampled, 3);
  assert.equal(report.matched, 2);
  assert.deepEqual(report.mismatches, ['b']);
  assert.ok(Math.abs(report.mismatchRatio - 1 / 3) < 1e-12);
});

test('校验结论：严格容差下有不一致就禁止切流', () => {
  const bad = { mismatchRatio: 0.01 };
  assert.equal(verifyDecision(bad).pass, false);
  assert.equal(verifyDecision(bad).action, 'repair');
  assert.equal(verifyDecision({ mismatchRatio: 0.01 }, { tolerance: 0.05 }).pass, true);
  assert.equal(verifyDecision({ mismatchRatio: 0 }).action, 'cutover');
});

test('端到端：双写 → 拷贝 → 校验通过 → 切流读新处', async () => {
  const oldStore = memStore({ k1: 'v1', k2: 'v2' });
  const newStore = memStore();
  const m = createMigration({ oldStore, newStore });

  assert.equal(m.phase, 'planned');
  // planned 阶段只写旧处
  await m.write('k0', 'old-only');
  assert.equal(oldStore.data.get('k0'), 'old-only');
  assert.equal(newStore.data.has('k0'), false);

  m.advance('begin');
  assert.deepEqual(m.targets(), ['old', 'new']);
  // 双写期间的新写同时落两份
  await m.write('k3', 'v3');
  assert.equal(oldStore.data.get('k3'), 'v3');
  assert.equal(newStore.data.get('k3'), 'v3');

  m.advance('copy_start');
  const copied = await m.copyAll(['k1', 'k2', 'k3']);
  assert.ok(copied.every((r) => r.copied));

  // 拷贝之后的更新仍被双写兜住
  await m.write('k1', 'v1-new');
  assert.equal(newStore.data.get('k1'), 'v1-new');

  m.advance('copy_done');
  assert.equal(m.phase, 'verifying');
  const report = await m.verify(['k1', 'k2', 'k3'], 'critical');
  assert.equal(report.sampleSize, 3);
  assert.equal(report.decision.pass, true);

  m.advance('verify_pass');
  m.advance('finish');
  assert.equal(m.phase, 'done');
  // 切流后读新处
  assert.equal(await m.read('k1'), 'v1-new');
  assert.equal(await m.read('k2'), 'v2');
});

test('校验发现分叉：回迁移阶段补拷后重新校验通过', async () => {
  const oldStore = memStore({ a: 1, b: 2 });
  const newStore = memStore({ a: 1, b: 999 }); // b 的副本是旧的/错的
  const m = createMigration({ oldStore, newStore });

  m.advance('begin');
  m.advance('copy_start');
  m.advance('copy_done');
  const first = await m.verify(['a', 'b'], 'critical');
  assert.equal(first.decision.pass, false);
  assert.deepEqual(first.mismatches, ['b']);

  m.advance('verify_fail');
  assert.equal(m.phase, 'migrating');
  const fixed = await m.copyKey('b');
  assert.equal(fixed.copied, true);
  assert.equal(newStore.data.get('b'), 2);

  m.advance('copy_done');
  const second = await m.verify(['a', 'b'], 'critical');
  assert.equal(second.decision.pass, true);
});

test('切流前读请求稳定落在旧处，即使新处已有不同值', async () => {
  const m = createMigration({ oldStore: memStore({ k: 'old' }), newStore: memStore({ k: 'new' }) });
  assert.equal(await m.read('k'), 'old');
  m.advance('begin');
  assert.equal(await m.read('k'), 'old');
  m.advance('begin'); // dual_write 没有 begin 事件，非法事件保持原态
  assert.equal(m.phase, 'dual_write');
});

test('旧处缺失的键拷贝被跳过而不是写空', async () => {
  const m = createMigration({ oldStore: memStore(), newStore: memStore() });
  const r = await m.copyKey('ghost');
  assert.equal(r.copied, false);
  assert.equal(r.reason, 'old_miss');
});

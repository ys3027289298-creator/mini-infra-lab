import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stableBucket,
  createGrayRouter,
  splitByLane,
  summarizeLane,
  rolloutDecision,
  runGrayExperiment,
  runGrayExperimentAsync,
} from '../src/gray.mjs';
import { replayGrayRollout, replayOldChain, replayNewChain } from '../src/scenario.mjs';

test('灰度分桶是确定性的：同一请求标识多次路由结果一致', () => {
  const router = createGrayRouter({ percent: 50, salt: 'unit' });
  for (const id of ['req-1', 'order-99', 'user:abc', '']) {
    assert.equal(router.route({ id }), router.route({ id }));
    assert.equal(router.bucket(id), stableBucket(id, 'unit'));
  }
});

test('不同 salt 产生不同分桶，避免灰度串组', () => {
  const a = createGrayRouter({ percent: 50, salt: 'a' });
  const b = createGrayRouter({ percent: 50, salt: 'b' });
  const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`);
  const diff = ids.filter((id) => a.route({ id }) !== b.route({ id })).length;
  assert.ok(diff > 0, '不同盐值应当改变部分请求的泳道');
});

test('percent=0 全走旧链路，percent=100 全走新链路', () => {
  const ids = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}` }));
  assert.equal(splitByLane(ids, createGrayRouter({ percent: 0 })).new.length, 0);
  assert.equal(splitByLane(ids, createGrayRouter({ percent: 100 })).old.length, 0);
  assert.throws(() => createGrayRouter({ percent: 101 }), /percent/);
  assert.throws(() => createGrayRouter({ percent: -1 }), /percent/);
});

test('50% 灰度在一万个标识上比例接近一半', () => {
  const router = createGrayRouter({ percent: 50, salt: 'dist' });
  const ids = Array.from({ length: 10000 }, (_, i) => `bulk-${i}`);
  const lanes = splitByLane(ids, router);
  assert.ok(Math.abs(lanes.new.length - 5000) < 400, `新链路 ${lanes.new.length} 偏离 5000 过大`);
  assert.equal(lanes.new.length + lanes.old.length, 10000);
});

test('分桶对数字 id 和字符串 id 都可用', () => {
  const router = createGrayRouter({ percent: 50 });
  assert.ok(['new', 'old'].includes(router.route(42)));
  assert.ok(['new', 'old'].includes(router.route('42')));
});

test('泳道指标汇总恒等式正确', () => {
  const lane = summarizeLane([
    { ok: true, wastedAfterEntryMs: 100, cancelSignalCount: 3 },
    { ok: false, wastedAfterEntryMs: 200, cancelSignalCount: 0, uselessRetries: 2, deadlineBails: 1 },
  ]);
  assert.deepEqual(lane, {
    requests: 2,
    succeeded: 1,
    wastedAfterEntryMs: 300,
    totalComputeMs: 0,
    cancelSignals: 3,
    uselessRetries: 2,
    deadlineBails: 1,
  });
});

test('全量判定：新链路零白算、样本充足且旧对照组复现浪费时 promote', () => {
  const decision = rolloutDecision({
    newLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 0 },
    oldLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 5400000 },
    minRequests: 20,
  });
  assert.equal(decision.promote, true);
  assert.deepEqual(decision.reasons, []);
});

test('全量判定：新链路仍有白算时拒绝推广', () => {
  const decision = rolloutDecision({
    newLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 10 },
    oldLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 5400000 },
  });
  assert.equal(decision.promote, false);
  assert.ok(decision.reasons.some((r) => /白算/.test(r)));
});

test('全量判定：样本不足或旧对照组没有差异时拒绝推广', () => {
  const tooFew = rolloutDecision({
    newLane: { requests: 3, succeeded: 3, wastedAfterEntryMs: 0 },
    oldLane: { requests: 3, succeeded: 3, wastedAfterEntryMs: 90000 },
    minRequests: 20,
  });
  assert.equal(tooFew.promote, false);
  const noContrast = rolloutDecision({
    newLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 0 },
    oldLane: { requests: 60, succeeded: 60, wastedAfterEntryMs: 0 },
  });
  assert.equal(noContrast.promote, false);
  assert.ok(noContrast.reasons.some((r) => /对照/.test(r)));
});

test('灰度实验端到端：120 请求 50% 分桶，新泳道零白算旧泳道复现浪费并给出推广结论', () => {
  const report = replayGrayRollout({ requestCount: 120, percent: 50 });
  assert.equal(report.counts.new + report.counts.old, 120);
  assert.ok(report.counts.new >= 20 && report.counts.old >= 20);
  assert.equal(report.newLane.wastedAfterEntryMs, 0);
  assert.equal(report.oldLane.wastedAfterEntryMs, report.counts.old * 90000);
  assert.ok(report.newLane.cancelSignals > 0);
  assert.equal(report.oldLane.cancelSignals, 0);
  assert.equal(report.decision.promote, true);
});

test('灰度实验异步版本支持 async 流水线函数', async () => {
  // 用可控路由保证两个泳道都有样本，聚焦验证异步等待与汇总
  const router = { percent: 50, route: (request) => (request.id % 2 === 1 ? 'new' : 'old') };
  const report = await runGrayExperimentAsync({
    requests: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
    router,
    runNew: async () => ({ ok: true, wastedAfterEntryMs: 0, cancelSignalCount: 3 }),
    runOld: () => ({ ok: true, wastedAfterEntryMs: 90000 }),
    decisionOptions: { minRequests: 1 },
  });
  assert.equal(report.counts.new, 2);
  assert.equal(report.counts.old, 2);
  assert.equal(report.newLane.cancelSignals, 6);
  assert.equal(report.oldLane.wastedAfterEntryMs, 180000);
  assert.equal(report.decision.promote, true);
});

test('新旧链路单次重演的指标可直接喂给灰度汇总', () => {
  const oldChain = replayOldChain();
  const newChain = replayNewChain();
  assert.equal(oldChain.wastedAfterEntryMs, 90000);
  assert.equal(newChain.wastedAfterEntryMs, 0);
  assert.equal(newChain.cancelSignalsSent, 3);
});

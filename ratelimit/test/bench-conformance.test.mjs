
// 把 ratelimit 场景引擎的全部 conformance 检查纳入 `node --test`，
// 保证 README / ratelimit-results.json 里声称的三个结论在自检中始终成立。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRateLimitScenario } from '../src/scenario.mjs';

test('ratelimit 端到端场景：全部 conformance 检查通过', () => {
  const result = runRateLimitScenario();
  const failed = result.checks.filter((c) => !c.ok);
  assert.deepEqual(
    failed.map((c) => ({ name: c.name, detail: c.detail })),
    [],
    `失败的检查: ${failed.map((c) => c.name).join(', ')}`,
  );
  assert.equal(result.pass, true);
  assert.ok(result.checks.length >= 18);
});

test('结论一：计数维度 = 3（user/ip/endpoint），多维 AND 修复事故', () => {
  const r = runRateLimitScenario();
  assert.equal(r.conclusions.dimensions.count, 3);
  assert.deepEqual(r.conclusions.dimensions.names, ['user', 'ip', 'endpoint']);
  const m = r.conclusions.dimensions.measured;
  // 旧纯 IP：560 次正常误伤、刷子 0 拦截
  assert.equal(m.legacyIpOnlyNormalRejects, 560);
  assert.equal(m.legacyIpOnlyBrushRejects, 0);
  // 纯用户：换账号刷子全绕过
  assert.equal(m.userOnlyBrushRejects, 0);
  // 三维 AND：正常 0 误伤，刷子拒 496/576（86.1%，两成容差内）
  assert.equal(m.multiNormalFalseRejects, 0);
  assert.equal(m.multiBrushRejects, 496);
  assert.ok(Math.abs(m.multiBrushRejectRate - 496 / 576) / (496 / 576) <= 0.2);
});

test('结论二：全局额度分配——本地计数 8×=800、边界组合 1600、共享/动态均分=100', () => {
  const q = runRateLimitScenario().conclusions.globalQuota;
  assert.equal(q.configuredGlobalLimit, 100);
  assert.equal(q.instances, 8);
  assert.equal(q.naiveLocalEffectiveAllowance, 800);
  assert.ok(Math.abs(q.naiveOverprovisionFactor - 8) / 8 <= 0.2);
  assert.equal(q.fixedBoundaryWorstCaseAllowance, 1600);
  assert.ok(Math.abs(q.fixedBoundaryWorstCaseAllowance - 1600) / 1600 <= 0.2);
  assert.equal(q.recommended, 'shared-counter');
  assert.equal(q.dynamicSplitAt8.sum, 100);
  assert.equal(q.dynamicSplitAt16.sum, 100);
  assert.ok(q.dynamicSplitAt8.maxRelError <= 0.2);
  assert.ok(q.dynamicSplitAt16.maxRelError <= 0.2);
  assert.equal(q.sharedMeasuredAllowance, 100);
  assert.equal(q.staleFrozenAfterScaleAllowance, 208);
  assert.ok(q.toleranceSweepMaxRelError <= 0.2);
});

test('结论三：窗口类型选滑动；固定边界 2×、滑动 1×', () => {
  const w = runRateLimitScenario().conclusions.window;
  assert.equal(w.chosen, 'sliding');
  assert.equal(w.fixedBoundaryAdmissions, 20);
  assert.ok(Math.abs(w.fixedBoundaryBurstFactor - 2) / 2 <= 0.2);
  assert.equal(w.slidingBoundaryAdmissions, 10);
  assert.ok(Math.abs(w.slidingBoundaryBurstFactor - 1) / 1 <= 0.2);
});

test('确定性：同一串请求重放两次拒绝次数相同、决策序列相同', () => {
  const r = runRateLimitScenario();
  assert.equal(r.replay.run1Rejections, r.replay.run2Rejections);
  assert.equal(r.replay.run1Rejections, 496);
  assert.equal(r.replay.identicalDecisions, true);
  assert.equal(r.replay.identicalRejectionCounts, true);
});

test('场景整体可重复：两次运行的结论数据深相等（无墙钟/随机不确定性）', () => {
  const a = runRateLimitScenario();
  const b = runRateLimitScenario();
  assert.deepEqual(b.conclusions, a.conclusions);
  assert.deepEqual(
    b.checks.map((c) => [c.name, c.ok, c.detail]),
    a.checks.map((c) => [c.name, c.ok, c.detail]),
  );
  assert.equal(b.pass, a.pass);
});

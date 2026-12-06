
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  relativeError,
  normalizeShares,
  sameCaliber,
  distributionCalibration,
  capacityUnits,
  machinesNeeded,
  inFlightConcurrency,
  worstCaseNodeRps,
  concentration,
  endpointGrowthRatio,
  canonicalJson,
  planPerEndpoint,
  replayDeterministic,
} from '../src/distribution.mjs';

// 事故复现规格：开抢第一分钟总量 36 万（= 白天峰值分钟 12 万的三倍，总量假设没错），
// 但流量集中在 grab/order 两个接口；单机正常能力 200 req/s，最坏下游慢一倍。
const eventSpec = {
  totalRequests: 360_000,
  durationSec: 60,
  distribution: { grab: 0.55, order: 0.35, search: 0.07, pay: 0.03 },
  nodeRps: 200,
  downstreamSlowdown: 2,
};

// 白天峰值口径：同样 12 万/分钟的盘子分散在 40 个接口；grab/order 当时占比极小，
// 其余 36 个接口各占 0.02（这里展开写，避免把几十个接口糊成一个 other 桶）
const dayRest = Object.fromEntries(Array.from({ length: 36 }, (_, i) => [`e${String(i + 1).padStart(2, '0')}`, 0.02]));
const daySpec = {
  totalRequests: 120_000,
  durationSec: 60,
  distribution: { grab: 0.02, order: 0.03, search: 0.18, pay: 0.05, ...dayRest },
  nodeRps: 200,
};

test('相对误差以实测为分母', () => {
  assert.equal(relativeError(110, 100), 0.1);
  assert.equal(relativeError(100, 100), 0);
  assert.equal(relativeError(0, 0), 0);
  assert.equal(Number.isFinite(relativeError(1, 0)), false);
});

test('份额归一化：请求数权重转占比且总和为 1', () => {
  const { shares, total } = normalizeShares([
    { endpoint: 'a', requests: 60 },
    { endpoint: 'b', requests: 40 },
  ]);
  assert.equal(total, 100);
  assert.deepEqual(shares, { a: 0.6, b: 0.4 });
  assert.equal(shares.a + shares.b, 1);
});

test('份额归一化接受 share 权重并跳过无名项', () => {
  const { shares } = normalizeShares([{ name: 'x', share: 1 }, { share: 1 }]);
  assert.deepEqual(shares, { x: 1 });
});

test('零权重返回空份额', () => {
  assert.deepEqual(normalizeShares([{ endpoint: 'a', requests: 0 }]).shares, {});
});

test('口径一致要求时间窗与接口集合相同', () => {
  const a = { windowSec: 60, shares: { grab: 0.55, order: 0.35 } };
  const b = { windowSec: 60, endpoints: ['order', 'grab'] };
  assert.equal(sameCaliber(a, b).ok, true);
  const c = { windowSec: 3600, shares: { grab: 0.55, order: 0.35 } };
  assert.equal(sameCaliber(a, c).ok, false);
  const d = { windowSec: 60, shares: { grab: 0.9 } };
  const r = sameCaliber(a, d);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.startsWith('endpoints_mismatch')));
});

test('分布校准：贴近的估计最大误差不超过两成', () => {
  const estimated = { grab: 0.56, order: 0.34, search: 0.075, pay: 0.025 };
  const actual = { grab: 0.55, order: 0.35, search: 0.07, pay: 0.03 };
  const r = distributionCalibration(estimated, actual);
  assert.ok(r.maxError <= 0.2, `maxError=${r.maxError}`);
  assert.equal(r.withinTolerance, true);
  // pay 这一档最贴近两成边界：0.005/0.03 ≈ 0.167
  assert.ok(Math.abs(r.perEndpoint.pay - 0.1666667) < 1e-6);
});

test('分布校准：白天口径套到零点上误差远超两成（事故根因）', () => {
  const oldCaliber = { grab: 0.02, order: 0.03, search: 0.18, pay: 0.05, other: 0.72 };
  const actual = { grab: 0.55, order: 0.35, search: 0.07, pay: 0.03 };
  const r = distributionCalibration(oldCaliber, actual);
  assert.ok(r.maxError > 0.2);
  assert.equal(r.withinTolerance, false);
  assert.ok(r.perEndpoint.grab > 0.9);
});

test('题给公式：请求数 / 时长 / 单机能力', () => {
  assert.equal(capacityUnits({ requests: 3300 * 60, durationSec: 60, nodeRps: 200 }), 16.5);
});

test('公式参数非法抛错', () => {
  assert.throws(() => capacityUnits({ requests: 1, durationSec: 0, nodeRps: 10 }), /positive/);
  assert.throws(() => capacityUnits({ requests: 1, durationSec: 60, nodeRps: 0 }), /positive/);
  assert.throws(() => machinesNeeded(1.2, { safety: -0.1 }), /safety/);
});

test('机器数向上取整并可加余量', () => {
  assert.equal(machinesNeeded(16.5), 17);
  assert.equal(machinesNeeded(16.5, { safety: 0.2 }), Math.ceil(19.8));
});

test('Little 定律算在途并发', () => {
  assert.equal(inFlightConcurrency({ qps: 1000, latencySec: 0.2 }), 200);
});

test('下游慢一倍，单机有效能力掉一半', () => {
  assert.equal(worstCaseNodeRps(200, 2), 100);
  assert.equal(worstCaseNodeRps(200, 1), 200);
  assert.throws(() => worstCaseNodeRps(200, 0), /slowdown/);
});

test('集中度：零点两个接口吃掉 90%，白天最集中的两个也只有约 23%', () => {
  assert.ok(Math.abs(concentration(eventSpec.distribution, 2) - 0.9) < 1e-9);
  assert.ok(concentration(daySpec.distribution, 2) < 0.3);
  assert.ok(concentration(eventSpec.distribution, 2) > 3 * concentration(daySpec.distribution, 2));
});

test('分接口方案：grab 在最坏下游下需要 33 个单机单位', () => {
  const plan = planPerEndpoint(eventSpec);
  const grab = plan.endpoints.find((e) => e.endpoint === 'grab');
  assert.ok(Math.abs(grab.requests - 198_000) < 1e-6);
  assert.ok(Math.abs(grab.qps - 3300) < 1e-9);
  assert.ok(Math.abs(grab.normalUnits - 16.5) < 1e-9);
  assert.equal(grab.machinesNormal, 17);
  assert.ok(Math.abs(grab.worstUnits - 33) < 1e-9);
  assert.equal(grab.machinesWorst, 33);
});

test('分接口方案：四个接口最坏机器合计 61，正常口径合计 32', () => {
  const plan = planPerEndpoint(eventSpec);
  assert.equal(plan.totalMachinesNormal, 32);
  assert.equal(plan.totalMachinesWorst, 61);
  assert.equal(plan.effectiveNodeRps, 100);
  // 输出按接口名排序，结论顺序稳定
  assert.deepEqual(plan.endpoints.map((e) => e.endpoint), ['grab', 'order', 'pay', 'search']);
});

test('同一总量换分布：grab 零点速率是白天同接口的 82.5 倍（几十倍）', () => {
  const eventPlan = planPerEndpoint(eventSpec);
  const dayPlan = planPerEndpoint(daySpec);
  const ratio = endpointGrowthRatio(eventPlan, 'grab', dayPlan);
  assert.ok(Math.abs(ratio - 82.5) < 1e-9, `ratio=${ratio}`);
  assert.ok(ratio >= 10);
});

test('只看总量的旧估法：6000 qps / 200 = 30 台，恰好掩盖分布问题', () => {
  const aggregateQps = eventSpec.totalRequests / eventSpec.durationSec;
  assert.equal(aggregateQps, 6000);
  assert.equal(Math.ceil(aggregateQps / eventSpec.nodeRps), 30);
});

test('重放两次：容量结论逐字段一致（确定性）', () => {
  const replay = replayDeterministic(eventSpec);
  assert.equal(replay.same, true);
  assert.deepEqual(replay.first, replay.second);
  assert.equal(canonicalJson(replay.first), canonicalJson(replay.second));
});

test('键顺序不同的同一规格也得到同一结论', () => {
  const reordered = {
    nodeRps: 200,
    distribution: { pay: 0.03, search: 0.07, order: 0.35, grab: 0.55 },
    durationSec: 60,
    totalRequests: 360_000,
    downstreamSlowdown: 2,
  };
  assert.equal(canonicalJson(planPerEndpoint(reordered)), canonicalJson(planPerEndpoint(eventSpec)));
});

test('数组形式分布与映射形式结论相同', () => {
  const asArray = {
    ...eventSpec,
    distribution: [
      { endpoint: 'grab', share: 0.55 },
      { endpoint: 'order', share: 0.35 },
      { endpoint: 'search', share: 0.07 },
      { endpoint: 'pay', share: 0.03 },
    ],
  };
  assert.deepEqual(planPerEndpoint(asArray), planPerEndpoint(eventSpec));
});

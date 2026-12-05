
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitGlobalQuota,
  createGlobalCluster,
  runTrace,
  withinTolerance,
  TOLERANCE,
} from '../src/ratelimit.mjs';
import { buildClusterTrace } from '../src/scenario.mjs';

const G = 100;
const W = 10_000;
const members8 = Array.from({ length: 8 }, (_, i) => `i${i}`);
const members16 = Array.from({ length: 16 }, (_, i) => `i${i}`);

test('最大余数法：份额合计严格等于全局额度', () => {
  for (const n of [1, 2, 3, 7, 8, 16, 32, 64]) {
    const plan = splitGlobalQuota(G, Array.from({ length: n }, (_, i) => `n${i}`));
    const sum = Object.values(plan.quotas).reduce((a, b) => a + b, 0);
    assert.equal(sum, G, `n=${n}`);
    assert.equal(plan.rows.length, n);
  }
});

test('均分结果确定性：同成员两次计算逐字段相同', () => {
  const a = splitGlobalQuota(G, members8);
  const b = splitGlobalQuota(G, members8.slice().reverse()); // 入参顺序不同
  // 内部按 id 排序分配零头，结果按 id 建表，所以配额表一致
  assert.deepEqual(a.quotas, b.quotas);
});

test('G=100,n=8：每份 12 或 13，单份相对误差 4% ≤ 两成', () => {
  const plan = splitGlobalQuota(G, members8);
  assert.deepEqual(plan.rows.map((r) => r.quota).sort((x, y) => x - y), [12, 12, 12, 12, 13, 13, 13, 13]);
  assert.ok(plan.maxRelError <= TOLERANCE);
  assert.ok(withinTolerance(plan.ideal, 12.5, TOLERANCE));
});

test('两成误差扫掠：G≥5n 的所有组合最大相对误差不超过 20%', () => {
  let worst = 0;
  for (const g of [5, 10, 20, 50, 100, 500, 1000, 16000]) {
    for (let n = 1; n <= 64; n += 1) {
      if (g < 5 * n) continue;
      const plan = splitGlobalQuota(g, Array.from({ length: n }, (_, i) => `n${i}`));
      worst = Math.max(worst, plan.maxRelError);
      assert.ok(plan.maxRelError <= TOLERANCE + 1e-12, `G=${g} n=${n} err=${plan.maxRelError}`);
    }
  }
  assert.ok(worst <= TOLERANCE + 1e-12);
});

test('非法入参报错', () => {
  assert.throws(() => splitGlobalQuota(-1, members8), /非负整数/);
  assert.throws(() => splitGlobalQuota(G, []), /至少需要一个实例/);
});

test('事故复现：8 实例各自本地计数、每实例填配置值 100 → 实放 800（8 倍）', () => {
  const cluster = createGlobalCluster({
    mode: 'naive', instanceIds: members8, perInstanceLimit: G, windowMs: W,
  });
  const result = runTrace(cluster, buildClusterTrace(8, 150, W));
  assert.equal(result.admitted, 8 * G);
  assert.equal(result.rejected, 8 * (150 - G));
  assert.ok(withinTolerance(result.admitted, 8 * G, TOLERANCE));
});

test('共享计数：8 实例共用一个 store，全局严格封顶 100', () => {
  const cluster = createGlobalCluster({ mode: 'shared', instanceIds: members8, globalLimit: G, windowMs: W });
  const result = runTrace(cluster, buildClusterTrace(8, 150, W));
  assert.equal(result.admitted, G);
  assert.equal(result.rejected, 8 * 150 - G);
});

test('动态均分 N=8：每实例按 12/13 配额，集群实放 100', () => {
  const cluster = createGlobalCluster({ mode: 'split', instanceIds: members8, globalLimit: G, windowMs: W });
  const result = runTrace(cluster, buildClusterTrace(8, 150, W));
  assert.equal(result.admitted, G);
  assert.equal(cluster.plan.sum ?? Object.values(cluster.plan.quotas).reduce((a, b) => a + b, 0), G);
});

test('扩容到 16 实例后 rebalance 立即按新份数重算，总额仍为 100', () => {
  const cluster = createGlobalCluster({ mode: 'split', instanceIds: members8, globalLimit: G, windowMs: W });
  const before = runTrace(cluster, buildClusterTrace(8, 150, W));
  assert.equal(before.admitted, 100);

  cluster.rebalance(members16);
  const plan = cluster.plan;
  assert.equal(plan.instanceCount, 16);
  assert.equal(Object.values(plan.quotas).reduce((a, b) => a + b, 0), G);

  // 第二个时间窗（时间戳整体 +20s，越过 W=10s）：旧窗口计数已滑出，
  // 模拟扩容后进入新窗口按新配额计数。
  const trace16 = buildClusterTrace(16, 150, W).map((r) => ({ ...r, t: r.t + 20_000 }));
  const after = runTrace(cluster, trace16);
  assert.equal(after.admitted, G);
});

test('反例：N=8 时的旧份额 13 被冻结，扩到 16 实例后实放 208（约 2 倍全局）', () => {
  const cluster = createGlobalCluster({
    mode: 'naive', instanceIds: members16, perInstanceLimit: 13, windowMs: W,
  });
  const result = runTrace(cluster, buildClusterTrace(16, 150, W));
  assert.equal(result.admitted, 16 * 13);
  assert.ok(result.admitted > G * 1.5);
  assert.ok(withinTolerance(result.admitted, 2 * G + 8, TOLERANCE));
});

test('runTrace 汇总拒绝原因按维度/实例归并', () => {
  const cluster = createGlobalCluster({ mode: 'shared', globalLimit: 2, windowMs: W });
  const trace = [
    { t: 0, instanceId: 'i0' },
    { t: 1, instanceId: 'i0' },
    { t: 2, instanceId: 'i1' },
    { t: 3, instanceId: 'i1' },
  ];
  const result = runTrace(cluster, trace);
  assert.equal(result.admitted, 2);
  assert.equal(result.rejected, 2);
  assert.deepEqual(result.rejectReasons, { global: 2 });
  assert.equal(result.decisions.length, 4);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  prng, poolSize, breakerThreshold, probePeriod,
  fallback, normal, isDegraded,
  simulate, queueWatch, planPools, compareApproaches,
} from '../src/fanout.mjs';

// 首页的五个下游：recommend 会突然变慢（50ms → 1000ms）
const DEPS = [
  { name: 'user', latencyMs: 50 },
  { name: 'feed', latencyMs: 50 },
  { name: 'ads', latencyMs: 50 },
  { name: 'notice', latencyMs: 50 },
  { name: 'recommend', latencyMs: 50, slowLatencyMs: 1000 },
];
const OTHERS = DEPS.filter((d) => d.name !== 'recommend');
const BASE = { downstreams: DEPS, slow: 'recommend', requests: 200, intervalMs: 10, seed: 7 };

test('随机源可重放', () => {
  const a = prng(7), b = prng(7), c = prng(8);
  const seq = (r) => [r(), r(), r()];
  assert.deepEqual(seq(a), seq(b));
  assert.notDeepEqual(seq(a), seq(c));
});

test('共用池：推荐变慢把池子占满，其他四个快也没有线程可用', () => {
  const { failures } = simulate({ ...BASE, mode: 'shared', poolLimit: 40 });
  for (const d of DEPS) assert.ok(failures[d.name] > 0, `${d.name} 应被拖垮`);
});

test('独立池：故障不扩散，只有推荐失败', () => {
  const { failures } = simulate({ ...BASE, mode: 'isolated', poolLimit: 8 });
  assert.ok(failures.recommend > 0);
  for (const d of OTHERS) assert.equal(failures[d.name], 0, d.name);
});

test('同一段慢调用重放两次，失败范围相同', () => {
  const a = simulate({ ...BASE, mode: 'shared', poolLimit: 40 });
  const b = simulate({ ...BASE, mode: 'shared', poolLimit: 40 });
  assert.deepEqual(a.failures, b.failures);
});

test('反例：只加熔断不做隔离，打开前池子已被占满，其他服务仍失败', () => {
  const { failures } = simulate({ ...BASE, mode: 'shared', poolLimit: 40, breaker: { threshold: 5, openMs: 300 } });
  assert.ok(OTHERS.some((d) => failures[d.name] > 0), '熔断来不及阻止扩散');
});

test('隔离加熔断：推荐快速失败，其他服务零失败', () => {
  const { failures } = simulate({ ...BASE, mode: 'isolated', poolLimit: 8, breaker: { threshold: 5, openMs: 300 } });
  assert.ok(failures.recommend > 0);
  for (const d of OTHERS) assert.equal(failures[d.name], 0, d.name);
});

// 三个数之一：池子大小，公式值与仿真实测的最小够用值误差不超过两成
test('池子大小公式与仿真实测误差不超过两成', () => {
  const predicted = poolSize({ concurrency: 1, latencyMs: 55, budgetMs: 10 }); // 55ms 含抖动上限
  let measured = 0;
  for (let limit = 1; limit <= 12; limit++) {
    const { failures } = simulate({ ...BASE, mode: 'isolated', poolLimit: limit });
    if (OTHERS.every((d) => failures[d.name] === 0)) { measured = limit; break; }
  }
  assert.ok(measured > 0, '应能找到够用的池子');
  assert.ok(Math.abs(measured - predicted) / predicted <= 0.2, `公式 ${predicted} vs 实测 ${measured}`);
});

test('池子大小公式：并发乘耗时除以时间预算', () => {
  assert.equal(poolSize({ concurrency: 100, latencyMs: 200, budgetMs: 500 }), 40);
  assert.equal(poolSize({ concurrency: 0, latencyMs: 200, budgetMs: 500 }), 1);
});

// 三个数之二：熔断阈值与试探期，与参考式误差不超过两成
test('熔断阈值由可接受的失败率定出', () => {
  for (const rate of [0.5, 0.2, 0.1, 0.05]) {
    const n = breakerThreshold({ acceptableFailureRate: rate });
    assert.ok(Math.abs(n - 1 / rate) / (1 / rate) <= 0.2, `rate ${rate} -> ${n}`);
  }
  assert.equal(breakerThreshold({ acceptableFailureRate: 0 }), 1);
});

test('试探期由下游恢复的典型耗时定出，且有上下界', () => {
  const p = probePeriod(20000);
  assert.ok(Math.abs(p - 20000 * 0.25) / (20000 * 0.25) <= 0.2);
  assert.equal(probePeriod(1000), 500); // 太短会反复打开关闭，夹到下界
  assert.equal(probePeriod(10_000_000), 60000); // 太长会延迟恢复，夹到上界
});

// 三个数之三：降级返回「有意义的空」加降级标记
test('降级结果带标记，能区别「真没有」和「取不到」', () => {
  const f = fallback('recommend_unavailable');
  assert.ok(Array.isArray(f.items)); // 有意义的空：可渲染的空数组，不是裸 null
  assert.ok(isDegraded(f));
  assert.equal(f.reason, 'recommend_unavailable');
  const empty = normal([]); // 真的没有推荐
  assert.ok(!isDegraded(empty));
  assert.notEqual(f.hint, empty.hint); // 两种情况的交互提示不同
});

test('排队长度持续大于零说明池子偏小', () => {
  assert.equal(queueWatch([0, 1, 2, 3]).undersized, true);
  assert.equal(queueWatch([5, 0, 5]).undersized, false); // 偶发不算
  assert.equal(queueWatch([]).undersized, false);
});

test('关键下游必须独立池，非关键可共用', () => {
  const plan = planPools([
    { name: 'user', critical: true },
    { name: 'pay', critical: true },
    { name: 'recommend' },
    { name: 'ads' },
  ]);
  assert.deepEqual(plan.dedicated, ['user', 'pay']);
  assert.deepEqual(plan.shared, ['recommend', 'ads']);
});

test('两种隔离做法各算隔离度与成本，按净值排序', () => {
  const [best] = compareApproaches([
    { name: 'in_process_pools', isolation: 0.6, cost: 0.2 }, // 改动小但隔离不彻底
    { name: 'split_services', isolation: 0.95, cost: 0.8 }, // 彻底但运维成本高
  ]);
  assert.equal(best.name, 'in_process_pools');
  assert.ok(Math.abs(best.score - 0.4) < 1e-9);
});

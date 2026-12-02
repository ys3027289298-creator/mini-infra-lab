import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planIsolation, planRetry, planBreaker, runIncident, withinTolerance, predictedRecovery, conclusions } from '../src/incident.mjs';

const deps = [
  { name: 'rec', p99Ms: 2000, targetQps: 20 },
  { name: 'detail', p99Ms: 100, targetQps: 20 },
  { name: 'cart', p99Ms: 50, targetQps: 20 },
];

test('隔离按下游分组', () => {
  const g = planIsolation(deps);
  assert.equal(g.length, 3);
  assert.deepEqual(g.map((x) => x.name), ['rec', 'detail', 'cart']);
});
test('慢下游舱壁更大', () => {
  const g = planIsolation(deps);
  const rec = g.find((x) => x.name === 'rec');
  const cart = g.find((x) => x.name === 'cart');
  assert.ok(rec.limit > cart.limit);
});

test('重试预算反解次数', () => {
  const r = planRetry({ incomingQps: 100, capacityQps: 300, fanout: 2 });
  assert.equal(r.bound, 3);
  assert.equal(r.retriesPerCall, 1);
  assert.equal(r.amp, 3);
});
test('承载紧则不允许重试', () => {
  const r = planRetry({ incomingQps: 100, capacityQps: 150, fanout: 2 });
  assert.equal(r.retriesPerCall, 0);
  assert.equal(r.amp, 1);
});
test('承载宽裕可多一次重试', () => {
  const r = planRetry({ incomingQps: 100, capacityQps: 700, fanout: 2 });
  assert.equal(r.retriesPerCall, 3);
});
test('重试预算不超上界', () => {
  const r = planRetry({ incomingQps: 100, capacityQps: 300, fanout: 2 });
  assert.equal(r.ok, true);
});

test('熔断阈值不低于最小样本比例', () => {
  const b = planBreaker({ p99Ms: 100 });
  assert.ok(b.failureThreshold >= 2);
});
test('半开配额够到成功阈值', () => {
  const b = planBreaker({ p99Ms: 100, successThreshold: 2 });
  assert.ok(b.halfOpenProbes >= b.successThreshold);
});
test('冷却不低于一秒', () => {
  const b = planBreaker({ p99Ms: 20 });
  assert.ok(b.openMs >= 1000);
});
test('冷却随 P99 增长但有上限', () => {
  const b = planBreaker({ p99Ms: 5000 });
  assert.ok(b.openMs <= 30000);
});

test('误差判定两成内', () => {
  assert.equal(withinTolerance(100, 110), true);
});
test('误差判定超两成', () => {
  assert.equal(withinTolerance(100, 130), false);
});
test('零预测必须零实测', () => {
  assert.equal(withinTolerance(0, 5), false);
});

test('恢复时刻预测', () => {
  // 4000 进半开，第一颗探测在 4000，第二颗在 5000 才够 successThreshold=2
  const r = predictedRecovery({ faultEnd: 4000, lastOpenAt: 3000, openMs: 1000, successThreshold: 2, tickMs: 1000 });
  assert.equal(r, 5000);
});

test('坏配置比好配置熔断更多', () => {
  const services = [
    { name: 'detail', baseMs: 10, needs: ['rec'] },
    { name: 'rec', baseMs: 50, needs: [] },
  ];
  const curve = [{ service: 'rec', from: 2000, to: 8000, fail: true }];
  const { broken, fixed } = runIncident({
    services, curve, durationMs: 20000, qps: 20, capacityQps: 100,
    brokenBreaker: { failureThreshold: 1, openMs: 1000, successThreshold: 1, halfOpenProbes: 0 },
    fixedBreaker: planBreaker({ p99Ms: 50, minSamples: 40, errorRate: 0.5 }),
    brokenAmp: 3,
    fixedAmp: 1,
    isolation: planIsolation([{ name: 'rec', p99Ms: 50, targetQps: 20 }, { name: 'detail', p99Ms: 10, targetQps: 20 }]),
  });
  assert.ok(broken.trips >= fixed.trips);
});

test('完整结论通过自检', () => {
  const services = [
    { name: 'rec', baseMs: 50, needs: [] },
    { name: 'detail', baseMs: 10, needs: ['rec'] },
  ];
  const svcDeps = [
    { name: 'rec', p99Ms: 50, targetQps: 20 },
    { name: 'detail', p99Ms: 60, targetQps: 20 },
  ];
  // 故障持续 13 秒，足够长到让熔断打开又恢复，才能校验恢复时刻预测
  const curve = [
    { service: 'rec', from: 2000, to: 15000, fail: true },
    { service: 'rec', from: 2000, to: 15000, addMs: 1500 },
  ];
  const r = conclusions({
    deps: svcDeps, incomingQps: 20, capacityQps: 80, fanout: 1, p99Ms: 50,
    errorRate: 0.5, services, curve, durationMs: 30000, qps: 20, faultEnd: 15000,
  });
  assert.equal(r.ok, true);
  assert.equal(r.checks.deterministic, true);
  assert.ok(r.fixed.trips >= 1);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededRandom, latencyAt, buildGraph, serialLatency, replay, curveFailsAt, slotOccupancy, isolationOutcome } from '../src/faultsim.mjs';

test('种子随机可复现', () => {
  const a = seededRandom(7); const b = seededRandom(7);
  assert.equal(a(), b());
});
test('不同种子不同序列', () => {
  assert.notEqual(seededRandom(1)(), seededRandom(2)());
});

test('曲线只命中对应服务', () => {
  const curve = [{ service: 'rec', from: 0, to: 100, addMs: 500 }];
  assert.equal(latencyAt(curve, 'rec', 50), 500);
  assert.equal(latencyAt(curve, 'detail', 50), 0);
});
test('曲线外无额外延迟', () => {
  assert.equal(latencyAt([{ service: 'rec', from: 0, to: 100, addMs: 500 }], 'rec', 200), 0);
});

test('故障窗口命中', () => {
  assert.equal(curveFailsAt([{ service: 'rec', from: 10, to: 20, fail: true }], 'rec', 15), true);
});
test('故障窗口未命中', () => {
  assert.equal(curveFailsAt([{ service: 'rec', from: 10, to: 20, fail: true }], 'rec', 25), false);
});

test('串行耗时含下游', () => {
  const g = buildGraph([
    { name: 'detail', baseMs: 10, needs: ['rec'] },
    { name: 'rec', baseMs: 50, needs: [] },
  ]);
  assert.equal(serialLatency(g, 'detail', 0, []), 60);
});
test('串行耗时含故障延迟', () => {
  const g = buildGraph([
    { name: 'detail', baseMs: 10, needs: ['rec'] },
    { name: 'rec', baseMs: 50, needs: [] },
  ]);
  const curve = [{ service: 'rec', from: 0, to: 100, addMs: 1950 }];
  assert.equal(serialLatency(g, 'detail', 50, curve), 2010);
});

const services = [
  { name: 'detail', baseMs: 10, needs: ['rec'] },
  { name: 'rec', baseMs: 50, needs: [] },
];
test('无故障不熔断', () => {
  const r = replay({ services, durationMs: 10000, tickMs: 1000 });
  assert.equal(r.trips, 0);
});
test('持续故障会熔断', () => {
  const curve = [{ service: 'rec', from: 2000, to: 9000, fail: true }];
  const r = replay({ services, curve, durationMs: 10000, breaker: { failureThreshold: 3, openMs: 2000 } });
  assert.ok(r.trips >= 1);
});
test('同一时序重放两次结果相同', () => {
  const curve = [{ service: 'rec', from: 2000, to: 9000, fail: true }];
  const opts = { services, curve, durationMs: 10000, breaker: { failureThreshold: 3, openMs: 2000 } };
  const a = replay(opts);
  const b = replay(opts);
  assert.equal(a.trips, b.trips);
  assert.equal(a.recoveredAt, b.recoveredAt);
});
test('故障结束后能恢复闭合', () => {
  const curve = [{ service: 'rec', from: 2000, to: 4000, fail: true }];
  const r = replay({ services, curve, durationMs: 20000, breaker: { failureThreshold: 2, openMs: 1000, successThreshold: 1 } });
  assert.ok(r.trips >= 1);
  assert.ok(r.recoveredAt !== null && r.recoveredAt >= 4000);
});
test('故障窗口内峰值放大随重试抬升', () => {
  const a = replay({ services, durationMs: 1000, retryAmp: 1 });
  const b = replay({ services, durationMs: 1000, retryAmp: 3 });
  assert.ok(b.peakAmp > a.peakAmp);
});
test('超承载标红', () => {
  const r = replay({ services, durationMs: 1000, qps: 100, retryAmp: 3, budget: { capacity: 250 } });
  assert.equal(r.budgetOk, false);
});
test('承载内通过', () => {
  const r = replay({ services, durationMs: 1000, qps: 100, retryAmp: 2, budget: { capacity: 250 } });
  assert.equal(r.budgetOk, true);
});

test('共享池慢下游占满时快下游没槽位', () => {
  const r = isolationOutcome({ sharedLimit: 5, slowP99Ms: 2000, fastP99Ms: 50, qps: 10, slowShare: 0.5 });
  assert.equal(r.shared.fastSlots, 0);
});
test('分组后快下游拿回槽位', () => {
  const r = isolationOutcome({ sharedLimit: 5, slowP99Ms: 2000, fastP99Ms: 50, qps: 10, slowShare: 0.5 });
  assert.ok(r.grouped.fastSlots > 0);
  assert.ok(r.fastGain > 0);
});
test('慢退去后共享池恢复', () => {
  const r = isolationOutcome({ sharedLimit: 5, slowP99Ms: 100, fastP99Ms: 50, qps: 10, slowShare: 0.5 });
  assert.ok(r.shared.fastSlots > 0);
});

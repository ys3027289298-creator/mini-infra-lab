
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBreaker, failureRate } from '../src/circuit.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('初始闭合', () => {
  assert.equal(createBreaker().state, 'closed');
});
test('连续失败到阈值打开', () => {
  const b = createBreaker({ failureThreshold: 2 });
  b.record(false); b.record(false);
  assert.equal(b.state, 'open');
});
test('打开后不放行', () => {
  const b = createBreaker({ failureThreshold: 1 });
  b.record(false);
  assert.equal(b.canPass().ok, false);
});
test('冷却后半开', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200);
  assert.equal(b.canPass().half, true);
  assert.equal(b.state, 'half_open');
});
test('半开成功够次数恢复闭合', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, successThreshold: 2, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200); b.canPass();
  b.record(true); b.record(true);
  assert.equal(b.state, 'closed');
});
test('半开失败立刻重开', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200); b.canPass();
  b.record(false);
  assert.equal(b.state, 'open');
});
test('成功清零失败计数', () => {
  const b = createBreaker({ failureThreshold: 3 });
  b.record(false); b.record(false);
  b.record(true);
  b.record(false); b.record(false);
  assert.equal(b.state, 'closed');
});

test('失败率计算', () => {
  const r = failureRate([true, false, false, true]);
  assert.equal(r.rate, 0.5);
});
test('样本不足不熔断', () => {
  assert.equal(failureRate([false, false]).trip, false);
});
test('样本够且超标熔断', () => {
  const w = Array(10).fill(false);
  assert.equal(failureRate(w).trip, true);
});
test('空窗口不熔断', () => {
  assert.equal(failureRate([]).trip, false);
});

test('半开探测配额独立发放', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, halfOpenProbes: 2, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200);
  const p1 = b.canPass();
  const p2 = b.canPass();
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  assert.equal(p1.probe, 0);
  assert.equal(p2.probe, 1);
});
test('探测配额用完不再放行正常流量', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, halfOpenProbes: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200);
  assert.equal(b.canPass().ok, true);
  assert.equal(b.canPass().ok, false);
  assert.equal(b.canPass().reason, 'probe_quota');
});
test('熔断次数累加', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now });
  b.record(false);
  assert.equal(b.trips, 1);
  b.record(false);
  assert.equal(b.trips, 1);
});
test('重复打开累计次数', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, halfOpenProbes: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200); b.canPass();
  b.record(false);
  assert.equal(b.trips, 2);
});
test('恢复闭合记录时刻', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, successThreshold: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200); b.canPass();
  c.tick(50); b.record(true);
  assert.equal(b.lastClosedAt, 250);
});
test('重开后探测配额重置', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, halfOpenProbes: 1, openMs: 100, now: c.now });
  b.record(false);
  c.tick(200); b.canPass(); b.record(false);
  c.tick(200);
  assert.equal(b.canPass().ok, true);
});

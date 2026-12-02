import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amplification, maxAmplification, retryBudget, allowedRetries, withinAttemptBudget, backoffMs, shouldRetry } from '../src/retry.mjs';

test('无重试时放大系数为 1', () => {
  assert.equal(amplification(0, 3), 1);
});
test('每请求一次重试、三个下游 -> 放大 4 倍', () => {
  assert.equal(amplification(1, 3), 4);
});
test('放大系数非法入参返回 null', () => {
  assert.equal(amplification(-1, 2), null);
});

test('反解上界', () => {
  assert.equal(maxAmplification(100, 300), 3);
});
test('上界非法入参返回 null', () => {
  assert.equal(maxAmplification(0, 100), null);
});

test('预算内通过', () => {
  const r = retryBudget({ total: 100, capacity: 250, fanout: 2, retriesPerCall: 0.5 });
  assert.equal(r.amp, 2);
  assert.equal(r.bound, 2.5);
  assert.equal(r.ok, true);
});
test('超预算拒绝', () => {
  const r = retryBudget({ total: 100, capacity: 300, fanout: 3, retriesPerCall: 1 });
  assert.equal(r.amp, 4);
  assert.equal(r.ok, false);
});
test('预算给剩余空间', () => {
  const r = retryBudget({ total: 100, capacity: 300, fanout: 1, retriesPerCall: 1 });
  assert.equal(r.headroom, 1);
});

test('放大上界内允许的重试次数', () => {
  assert.equal(allowedRetries(100, 300, 2), 1);
});
test('上界太紧则不允许重试', () => {
  assert.equal(allowedRetries(100, 150, 2), 0);
});
test('允许重试次数非法入参返回 null', () => {
  assert.equal(allowedRetries(100, 300, 0), null);
});

test('尝试预算内', () => {
  const r = withinAttemptBudget({ maxAttempts: 6, fanout: 3, retriesPerCall: 1 });
  assert.equal(r.attempts, 6);
  assert.equal(r.ok, true);
});
test('尝试预算超限', () => {
  const r = withinAttemptBudget({ maxAttempts: 5, fanout: 3, retriesPerCall: 1 });
  assert.equal(r.ok, false);
});

test('退避不超上限', () => {
  const b = backoffMs(10, { baseMs: 10, capMs: 100, rand: () => 0.5 });
  assert.ok(b <= 100);
});
test('退避随次数增长', () => {
  const a = backoffMs(0, { baseMs: 10, rand: () => 0.5 });
  const b = backoffMs(3, { baseMs: 10, rand: () => 0.5 });
  assert.ok(b > a);
});
test('退避抖动可复现', () => {
  const opts = { baseMs: 10, jitter: 0.2, rand: () => 0.3 };
  assert.equal(backoffMs(2, opts), backoffMs(2, opts));
});
test('非法次数返回 null', () => {
  assert.equal(backoffMs(-1), null);
});

test('幂等且 503 可重试', () => {
  assert.equal(shouldRetry({ method: 'GET', status: 503 }), true);
});
test('POST 不重试', () => {
  assert.equal(shouldRetry({ method: 'POST', status: 503 }), false);
});
test('404 不重试', () => {
  assert.equal(shouldRetry({ method: 'GET', status: 404 }), false);
});
test('超时可重试', () => {
  assert.equal(shouldRetry({ method: 'GET', status: 'timeout' }), true);
});

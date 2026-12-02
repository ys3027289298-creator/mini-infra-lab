
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenBucket, createSlidingWindow, tierQuota, rejectResponse } from '../src/ratelimit.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('初始满桶可拿', () => {
  assert.equal(createTokenBucket().take().ok, true);
});
test('拿光后拒绝', () => {
  const b = createTokenBucket({ capacity: 1 });
  b.take();
  assert.equal(b.take().ok, false);
});
test('时间过去会补令牌', () => {
  const c = clock();
  const b = createTokenBucket({ capacity: 2, refillPerSec: 1, now: c.now });
  b.take(2);
  c.tick(2000);
  assert.equal(b.take().ok, true);
});
test('拒绝时给出等待时间', () => {
  const c = clock();
  const b = createTokenBucket({ capacity: 0, refillPerSec: 1, now: c.now });
  assert.ok(b.take().waitMs > 0);
});
test('不超容量上限', () => {
  const c = clock();
  const b = createTokenBucket({ capacity: 2, refillPerSec: 1, now: c.now });
  c.tick(100000);
  assert.equal(b.take().left, 1);
});

test('窗口内限次', () => {
  const w = createSlidingWindow({ limit: 2 });
  assert.equal(w.allow().ok, true);
  assert.equal(w.allow().ok, true);
  assert.equal(w.allow().ok, false);
});
test('滑出窗口后恢复', () => {
  const c = clock();
  const w = createSlidingWindow({ limit: 1, windowMs: 100, now: c.now });
  w.allow();
  c.tick(200);
  assert.equal(w.allow().ok, true);
});
test('拒绝给重试时间', () => {
  const w = createSlidingWindow({ limit: 1 });
  w.allow();
  assert.ok(w.allow().retryAfter > 0);
});

test('不同层级配额不同', () => {
  assert.ok(tierQuota('pro') > tierQuota('free'));
});
test('未知层级用默认', () => {
  assert.equal(tierQuota('x', { defaultQuota: 50 }), 50);
});

test('429 带重试头', () => {
  const r = rejectResponse(2000);
  assert.equal(r.status, 429);
  assert.equal(r.headers['retry-after'], '2');
});

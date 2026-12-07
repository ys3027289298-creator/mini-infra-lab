import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  minRemainingForRetry,
  canRetryByRemaining,
  retryDecision,
  runWithRetry,
} from '../src/retry-gate.mjs';

test('最小剩余时间由一次调用的典型耗时定出', () => {
  assert.equal(minRemainingForRetry(5000), 5000);
  assert.equal(minRemainingForRetry(40000), 40000);
  assert.equal(minRemainingForRetry(1000, { factor: 2 }), 2000);
  assert.equal(minRemainingForRetry(1000, { backoffMs: 250 }), 1250);
});

test('剩余不少于典型耗时允许重试，不足给出缺口', () => {
  const allow = canRetryByRemaining({ remainingMs: 8000, typicalCallMs: 5000 });
  assert.equal(allow.allow, true);
  assert.equal(allow.shortBy, 0);
  const deny = canRetryByRemaining({ remainingMs: 1000, typicalCallMs: 40000 });
  assert.equal(deny.allow, false);
  assert.equal(deny.shortBy, 39000);
});

test('题述场景：剩 8000ms、典型 5000ms 的超时失败应重试', () => {
  const d = retryDecision({ kind: 'timeout', attempt: 1, maxAttempts: 3, deadline: 10000, now: 2000, typicalCallMs: 5000 });
  assert.equal(d.retry, true);
  assert.equal(d.reason, 'ok');
});

test('题述场景：剩 1000ms、典型 40000ms 时以 insufficient_remaining 拒绝重试', () => {
  const d = retryDecision({ kind: 'timeout', attempt: 1, maxAttempts: 3, deadline: 10000, now: 9000, typicalCallMs: 40000 });
  assert.equal(d.retry, false);
  assert.equal(d.reason, 'insufficient_remaining');
  assert.equal(d.remainingMs, 1000);
  assert.equal(d.minRemainingMs, 40000);
});

test('业务错误不可重试，与剩余时间无关', () => {
  const d = retryDecision({ kind: 'business_error', attempt: 0, deadline: 100000, now: 0, typicalCallMs: 1 });
  assert.equal(d.retry, false);
  assert.equal(d.reason, 'not_retryable');
});

test('重试次数到上限不再重试', () => {
  const d = retryDecision({ kind: 'timeout', attempt: 3, maxAttempts: 3, deadline: 100000, now: 0, typicalCallMs: 1 });
  assert.equal(d.retry, false);
  assert.equal(d.reason, 'max_attempts');
});

test('退避等待时间计入最小剩余要求', () => {
  const d = retryDecision({
    kind: 'unavailable', attempt: 1, maxAttempts: 3,
    deadline: 1000, now: 0, typicalCallMs: 800, backoffMs: 300,
  });
  assert.equal(d.retry, false);
  assert.equal(d.reason, 'insufficient_remaining');
  assert.equal(d.minRemainingMs, 1100);
});

test('重试循环：剩余不足时首次失败后跳过重试，只调用一次', async () => {
  let calls = 0;
  const events = [];
  const result = await runWithRetry({
    deadline: Date.now() + 80,
    typicalCallMs: 1000,
    maxAttempts: 3,
    backoff: () => 0,
    onEvent: (e) => events.push(e.type),
    call: async () => {
      calls += 1;
      const error = new Error('timeout');
      error.kind = 'timeout';
      throw error;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'insufficient_remaining');
  assert.equal(result.attempts, 1);
  assert.equal(calls, 1);
  assert.ok(events.includes('retry_skipped'));
});

test('重试循环：剩余充足时失败一次后重试成功', async () => {
  let calls = 0;
  const result = await runWithRetry({
    deadline: Date.now() + 2000,
    typicalCallMs: 20,
    maxAttempts: 3,
    backoff: (attempt) => 5 * attempt,
    call: async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('reset');
        error.kind = 'reset';
        throw error;
      }
      return 'ok';
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.value, 'ok');
  assert.equal(result.attempts, 2);
  assert.equal(calls, 2);
});

test('重试循环：不可重试错误立即停止', async () => {
  let calls = 0;
  const result = await runWithRetry({
    deadline: Date.now() + 2000,
    typicalCallMs: 1,
    call: async () => {
      calls += 1;
      const error = new Error('bad request');
      error.kind = 'business_error';
      throw error;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_retryable');
  assert.equal(calls, 1);
});

test('重试循环：截止点已过则一次都不发起', async () => {
  let calls = 0;
  const result = await runWithRetry({
    deadline: Date.now() - 1,
    typicalCallMs: 1,
    call: async () => { calls += 1; return 'x'; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'deadline_exceeded');
  assert.equal(calls, 0);
});

test('重试循环：持续失败到上限后返回 max_attempts', async () => {
  let calls = 0;
  const result = await runWithRetry({
    deadline: Date.now() + 5000,
    typicalCallMs: 1,
    maxAttempts: 2,
    backoff: () => 0,
    call: async () => {
      calls += 1;
      const error = new Error('timeout');
      error.kind = 'timeout';
      throw error;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'max_attempts');
  assert.equal(calls, 2);
});

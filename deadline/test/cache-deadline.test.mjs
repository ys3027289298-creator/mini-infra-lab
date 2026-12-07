import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheGateBeforeRead,
  simulateCacheRead,
  createSlowCache,
  readCacheWithDeadline,
} from '../src/cache-gate.mjs';

test('读缓存前检查截止点：剩余为正才放行', () => {
  assert.deepEqual(cacheGateBeforeRead(1000, 200), { proceed: true, remainingMs: 800 });
});

test('截止点已过：读缓存前直接判定 deadline_exceeded，不碰缓存', () => {
  const gate = cacheGateBeforeRead(100, 100);
  assert.equal(gate.proceed, false);
  assert.equal(gate.outcome, 'deadline_exceeded');
  const r = simulateCacheRead({ readMs: 50, deadline: 100, now: 100 });
  assert.equal(r.outcome, 'deadline_exceeded');
  assert.equal(r.readMs, 0);
  assert.equal(r.signalSent, false);
});

test('缓存快读在截止点内命中，返回值且记录剩余', () => {
  const r = simulateCacheRead({ key: 'k1', readMs: 12, deadline: 9770, now: 0, hit: true, value: 42 });
  assert.equal(r.outcome, 'cache_hit');
  assert.equal(r.hit, true);
  assert.equal(r.value, 42);
  assert.equal(r.finishedAt, 12);
  assert.equal(r.remainingMs, 9758);
});

test('缓存未命中但在截止点内，返回 cache_miss 让上层回源', () => {
  const r = simulateCacheRead({ readMs: 10, deadline: 1000, hit: false });
  assert.equal(r.outcome, 'cache_miss');
  assert.equal(r.hit, false);
});

test('慢缓存耗时超过剩余截止点：判定 cache_deadline 并发出取消信号', () => {
  const r = simulateCacheRead({ key: 'slow', readMs: 500, deadline: 300, now: 0, hit: true });
  assert.equal(r.outcome, 'cache_deadline');
  assert.equal(r.hit, false);
  assert.equal(r.abortedAt, 300);
  assert.equal(r.waitedMs, 300);
  assert.equal(r.signalSent, true);
});

test('缓存读完时刻恰好等于截止点算成功（不越界）', () => {
  const r = simulateCacheRead({ readMs: 300, deadline: 300, now: 0, hit: true });
  assert.equal(r.outcome, 'cache_hit');
});

test('真实慢缓存：200ms 读取撞上 60ms 截止点，被取消并返回 cache_deadline', async () => {
  const cache = createSlowCache({ delayMs: 200, value: 'v' });
  const started = Date.now();
  const r = await readCacheWithDeadline(cache, 'k', { deadline: Date.now() + 60 });
  assert.equal(r.outcome, 'cache_deadline');
  assert.ok(Date.now() - started < 150, '应当在截止点附近退回，而不是等满 200ms');
});

test('真实快缓存：截止点充足时命中并拿到值', async () => {
  const cache = createSlowCache({ delayMs: 10, value: 'hello' });
  const r = await readCacheWithDeadline(cache, 'k', { deadline: Date.now() + 1000 });
  assert.equal(r.outcome, 'cache_hit');
  assert.equal(r.value, 'hello');
});

test('真实缓存路径遇到已过期截止点立即退出', async () => {
  let called = false;
  const cache = { async get() { called = true; return { value: 1 }; } };
  const r = await readCacheWithDeadline(cache, 'k', { deadline: Date.now() - 10 });
  assert.equal(r.outcome, 'deadline_exceeded');
  assert.equal(called, false);
});

test('缓存后端故障不属于截止问题，照常抛出交给上层降级', async () => {
  const cache = createSlowCache({ delayMs: 5, fail: true });
  await assert.rejects(
    readCacheWithDeadline(cache, 'k', { deadline: Date.now() + 1000 }),
    /cache backend unavailable/,
  );
});

test('父取消信号会传递给缓存读信号', async () => {
  const { createSignal } = await import('../src/signal.mjs');
  const parent = createSignal();
  const cache = createSlowCache({ delayMs: 300 });
  const promise = readCacheWithDeadline(cache, 'k', { deadline: Date.now() + 5000, parentSignal: parent });
  setTimeout(() => parent.abort('upstream_gone', Date.now()), 30);
  const r = await promise;
  assert.equal(r.outcome, 'cache_deadline');
  assert.equal(r.reason, 'upstream_gone');
});

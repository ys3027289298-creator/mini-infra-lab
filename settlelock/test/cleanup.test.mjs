
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLockStore } from '../src/store.mjs';
import {
  createCleanupLog, createExitCleanup, recursiveSettle,
} from '../src/cleanup.mjs';

// ---- 清理记录同步落库 ----
test('写入返回记录行', () => {
  const log = createCleanupLog({});
  const row = log.write({ at: 1, key: 'k', holder: 'w1', token: 1, reason: 'done' });
  assert.equal(row.key, 'k');
  assert.equal(log.entries.length, 1);
});
test('落库回调异常计入失败数', () => {
  const log = createCleanupLog({ recordCleanup: () => { throw new Error('db down'); } });
  const row = log.write({ at: 1, key: 'k', holder: 'w1', reason: 'done' });
  assert.equal(log.failures, 1);
  assert.equal(row.ok, false);
});
test('落库回调收到完整字段', () => {
  let got;
  const log = createCleanupLog({ recordCleanup: (row) => { got = row; } });
  log.write({ at: 5, key: 'k', holder: 'w1', token: 2, reason: 'process_exit' });
  assert.equal(got.token, 2);
  assert.equal(got.reason, 'process_exit');
});

// ---- 退出兜底 ----
test('登记后退出释放全部锁', () => {
  const store = createLockStore({ ttlMs: 100 });
  const g = store.acquire('k', 'w1', { at: 0 });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 10 });
  exit.register('k', { holder: 'w1', token: g.token });
  const s = exit.drain('process_exit');
  assert.equal(s.released, 1);
  assert.equal(store.holder('k', { at: 10 }), null);
});
test('退出释放写清理记录并标 reason', () => {
  const store = createLockStore({ ttlMs: 100 });
  const g = store.acquire('k', 'w1', { at: 0 });
  const rows = [];
  const log = createCleanupLog({ recordCleanup: (r) => rows.push(r) });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 10, cleanupLog: log });
  exit.register('k', { holder: 'w1', token: g.token });
  exit.drain('process_exit:uncaughtException');
  assert.equal(rows[0].reason, 'process_exit:uncaughtException');
});
test('多条锁按逆序释放', () => {
  const store = createLockStore({ ttlMs: 100 });
  store.acquire('a', 'w1', { at: 0 });
  store.acquire('b', 'w1', { at: 0 });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 1 });
  exit.register('a', { holder: 'w1' });
  exit.register('b', { holder: 'w1' });
  exit.drain();
  // 逆序：b 先释放，a 后释放。
  assert.equal(store.audits[0].key, 'b');
  assert.equal(store.audits[1].key, 'a');
});
test('退出途中不再接受新登记', () => {
  const exit = createExitCleanup({ release: () => ({ ok: true }), currentTime: () => 1 });
  exit.drain();
  assert.equal(exit.register('k', { holder: 'w1' }).ok, false);
});
test('单条释放失败不阻断其余', () => {
  const calls = [];
  const exit = createExitCleanup({
    release: (key) => { calls.push(key); return key === 'bad' ? { ok: false } : { ok: true }; },
    currentTime: () => 1,
  });
  exit.register('good', { holder: 'w1' });
  exit.register('bad', { holder: 'w1' });
  const s = exit.drain();
  assert.equal(s.released, 1);
  assert.equal(s.failed, 1);
});
test('释放抛异常也计入失败', () => {
  const exit = createExitCleanup({ release: () => { throw new Error('x'); }, currentTime: () => 1 });
  exit.register('k', { holder: 'w1' });
  assert.equal(exit.drain().failed, 1);
});
test('未注册的锁不会被清理', () => {
  const store = createLockStore({ ttlMs: 100 });
  store.acquire('k', 'w2', { at: 0 });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 1 });
  exit.drain();
  assert.equal(store.holder('k', { at: 1 }).holder, 'w2');
});
test('注销后不再清理', () => {
  const exit = createExitCleanup({ release: () => ({ ok: true }), currentTime: () => 1 });
  exit.register('k', { holder: 'w1' });
  exit.unregister('k');
  assert.equal(exit.drain().released, 0);
});
test('attach 绑定退出事件并在事件上清理', () => {
  const listeners = {};
  const offs = [];
  const emitter = {
    on(ev, fn) { (listeners[ev] ??= []).push(fn); },
    off(ev, fn) { offs.push([ev, fn]); },
  };
  const store = createLockStore({ ttlMs: 100 });
  store.acquire('k', 'w1', { at: 0 });
  const exit = createExitCleanup({ release: store.release, currentTime: () => 1, emitter });
  exit.register('k', { holder: 'w1' });
  assert.equal(exit.attach(), 4);
  listeners.exit[0]();
  assert.equal(store.holder('k', { at: 1 }), null);
  exit.detach();
  assert.equal(offs.length, 4);
});

// ---- 递归重入 ----
test('递归结算每层识别为自己', () => {
  const store = createLockStore({ ttlMs: 90_000 });
  const r = recursiveSettle(store, 'w1', 'batch-1', { depth: 3, at: 0, ttlMs: 90_000 });
  assert.equal(r.ok, true);
  assert.equal(r.results[0].reentrant, false);
  assert.equal(r.results[1].reentrant, true);
  assert.equal(r.results[2].reentrant, true);
});
test('递归结算后锁被释放', () => {
  const store = createLockStore({ ttlMs: 90_000 });
  recursiveSettle(store, 'w1', 'batch-1', { depth: 2, at: 0, ttlMs: 90_000 });
  assert.equal(store.holder('settle:batch-1', { at: 0 }), null);
});
test('同资源的另一个持有者被递归持有的锁挡住', () => {
  const store = createLockStore({ ttlMs: 90_000 });
  store.acquire('settle:batch-1', 'w1', { at: 0 });
  // 锁键只由资源决定：w2 争的是同一把锁，拿不到才是互斥。
  const r = recursiveSettle(store, 'w2', 'batch-1', { depth: 1, at: 0, ttlMs: 90_000 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'held');
});

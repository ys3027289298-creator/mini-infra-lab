import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalLockKey,
  compareLockKey,
  sortLockKeys,
  createOrderedLockEntry,
  simulateLockContention,
  LOCK_ORDER_CONVENTION,
} from '../src/ordering.mjs';
import { createFencedLeaseStore } from '../src/fence.mjs';

test('排序约定版本与码元序', () => {
  assert.equal(LOCK_ORDER_CONVENTION, 'code-unit-ascending-v1');
  assert.ok(compareLockKey('order:O1', 'stock:S1') < 0); // 'o'=111 < 's'=115
  assert.ok(compareLockKey('order:O-001', 'order:O-002') < 0);
  assert.equal(compareLockKey('a', 'a'), 0);
});

test('canonicalLockKey 去空白但不折叠大小写、拒绝空键', () => {
  assert.equal(canonicalLockKey('  order:O1 '), 'order:O1');
  assert.equal(canonicalLockKey('Order:O1'), 'Order:O1');
  assert.throws(() => canonicalLockKey('   '), /不能为空/);
  assert.throws(() => canonicalLockKey(null), /字符串/);
});

test('sortLockKeys 去重并按码元升序', () => {
  assert.deepEqual(
    sortLockKeys(['stock:SKU-42', 'order:ORD-1', 'order:ORD-1', 'stock:SKU-01']),
    ['order:ORD-1', 'stock:SKU-01', 'stock:SKU-42'],
  );
  assert.deepEqual(sortLockKeys([]), []);
});

test('统一入口：调用方传相反顺序，实际加锁顺序永远是排序后顺序', () => {
  const store = createFencedLeaseStore({ now: () => 0, ttlMs: 1000 });
  const seq = [];
  const entry = createOrderedLockEntry(store, {
    now: () => 0,
    onEvent: (e) => { if (e.type === 'acquire') seq.push(e.key); },
  });
  const h = entry.acquire(['stock:SKU-42', 'order:ORD-1'], 'node-A', { at: 0 });
  assert.equal(h.ok, true);
  assert.deepEqual(h.orderedKeys, ['order:ORD-1', 'stock:SKU-42']);
  assert.deepEqual(seq, ['order:ORD-1', 'stock:SKU-42']);
  assert.equal(h.tokenOf('order:ORD-1'), 1);
  assert.equal(h.tokenOf('stock:SKU-42'), 2);
  h.release();
  assert.equal(store.holder('order:ORD-1', { at: 1 }), null);
  assert.equal(store.holder('stock:SKU-42', { at: 1 }), null);
});

test('统一入口：释放按逆序', () => {
  const store = createFencedLeaseStore({ now: () => 0, ttlMs: 1000 });
  const releases = [];
  const entry = createOrderedLockEntry(store, {
    now: () => 0,
    onEvent: (e) => { if (e.type === 'release') releases.push(e.key); },
  });
  const h = entry.acquire(['order:O1', 'stock:S1', 'order:O2'], 'a', { at: 0 });
  assert.deepEqual(h.orderedKeys, ['order:O1', 'order:O2', 'stock:S1']);
  h.release();
  assert.deepEqual(releases, ['stock:S1', 'order:O2', 'order:O1']);
});

test('统一入口：中途加锁失败回滚已取得的锁', () => {
  // 包装 store：order 键正常，stock 键强制 held（模拟被别人占用）。
  const base = createFencedLeaseStore({ now: () => 0, ttlMs: 1000 });
  base.acquire('stock:SKU-42', 'other-node', { at: 0 }); // 先占住 stock
  const entry = createOrderedLockEntry(base, { now: () => 0 });
  const h = entry.acquire(['order:ORD-1', 'stock:SKU-42'], 'node-A', { at: 10 });
  assert.equal(h.ok, false);
  assert.equal(h.reason, 'held');
  assert.equal(h.failedKey, 'stock:SKU-42');
  assert.deepEqual(h.orderedKeys, ['order:ORD-1', 'stock:SKU-42']);
  // order 锁已被回滚：node-A 之外……回滚用 owner=node-A 释放，之后无人持有 order
  assert.equal(base.holder('order:ORD-1', { at: 11 }), null);
  // stock 仍属于 other-node，未被误释放
  assert.equal(base.holder('stock:SKU-42', { at: 11 })?.owner, 'other-node');
});

test('统一入口：admit 不通过则不加任何锁（时钟超标拒绝参与）', () => {
  const store = createFencedLeaseStore({ now: () => 0, ttlMs: 1000 });
  const entry = createOrderedLockEntry(store, {
    now: () => 0,
    admit: (nodeId) => (nodeId === 'bad-node'
      ? { fit: false, reason: 'clock_skew' }
      : { fit: true }),
  });
  const h = entry.acquire(['order:O1'], 'bad-node', { at: 0, nodeId: 'bad-node' });
  assert.equal(h.ok, false);
  assert.equal(h.reason, 'clock_skew');
  assert.equal(store.holder('order:O1', { at: 1 }), null);
  const ok = entry.acquire(['order:O1'], 'good-node', { at: 0, nodeId: 'good-node' });
  assert.equal(ok.ok, true);
  ok.release();
});

test('AB-BA 模拟：不排序形成死锁环；统一排序后两事务都完成', () => {
  const naive = simulateLockContention({ useOrderedEntry: false });
  assert.equal(naive.completed, false);
  assert.equal(naive.deadlocked, true);
  assert.deepEqual(naive.cycle.sort(), [['T1', 'T2'], ['T2', 'T1']].sort());
  assert.ok(naive.waitEdges > 0);

  const ordered = simulateLockContention({ useOrderedEntry: true });
  assert.equal(ordered.completed, true);
  assert.equal(ordered.deadlocked, false);
  assert.deepEqual(ordered.canonicalOrder, ['order:O-1', 'stock:SKU-42']);
});

test('AB-BA 模拟可换资源对且结论稳定（固定脚本无随机）', () => {
  const a = simulateLockContention({ keyA: 'a', keyB: 'b', useOrderedEntry: true });
  const b = simulateLockContention({ keyA: 'a', keyB: 'b', useOrderedEntry: true });
  assert.equal(a.completed, b.completed);
  assert.equal(a.log.length, b.log.length);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRing, successorIndex, replicaChain, routeWithFailover, coverage,
  copiesForFailures, survivesFailures, degradeDecision, readReplicated, takeoverLoad,
} from '../src/replica.mjs';

// 手工环：token 哈希固定，链的顺序可以精确断言
const ring = [
  { h: 10, node: 'A' },
  { h: 20, node: 'B' },
  { h: 30, node: 'C' },
];

test('建环长度等于物理节点乘虚拟节点且有序', () => {
  const r = buildRing(['a', 'b'], { replicas: 10 });
  assert.equal(r.length, 20);
  assert.ok(r.every((t, i) => i === 0 || r[i - 1].h <= t.h));
});

test('successorIndex 找第一个不小于 keyHash 的 token，越界回环首', () => {
  assert.equal(successorIndex(ring, 15), 1); // h=20 的 B
  assert.equal(successorIndex(ring, 20), 1); // 相等也算
  assert.equal(successorIndex(ring, 35), 0); // 全部更小 → 环首 A
  assert.equal(successorIndex([], 1), -1);
});

test('副本链沿环顺时针收集 distinct 节点，含回绕', () => {
  assert.deepEqual(replicaChain(ring, 15, { copies: 3 }), ['B', 'C', 'A']);
  assert.deepEqual(replicaChain(ring, 35, { copies: 3 }), ['A', 'B', 'C']);
  assert.deepEqual(replicaChain(ring, 15, { copies: 2 }), ['B', 'C']);
  assert.deepEqual(replicaChain(ring, 15, { copies: 1 }), ['B']);
  assert.deepEqual(replicaChain([], 15), []);
});

test('真实建环的副本链节点都在集群内且数量等于 copies', () => {
  const r = buildRing(['a', 'b', 'c'], { replicas: 64 });
  const chain = replicaChain(r, 123456, { copies: 3 });
  assert.equal(chain.length, 3);
  assert.ok(chain.every((n) => ['a', 'b', 'c'].includes(n)));
  assert.equal(new Set(chain).size, 3);
});

test('故障路由跳过 dead 节点，主挂了由链上下一个副本接管', () => {
  const chain = ['B', 'C', 'A'];
  const r1 = routeWithFailover(chain, new Set(['B']));
  assert.equal(r1.node, 'C');
  assert.equal(r1.index, 1);
  assert.equal(r1.role, 'replica');
  assert.equal(r1.alive, true);

  const r2 = routeWithFailover(chain, ['B', 'C']); // 数组入参也支持
  assert.equal(r2.node, 'A');
  assert.equal(r2.role, 'replica');

  const r3 = routeWithFailover(chain, new Set(['A', 'B', 'C']));
  assert.equal(r3.alive, false);
  assert.equal(r3.node, null);
});

test('覆盖判定：链上还有活副本就覆盖', () => {
  const c = coverage(['B', 'C', 'A'], new Set(['B']));
  assert.equal(c.covered, true);
  assert.deepEqual(c.alive, ['C', 'A']);
  assert.equal(coverage(['B'], new Set(['B'])).covered, false);
});

test('副本数按可接受的同时故障数定：扛两台要 3 份', () => {
  assert.equal(copiesForFailures(0), 1);
  assert.equal(copiesForFailures(1), 2);
  assert.equal(copiesForFailures(2), 3);
  assert.throws(() => copiesForFailures(-1), RangeError);
  const copies = copiesForFailures(2);
  assert.equal(survivesFailures(copies, 2), true);
  assert.equal(survivesFailures(2, 2), false); // 只有主+1 副本，两台同挂覆盖不了
});

test('覆盖不了时降级为直接返回未命中且不穿透数据库', () => {
  const routed = routeWithFailover(['B', 'C'], new Set(['B', 'C']));
  const d = degradeDecision(routed);
  assert.deepEqual(d, { action: 'return_miss', node: null, penetrateDb: false, reason: 'no_replica' });
  assert.equal(degradeDecision({ alive: true, node: 'C' }).action, 'serve');
});

test('读路径：主节点挂了从环上下一个副本读到数据', async () => {
  const calls = [];
  const data = { C: 'replica-data' };
  const r = await readReplicated(
    ring, 15, new Set(['B']),
    async (node) => { calls.push(node); return data[node]; },
    { copies: 3 },
  );
  assert.equal(r.hit, true);
  assert.equal(r.value, 'replica-data');
  assert.equal(r.node, 'C');
  assert.equal(r.role, 'replica');
  assert.deepEqual(calls, ['C']); // 死节点不会被请求
});

test('读路径：所有副本都挂时降级未命中，fetch 一次都不调用', async () => {
  let calls = 0;
  const r = await readReplicated(
    ring, 15, new Set(['A', 'B', 'C']),
    async () => { calls++; return 'x'; },
    { copies: 3 },
  );
  assert.equal(r.hit, false);
  assert.equal(r.degraded, true);
  assert.equal(r.reason, 'no_replica');
  assert.equal(calls, 0); // 结构上杜绝穿透
});

test('两台同时挂且只有两份拷贝：降级而不是穿透', async () => {
  let calls = 0;
  const r = await readReplicated(
    ring, 15, new Set(['B', 'C']), // 链 ['B','C'] 全灭（copies=2）
    async () => { calls++; },
    { copies: 2 },
  );
  assert.equal(r.hit, false);
  assert.equal(r.degraded, true);
  assert.equal(calls, 0);
});

test('接管负载：下一台接过挂掉区间后压力翻倍', () => {
  const even = takeoverLoad({ ownShare: 1 / 12, failedShares: [1 / 12] });
  assert.ok(Math.abs(even.share - 2 / 12) < 1e-12);
  assert.equal(even.multiplier, 2);
  const twoDown = takeoverLoad({ ownShare: 1 / 12, failedShares: [1 / 12, 1 / 12] });
  assert.equal(twoDown.multiplier, 3);
});

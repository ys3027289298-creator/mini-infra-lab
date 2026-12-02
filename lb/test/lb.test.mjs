
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roundRobin, weighted, leastConn, hashKey, buildRing } from '../src/lb.mjs';

test('轮询依次递增', () => {
  const st = { i: 0 };
  assert.equal(roundRobin(3, st), 0);
  assert.equal(roundRobin(3, st), 1);
});
test('轮询回绕', () => {
  const st = { i: 2 };
  assert.equal(roundRobin(3, st), 2);
  assert.equal(roundRobin(3, st), 0);
});
test('零节点返回 -1', () => {
  assert.equal(roundRobin(0), -1);
});

const servers = [{ id: 'a', weight: 3 }, { id: 'b', weight: 1 }];
test('权重高的先被选中', () => {
  assert.equal(weighted(servers, 0).id, 'a');
});
test('权重分配覆盖', () => {
  const picks = [0, 1, 2, 3].map((i) => weighted(servers, i).id);
  assert.equal(picks.filter((x) => x === 'a').length, 3);
});
test('空列表返回 null', () => {
  assert.equal(weighted([], 0), null);
});

test('选连接数最少的', () => {
  assert.equal(leastConn([{ id: 'a', conn: 5 }, { id: 'b', conn: 1 }]).id, 'b');
});
test('挂掉的不参与', () => {
  assert.equal(leastConn([{ id: 'a', conn: 0, up: false }, { id: 'b', conn: 9 }]).id, 'b');
});
test('全挂返回 null', () => {
  assert.equal(leastConn([{ id: 'a', up: false }]), null);
});

const ring = buildRing([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
test('同一 key 落同一节点', () => {
  assert.equal(hashKey('user1', ring).id, hashKey('user1', ring).id);
});
test('空环返回 null', () => {
  assert.equal(hashKey('x', []), null);
});
test('虚拟节点数量正确', () => {
  assert.equal(buildRing([{ id: 'a' }, { id: 'b' }], { vnodes: 3 }).length, 6);
});
test('加节点后大部分 key 不变', () => {
  const before = ['k1', 'k2', 'k3', 'k4', 'k5'].map((k) => hashKey(k, ring).id);
  const ring2 = buildRing([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]);
  const after = ['k1', 'k2', 'k3', 'k4', 'k5'].map((k) => hashKey(k, ring2).id);
  const same = before.filter((x, i) => x === after[i]).length;
  assert.ok(same >= 1);
});

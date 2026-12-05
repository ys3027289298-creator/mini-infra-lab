
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blastRadius, bulkhead, degrade, sharedResources, protect } from '../src/isolation.mjs';

test('爆炸半径比例', () => {
  assert.equal(blastRadius(2, 10).ratio, 0.2);
});
test('全挂半径为 1', () => {
  assert.equal(blastRadius(10, 10).ratio, 1);
});
test('零总数安全', () => {
  assert.equal(blastRadius(0, 0).ratio, 0);
});
test('舱壁剩余量', () => {
  assert.equal(bulkhead({ a: { size: 10, used: 3 } }).a.free, 7);
});
test('舱壁用满标记', () => {
  assert.equal(bulkhead({ a: { size: 2, used: 2 } }).a.saturated, true);
});
test('熔断打开走兜底', () => {
  assert.equal(degrade('db', { db: { circuit: 'open', fallback: 'cached' } }).mode, 'fallback');
});
test('慢依赖要限时', () => {
  assert.equal(degrade('db', { db: { slow: true } }).mode, 'timeout_cap');
});
test('正常依赖不变', () => {
  assert.equal(degrade('db', { db: {} }).mode, 'normal');
});
test('未知依赖报错', () => {
  assert.equal(degrade('x', {}).reason, 'unknown_dep');
});
test('共享资源被发现', () => {
  const r = sharedResources([{ name: 'a', uses: ['pool'] }, { name: 'b', uses: ['pool'] }]);
  assert.equal(r[0].resource, 'pool');
});
test('无共享返回空', () => {
  assert.equal(sharedResources([{ name: 'a', uses: ['p1'] }, { name: 'b', uses: ['p2'] }]).length, 0);
});
test('核心链路被保留', () => {
  const r = protect([{ name: 'login' }, { name: 'report' }]);
  assert.deepEqual(r.kept, ['login']);
});
test('非核心被降级', () => {
  const r = protect([{ name: 'login' }, { name: 'report' }]);
  assert.deepEqual(r.dropped, ['report']);
});

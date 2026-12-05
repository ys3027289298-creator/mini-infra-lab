
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, isolation, guard, quotaLevel } from '../src/tenant.mjs';

test('从请求头取租户', () => {
  assert.equal(resolve({ headers: { 'x-tenant-id': 't1' } }).tenant, 't1');
});
test('从路径取租户', () => {
  assert.equal(resolve({ path: '/t2/api' }, { from: 'path' }).tenant, 't2');
});
test('从子域取租户', () => {
  assert.equal(resolve({ host: 't3.example.com' }, { from: 'subdomain' }).tenant, 't3');
});
test('无子域返回 null', () => {
  assert.equal(resolve({ host: 'example.com' }, { from: 'subdomain' }).tenant, null);
});
test('缺头返回 null', () => {
  assert.equal(resolve({ headers: {} }).tenant, null);
});
test('行级隔离加过滤条件', () => {
  assert.ok(isolation('row', { tenant: 't1', sharedDb: 'db' }).filter.includes('t1'));
});
test('库级隔离用独立库', () => {
  assert.equal(isolation('database', { tenant: 't1' }).db, 'db_t1');
});
test('未知级别报错', () => {
  assert.equal(isolation('x', { tenant: 't' }).error, 'unknown_level');
});
test('同租户放行', () => {
  assert.equal(guard('t1', 't1').ok, true);
});
test('跨租户被拒', () => {
  assert.equal(guard('t1', 't2').reason, 'cross_tenant');
});
test('无租户被拒', () => {
  assert.equal(guard(null, 't1').reason, 'no_tenant');
});
test('配额正常', () => {
  assert.equal(quotaLevel(10, 100).level, 'ok');
});
test('配额预警', () => {
  assert.equal(quotaLevel(85, 100).level, 'warn');
});
test('配额用尽拦截', () => {
  assert.equal(quotaLevel(100, 100).level, 'blocked');
});

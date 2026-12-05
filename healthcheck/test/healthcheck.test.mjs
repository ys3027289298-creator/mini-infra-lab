
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, withTimeout, checkDependencies, liveness, readiness } from '../src/healthcheck.mjs';

test('全 up 就是 up', () => {
  assert.equal(aggregate([{ state: 'up' }, { state: 'up' }]), 'up');
});
test('有 down 就是 down', () => {
  assert.equal(aggregate([{ state: 'up' }, { state: 'down' }]), 'down');
});
test('有 degraded 就是 degraded', () => {
  assert.equal(aggregate([{ state: 'up' }, { state: 'degraded' }]), 'degraded');
});
test('down 优先于 degraded', () => {
  assert.equal(aggregate([{ state: 'degraded' }, { state: 'down' }]), 'down');
});
test('空列表为 unknown', () => {
  assert.equal(aggregate([]), 'unknown');
});

test('正常返回', async () => {
  assert.equal(await withTimeout(async () => 1, 50), 1);
});
test('超时抛错', async () => {
  await assert.rejects(() => withTimeout(() => new Promise(() => {}), 10), /timeout/);
});

test('依赖全 healthy', async () => {
  const r = await checkDependencies([{ name: 'db' }, { name: 'cache' }], { probe: async () => true });
  assert.equal(r.overall, 'up');
});
test('依赖失败降级', async () => {
  const r = await checkDependencies([{ name: 'db' }], { probe: async () => { throw new Error('x'); } });
  assert.equal(r.overall, 'down');
});
test('探针返回 false 也算 down', async () => {
  const r = await checkDependencies([{ name: 'db' }], { probe: async () => false });
  assert.equal(r.results[0].state, 'down');
});

test('存活总是 up', () => {
  assert.equal(liveness().state, 'up');
});
test('就绪跟随依赖', () => {
  assert.equal(readiness({ overall: 'down' }).state, 'down');
});

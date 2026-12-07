
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  borrow, release, waitTimeout, deadline, probe, sweep,
  poolSize, checkCapacity, usage, sampleInterval, loadConfig, stressConcurrency, samePin, cost,
} from '../src/connpool.mjs';

test('有空闲直接借', () => {
  assert.equal(borrow({ idle: [1], used: [], max: 5 }, 0).id, 1);
});
test('借走的不在空闲里', () => {
  assert.equal(borrow({ idle: [1], used: [], max: 5 }, 0).idle.length, 0);
});
test('空闲空时新建', () => {
  assert.equal(borrow({ idle: [], used: [], max: 5, next: 7 }, 0).id, 7);
});
test('达到上限借不到', () => {
  assert.equal(borrow({ idle: [], used: [1, 2], max: 2 }, 0).reason, 'exhausted');
});
test('归还成功', () => {
  assert.equal(release({ idle: [], used: [1] }, 1).ok, true);
});
test('归还后回到空闲', () => {
  assert.deepEqual(release({ idle: [], used: [1] }, 1).idle, [1]);
});
test('没借过不能还', () => {
  assert.equal(release({ idle: [], used: [] }, 9).reason, 'not_borrowed');
});
test('未超时', () => {
  assert.equal(deadline(0, 50, 100).expired, false);
});
test('超时', () => {
  assert.equal(deadline(0, 200, 100).expired, true);
});
test('剩余时间不为负', () => {
  assert.equal(deadline(0, 200, 100).left, 0);
});
test('空闲过久要丢', () => {
  assert.deepEqual(sweep([1, 2], { 1: 0, 2: 900 }, 1000, 500).drop, [1]);
});
test('新鲜的要留', () => {
  assert.deepEqual(sweep([1], { 1: 900 }, 1000, 500).keep, [1]);
});

// 会话：归还时按「有没有设置过会话变量」判脏，脏连接不能回池
test('没设过会话变量原样归还', () => {
  assert.equal(release({ idle: [], used: [1] }, 1).idle.length, 1);
});
test('设了用户标识的脏连接要销毁', () => {
  const r = release({ idle: [], used: [1] }, 1, { user: 'alice' });
  assert.equal(r.discarded, true);
  assert.equal(r.idle.length, 0);
});
test('设了租户标识的脏连接也要销毁', () => {
  const r = release({ idle: [], used: [1] }, 1, { user: null, tenant: 't1' });
  assert.equal(r.reason, 'dirty_session');
});
test('显式 reset 模式改为回池并标记重置', () => {
  const r = release({ idle: [], used: [1], reset: 'reset' }, 1, { user: 'alice' });
  assert.equal(r.reset, true);
  assert.deepEqual(r.idle, [1]);
});
test('空会话对象不算脏', () => {
  const r = release({ idle: [], used: [1] }, 1, {});
  assert.equal(r.idle.length, 1);
});
test('只带自定义变量的脏连接要销毁', () => {
  const r = release({ idle: [], used: [1] }, 1, { vars: ['search_path'] });
  assert.equal(r.discarded, true);
});

// 等待超时：不能超过请求预算，相等是允许的
test('排队超时超过预算被拒', () => {
  assert.equal(waitTimeout(30000, 5000).reason, 'wait_exceeds_budget');
});
test('排队超时等于预算是上限', () => {
  assert.equal(waitTimeout(5000, 5000).ok, true);
});
test('排队超时小于预算可用', () => {
  assert.equal(waitTimeout(2000, 5000).left, 3000);
});
test('超预算时给出超出多少', () => {
  assert.equal(waitTimeout(30000, 5000).over, 25000);
});

// 探活：读会话变量，和默认值不同就是脏
test('干净连接探测通过', () => {
  assert.equal(probe({ user: null, tenant: null }).dirty, false);
});
test('探出残留租户', () => {
  const r = probe({ user: null, tenant: 't1' });
  assert.equal(r.dirty, true);
  assert.deepEqual(r.found, ['tenant']);
});
test('探出残留用户', () => {
  assert.deepEqual(probe({ user: 'alice', tenant: null }).found, ['user']);
});
test('自定义默认值也算数', () => {
  assert.equal(probe({ user: 'svc' }, { defaults: { user: 'svc' } }).dirty, false);
});
test('扫描丢掉空闲超时的连接', () => {
  assert.deepEqual(sweep([1], { 1: 0 }, 1000, 500).drop, [1]);
});
test('扫描探出脏会话的连接要丢', () => {
  const r = sweep([1, 2], { 1: 700, 2: 700 }, 1000, 500, { probeAfterMs: 300, sessions: { 1: { tenant: 't1' }, 2: { tenant: null } } });
  assert.deepEqual(r.drop, [1]);
  assert.deepEqual(r.keep, [2]);
});

// 容量：池子大小乘实例数不能超过库上限，还要给批处理留口子
test('五十乘四超过两百', () => {
  assert.equal(checkCapacity({ size: 50, instances: 4, dbMax: 200 }).reason, 'over_capacity');
});
test('留出批处理之后仍超上限', () => {
  const r = checkCapacity({ size: 48, instances: 4, dbMax: 200, batchConcurrency: 20 });
  assert.equal(r.ok, false);
  assert.equal(r.over, 12);
});
test('按库上限反推每实例大小', () => {
  const r = poolSize({ dbMax: 200, instances: 4, batchConcurrency: 20 });
  assert.equal(r.size, 45);
  assert.equal(r.product, 180);
  assert.equal(r.headroom, 0);
});
test('留足了就放行', () => {
  assert.equal(checkCapacity({ size: 40, instances: 4, dbMax: 200, batchConcurrency: 20 }).ok, true);
});
test('没有余量可分', () => {
  assert.equal(poolSize({ dbMax: 10, instances: 2, batchConcurrency: 20 }).reason, 'no_room');
});

// 监控：使用率单独打点，满了才报错已经晚了
test('使用率为零', () => {
  assert.equal(usage({ idle: [], used: [], max: 10 }).ratio, 0);
});
test('使用率告警档', () => {
  assert.equal(usage({ idle: [1], used: [2, 3, 4, 5, 6, 7, 8, 9], max: 10 }).level, 'warn');
});
test('池子满了算耗尽', () => {
  assert.equal(usage({ idle: [], used: [1, 2], max: 2 }).level, 'exhausted');
});
test('打点频率随借还频率', () => {
  assert.equal(sampleInterval(1000).intervalMs, 1);
  assert.equal(sampleInterval(10).intervalMs, 100);
});
test('借还频率为零拒绝', () => {
  assert.equal(sampleInterval(0).reason, 'bad_rate');
});

// 配置：启动时加载并缓存，先校验再落地
test('合规配置缓存', () => {
  const r = loadConfig({ size: 40, instances: 4, dbMax: 200, batchConcurrency: 20, waitMs: 5000, budgetMs: 5000 });
  assert.equal(r.ok, true);
  assert.equal(r.cached, true);
  assert.equal(Object.isFrozen(r.config), true);
});
test('排队超过预算的配置拒绝', () => {
  const r = loadConfig({ size: 10, instances: 1, waitMs: 30000, budgetMs: 5000, dbMax: 200 });
  assert.deepEqual(r.issues, ['wait_over_budget']);
});
test('超出库上限的配置拒绝', () => {
  const r = loadConfig({ size: 50, instances: 4, dbMax: 200 });
  assert.deepEqual(r.issues, ['capacity']);
});
test('拒掉的配置不进缓存', () => {
  assert.equal(loadConfig({ size: 0, instances: 1 }).cached, undefined);
});

// 压测：并发至少是池子大小的两倍，复现串号
test('压测并发至少两倍池子', () => {
  assert.equal(stressConcurrency(50).concurrency, 100);
});
test('倍数可调但下限是两倍', () => {
  const r = stressConcurrency(50, { reuseFactor: 1 });
  assert.equal(r.min, 100);
  assert.equal(r.concurrency, 100);
});
test('重放分配一致', () => {
  assert.equal(samePin([1, 2, 3], [1, 2, 3]).ok, true);
});
test('重放顺序不同就算不一致', () => {
  const r = samePin([1, 2, 3], [2, 1, 3]);
  assert.equal(r.at, 1);
});
test('重放分配不一致定位到序号', () => {
  const r = samePin([1, 2, 3], [1, 3, 2]);
  assert.equal(r.ok, false);
  assert.equal(r.at, 2);
});
test('成本两条路都算', () => {
  const c = cost({ rttMs: 1, connectMs: 10 });
  assert.equal(c.reset.latencyMs, 1);
  assert.equal(c.discard.latencyMs, 11);
});

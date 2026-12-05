import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TenantScopeError,
  resolveTenant,
  scopedTenant,
  isScopedTenant,
  tenantPredicate,
  buildQuery,
  cacheKey,
  explainCacheKey,
  createTenantTask,
  runTenantTask,
  retryTenantTask,
  isolationTradeoff,
  rankIsolation,
  equivalentQuery,
  replayVisibleRows,
} from '../src/tenantscope.mjs';

// ---------- 识别 ----------

test('从请求头取租户', () => {
  assert.equal(resolveTenant({ headers: { 'x-tenant-id': 't1' } }), 't1');
});
test('从路径取租户', () => {
  assert.equal(resolveTenant({ path: '/t2/api' }, { from: 'path' }), 't2');
});
test('从子域取租户', () => {
  assert.equal(resolveTenant({ host: 't3.example.com' }, { from: 'subdomain' }), 't3');
});
test('无子域返回 null', () => {
  assert.equal(resolveTenant({ host: 'example.com' }, { from: 'subdomain' }), null);
});
test('空头等同缺失', () => {
  assert.equal(resolveTenant({ headers: { 'x-tenant-id': '  ' } }), null);
});

// ---------- 条件生成位置 ----------

test('空租户不能生成条件：拒绝而不是退化成不过滤', () => {
  assert.throws(() => scopedTenant(null), /拒绝执行/);
  assert.throws(() => scopedTenant(''), (e) => e.code === 'missing_tenant');
});
test('作用域带品牌，外部手拼的条件不可用', () => {
  const s = scopedTenant('t1');
  assert.equal(isScopedTenant(s), true);
  assert.equal(isScopedTenant({ tenant: 't1', column: 'tenant_id' }), false);
  assert.throws(() => tenantPredicate({ tenant: 't1', column: 'tenant_id' }), (e) => e.code === 'unscoped');
});
test('条件只生成一次且值走参数绑定', () => {
  const p = tenantPredicate(scopedTenant('acme'));
  assert.equal(p.sql, 'tenant_id = ?');
  assert.deepEqual(p.params, ['acme']);
});
test('查询自动带租户条件', () => {
  const q = buildQuery(scopedTenant('t1'), { table: 'orders', where: { status: 'open' } });
  assert.ok(q.sql.includes('tenant_id = ?'));
  assert.deepEqual(q.params, ['t1', 'open']);
});
test('恶意表名不进入 SQL', () => {
  assert.throws(() => buildQuery(scopedTenant('t1'), { table: 'users; DROP TABLE x' }), (e) => e.code === 'invalid_identifier');
});
test('写入也盖章：insert 不接受伪装的租户列覆盖', () => {
  assert.throws(
    () => buildQuery(scopedTenant('t1'), { table: 'orders', insert: true, where: { tenant_id: 't2' } }),
    (e) => e.code === 'tenant_override',
  );
});
test('读路径不接受第二份租户条件', () => {
  assert.throws(
    () => buildQuery(scopedTenant('t1'), { table: 'orders', where: { tenant_id: 't2' } }),
    (e) => e.code === 'tenant_override',
  );
});
test('写入自动补租户列', () => {
  const q = buildQuery(scopedTenant('t1'), { table: 'orders', insert: true, where: { id: 7 } });
  assert.equal(q.op, 'insert');
  assert.deepEqual(q.params, [7, 't1']);
  assert.match(q.sql, /tenant_id/);
});
test('读和写都只有一份租户条件，且由数据访问层生成', () => {
  const read = buildQuery(scopedTenant('t1'), { table: 'orders', where: { status: 'open' } });
  const write = buildQuery(scopedTenant('t1'), { table: 'orders', insert: true, where: { status: 'open' } });
  assert.equal(read.tenantPredicates.length, 1);
  assert.equal(write.tenantPredicates.length, 1);
  assert.deepEqual(write.tenantPredicates[0].params, ['t1']);
  // 条件对象不是调用方传进来的那个，只可能来自 scopedTenant()
  assert.deepEqual(read.tenantPredicates[0], tenantPredicate(scopedTenant('t1')));
});

// ---------- 缓存键 ----------

test('缓存键含租户：A 的参数不会命中 B', () => {
  const a = cacheKey(scopedTenant('t1'), { report: 'sales', day: '12-05' });
  const b = cacheKey(scopedTenant('t2'), { report: 'sales', day: '12-05' });
  assert.notEqual(a, b);
  assert.match(a, /t=t1/);
});
test('缓存键缺租户直接拒绝', () => {
  assert.throws(() => cacheKey({ report: 'sales' }), (e) => e.code === 'missing_tenant');
  assert.throws(() => cacheKey(null, { report: 'sales' }), (e) => e.code === 'missing_tenant');
});
test('同租户同维度秩序无关但键相同', () => {
  const k1 = cacheKey(scopedTenant('t1'), { a: 1, b: 2 });
  const k2 = cacheKey(scopedTenant('t1'), { b: 2, a: 1 });
  assert.equal(k1, k2);
});
test('值的类型进入键：10 与 "10" 不混淆', () => {
  const n = cacheKey(scopedTenant('t1'), { page: 10 });
  const s = cacheKey(scopedTenant('t1'), { page: '10' });
  assert.notEqual(n, s);
});
test('无关维度可显式排除', () => {
  const k1 = cacheKey(scopedTenant('t1'), { report: 'sales', traceId: undefined });
  const k2 = cacheKey(scopedTenant('t1'), { report: 'sales' });
  assert.equal(k1, k2);
});
test('键的维度可解释', () => {
  const e = explainCacheKey({ report: 'sales', from: 'x', tenant: 't1' }, { excluded: { from: '仅审计用' } });
  assert.equal(e.tenantDimension, true);
  assert.deepEqual(e.included, ['report']);
  assert.deepEqual(e.excluded, [{ name: 'from', reason: '仅审计用' }]);
});

// ---------- 异步任务 ----------

test('任务没有显式租户被拒绝', () => {
  assert.throws(() => createTenantTask({ run: () => 1 }), (e) => e.code === 'missing_tenant');
});
test('线程上下文为空时任务仍用显式租户', async () => {
  const seen = [];
  const task = createTenantTask({ tenant: 't1', run: (ctx) => seen.push(ctx.tenant) });
  await runTenantTask(task);
  assert.deepEqual(seen, ['t1']);
});
test('任务对象不可变：运行中不能改租户', () => {
  const task = createTenantTask({ tenant: 't1', run: () => 1 });
  assert.ok(Object.isFrozen(task));
  assert.throws(() => { 'use strict'; task.tenant = 't2'; }, TypeError);
});
test('重试沿用同一个租户', async () => {
  const seen = [];
  let n = 0;
  const task = createTenantTask({
    tenant: 't1',
    run: (ctx) => {
      seen.push(ctx.tenant);
      if (++n < 3) throw new Error('flaky');
      return 'ok';
    },
  });
  const r = await retryTenantTask(task, { attempts: 3 });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['t1', 't1', 't1']);
});
test('不可重试的失败立刻返回', async () => {
  let calls = 0;
  const task = createTenantTask({ tenant: 't1', run: () => { calls++; throw new Error('bad_input'); } });
  const r = await retryTenantTask(task, { attempts: 5, retryable: () => false });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
});
test('重试次数为 0 时报错而不是静默不跑', () => {
  const task = createTenantTask({ tenant: 't1', run: () => 1 });
  assert.throws(() => retryTenantTask(task, { attempts: 0 }), (e) => e.code === 'invalid_attempts');
});

// ---------- 隔离级别 ----------

test('两种级别各算资源与强度', () => {
  const row = isolationTradeoff('row', { tenantCount: 10 });
  const db = isolationTradeoff('database', { tenantCount: 10 });
  assert.ok(db.strength > row.strength);
  assert.ok(db.resource >= row.resource);
});
test('未知级别报错', () => {
  assert.throws(() => isolationTradeoff('magic'), (e) => e.code === 'unknown_level');
});
test('排序结果按强度与资源两项，可复现', () => {
  const levels = ['row', 'database'];
  const once = rankIsolation(levels, { tenantCount: 20 });
  const twice = rankIsolation(levels, { tenantCount: 20 });
  assert.deepEqual(once.map((x) => x.level), twice.map((x) => x.level));
  assert.ok(once[0].score >= once[once.length - 1].score);
  for (const x of once) assert.ok(Number.isFinite(x.score));
  // 同租户规模下，独立库强度更高但资源占用更大
  const db = once.find((x) => x.level === 'database');
  const row = once.find((x) => x.level === 'row');
  assert.ok(db.strength > row.strength);
  assert.ok(db.resource > row.resource);
});

// ---------- 重放：同一请求两次可见范围一致 ----------

test('同一跨租户请求重放可见范围一致', () => {
  const q1 = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  const q2 = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  assert.equal(equivalentQuery(q1), equivalentQuery(q2));
  const r = replayVisibleRows({ visibleScope: 't1', query: q1 }, { visibleScope: 't1', query: q2 });
  assert.equal(r.sameVisibleScope, true);
});
test('租户不同即使参数相同可见范围也不同', () => {
  const q1 = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  const q2 = buildQuery(scopedTenant('t2'), { table: 'orders', where: { report: 'sales' } });
  assert.equal(replayVisibleRows({ visibleScope: 't1', query: q1 }, { visibleScope: 't2', query: q2 }).sameVisibleScope, false);
});
test('同一请求重放的条件参数完全一致', () => {
  const q1 = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  const q2 = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  assert.deepEqual(q1.params, q2.params);
  assert.equal(q1.sql, q2.sql);
});
test('三个数的误差口径：租户多一个也不少', () => {  // 条件生成位置：一 query 一份 tenant 参数
  const q = buildQuery(scopedTenant('t1'), { table: 'orders', where: { report: 'sales' } });
  const tenantParams = q.params.filter((p) => p === 't1').length;
  assert.equal(tenantParams, 1);
  // 缓存键维度：租户必须在键里
  assert.match(cacheKey(scopedTenant('t1'), { report: 'sales' }), /t=t1/);
  // 任务传递：创建与运行两处的租户一致
  const task = createTenantTask({ tenant: 't1', run: () => 1 });
  assert.equal(task.tenant, 't1');
});
test('错误码是租户作用域错误', () => {
  try {
    scopedTenant(null);
  } catch (e) {
    assert.ok(e instanceof TenantScopeError);
  }
});

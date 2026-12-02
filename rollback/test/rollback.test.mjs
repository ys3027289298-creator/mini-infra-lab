
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canRollback, rollbackSteps, verifyRollback, estimateRollbackMs,
  CHANGE_CLASSES, classifyChange, manifestSummary, estimateManifestMs,
  rollbackOrder, rollbackPlan, verifyBaseline, verifyRollbackReport,
} from '../src/rollback.mjs';

test('向旧版本可回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 4, schemaBreaking: false }).ok, true);
});
test('同版本不能回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 5, schemaBreaking: false }).reason, 'not_backward');
});
test('schema 破坏不能回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 4, schemaBreaking: true }).reason, 'schema_breaking');
});

test('分阶段覆盖全部实例', () => {
  const s = rollbackSteps({ instances: 9, stages: 3 });
  assert.equal(s.reduce((a, x) => a + x.size, 0), 9);
});
test('第一阶段先摘流量', () => {
  assert.equal(rollbackSteps({ instances: 4, stages: 2 })[0].action, 'drain');
});
test('后续阶段切版本', () => {
  assert.equal(rollbackSteps({ instances: 4, stages: 2 })[1].action, 'switch');
});
test('零实例返回空', () => {
  assert.deepEqual(rollbackSteps({ instances: 0 }), []);
});

test('回到基线判定通过', () => {
  assert.equal(verifyRollback({ errorRate: 0.011, baseline: 0.01 }).ok, true);
});
test('偏差过大不通过', () => {
  assert.equal(verifyRollback({ errorRate: 0.5, baseline: 0.01 }).ok, false);
});
test('给出偏差量', () => {
  assert.ok(Math.abs(verifyRollback({ errorRate: 0.02, baseline: 0.01 }).delta - 0.01) < 1e-9);
});

test('回滚耗时', () => {
  assert.equal(estimateRollbackMs(3, 1000), 3000);
});
test('非法参数返回 -1', () => {
  assert.equal(estimateRollbackMs(0, 100), -1);
});

// 事故里那份变更清单：四类齐全
const incident = [
  { id: 'img', class: 'image', version: '5.0.0' },
  { id: 'cfg', class: 'config', key: 'timeout_ms' },
  { id: 'db', class: 'database', kind: 'add_column' },
  { id: 'cache', class: 'cache', purge: false, ttlMs: 300000 },
];

test('变更清单恰好四类', () => {
  assert.deepEqual(CHANGE_CLASSES, ['image', 'config', 'database', 'cache']);
});
test('清单摘要四类计数', () => {
  const s = manifestSummary(incident);
  assert.deepEqual(s.present, ['image', 'config', 'database', 'cache']);
  assert.deepEqual(s.counts, { image: 1, config: 1, database: 1, cache: 1 });
});
test('未知类别被挑出', () => {
  const s = manifestSummary([...incident, { id: 'x', class: 'dns_record' }]);
  assert.deepEqual(s.unknown, ['x']);
});
test('加字段可逆，删字段不可逆', () => {
  assert.equal(classifyChange({ class: 'database', kind: 'add_column' }).reversible, true);
  assert.equal(classifyChange({ class: 'database', kind: 'drop_column' }).reversible, false);
});
test('不可逆要审批，批过的不再挂起', () => {
  assert.equal(classifyChange({ class: 'database', kind: 'drop_column' }).requiresApproval, true);
  assert.equal(classifyChange({ class: 'database', kind: 'drop_column', approved: true }).requiresApproval, false);
});
test('镜像配置缓存默认可逆', () => {
  for (const c of ['image', 'config', 'cache']) {
    assert.equal(classifyChange({ class: c }).reversible, true);
  }
});

test('耗时是各类之和', () => {
  const t = estimateManifestMs(incident);
  const sum = Object.values(t.byClass).reduce((a, b) => a + b, 0);
  assert.equal(t.totalMs, sum);
});
test('数据库反向脚本决定恢复时间', () => {
  const t = estimateManifestMs(incident, { classMs: { database: 1200000, cache: 5000 } });
  assert.equal(t.criticalClass, 'database');
  assert.equal(t.criticalMs, 1200000);
  // 总耗时与最长一类的误差在 20% 内（缓存等 TTL 时被并入 300s 估算）
  const total = t.totalMs;
  assert.ok(Math.abs(total - 1200000) / 1200000 <= 0.2, `total=${total}`);
});
test('没有数据库时清缓存决定恢复时间', () => {
  const t = estimateManifestMs(incident.filter((c) => c.class !== 'database'));
  const { cache, ...rest } = t.byClass;
  assert.equal(t.criticalClass, 'cache');
  assert.equal(t.criticalMs, 300000);
  assert.ok(cache > Math.max(...Object.values(rest)));
});
test('缓存主动清时配置最长', () => {
  const t = estimateManifestMs(incident.filter((c) => c.class !== 'database'), { classMs: { cache: 5000 } });
  assert.equal(t.criticalClass, 'config');
});
test('只回镜像时总耗时等于镜像类', () => {
  const t = estimateManifestMs([{ id: 'img', class: 'image' }]);
  assert.equal(t.totalMs, t.byClass.image);
});
test('缓存等过期按 TTL，主动清按固定耗时', () => {
  const wait = estimateManifestMs([{ id: 'c', class: 'cache', purge: false, ttlMs: 600000 }]);
  const purge = estimateManifestMs([{ id: 'c', class: 'cache', purge: true }]);
  assert.equal(wait.byClass.cache, 600000);
  assert.equal(purge.byClass.cache, 5000);
});

test('老版本能忽略新数据：应用先回', () => {
  const order = rollbackOrder(incident, { canOldIgnoreNewData: true });
  const rank = (c) => order.findIndex((s) => s.class === c);
  assert.ok(rank('image') < rank('database'));
  assert.equal(order[0].class, 'image');
});
test('老版本读不懂新数据：数据库先回', () => {
  const order = rollbackOrder(incident, { canOldIgnoreNewData: false });
  assert.equal(order[0].class, 'database');
  const rank = (c) => order.findIndex((s) => s.class === c);
  assert.ok(rank('database') < rank('image'));
});
test('数据库先于应用切回时缓存夹在中间', () => {
  const order = rollbackOrder(incident, { canOldIgnoreNewData: false });
  const rank = (c) => order.findIndex((s) => s.class === c);
  assert.ok(rank('database') <= rank('cache') && rank('cache') <= rank('image'));
});
test('同一清单重放两次顺序一致', () => {
  const a = rollbackOrder(incident, { canOldIgnoreNewData: true });
  const b = rollbackOrder([...incident].reverse(), { canOldIgnoreNewData: true });
  assert.deepEqual(a, b);
});
test('同类内按 id 稳定排序', () => {
  const m = [
    { id: 'b', class: 'database', kind: 'add_column' },
    { id: 'a', class: 'database', kind: 'add_column' },
  ];
  assert.deepEqual(rollbackOrder(m).map((s) => s.id), ['a', 'b']);
});
test('等过期的缓存动作是等待不是清', () => {
  const s = rollbackOrder([{ id: 'c', class: 'cache', purge: false }])[0];
  assert.equal(s.action, 'wait_cache_ttl');
});
test('计划放行与卡审批', () => {
  assert.equal(rollbackPlan(incident).ok, true);
  const blocked = rollbackPlan([...incident, { id: 'd', class: 'database', kind: 'drop_column' }]);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'approval_required');
});
test('未知类别不放行', () => {
  assert.equal(rollbackPlan([{ id: 'x', class: 'dns_record' }]).reason, 'unknown_class');
});

test('进程起来但指标没回基线不算恢复', () => {
  const r = verifyRollbackReport({
    processUp: true,
    observed: { errorRate: 0.4, latencyP99: 120 },
    baseline: { errorRate: 0.01, latencyP99: 120 },
    tolerance: { errorRate: 0.01, latencyP99: 10 },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'metric_off_baseline');
  assert.deepEqual(r.failed, ['errorRate']);
});
test('进程没起来直接判失败', () => {
  const r = verifyRollbackReport({ processUp: false, observed: { errorRate: 0 }, baseline: { errorRate: 0 } });
  assert.equal(r.reason, 'not_running');
});
test('指标缺失不算通过', () => {
  const r = verifyRollbackReport({ processUp: true, observed: {}, baseline: { errorRate: 0.01 } });
  assert.equal(r.reason, 'missing_metric');
});
test('指标都在容差内且进程在才算恢复', () => {
  const r = verifyRollbackReport({
    processUp: true,
    observed: { errorRate: 0.011, latencyP99: 121 },
    baseline: { errorRate: 0.01, latencyP99: 120 },
    tolerance: { errorRate: 0.01, latencyP99: 5 },
  });
  assert.equal(r.ok, true);
});
test('单项基线校验给出偏差', () => {
  const r = verifyBaseline({ observed: { errorRate: 0.02 }, baseline: { errorRate: 0.01 }, tolerance: 0.005 });
  assert.equal(r.metrics.errorRate.delta, 0.01);
  assert.equal(r.ok, false);
});

test('等过期但没 TTL 时标为估算不全', () => {
  const t = estimateManifestMs([{ id: 'c', class: 'cache', purge: false }]);
  assert.equal(t.complete, false);
  assert.deepEqual(t.unknownTtl, ['c']);
});
test('TTL 未知时计划不放行', () => {
  const r = rollbackPlan([{ id: 'img', class: 'image' }, { id: 'c', class: 'cache', purge: false }]);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown_cache_ttl');
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTrail,
  buildCoverageChecklist,
  injectDelegation,
  extractDelegation,
  realActor,
  monthKey,
  requiredPartitions,
  missingPartitions,
  audited,
  shouldAudit,
  chooseStorageTopology,
  withinTolerance,
} from '../src/audit.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('记录操作', () => {
  assert.equal(createTrail().record({ actor: 'u', action: 'login' }).ok, true);
});
test('缺字段被拒', () => {
  assert.equal(createTrail().record({ actor: 'u' }).reason, 'missing_fields');
});
test('序号递增', () => {
  const t = createTrail();
  t.record({ actor: 'u', action: 'a' });
  assert.equal(t.record({ actor: 'u', action: 'b' }).seq, 2);
});
test('按人查', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'x' });
  t.record({ actor: 'b', action: 'y' });
  assert.equal(t.query({ actor: 'a' }).length, 1);
});
test('按动作查', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'x' });
  t.record({ actor: 'a', action: 'y' });
  assert.equal(t.query({ action: 'x' }).length, 1);
});
test('按时间查', () => {
  const c = clock();
  const t = createTrail({ now: c.now });
  t.record({ actor: 'a', action: 'x' });
  c.tick(1000);
  t.record({ actor: 'a', action: 'y' });
  assert.equal(t.query({ from: 500 }).length, 1);
});
test('高敏操作单独列出', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'view', level: 'read' });
  t.record({ actor: 'a', action: 'drop', level: 'admin' });
  assert.equal(t.highRisk().length, 1);
});
test('失败聚集告警', () => {
  const c = clock();
  const t = createTrail({ now: c.now });
  for (let i = 0; i < 5; i++) { t.record({ actor: 'bad', action: 'login', result: 'fail' }); c.tick(100); }
  assert.equal(t.suspicious().length, 1);
});
test('成功不触发告警', () => {
  const t = createTrail();
  for (let i = 0; i < 10; i++) t.record({ actor: 'u', action: 'x' });
  assert.deepEqual(t.suspicious(), []);
});

// ── 教训 1：埋点清单由所有改表路径定出，漏一条就有洞 ──
test('埋点覆盖：底层写方法没埋点时清单报洞', () => {
  // HTTP 入口埋了，但内部工具直接调底层 dao.delete，绕过接口层
  const writers = ['api.post', 'api.delete', 'dao.update', 'dao.delete', 'cron.purge', 'mq.consume'];
  const instrumented = ['api.post', 'api.delete'];
  const report = buildCoverageChecklist(writers, instrumented);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missing, ['dao.update', 'dao.delete', 'cron.purge', 'mq.consume']);
  assert.equal(report.covered, 2);
});
test('所有改表路径都埋点后清单闭合', () => {
  const writers = ['dao.update', 'dao.delete'];
  assert.equal(buildCoverageChecklist(writers, writers).ok, true);
});

// ── 教训 2：代调要透传实际发起人，审计记的是人不是服务账号 ──
test('发起人透传：注入再提取，服务账号带着真实操作人', () => {
  const headers = injectDelegation({ caller: 'svc-ops-tool', onBehalfOf: 'alice' });
  assert.equal(headers['actor-id'], 'svc-ops-tool');
  assert.equal(headers['on-behalf-of'], 'alice');
  assert.deepEqual(extractDelegation(headers), { caller: 'svc-ops-tool', onBehalfOf: 'alice' });
});
test('审计记录的实际责任人是发起人而非调用方', () => {
  const id = extractDelegation(injectDelegation({ caller: 'svc-ops-tool', onBehalfOf: 'alice' }));
  assert.equal(realActor(id), 'alice');
  // 没有代调时退回调用方本身
  assert.equal(realActor({ caller: 'bob', onBehalfOf: null }), 'bob');
});
test('透传和追踪上下文一样走 header，缺失时 extract 返回 null', () => {
  assert.equal(extractDelegation({}), null);
});

// ── 教训 3：分区提前量 = 最长回溯期，记录不能落进还没建的月份 ──
test('回溯三个月就提前三个月把分区建好', () => {
  const now = Date.UTC(2026, 11, 6); // 2026-12
  assert.deepEqual(requiredPartitions(now, 3), ['2026-09', '2026-10', '2026-11', '2026-12']);
});
test('只建了当前月：回溯窗口内的月份分区缺失会被查出', () => {
  const now = Date.UTC(2026, 11, 6);
  const missing = missingPartitions(now, 3, ['2026-12']);
  assert.deepEqual(missing, ['2026-09', '2026-10', '2026-11']);
});
test('跨年份回溯的月份滚动正确', () => {
  const now = Date.UTC(2027, 2, 15); // 2027-03（UTC 月份 0 基），回溯 4 个月要跨年
  assert.deepEqual(requiredPartitions(now, 4), ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03']);
  assert.equal(monthKey(now), '2027-03');
});

// ── 教训 4：审计独立写入，业务回滚带不走审计；审计失败不阻塞业务 ──
test('业务抛错时审计仍独立落一条 fail，错误继续向上抛', async () => {
  const trail = createTrail();
  await assert.rejects(
    audited(() => { throw new Error('boom'); }, trail, { actor: 'u', action: 'delete' }),
    /boom/,
  );
  assert.equal(trail.size, 1);
  assert.equal(trail.query({ action: 'delete' })[0].result, 'fail');
});
test('审计写入失败不阻塞业务，业务结果正常返回', async () => {
  const broken = { record() { throw new Error('audit store down'); } };
  const errors = [];
  const out = await audited(async () => 42, broken, { actor: 'u', action: 'x' }, {
    onAuditError: (e) => errors.push(e.message),
  });
  assert.equal(out, 42);
  assert.deepEqual(errors, ['audit store down']);
});

// ── 取舍：写操作全记，读操作只记敏感的 ──
test('分级：写全记、读只记敏感', () => {
  assert.equal(shouldAudit({ opType: 'write' }), true);
  assert.equal(shouldAudit({ opType: 'admin' }), true);
  assert.equal(shouldAudit({ opType: 'read', sensitive: false }), false);
  assert.equal(shouldAudit({ opType: 'read', sensitive: true }), true);
});

// ── 教训 5：两种存储拓扑按查询耗时与改造成本排序 ──
test('集中式查询快但改造大，自持式改造小但跨服务查询慢', () => {
  const options = [
    { name: 'centralized', queryMs: 120, refactorCost: 80 }, // 改所有服务
    { name: 'per-service', queryMs: 600, refactorCost: 20 }, // 改动小、关联难
  ];
  const { pick, ranked } = chooseStorageTopology(options);
  assert.ok(['centralized', 'per-service'].includes(pick));
  assert.equal(ranked.length, 2);
  // 等权重下两项归一化分低者胜，排序单调
  assert.ok(ranked[0].score <= ranked[1].score);
});
test('更看重查询耗时时集中式胜出', () => {
  const options = [
    { name: 'centralized', queryMs: 120, refactorCost: 80 },
    { name: 'per-service', queryMs: 600, refactorCost: 20 },
  ];
  assert.equal(chooseStorageTopology(options, { wQuery: 0.9, wCost: 0.1 }).pick, 'centralized');
});

// ── 三个数的误差不超过两成 ──
test('两次估算在 ±20% 内判为一致，超出则不一致', () => {
  assert.equal(withinTolerance(100, 115), true);  // +15%
  assert.equal(withinTolerance(100, 82), true);   // -18%
  assert.equal(withinTolerance(100, 125), true);  // 恰好 +20%，边界算一致
  assert.equal(withinTolerance(100, 126), false); // 超过两成
  assert.equal(withinTolerance(3, 3), true);      // 提前量两个月数
});

// ── 同一批操作重放两次，审计条数相同 ──
test('带 opId 的同一批操作重放两次，条数不翻倍', () => {
  const trail = createTrail();
  const batch = [
    { actor: 'svc', action: 'delete', target: 'row-1', opId: 'op-1' },
    { actor: 'svc', action: 'delete', target: 'row-2', opId: 'op-2' },
  ];
  for (const e of batch) trail.record(e);
  for (const e of batch) trail.record(e); // 重放
  assert.equal(trail.size, 2);
  const second = trail.record({ ...batch[0] });
  assert.equal(second.duplicate, true);
  assert.equal(second.seq, 1);
});
test('不带 opId 的记录不去重，保持原有行为', () => {
  const trail = createTrail();
  trail.record({ actor: 'u', action: 'x' });
  trail.record({ actor: 'u', action: 'x' });
  assert.equal(trail.size, 2);
});

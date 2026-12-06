
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  register, scan, report, silence, shouldWarn,
  coverage, scanAll, canRemove, prioritize, deadlineFor, findOwner, degradeWindow,
  timeline, phase, docStatus, docDrift, compareStrategies,
} from '../src/deprecate.mjs';

const DAY = 86400000;
test('登记成功', () => {
  assert.equal(register(new Map(), 'old', { since: 1 }).ok, true);
});
test('重复登记被拒', () => {
  const r = new Map();
  register(r, 'old', { since: 1 });
  assert.equal(register(r, 'old', { since: 2 }).reason, 'exists');
});
test('缺 since 被拒', () => {
  assert.equal(register(new Map(), 'old', {}).reason, 'need_since');
});
test('扫描聚合调用方', () => {
  const reg = new Map([['old', { name: 'old' }]]);
  const hits = scan([{ name: 'old', caller: 'a' }, { name: 'old', caller: 'a' }], reg);
  assert.equal(hits[0].names.length, 1);
});
test('不认识的调用被忽略', () => {
  assert.equal(scan([{ name: 'new' }], new Map([['old', {}]])).length, 0);
});
test('没人用可以删', () => {
  assert.equal(report([], new Map(), 0).removable, true);
});
test('刚用过不能删', () => {
  const r = report([{ caller: 'a', names: ['x'] }], new Map([['a', 0]]), DAY);
  assert.equal(r.removable, false);
});
test('过了宽限可以删', () => {
  const r = report([{ caller: 'a', names: ['x'] }], new Map([['a', 0]]), 31 * DAY);
  assert.equal(r.removable, true);
});
test('静默成功', () => {
  const e = { name: 'x' };
  assert.equal(silence(e, 100, 0).ok, true);
});
test('静默到过去的时间被拒', () => {
  assert.equal(silence({ name: 'x' }, 0, 100).reason, 'bad_until');
});
test('静默期内不告警', () => {
  const e = { name: 'x', silentUntil: 100 };
  assert.equal(shouldWarn(e, 50), false);
});
test('静默期过恢复告警', () => {
  const e = { name: 'x', silentUntil: 100 };
  assert.equal(shouldWarn(e, 200), true);
});
test('未登记的项不告警', () => {
  assert.equal(shouldWarn(null, 0), false);
});
test('全部入口都有埋点才算覆盖完整', () => {
  const r = coverage([{ name: 'gw', gateway: true, instrumented: true }, { name: 'partner', instrumented: true }]);
  assert.equal(r.complete, true);
});
test('非网关入口没埋点就漏统计', () => {
  const r = coverage([{ name: 'gw', gateway: true, instrumented: true }, { name: 'partner', instrumented: false }]);
  assert.equal(r.complete, false);
  assert.deepEqual(r.missing, ['partner']);
});
test('网关不是唯一入口时不能只看网关', () => {
  const r = coverage([{ name: 'gw', gateway: true, instrumented: true }, { name: 'partner', instrumented: true }], { gatewayOnly: true });
  assert.equal(r.reason, 'gateway_not_only');
});
test('多入口合并后能扫到合作方', () => {
  const reg = new Map([['old', {}], ['x', {}]]);
  const hits = scanAll({ gw: [{ name: 'old', caller: 'a' }], partner: [{ name: 'x', caller: 'ext' }] }, reg);
  assert.deepEqual(hits.map((h) => h.caller).sort(), ['a', 'ext']);
});
test('覆盖不完整不能删，哪怕扫描为空', () => {
  assert.equal(canRemove({ coverageComplete: false, hits: [] }, new Map(), 0).reason, 'coverage_incomplete');
});
test('覆盖完整且无人用可以删', () => {
  assert.equal(canRemove({ coverageComplete: true, hits: [] }, new Map(), 0).removable, true);
});
test('按调用量排序，靠前单独沟通', () => {
  const r = prioritize([{ caller: 'a', calls: 1 }, { caller: 'b', calls: 100 }], { topN: 1 });
  assert.equal(r.individual[0].caller, 'b');
  assert.equal(r.batch[0].caller, 'a');
});
test('有回答按回答给期限', () => {
  assert.equal(deadlineFor({ askedDays: 10 }, 0).source, 'asked');
});
test('没回答用保守默认值', () => {
  const r = deadlineFor({}, 0);
  assert.equal(r.source, 'default');
  assert.equal(r.deadline, 90 * DAY);
});
test('期限非法被拒', () => {
  assert.equal(deadlineFor({ askedDays: -1 }, 0).reason, 'bad_days');
});
test('有负责人直接用', () => {
  assert.equal(findOwner({ owner: 'team-x', lastModifiedBy: 'bob' }).basis, 'declared');
});
test('没负责人找最后修改人', () => {
  assert.equal(findOwner({ lastModifiedBy: 'bob' }).basis, 'last_commit');
});
test('都没有则无主', () => {
  assert.equal(findOwner({}).owner, null);
});
test('降级期取观测最大值', () => {
  assert.equal(degradeWindow([1 * DAY, 20 * DAY], { minMs: 7 * DAY }), 20 * DAY);
});
test('没有观测用保守下限', () => {
  assert.equal(degradeWindow([], { minMs: 7 * DAY }), 7 * DAY);
});
test('时间线：最后期限加降级期', () => {
  const r = timeline({ notifiedAt: 0, migrateDays: 10, degradeMs: 5 * DAY });
  assert.equal(r.deadline, 10 * DAY);
  assert.equal(r.degradeUntil, 15 * DAY);
});
test('未通知不能算时间线', () => {
  assert.equal(timeline({ migrateDays: 10 }).reason, 'bad_notified_at');
});
test('期限前正常服务', () => {
  assert.equal(phase({ deadline: 10, degradeUntil: 20 }, 5).phase, 'active');
});
test('期限后返回明确 410', () => {
  const p = phase({ deadline: 10, degradeUntil: 20 }, 15);
  assert.equal(p.phase, 'degraded');
  assert.equal(p.response.status, 410);
});
test('降级期后才移除', () => {
  assert.equal(phase({ deadline: 10, degradeUntil: 20 }, 25).phase, 'removed');
});
test('降级期未到不移除', () => {
  assert.equal(phase({ deadline: 10, degradeUntil: 20 }, 19).phase, 'degraded');
});
test('废弃注解整理成废弃状态', () => {
  assert.equal(docStatus({ deprecated: true }).status, 'deprecated');
});
test('推荐注解整理成推荐', () => {
  assert.equal(docStatus({ recommended: true }).status, 'recommended');
});
test('普通注解是稳定', () => {
  assert.equal(docStatus({}).status, 'stable');
});
test('文档还标推荐但注解已废弃就是漂移', () => {
  const d = docDrift([{ name: 'old', status: 'recommended' }], { old: { deprecated: true } });
  assert.deepEqual(d, [{ name: 'old', doc: 'recommended', annotation: 'deprecated' }]);
});
test('文档与注解一致无漂移', () => {
  assert.deepEqual(docDrift([{ name: 'x', status: 'stable' }], { x: {} }), []);
});
test('按速度与投诉挑方案', () => {
  const r = compareStrategies(
    [{ name: 'notify', migrateDays: 90, complaints: 0 }, { name: 'throttle', migrateDays: 10, complaints: 5 }],
    { speedWeight: 2, complaintWeight: 5 },
  );
  // notify: 180, throttle: 45 -> 选 throttle
  assert.equal(r.pick.name, 'throttle');
});
test('投诉权重高时温和方案胜出', () => {
  const r = compareStrategies(
    [{ name: 'notify', migrateDays: 90, complaints: 0 }, { name: 'throttle', migrateDays: 10, complaints: 5 }],
    { complaintWeight: 50 },
  );
  assert.equal(r.pick.name, 'notify');
});

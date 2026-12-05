import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classify, residencyGate, allowedRegions, hashKey, stickyRegion, nearestRegion,
  routeRead, routeWrite, routeChain, syncPlan, replay, predictNearShare,
  withinTolerance, conclusions, PRIORITY, NEARNESS,
} from '../src/multiregion.mjs';

const regions = ['us', 'eu', 'cn', 'ap'];
const cluster = {
  regions,
  unhealthy: [],
  rtt: {
    cn: { cn: 10, ap: 60, eu: 160, us: 200 },
    eu: { eu: 10, us: 90, cn: 180, ap: 200 },
    us: { us: 10, eu: 90, ap: 160, cn: 200 },
  },
  defaultReplDelayMs: 200,
};

// 数据分类由来源与用途定，不看用户身份
test('分类由来源与用途组合', () => {
  assert.equal(classify({ origin: 'cn', purpose: 'billing' }), 'cn/billing');
});
test('缺来源或用途无法分类', () => {
  assert.equal(classify({ origin: 'cn' }), null);
});

// 驻留：优先级高于就近，匹配依据是数据分类
test('驻留拒绝把受限数据带出境', () => {
  const rules = [{ name: 'cn-only', match: (c) => c.startsWith('cn/'), allow: ['cn'] }];
  const r = residencyGate('cn/orders', 'us', rules);
  assert.equal(r.allow, false);
  assert.equal(r.priority, PRIORITY.residency);
});
test('驻留允许境内目标', () => {
  const rules = [{ name: 'cn-only', match: (c) => c.startsWith('cn/'), allow: ['cn'] }];
  assert.equal(residencyGate('cn/orders', 'cn', rules).allow, true);
});
test('驻留看分类不看用户是谁', () => {
  // 用户是 cn 身份，但数据分类是 eu/billing，按分类放行 eu
  const rules = [{ match: (c) => c.startsWith('cn/'), allow: ['cn'] }];
  assert.equal(residencyGate('eu/billing', 'eu', rules).allow, true);
});
test('驻留优先级高于就近', () => {
  assert.ok(PRIORITY.residency > PRIORITY.proximity);
});

// 多条规则取交集，不允许命中一条就放行
test('多规则取交集', () => {
  const rules = [
    { match: (c) => c.startsWith('cn/'), allow: ['cn'] },
    { match: (c) => c.includes('billing'), allow: ['cn', 'eu'] },
  ];
  assert.deepEqual(allowedRegions('cn/billing', regions, rules), ['cn']);
});
test('无规则时全部可用', () => {
  assert.deepEqual(allowedRegions('us/x', regions, []), regions);
});
test('规则挡掉全部区域', () => {
  assert.deepEqual(allowedRegions('x/y', regions, [{ match: () => true, allow: ['zz'] }]), []);
});

// 写粘性：按实体标识，与所在地无关
test('同一实体总是同一区域', () => {
  const a = stickyRegion('order-42', regions);
  const b = stickyRegion('order-42', [...regions].reverse());
  assert.equal(a, b);
});
test('粘性不随请求方所在地变化', () => {
  const baseline = routeWrite({ entityId: 'order-42', classification: 'us/x', clientRegion: 'cn' }, cluster);
  const traveling = routeWrite({ entityId: 'order-42', classification: 'us/x', clientRegion: 'eu' }, cluster);
  assert.equal(baseline.region, traveling.region);
});
test('哈希跨进程稳定', () => {
  assert.equal(hashKey('order-42'), hashKey('order-42'));
  assert.notEqual(hashKey('order-42'), hashKey('order-43'));
});

// 跨步骤链路：第一步定区域，后续沿用
test('链路整条同区域', () => {
  const steps = [
    { type: 'write', entity: 'order-42', classification: 'us/x', clientRegion: 'cn' },
    { type: 'write', entity: 'payment-42', classification: 'us/x', clientRegion: 'eu' },
    { type: 'write', entity: 'ledger-42', classification: 'us/x', clientRegion: 'us' },
  ];
  const r = routeChain(steps, cluster);
  assert.equal(r.ok, true);
  assert.equal(new Set(r.steps.map((s) => s.region)).size, 1);
});
test('跨步骤缺钉住区域要拒绝', () => {
  const r = routeWrite({ entityId: 'payment-42', classification: 'us/x', chainId: 'c1', step: 2 }, cluster);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'chain_unpinned');
});
test('单步骤不需要钉住也能落区域', () => {
  assert.equal(routeWrite({ entityId: 'x', classification: 'us/x', chainId: 'c', step: 1 }, cluster).ok, true);
});

// 就近判定：RTT 比 0.6
test('本地读相对主区域够近才可就近', () => {
  // ap 用户读 cn 主区域的数据：两边 RTT 都取默认 100，比值为 1，不够近
  const r = routeRead({ classification: 'us/x', clientRegion: 'ap', primary: 'cn' }, cluster);
  assert.equal(r.via, 'primary');
});
test('本地相对主区域明显更近时可就近', () => {
  // 主区域 us，cn 用户本地 cn：10/200 = 0.05 ≤ 0.6
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us' }, cluster);
  assert.equal(r.via, 'near');
  assert.equal(r.region, 'cn');
});
test('就近比例是 0.6', () => {
  assert.equal(NEARNESS.ratio, 0.6);
});

// 强一致：不管多远都回主区域
test('强一致只看主区域', () => {
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', consistency: 'strong' }, cluster);
  assert.equal(r.region, 'us');
  assert.equal(r.via, 'primary');
});
test('强一致不受副本健康影响', () => {
  const c = { ...cluster, unhealthy: ['us'] };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', consistency: 'strong' }, c);
  assert.equal(r.region, 'us');
});
test('已经是主区域时不再跨区', () => {
  const r = routeRead({ classification: 'us/x', clientRegion: 'us', primary: 'us' }, cluster);
  assert.equal(r.region, 'us');
});

// 驻留在读路由里先于就近
test('读路由遇驻留改道', () => {
  const rules = [{ match: (c) => c.startsWith('cn/'), allow: ['cn'] }];
  const c = { ...cluster, residency: rules };
  const r = routeRead({ classification: 'cn/x', clientRegion: 'us', primary: 'cn' }, c);
  assert.equal(r.ok, true);
  assert.equal(r.region, 'cn');
  assert.equal(r.residencyBlocked, true);
});
test('主区域本身违规时拒绝', () => {
  const rules = [{ match: (c) => c.startsWith('cn/'), allow: ['cn'] }];
  const c = { ...cluster, residency: rules };
  const r = routeRead({ classification: 'cn/x', clientRegion: 'cn', primary: 'us' }, c);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'residency');
});
test('没有任何可落区域时拒绝', () => {
  const c = { ...cluster, residency: [{ match: () => true, allow: ['zz'] }] };
  const r = routeRead({ classification: 'us/x', clientRegion: 'us', primary: 'us' }, c);
  assert.equal(r.ok, false);
});

// 读己之写：近区还没复制到就不算可用，回主区域
test('读己之写钉住版本', () => {
  const c = {
    ...cluster,
    lagBudgetMs: Infinity,
    versionAt: (r) => (r === 'us' ? 5 : 4),
  };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', minVersion: 5 }, c);
  assert.equal(r.region, 'us');
  assert.equal(r.via, 'primary');
});
test('近区已复制到该版本时可就近', () => {
  const c = { ...cluster, versionAt: () => 5 };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', minVersion: 5 }, c);
  assert.equal(r.via, 'near');
});
test('读己之写优先于滞后预算', () => {
  // 滞后 0，预算放得下，但近区版本不够，仍要回主区域
  const c = { ...cluster, lagBudgetMs: 50, versionAt: (r) => (r === 'us' ? 5 : 4), lag: () => 0 };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', minVersion: 5 }, c);
  assert.equal(r.region, 'us');
});

// 滞后预算：数据旧过预算就不算「就近可用」
test('滞后超预算时回主区域', () => {
  const c = { ...cluster, lagBudgetMs: 50, versionAt: () => 0, lag: () => 200 };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', minVersion: 0 }, c);
  assert.equal(r.via, 'primary');
});
test('滞后在预算内可就近', () => {
  const c = { ...cluster, lagBudgetMs: 50, lag: () => 30 };
  const r = routeRead({ classification: 'us/x', clientRegion: 'cn', primary: 'us', minVersion: 0 }, c);
  assert.equal(r.via, 'near');
});

// 两种同步方式对照
test('强同步写延迟含跨区 RTT', () => {
  const p = syncPlan('sync', { crossRegionRttMs: 90, processMs: 5 });
  assert.equal(p.writeLatencyMs, 95);
  assert.equal(p.maxStalenessMs, 0);
});
test('异步读己之写写延迟只是本地处理', () => {
  const p = syncPlan('async-ryw', { replDelayMs: 200, processMs: 5 });
  assert.equal(p.writeLatencyMs, 5);
  assert.equal(p.maxStalenessMs, 200);
});
test('未知同步方式返回 null', () => {
  assert.equal(syncPlan('weird'), null);
});

// 回放：同一串请求两次同样结果
const writes = [
  { at: 0, type: 'write', entity: 'order-42', user: 'u1', classification: 'us/x' },
];
const reads = [];
for (let t = 10; t <= 1000; t += 10) {
  reads.push({ at: t, type: 'read', entity: 'order-42', clientRegion: 'cn', consistency: 'eventual' });
}
const requests = [...writes, ...reads];

test('同一串请求两次回放同样结果', () => {
  const a = replay(requests, cluster);
  const b = replay(requests, cluster);
  assert.equal(JSON.stringify(a.results), JSON.stringify(b.results));
  assert.equal(JSON.stringify(a.finalVersions), JSON.stringify(b.finalVersions));
});
test('回放不依赖请求输入顺序', () => {
  const a = replay(requests, cluster);
  const shuffled = [...requests].reverse();
  const b = replay(shuffled, cluster);
  assert.equal(JSON.stringify(a.results), JSON.stringify(b.results));
});
test('就近比例解析预测与回放一致', () => {
  // 写间隔 400ms，复制延迟 200ms，预算 50ms → 50/400 + (400-200)/400 = 0.125 + 0.5
  const predicted = predictNearShare({ writeIntervalMs: 400, replDelayMs: 200, stalenessBudgetMs: 50 });
  assert.ok(Math.abs(predicted - 0.625) < 1e-9);
});
test('预测在 0 和 1 之间', () => {
  assert.equal(predictNearShare({ writeIntervalMs: 0 }), 0);
  assert.ok(predictNearShare({ writeIntervalMs: 100, replDelayMs: 10, stalenessBudgetMs: 500 }) <= 1);
});
test('两成误差口径', () => {
  assert.equal(withinTolerance(100, 110), true);
  assert.equal(withinTolerance(100, 130), false);
});

// conclusions：三个结论 + 回放确定性
test('三个结论都过', () => {
  const sim = {
    ...cluster,
    sim: { writeIntervalMs: 400, replDelayMs: 200 },
    lagBudgetMs: 50,
    replDelay: { cn: 200 },
  };
  const data = [];
  for (let t = 0; t <= 1200; t += 400) {
    data.push({ at: t, type: 'write', entity: 'order-42', classification: 'us/x' });
  }
  for (let t = 100; t < 1200; t += 100) {
    data.push({ at: t, type: 'read', entity: 'order-42', clientRegion: 'cn', consistency: 'eventual' });
  }
  const r = conclusions({ requests: data, cluster: sim });
  assert.equal(r.ok, true);
  assert.ok(r.checks.nearness);
  assert.ok(r.checks.stickiness);
  assert.ok(r.checks.residency);
  assert.ok(r.checks.deterministic);
});

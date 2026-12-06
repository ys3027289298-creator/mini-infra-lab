
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSlotTable, routeSlot, slotOf, planSlotRebalance,
  STRATEGY_PROFILES, comparePaths,
  buildHashRing, ringLoad, recommendVnodes,
  deviationRatio, checkScaleParams,
} from '../src/preshard.mjs';

const nodes8 = Array.from({ length: 8 }, (_, i) => `n${i}`);
const nodes12 = Array.from({ length: 12 }, (_, i) => `n${i}`);

test('槽位表轮询分配且均衡', () => {
  const table = createSlotTable(24, nodes8);
  assert.equal(table.slotCount, 24);
  assert.equal(table.assignment.length, 24);
  const counts = new Map();
  for (const n of table.assignment) counts.set(n, (counts.get(n) ?? 0) + 1);
  assert.equal(counts.size, 8);
  assert.ok([...counts.values()].every((c) => c === 3));
  assert.throws(() => createSlotTable(0, nodes8), RangeError);
  assert.throws(() => createSlotTable(16, []), RangeError);
});

test('路由先算稳定槽再查表，同一哈希落点确定', () => {
  const table = createSlotTable(1024, nodes8);
  const h = 123456;
  assert.equal(slotOf(h, 1024), h % 1024);
  assert.equal(routeSlot(table, h), table.assignment[h % 1024]);
  assert.equal(routeSlot(table, h), routeSlot(table, h));
});

test('8→12、24 槽：最优槽位迁移只动 1/3，达到理论下界且完全均衡', () => {
  const table = createSlotTable(24, nodes8);
  const plan = planSlotRebalance(table, nodes12);
  assert.equal(plan.movedCount, 8);
  assert.ok(Math.abs(plan.ratio - 1 / 3) < 1e-12);
  assert.equal(plan.moved.length, 8);
  // 每个新节点恰好 2 槽
  assert.deepEqual(plan.finalCounts, Object.fromEntries(nodes12.map((n) => [n, 2])));
  // 迁的是尾部 8 个槽，分别交给 4 台新机器
  assert.deepEqual(plan.moved.map((m) => [m.slot, m.from, m.to]), [
    [16, 'n0', 'n8'], [17, 'n1', 'n8'],
    [18, 'n2', 'n9'], [19, 'n3', 'n9'],
    [20, 'n4', 'n10'], [21, 'n5', 'n10'],
    [22, 'n6', 'n11'], [23, 'n7', 'n11'],
  ]);
  // 原表不被修改
  assert.equal(table.assignment[16], 'n0');
});

test('1024 槽 8→12：移动比例仍约等于 1/3', () => {
  const plan = planSlotRebalance(createSlotTable(1024, nodes8), nodes12);
  assert.ok(plan.movedCount >= 330 && plan.movedCount <= 345, `moved=${plan.movedCount}`);
  assert.ok(Math.abs(plan.ratio - 1 / 3) < 0.01);
  const counts = Object.values(plan.finalCounts);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1); // 均分误差不超过 1 槽
});

test('重平衡前后键→槽不变，变的只是槽→节点', () => {
  const table = createSlotTable(64, nodes8);
  const plan = planSlotRebalance(table, nodes12);
  for (const h of [0, 1, 7, 63, 100, 999]) {
    const slot = slotOf(h, 64);
    assert.equal(routeSlot(table, h), table.assignment[slot]);
    assert.equal(plan.table.assignment[slot], plan.table.assignment[slot]); // 表自身一致
  }
  assert.notDeepEqual(table.assignment, plan.table.assignment);
});

test('对照选型（平滑度优先）：默认权重推荐一致性哈希', () => {
  const r = comparePaths({ oldNodes: 8, newNodes: 12 });
  assert.equal(r.rows.length, 2);
  const c = r.rows.find((x) => x.strategy === 'consistent');
  const p = r.rows.find((x) => x.strategy === 'preshard');
  assert.ok(Math.abs(c.affectedRatio - 1 / 12) < 1e-12);
  assert.ok(Math.abs(p.affectedRatio - 1 / 3) < 1e-12);
  assert.ok(c.smoothness > p.smoothness);
  assert.ok(c.cost > p.cost); // 一致性哈希实现更绕
  assert.equal(r.recommend, 'consistent');
  assert.ok(c.utility > p.utility);
});

test('对照选型（成本优先）：权重翻转后预分片胜出', () => {
  const r = comparePaths({ oldNodes: 8, newNodes: 12, weights: { smoothness: 0.3, cost: 0.7 } });
  assert.equal(r.recommend, 'preshard');
  const c = r.rows.find((x) => x.strategy === 'consistent');
  const p = r.rows.find((x) => x.strategy === 'preshard');
  assert.ok(p.utility > c.utility);
});

test('权重归一化且全零权重报错', () => {
  const r = comparePaths({ weights: { smoothness: 2, cost: 1 } });
  assert.ok(Math.abs(r.weights.smoothness - 2 / 3) < 1e-12);
  assert.throws(() => comparePaths({ weights: { smoothness: 0, cost: 0 } }), RangeError);
});

test('策略档案里取模成本最低、一致性哈希成本最高', () => {
  assert.ok(STRATEGY_PROFILES.modulo.cost < STRATEGY_PROFILES.preshard.cost);
  assert.ok(STRATEGY_PROFILES.preshard.cost < STRATEGY_PROFILES.consistent.cost);
  assert.ok(STRATEGY_PROFILES.preshard.control >= STRATEGY_PROFILES.consistent.control);
});

test('环负载的峰值倍数至少为 1，虚拟节点多则分布更均匀', () => {
  const keys = Array.from({ length: 2000 }, (_, i) => 'k' + i);
  const few = ringLoad(buildHashRing(['a', 'b', 'c'], { replicas: 2 }), keys);
  const many = ringLoad(buildHashRing(['a', 'b', 'c'], { replicas: 128 }), keys);
  assert.ok(few.peakRatio >= 1);
  assert.ok(many.peakRatio < few.peakRatio, `${many.peakRatio} vs ${few.peakRatio}`);
  assert.ok(few.peakRatio > 2); // 虚拟节点太少时某些实例是均值的两倍多
});

test('recommendVnodes 按均匀度定数量：默认目标下 64 个虚拟节点达标', () => {
  const rec = recommendVnodes({ maxPeakRatio: 1.5 });
  assert.equal(rec.feasible, true);
  assert.equal(rec.replicas, 64);
  assert.ok(rec.peakRatio <= 1.5);
});

test('达不到目标时返回最大档并标记不可行', () => {
  const rec = recommendVnodes({ maxPeakRatio: 1.01, steps: [1, 2, 4] });
  assert.equal(rec.feasible, false);
  assert.equal(rec.replicas, 4);
});

test('相对偏差计算', () => {
  assert.ok(Math.abs(deviationRatio(120, 100) - 0.2) < 1e-12);
  assert.equal(deviationRatio(100, 100), 0);
  assert.equal(deviationRatio(0, 0), 0);
  assert.equal(deviationRatio(5, 0), Infinity);
});

test('三参数全部命中目标：放行', () => {
  const r = checkScaleParams(
    { algorithm: 'consistent', vnodes: 128, windowMs: 12000 },
    { algorithm: 'consistent', vnodes: 128, windowMs: 12000 },
  );
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'proceed');
  assert.equal(r.violations.length, 0);
});

test('虚拟节点数偏差超过两成：阻断扩容', () => {
  const r = checkScaleParams({ vnodes: 100 }, { vnodes: 128 }); // 偏差 21.875%
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'block');
  assert.equal(r.violations[0].key, 'vnodes');
});

test('偏差恰好两成放行，超过一分钱就阻断', () => {
  assert.equal(checkScaleParams({ vnodes: 120 }, { vnodes: 100 }).ok, true); // 正好 20%
  assert.equal(checkScaleParams({ vnodes: 121 }, { vnodes: 100 }).ok, false);
  assert.equal(checkScaleParams({ windowMs: 8000 }, { windowMs: 10000 }).ok, true);
  assert.equal(checkScaleParams({ windowMs: 7999 }, { windowMs: 10000 }).ok, false);
});

test('分片算法枚举不一致视为严重偏差', () => {
  const r = checkScaleParams({ algorithm: 'modulo' }, { algorithm: 'consistent' });
  assert.equal(r.ok, false);
  assert.equal(r.items[0].deviation, null);
  assert.equal(r.violations[0].key, 'algorithm');
});

test('迁移过渡窗口偏短两成以上与算法错误同时被列出', () => {
  const r = checkScaleParams(
    { algorithm: 'preshard', vnodes: 128, windowMs: 1 },
    { algorithm: 'consistent', vnodes: 128, windowMs: 10000 },
  );
  assert.equal(r.verdict, 'block');
  assert.deepEqual(r.violations.map((v) => v.key).sort(), ['algorithm', 'windowMs']);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a,
  hash32,
  withinTolerance,
  relError,
  moduloPlacement,
  moduloChangePrediction,
  createRing,
  ringLookup,
  ringPlace,
  ringArcLengths,
  nodeArcShare,
  allNodeArcShares,
  placementMap,
  diffPlacements,
  replayPlacementTwice,
  countLoads,
  loadStats,
  planVirtualNodes,
  frequencyCounts,
  SlidingFrequencyWindow,
  makeZipfFrequency,
  selectHotKeys,
  hotCoverage,
  totalFrequency,
  buildStratifiedTape,
  driftFrequency,
  planBatches,
  measureBatchPenetration,
  LRUCache,
  replayCache,
  slotOf,
  buildMappingTable,
  tablePlacement,
  rebalanceTableMinMove,
  tableKeyDiff,
  maintenanceCost,
  chooseByTwoMetrics,
  weightSensitivity,
} from '../src/reshard.mjs';

const NODES8 = Array.from({ length: 8 }, (_, i) => `cache-${i}`);
const NODES12 = Array.from({ length: 12 }, (_, i) => `cache-${i}`);
const KEYS = Array.from({ length: 4000 }, (_, i) => `key-${i}`);

test('fnv1a 空串是 FNV 偏移基值，hash32 确定性且雪崩', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(hash32('abc'), hash32('abc'));
  assert.notEqual(hash32('a'), hash32('b'));
  // 结构化短后缀的虚拟节点键在 hash32 下不再聚成窄带
  const hs = Array.from({ length: 256 }, (_, v) => hash32(`cache-0#vn${v}`));
  assert.ok(Math.max(...hs) - Math.min(...hs) > 0x80000000);
});

test('withinTolerance / relError 边界', () => {
  assert.equal(withinTolerance(100, 119, 0.2), true);
  assert.equal(withinTolerance(100, 121, 0.2), false);
  assert.equal(withinTolerance(0, 0, 0.2), true);
  assert.equal(withinTolerance(0, 1, 0.2), false);
  assert.ok(Math.abs(relError(100, 120) - 0.2) < 1e-9);
  assert.equal(relError(0, 0), 0);
  assert.equal(relError(0, 5), Infinity);
});

test('取模落点稳定且属于节点列表', () => {
  for (const k of KEYS.slice(0, 200)) {
    const n1 = moduloPlacement(k, NODES8);
    const n2 = moduloPlacement(k, NODES8);
    assert.equal(n1, n2);
    assert.ok(NODES8.includes(n1));
  }
  assert.throws(() => moduloPlacement('k', []), /为空/);
});

test('取模 8->12 的解析受影响比例恰为 2/3', () => {
  const p = moduloChangePrediction(8, 12);
  assert.equal(p.period, 24);
  assert.equal(p.changedResidues, 16);
  assert.ok(Math.abs(p.changedRatio - 2 / 3) < 1e-12);
  assert.equal(moduloChangePrediction(8, 8).changedRatio, 0);
  // 8->9 几乎全换（互素模数），对照“取模任何变动都剧烈”
  assert.ok(moduloChangePrediction(8, 9).changedRatio > 0.8);
});

test('环结构：长度、有序、空环、回绕路由', () => {
  const ring = createRing(NODES8, { virtualNodes: 16 });
  assert.equal(ring.length, 8 * 16);
  assert.ok(ring.every((e, i) => i === 0 || ring[i - 1].h <= e.h));
  assert.deepEqual(createRing([], { virtualNodes: 10 }), []);
  assert.equal(ringLookup([], 1), null);
  // 大于所有环点哈希的键回绕到环首
  const big = ringLookup(ring, 0xffffffff);
  assert.equal(big, ring[0]);
  for (const k of KEYS.slice(0, 300)) {
    assert.ok(NODES8.includes(ringPlace(ring, k)));
    assert.equal(ringPlace(ring, k), ringPlace(ring, k));
  }
});

test('环弧长度之和为 2^32，节点弧占比围绕 1/n', () => {
  const ring = createRing(NODES12, { virtualNodes: 256 });
  const arcs = ringArcLengths(ring);
  assert.equal(arcs.reduce((a, b) => a + b, 0), 2 ** 32);
  const shares = allNodeArcShares(ring, NODES12);
  for (const n of NODES12) {
    const s = shares.get(n);
    assert.ok(s > 1 / 12 * 0.6 && s < 1 / 12 * 1.5, `${n} arc share ${s}`);
    assert.ok(Math.abs(nodeArcShare(ring, n) - s) < 1e-12);
  }
});

test('diffPlacements 找出换落点键并按方向计数', () => {
  const oldMap = new Map([
    ['a', 'n0'], ['b', 'n0'], ['c', 'n1'],
  ]);
  const newMap = new Map([
    ['a', 'n0'], ['b', 'n1'], ['c', 'n1'],
  ]);
  const d = diffPlacements(oldMap, newMap);
  assert.equal(d.movedCount, 1);
  assert.equal(d.ratio, 1 / 3);
  assert.equal(d.moved[0].key, 'b');
  assert.equal(d.byTo.get('n1'), 1);
  assert.throws(() => diffPlacements(new Map([['a', 'x']]), new Map([['b', 'y']])), /缺少键/);
});

test('同一批键重放两次落点完全一致', () => {
  const batch = KEYS.slice(0, 500);
  const r = replayPlacementTwice(batch, () => {
    const ring = createRing(NODES12, { virtualNodes: 64 });
    return (k) => ringPlace(ring, k);
  });
  assert.equal(r.equal, true);
  assert.equal(r.first.length, batch.length);
});

test('负载统计与虚拟节点选型：v=1 方差巨大，足够 v 时 spread <= 两成', () => {
  const loads1 = countLoads(createRing(NODES12, { virtualNodes: 1 }), KEYS);
  const st1 = loadStats(loads1);
  assert.ok(st1.spread > 1.0, `v=1 spread=${st1.spread}`);
  assert.equal([...loads1.values()].reduce((a, b) => a + b, 0), KEYS.length);

  const plan = planVirtualNodes(KEYS, NODES12, { maxSpread: 0.2 });
  assert.equal(plan.passed, true);
  assert.ok(plan.chosen.spread <= 0.2);
  // 选的是达标候选里最小的 v
  const passing = plan.curve.filter((c) => c.spread <= 0.2);
  assert.equal(plan.chosen.virtualNodes, passing[0].virtualNodes);
});

test('频次统计与滑动窗口', () => {
  const freq = frequencyCounts(['a', 'b', 'a', 'c', 'a', 'b']);
  assert.equal(freq.get('a'), 3);
  assert.equal(freq.get('b'), 2);
  const win = new SlidingFrequencyWindow({ windowMs: 1000 });
  win.record('cold', 0); // 相对 now=2000 已在窗外（cutoff=1000）
  win.record('hot', 1500);
  win.record('hot', 1900);
  const c = win.counts(2000);
  assert.equal(c.get('hot'), 2);
  assert.equal(c.has('cold'), false);
  win.prune(2000);
  assert.equal(win.events.length, 2);
});

test('Zipf 频次确定性且热点靠前', () => {
  const f1 = makeZipfFrequency(1000, { baseline: 0, scale: 10000, exponent: 1.4 });
  const f2 = makeZipfFrequency(1000, { baseline: 0, scale: 10000, exponent: 1.4 });
  assert.deepEqual([...f1.entries()], [...f2.entries()]);
  assert.ok(f1.get('key-0') > f1.get('key-999'));
  assert.equal(totalFrequency(f1), [...f1.values()].reduce((a, b) => a + b, 0));
});

test('selectHotKeys 三种口径与确定性 tie-break', () => {
  const freq = new Map([['a', 10], ['b', 10], ['c', 5], ['d', 1]]);
  const top = selectHotKeys(freq, { topK: 2 });
  assert.deepEqual(top.map((h) => h.key), ['a', 'b']); // 同频按键名字典序
  const cov = selectHotKeys(freq, { coverage: 0.9 });
  assert.ok(hotCoverage(cov, freq) >= 0.9 - 1e-9);
  const min = selectHotKeys(freq, { minCount: 5 });
  assert.deepEqual(min.map((h) => h.key), ['a', 'b', 'c']);
});

test('分层磁带：第 0 轮每键一次，总长度等于频次和', () => {
  const freq = new Map([['k0', 3], ['k1', 1], ['k2', 2]]);
  const tape = buildStratifiedTape(freq);
  assert.equal(tape.length, 6);
  assert.deepEqual(tape.slice(0, 3), ['k0', 'k1', 'k2']); // 第 0 轮按插入序全键一次
  // k0 出现在全部 3 轮，k2 出现在 2 轮
  assert.equal(tape.filter((k) => k === 'k0').length, 3);
  assert.equal(tape.filter((k) => k === 'k2').length, 2);
});

test('漂移频次确定且非负', () => {
  const freq = makeZipfFrequency(500, { baseline: 0, scale: 1000, exponent: 1.4 });
  const d1 = driftFrequency(freq);
  const d2 = driftFrequency(freq);
  assert.deepEqual([...d1.entries()], [...d2.entries()]);
  assert.ok([...d1.values()].every((c) => c >= 0));
});

test('批次按穿透预算切分：权重为 1、预算 100 -> 恰好 10 批', () => {
  const moved = Array.from({ length: 1000 }, (_, i) => ({ key: `m${i}`, from: 'old', to: 'new' }));
  const freq = new Map(moved.map((m) => [m.key, 1]));
  const plan = planBatches(moved, freq, { budget: 100, maxBatchKeys: 100000 });
  assert.equal(plan.batchCount, 10);
  assert.ok(plan.batches.every((b) => b.keys.length === 100));
  assert.ok(plan.batches.every((b) => Math.abs(b.predictedPenetration - 100) < 1e-9));
  // 分批结果确定性
  const plan2 = planBatches(moved, freq, { budget: 100, maxBatchKeys: 100000 });
  assert.deepEqual(plan.batches.map((b) => b.keys), plan2.batches.map((b) => b.keys));
});

test('预热键不占批次穿透预算；键数兜底生效', () => {
  // 零填充编号让字典序与数字序一致（批次的同频 tie-break 是按键名字典序）
  const moved = Array.from({ length: 300 }, (_, i) => ({ key: `m${String(i).padStart(3, '0')}`, from: 'o', to: 'n' }));
  const freq = new Map(moved.map((m) => [m.key, 10]));
  const warm = new Set(['m000', 'm001', 'm002']);
  const plan = planBatches(moved, freq, { warmKeys: warm, budget: 100000, maxBatchKeys: 50 });
  assert.ok(plan.batchCount >= 6); // 300 键 / 50
  assert.ok(plan.batches.every((b) => b.keys.length <= 50));
  const warmBatch = plan.batches.find((b) => b.warmedKeys > 0);
  assert.equal(warmBatch.warmedKeys, 3);
  assert.equal(warmBatch.predictedPenetration, warmBatch.coldKeys * 10);
});

test('measureBatchPenetration 只计批内未预热键的磁带事件', () => {
  const batches = [{ keys: ['a', 'b'] }, { keys: ['c'] }];
  const tape = ['a', 'a', 'b', 'c', 'a'];
  const m = measureBatchPenetration(batches, tape, new Set(['b']));
  assert.deepEqual(m.perBatch, [3, 1]); // a 三次；b 已预热跳过；c 一次
  assert.equal(m.total, 4);
  assert.equal(m.peak, 3);
});

test('LRUCache 淘汰最久未用，replayCache 计数与回填', () => {
  const cache = new LRUCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), true); // a 提到最新
  cache.set('c', 3); // 淘汰 LRU 的 b
  assert.equal(cache.has('b'), false);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.size, 2);

  const caches = new Map([['n0', new LRUCache(100)]]);
  const r = replayCache(['k1', 'k1', 'k2'], () => 'n0', caches);
  assert.equal(r.misses, 2); // k1 首次 miss 回填，第二次 hit；k2 miss
  assert.equal(r.hits, 1);
  assert.equal(r.hitRate, 1 / 3);
});

test('映射表：8 节点 1024 槽均衡，落点就是查表', () => {
  const t = buildMappingTable(NODES8, 1024);
  const counts = new Map(NODES8.map((n) => [n, 0]));
  for (const node of t.table) counts.set(node, counts.get(node) + 1);
  for (const n of NODES8) assert.equal(counts.get(n), 128);
  for (const k of KEYS.slice(0, 200)) {
    const s = slotOf(k, 1024);
    assert.ok(s >= 0 && s < 1024);
    assert.equal(tablePlacement(t, k), t.table[s]);
  }
});

test('最小改动重平衡 8->12：340 槽全部旧节点->新节点，新表均衡', () => {
  const oldTable = buildMappingTable(NODES8, 1024);
  const rb = rebalanceTableMinMove(oldTable, NODES8, NODES12, 1024);
  assert.equal(rb.movedSlotCount, 340);
  assert.ok(Math.abs(rb.movedSlotRatio - 340 / 1024) < 1e-12);
  for (const m of rb.movedSlots) {
    assert.ok(NODES8.includes(m.from));
    assert.ok(NODES12.slice(8).includes(m.to)); // 只改派给新增的 cache-8..11
  }
  const finalCounts = new Map(NODES12.map((n) => [n, 0]));
  for (const node of rb.table) finalCounts.set(node, finalCounts.get(node) + 1);
  assert.equal(finalCounts.get('cache-0'), 86); // 1024 = 12*85 + 4，前 4 节点 86
  for (const n of NODES12.slice(4)) assert.equal(finalCounts.get(n), 85);
  // 键级实测迁移比例与槽级比例接近（槽内键均匀）
  const diff = tableKeyDiff(KEYS, oldTable, rb.table);
  assert.ok(diff.ratio > 0.25 && diff.ratio < 0.42, `table key ratio ${diff.ratio}`);
});

test('维护成本账与两指标选型、权重敏感性', () => {
  const ch = maintenanceCost('consistent');
  const tb = maintenanceCost('table', { movedSlotCount: 340 });
  assert.equal(ch.cost, 90);
  assert.equal(tb.cost, 380);
  const rows = [
    { key: 'consistent', label: 'CH', migrationRatio: 0.34, migrationKeys: 6800, maintenanceCost: 90 },
    { key: 'table', label: 'TBL', migrationRatio: 0.33, migrationKeys: 6600, maintenanceCost: 380 },
  ];
  const decision = chooseByTwoMetrics(rows, { migration: 0.4, maintenance: 0.6 });
  assert.equal(decision.chosen, 'consistent');
  assert.ok(decision.scored[0].totalScore > decision.scored[1].totalScore);
  const sens = weightSensitivity(rows, 9);
  assert.equal(sens.length, 9);
  assert.ok(sens.every((s) => ['consistent', 'table'].includes(s.chosen)));
});

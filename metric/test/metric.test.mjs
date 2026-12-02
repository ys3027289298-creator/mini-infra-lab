
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCounter, createHistogram, createWindow,
  windowStart, dedupeKey, aggregateIncrements, aggregateSnapshots,
  spikeRatio, compareUploadStrategies,
} from '../src/metric.mjs';

test('计数累加', () => {
  const c = createCounter();
  c.inc(); c.inc(2);
  assert.equal(c.value, 3);
});
test('重置归零', () => {
  const c = createCounter();
  c.inc();
  c.reset();
  assert.equal(c.value, 0);
});

test('观测累加计数', () => {
  const h = createHistogram();
  h.observe(5); h.observe(200);
  assert.equal(h.count, 2);
});
test('均值', () => {
  const h = createHistogram();
  h.observe(10); h.observe(30);
  assert.equal(h.avg, 20);
});
test('全部落在对应桶', () => {
  const h = createHistogram([100]);
  h.observe(50);
  assert.equal(h.buckets()[0].n, 1);
});
test('超过最大桶不计入任何桶', () => {
  const h = createHistogram([10]);
  h.observe(1000);
  assert.equal(h.buckets()[0].n, 0);
  assert.equal(h.count, 1);
});
test('中位数落在合理区间', () => {
  const h = createHistogram([10, 20, 100]);
  for (let i = 0; i < 10; i++) h.observe(5);
  assert.ok(h.quantile(0.5) <= 10);
});
test('空直方图分位为 null', () => {
  assert.equal(createHistogram().quantile(0.5), null);
});
test('非法分位返回 null', () => {
  assert.equal(createHistogram().quantile(1.5), null);
});

test('窗口超限丢最旧', () => {
  const w = createWindow(3);
  [1, 2, 3, 4].forEach((v) => w.push(v));
  assert.deepEqual(w.values(), [2, 3, 4]);
});
test('窗口均值', () => {
  const w = createWindow(2);
  w.push(10); w.push(20);
  assert.equal(w.avg(), 15);
});
test('空窗口均值为 0', () => {
  assert.equal(createWindow().avg(), 0);
});

// ---- 多实例聚合 ----

test('时间窗对齐到固定起点', () => {
  assert.equal(windowStart(3000, 60000), 0);
  assert.equal(windowStart(55000, 60000), 0);
  assert.equal(windowStart(61000, 60000), 60000);
});
test('非法时间窗返回 null', () => {
  assert.equal(windowStart(NaN, 60000), null);
  assert.equal(windowStart(1000, 0), null);
});
test('去重键由实例、时间窗、序号组成', () => {
  assert.equal(dedupeKey({ instance: 'a', window: 0, seq: 7 }), 'a|0|7');
  assert.equal(dedupeKey({ instance: 'a' }), null);
});

test('增量上报累加到窗口总数', () => {
  const r = aggregateIncrements([
    { instance: 'a', at: 1000, seq: 1, value: 3 },
    { instance: 'b', at: 4000, seq: 1, value: 5 },
    { instance: 'a', at: 50000, seq: 2, value: 2 },
  ]);
  assert.equal(r.total, 10);
  assert.equal(r.windows.length, 1);
  assert.deepEqual(r.windows[0].perInstance, { a: 5, b: 5 });
});
test('不同时间窗各自成桶', () => {
  const r = aggregateIncrements([
    { instance: 'a', at: 1000, seq: 1, value: 1 },
    { instance: 'a', at: 61000, seq: 2, value: 1 },
  ]);
  assert.equal(r.windows.length, 2);
  assert.deepEqual(r.windows.map((w) => w.start), [0, 60000]);
});
test('重试的同一条上报只算一次', () => {
  const once = { instance: 'a', at: 1000, window: 0, seq: 1, value: 4 };
  const r = aggregateIncrements([once, { ...once }, { ...once }]);
  assert.equal(r.accepted, 1);
  assert.equal(r.total, 4);
  assert.deepEqual(r.duplicates, ['a|0|1', 'a|0|1']);
});
test('同一序号落在不同时间窗不算重复', () => {
  const r = aggregateIncrements([
    { instance: 'a', at: 1000, window: 0, seq: 1, value: 2 },
    { instance: 'a', at: 61000, window: 60000, seq: 1, value: 3 },
  ]);
  assert.equal(r.total, 5);
  assert.deepEqual(r.duplicates, []);
});
test('缺失序号的上报被拒，不参与聚合', () => {
  const r = aggregateIncrements([{ instance: 'a', at: 1000, value: 5 }]);
  assert.equal(r.ok, false);
  assert.equal(r.total, 0);
  assert.equal(r.invalid[0].reason, 'missing_seq');
});
test('负值被拒', () => {
  const r = aggregateIncrements([{ instance: 'a', at: 1000, seq: 1, value: -1 }]);
  assert.equal(r.ok, false);
  assert.equal(r.total, 0);
});
test('换顺序重算结果一致', () => {
  const a = [
    { instance: 'b', at: 2000, seq: 2, value: 1 },
    { instance: 'a', at: 1000, seq: 1, value: 2 },
    { instance: 'b', at: 1000, seq: 1, value: 3 },
  ];
  const forward = aggregateIncrements(a);
  const backward = aggregateIncrements([...a].reverse());
  assert.deepEqual(forward, backward);
});
test('默认每条上报计 1', () => {
  const r = aggregateIncrements([
    { instance: 'a', at: 1000, seq: 1 },
    { instance: 'a', at: 2000, seq: 2 },
  ]);
  assert.equal(r.windows[0].perInstance.a, 2);
});

test('首条快照只作基线不计增量', () => {
  const r = aggregateSnapshots([{ instance: 'a', at: 1000, window: 0, seq: 1, value: 100 }]);
  assert.equal(r.total, 0);
  assert.deepEqual(r.initials, [{ instance: 'a', at: 1000, window: 0, value: 100 }]);
  assert.deepEqual(r.finalSnapshots, { a: 100 });
});
test('快照上报按差值转增量', () => {
  const r = aggregateSnapshots([
    { instance: 'a', at: 1000, window: 0, seq: 1, value: 100 },
    { instance: 'a', at: 2000, window: 0, seq: 2, value: 140 },
  ]);
  assert.equal(r.windows[0].perInstance.a, 40);
  assert.deepEqual(r.restarts, []);
});
test('已知基线可接续，增量不丢', () => {
  const r = aggregateSnapshots(
    [{ instance: 'a', at: 2000, window: 0, seq: 1, value: 140 }],
    { baselines: { a: 100 } },
  );
  assert.equal(r.total, 40);
  assert.deepEqual(r.initials, []);
});
test('上报值比上次小就判为重启', () => {
  const r = aggregateSnapshots([
    { instance: 'a', at: 1000, window: 0, seq: 1, value: 100 },
    { instance: 'a', at: 2000, window: 0, seq: 2, value: 10 },
    { instance: 'a', at: 3000, window: 0, seq: 3, value: 30 },
  ]);
  // 100 是基线，重启后 10，再多 20
  assert.equal(r.windows[0].perInstance.a, 30);
  assert.deepEqual(r.restarts, [{ instance: 'a', at: 2000, window: 0, previous: 100, value: 10 }]);
});
test('重启不再让聚合值先掉后涨', () => {
  const reports = [
    { instance: 'a', at: 1000, window: 0, seq: 1, value: 100 },
    { instance: 'b', at: 1500, window: 0, seq: 1, value: 200 },
    { instance: 'a', at: 61000, window: 60000, seq: 2, value: 140 },
    { instance: 'b', at: 61500, window: 60000, seq: 2, value: 230 },
    { instance: 'a', at: 121000, window: 120000, seq: 3, value: 10 },
    { instance: 'b', at: 121500, window: 120000, seq: 3, value: 250 },
  ];
  const r = aggregateSnapshots(reports);
  assert.deepEqual(r.windows.map((w) => w.total), [0, 70, 30]);
  // 老办法取各实例最新快照相加：370 -> 260，重启让曲线凭空掉 110
  assert.equal(r.restarts.length, 1);
  assert.notEqual(r.windows[2].total, 260);
});
test('快照重放两次结果一致，可用 finalSnapshots 接续', () => {
  const first = [
    { instance: 'a', at: 1000, window: 0, seq: 1, value: 100 },
    { instance: 'a', at: 61000, window: 60000, seq: 2, value: 150 },
  ];
  const second = [
    { instance: 'a', at: 121000, window: 120000, seq: 3, value: 190 },
  ];
  const part1 = aggregateSnapshots(first);
  const part2 = aggregateSnapshots(second, { baselines: part1.finalSnapshots });
  const all = aggregateSnapshots([...first, ...second]);
  assert.equal(part1.total + part2.total, all.total);
  assert.equal(all.total, 90);
  assert.deepEqual(all.restarts, []);
});
test('快照重试按去重键只认一次', () => {
  const once = { instance: 'a', at: 1000, window: 0, seq: 1, value: 100 };
  const r = aggregateSnapshots([once, { ...once }]);
  assert.equal(r.accepted, 1);
  assert.equal(r.total, 0);
});
test('快照缺少 value 被拒', () => {
  const r = aggregateSnapshots([{ instance: 'a', at: 1000, seq: 1 }]);
  assert.equal(r.ok, false);
  assert.equal(r.invalid[0].reason, 'missing_value');
});

test('尖峰高度等于历史累积除以窗口均值', () => {
  assert.equal(spikeRatio(7200, 2400), 3);
});
test('尖峰公式对无效输入返回 null', () => {
  assert.equal(spikeRatio(7200, 0), null);
  assert.equal(spikeRatio(-1, 100), null);
});

test('按带宽优先选局部聚合', () => {
  const r = compareUploadStrategies({ instances: 10, eventsPerInstance: 1000, windows: 60 });
  assert.equal(r.pick, 'local');
  assert.equal(typeof r.local.bytes, 'number');
  assert.equal(r.local.replayable, false);
  assert.equal(r.raw.replayable, true);
});
test('按可回溯优先选全量上传', () => {
  const r = compareUploadStrategies({ instances: 10, eventsPerInstance: 1000, windows: 60, prefer: 'replay' });
  assert.equal(r.pick, 'raw');
  assert.equal(r.ranked[0].name, 'raw');
});
test('带宽占用可算且局部聚合更省', () => {
  const r = compareUploadStrategies({ instances: 10, eventsPerInstance: 1000, windows: 60 });
  assert.equal(r.local.bytes, 10 * 60 * 40);
  assert.equal(r.raw.bytes, 10 * 1000 * 32);
  assert.ok(r.local.bytes < r.raw.bytes);
});
test('非法规模返回 null', () => {
  assert.equal(compareUploadStrategies({ instances: -1 }), null);
});

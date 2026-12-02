
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBulkhead, groupWalls, withSlot, bulkheadSize, planGroupedWalls, isolationGroups } from '../src/bulkhead.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('执行任务', async () => {
  const b = createBulkhead({ limit: 1 });
  assert.equal(await b.submit(async () => 42), 42);
});
test('并发不超过上限', async () => {
  const b = createBulkhead({ limit: 2, queueLimit: 5 });
  let peak = 0;
  const job = async () => { peak = Math.max(peak, b.stats.running); await wait(10); return 1; };
  await Promise.all([b.submit(job), b.submit(job), b.submit(job)]);
  assert.ok(peak <= 2);
});
test('超队列被拒绝', async () => {
  const b = createBulkhead({ limit: 1, queueLimit: 0 });
  const slow = () => wait(50);
  const p1 = b.submit(slow);
  await assert.rejects(() => b.submit(slow), /bulkhead_full/);
  await p1;
});
test('完成后槽位释放', async () => {
  const b = createBulkhead({ limit: 1 });
  await b.submit(async () => 1);
  assert.equal(b.stats.running, 0);
});

test('按依赖分组', () => {
  const m = groupWalls(['a', 'b', 'a'], 1);
  assert.equal(m.size, 2);
});
test('各组独立', async () => {
  const m = groupWalls(['a', 'b'], 1);
  const [x, y] = await Promise.all([m.get('a').submit(async () => 1), m.get('b').submit(async () => 2)]);
  assert.deepEqual([x, y], [1, 2]);
});

test('正常不超时', async () => {
  const b = createBulkhead({ limit: 1 });
  assert.equal(await withSlot(b, async () => 7, 100), 7);
});
test('超时抛错', async () => {
  const b = createBulkhead({ limit: 1 });
  await assert.rejects(() => withSlot(b, () => new Promise(() => {}), 10), /timeout/);
});

test('舱壁尺寸按 P99 与目标 QPS 估', () => {
  // 200ms × 20 QPS = 4 并发，留 1.2 倍余量取整到 5
  assert.equal(bulkheadSize({ p99Ms: 200, targetQps: 20 }), 5);
});
test('慢下游拿到的槽位更多', () => {
  const fast = bulkheadSize({ p99Ms: 50, targetQps: 20 });
  const slow = bulkheadSize({ p99Ms: 200, targetQps: 20 });
  assert.ok(slow > fast);
});
test('流量大舱壁也大', () => {
  const low = bulkheadSize({ p99Ms: 100, targetQps: 10 });
  const high = bulkheadSize({ p99Ms: 100, targetQps: 50 });
  assert.ok(high > low);
});
test('参数非法返回 null', () => {
  assert.equal(bulkheadSize({ p99Ms: 0, targetQps: 10 }), null);
});
test('最小尺寸为 1', () => {
  assert.equal(bulkheadSize({ p99Ms: 1, targetQps: 1, headroom: 1 }), 1);
});

test('按下游分组给尺寸', () => {
  const plan = planGroupedWalls([
    { name: 'rec', p99Ms: 2000, targetQps: 10 },
    { name: 'stock', p99Ms: 50, targetQps: 10 },
  ]);
  assert.ok(plan.get('rec') > plan.get('stock'));
});
test('同名下游取较大尺寸', () => {
  const plan = planGroupedWalls([
    { name: 'rec', p99Ms: 100, targetQps: 10 },
    { name: 'rec', p99Ms: 400, targetQps: 10 },
  ]);
  assert.equal(plan.size, 1);
  assert.ok(plan.get('rec') >= 5);
});
test('非法下游被跳过', () => {
  const plan = planGroupedWalls([{ name: 'x', p99Ms: 0, targetQps: 10 }, { name: 'y', p99Ms: 100, targetQps: 10 }]);
  assert.equal(plan.size, 1);
});
test('隔离粒度输出组列表', () => {
  const groups = isolationGroups([
    { name: 'rec', p99Ms: 200, targetQps: 10 },
    { name: 'stock', p99Ms: 50, targetQps: 10 },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, 'rec');
});

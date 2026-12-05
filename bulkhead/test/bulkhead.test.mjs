
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBulkhead, groupWalls, withSlot } from '../src/bulkhead.mjs';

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

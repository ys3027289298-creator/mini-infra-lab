
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  queueCapacity,
  etaSec,
  maxMemoryBytes,
  queuePrompt,
  fullPrompt,
  createBoundedQueue,
  expireWaiting,
} from '../src/queue.mjs';

test('队列容量 = 最大等待时间 × 处理速率', () => {
  assert.equal(queueCapacity({ maxWaitSec: 30, ratePerSec: 1000 }), 30_000);
  // 非整数结果向上取整，保证最后一个排队者的等待也不超预算
  assert.equal(queueCapacity({ maxWaitSec: 0.1, ratePerSec: 33 }), Math.ceil(3.3));
});

test('容量参数非法抛错', () => {
  assert.throws(() => queueCapacity({ maxWaitSec: 0, ratePerSec: 10 }), /maxWaitSec/);
  assert.throws(() => queueCapacity({ maxWaitSec: 10, ratePerSec: 0 }), /ratePerSec/);
});

test('ETA 按位置/速率', () => {
  assert.equal(etaSec({ position: 100, ratePerSec: 1000 }), 0.1);
  assert.throws(() => etaSec({ position: 0, ratePerSec: 10 }), /position/);
});

test('内存上界随容量与单项字节数', () => {
  assert.equal(maxMemoryBytes({ capacity: 30_000, itemBytes: 256 }), 7_680_000);
  assert.throws(() => maxMemoryBytes({ capacity: 10, itemBytes: -1 }), /itemBytes/);
});

test('排队提示含前方人数与预计秒数', () => {
  const p = queuePrompt({ position: 1501, ratePerSec: 1000 });
  assert.equal(p.code, 'queued');
  assert.equal(p.retryAfterSec, 2); // ceil(1.501)
  assert.match(p.message, /前面还有 1500 人/);
  assert.match(p.message, /预计等待约 2 秒/);
});

test('满队提示给 503 与稍后重试', () => {
  const p = fullPrompt();
  assert.equal(p.code, 'queue_full');
  assert.equal(p.status, 503);
  assert.match(p.message, /稍后再试/);
});

test('有界队列：容量内入队给位置和 ETA，超容量拒绝', () => {
  const q = createBoundedQueue({ capacity: 3, ratePerSec: 10, now: () => 1000 });
  const a = q.enqueue('u1');
  assert.equal(a.accepted, true);
  assert.equal(a.position, 1);
  assert.equal(a.etaSec, 0.1);
  q.enqueue('u2');
  q.enqueue('u3');
  assert.equal(q.length, 3);
  const full = q.enqueue('u4');
  assert.deepEqual(full, { accepted: false, reason: 'queue_full', capacity: 3, length: 3 });
});

test('FIFO 出队顺序', () => {
  const q = createBoundedQueue({ capacity: 5, ratePerSec: 10 });
  q.enqueue('a');
  q.enqueue('b');
  q.enqueue('c');
  assert.equal(q.dequeue().id, 'a');
  assert.equal(q.dequeue().id, 'b');
  assert.equal(q.dequeue().id, 'c');
  assert.equal(q.dequeue(), null);
  assert.equal(q.servedCount, 3);
});

test('drain 按经过时间 × 速率处理，不足一个不计', () => {
  const q = createBoundedQueue({ capacity: 100, ratePerSec: 10 });
  for (let i = 0; i < 25; i++) q.enqueue(`u${i}`);
  const r = q.drain(1.5); // 1.5s × 10 = 15 个
  assert.equal(r.served, 15);
  assert.equal(r.remaining, 10);
  assert.equal(q.length, 10);
  const r2 = q.drain(10);
  assert.equal(r2.served, 10);
  assert.equal(q.length, 0);
});

test('stats 利用率', () => {
  const q = createBoundedQueue({ capacity: 4, ratePerSec: 1 });
  q.enqueue('a');
  q.enqueue('b');
  assert.deepEqual(q.stats(), { length: 2, capacity: 4, served: 0, utilization: 0.5 });
});

test('最老请求等待时长与超时清队', () => {
  let t = 0;
  const q = createBoundedQueue({ capacity: 10, ratePerSec: 1, now: () => t });
  t = 0;
  q.enqueue('old');
  t = 5000;
  q.enqueue('new');
  assert.equal(q.oldestWaitMs(6000), 6000); // old 入队于 0
  const r = expireWaiting(q, 3000, 6000);
  // old 已等 6000 超时被清；new 入队于 5000，到 6000 只等 1000，保留
  assert.equal(r.expired, 1);
  assert.equal(r.remaining, 1);
  assert.equal(q.dequeue().id, 'new');
});

test('容量配置非法直接抛错', () => {
  assert.throws(() => createBoundedQueue({ capacity: 0, ratePerSec: 1 }), /capacity/);
  assert.throws(() => createBoundedQueue({ capacity: 1, ratePerSec: 0 }), /ratePerSec/);
});

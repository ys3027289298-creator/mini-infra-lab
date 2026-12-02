
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTopic, createDeduper } from '../src/mq.mjs';

test('同 key 落同一分区', () => {
  const t = createTopic();
  assert.equal(t.publish('k', 1).partition, t.publish('k', 2).partition);
});
test('分区数生效', () => {
  const t = createTopic({ partitions: 4 });
  const p = t.publish('x', 1).partition;
  assert.ok(p >= 0 && p < 4);
});
test('offset 递增', () => {
  const t = createTopic({ partitions: 1 });
  assert.equal(t.publish('a', 1).offset, 0);
  assert.equal(t.publish('a', 2).offset, 1);
});
test('拉取从位点开始', () => {
  const t = createTopic({ partitions: 1 });
  t.publish('a', 1); t.publish('a', 2);
  const r = t.fetch('g', 0, 1);
  assert.deepEqual(r.messages, [1]);
  assert.equal(r.next, 1);
});
test('提交位点后不重复拉', () => {
  const t = createTopic({ partitions: 1 });
  t.publish('a', 1); t.publish('a', 2);
  t.commit('g', 0, 1);
  assert.deepEqual(t.fetch('g', 0, 10).messages, [2]);
});
test('不同消费组互不影响', () => {
  const t = createTopic({ partitions: 1 });
  t.publish('a', 1);
  t.commit('g1', 0, 1);
  assert.equal(t.fetch('g2', 0, 10).messages.length, 1);
});

test('首次收到为真', () => {
  assert.equal(createDeduper().first('m1'), true);
});
test('重复收到为假', () => {
  const d = createDeduper();
  d.first('m1');
  assert.equal(d.first('m1'), false);
});
test('超容量淘汰最旧', () => {
  const d = createDeduper(2);
  d.first('a'); d.first('b'); d.first('c');
  assert.equal(d.size, 2);
  assert.equal(d.first('a'), true);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCounter, createHistogram, createWindow } from '../src/metric.mjs';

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

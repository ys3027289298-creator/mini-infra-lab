
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offset, jitter, monotonic, clamp } from '../src/timesync.mjs';

test('远端快于本地为正', () => {
  assert.equal(offset(100, 150).ms, 50);
});
test('远端慢为负', () => {
  assert.equal(offset(150, 100).ms, -50);
});
test('相同为零', () => {
  assert.equal(offset(100, 100).ms, 0);
});
test('单点无抖动', () => {
  assert.equal(jitter([10]).ms, 0);
});
test('相同样本抖动为零', () => {
  assert.equal(jitter([5, 5, 5]).ms, 0);
});
test('波动大抖动大', () => {
  assert.ok(jitter([0, 100]).ms > jitter([10, 12]).ms);
});
test('回拨能检出', () => {
  assert.equal(monotonic(100, 50).backwards, true);
});
test('前进不算回拨', () => {
  assert.equal(monotonic(100, 150).backwards, false);
});
test('小幅度直接应用', () => {
  assert.equal(clamp(50).apply, 50);
});
test('大幅度被夹住', () => {
  assert.equal(clamp(5000).apply, 1000);
});
test('夹住有标记', () => {
  assert.equal(clamp(-5000).clamped, true);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delay, jitter, reset, tooLong } from '../src/backoff.mjs';

test('首次等待等于基数', () => {
  assert.equal(delay(0), 100);
});
test('每次翻倍', () => {
  assert.equal(delay(2), 400);
});
test('不超过上限', () => {
  assert.equal(delay(20, { maxMs: 1000 }), 1000);
});
test('抖动在范围内', () => {
  const v = jitter(1000, () => 0.5);
  assert.ok(v >= 0 && v < 1000);
});
test('抖动下界为零', () => {
  assert.equal(jitter(1000, () => 0), 0);
});
test('重置清零', () => {
  assert.equal(reset({ attempts: 5 }).attempts, 0);
});
test('等待过长被标记', () => {
  assert.equal(tooLong(99999).tooLong, true);
});
test('等待正常不标记', () => {
  assert.equal(tooLong(100).tooLong, false);
});

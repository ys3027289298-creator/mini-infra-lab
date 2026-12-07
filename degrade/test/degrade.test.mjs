
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { level, shouldDisable, fallback, recover } from '../src/degrade.mjs';

test('高负载全降级', () => {
  assert.equal(level(0.9), 'full');
});
test('中负载部分降级', () => {
  assert.equal(level(0.6), 'partial');
});
test('低负载不降级', () => {
  assert.equal(level(0.1), 'none');
});
test('全降级关掉高成本功能', () => {
  assert.equal(shouldDisable({ cost: 2 }, 'full').disable, true);
});
test('部分降级不关高成本功能', () => {
  assert.equal(shouldDisable({ cost: 2 }, 'partial').disable, false);
});
test('不降级时原样返回', () => {
  assert.equal(fallback({ value: 1 }, 'none').value, 1);
});
test('降级时用缓存值', () => {
  assert.equal(fallback({ cached: 9 }, 'partial').value, 9);
});
test('降到最低后恢复一级', () => {
  assert.equal(recover('full'), 'partial');
});
test('已恢复不再变', () => {
  assert.equal(recover('none'), 'none');
});

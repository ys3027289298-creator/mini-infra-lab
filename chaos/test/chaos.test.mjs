
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldInject, blastRadius, withinWindow, createExperiment } from '../src/chaos.mjs';

test('比例 0 不注入', () => {
  assert.equal(shouldInject({ rate: 0 }), false);
});
test('比例 1 一定注入', () => {
  assert.equal(shouldInject({ rate: 1 }), true);
});
test('未命中目标不注入', () => {
  assert.equal(shouldInject({ rate: 1, targetMatched: false }), false);
});
test('随机值小于比例则注入', () => {
  assert.equal(shouldInject({ rate: 0.5, rand: () => 0.3 }), true);
});
test('随机值大于比例不注入', () => {
  assert.equal(shouldInject({ rate: 0.5, rand: () => 0.7 }), false);
});

test('影响面计算', () => {
  assert.equal(blastRadius(100, 0.2).affected, 20);
});
test('影响面过大告警', () => {
  assert.equal(blastRadius(1000, 0.5, { maxAbsolute: 10 }).tooBig, true);
});
test('小范围不告警', () => {
  assert.equal(blastRadius(10, 0.1, { maxAbsolute: 10 }).tooBig, false);
});

test('窗口内', () => {
  assert.equal(withinWindow(0, 500, 1000), true);
});
test('超窗口', () => {
  assert.equal(withinWindow(0, 2000, 1000), false);
});

test('开始后处于激活', () => {
  const e = createExperiment({ id: 'x', rate: 0.1, targets: ['a'] });
  e.start();
  assert.equal(e.active, true);
});
test('停止后恢复', () => {
  const e = createExperiment({ id: 'x', rate: 0.1, targets: ['a', 'b'] });
  e.start();
  assert.equal(e.stop().restored, 2);
  assert.equal(e.active, false);
});
test('重复停止被拒', () => {
  const e = createExperiment({ id: 'x', rate: 0, targets: [] });
  assert.equal(e.stop().reason, 'not_active');
});
test('描述不含运行时状态', () => {
  const e = createExperiment({ id: 'x', rate: 0.1, targets: ['a'] });
  assert.deepEqual(e.describe(), { id: 'x', rate: 0.1, targets: ['a'] });
});

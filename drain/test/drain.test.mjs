
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextState, drained, extend } from '../src/drain.mjs';

test('收到停止信号进入排空', () => {
  assert.equal(nextState('serving', 'shutdown').state, 'draining');
});
test('排空时不再接新请求', () => {
  assert.equal(nextState('serving', 'shutdown').acceptNew, false);
});
test('在途归零后停止', () => {
  assert.equal(nextState('draining', 'inflight_zero').state, 'stopped');
});
test('超时强杀记录在途数', () => {
  assert.equal(nextState('draining', 'timeout', { inflight: 3 }).inflight, 3);
});
test('无关事件不改状态', () => {
  assert.equal(nextState('serving', 'x').state, 'serving');
});
test('无在途算排空', () => {
  assert.equal(drained({}).drained, true);
});
test('有请求未排空', () => {
  assert.equal(drained({ requests: 1 }).drained, false);
});
test('长连接也算在途', () => {
  assert.equal(drained({ streams: 2 }).drained, false);
});
test('未到超时继续等', () => {
  assert.equal(extend(1000, { maxWaitMs: 30000 }).action, 'wait');
});
test('超时可以延长一次', () => {
  assert.equal(extend(40000, { maxWaitMs: 30000 }).action, 'extend');
});
test('延长次数用完强杀', () => {
  assert.equal(extend(40000, { maxWaitMs: 30000, extended: 1 }).action, 'force');
});

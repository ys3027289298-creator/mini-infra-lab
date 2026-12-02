
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inject, extract, childContext, validateChain } from '../src/trace.mjs';

test('注入头', () => {
  const h = inject({ traceId: 't1', spanId: 's1' });
  assert.equal(h['trace-id'], 't1');
  assert.equal(h['span-id'], 's1');
});
test('有父 span 时带上', () => {
  const h = inject({ traceId: 't', spanId: 's', parentSpanId: 'p' });
  assert.equal(h['parent-span-id'], 'p');
});
test('采样标记转字符串', () => {
  assert.equal(inject({ traceId: 't', spanId: 's', sampled: false }).sampled, 'false');
});

test('提取上下文', () => {
  const c = extract({ 'trace-id': 't', 'span-id': 's' });
  assert.equal(c.traceId, 't');
});
test('缺头返回 null', () => {
  assert.equal(extract({}), null);
});
test('采样默认 true', () => {
  assert.equal(extract({ 'trace-id': 't', 'span-id': 's' }).sampled, true);
});
test('采样 false 能识别', () => {
  assert.equal(extract({ 'trace-id': 't', 'span-id': 's', sampled: 'false' }).sampled, false);
});

const parent = { traceId: 't', spanId: 's1', sampled: false };
test('子上下文继承 trace', () => {
  assert.equal(childContext(parent, 's2').traceId, 't');
});
test('父 span 指向上一级', () => {
  assert.equal(childContext(parent, 's2').parentSpanId, 's1');
});
test('采样继承', () => {
  assert.equal(childContext(parent, 's2').sampled, false);
});
test('强制采样可覆盖', () => {
  assert.equal(childContext(parent, 's2', { forceSample: true }).sampled, true);
});

test('完整链路通过', () => {
  const r = validateChain([
    { spanId: 'a', parentSpanId: null },
    { spanId: 'b', parentSpanId: 'a' },
  ]);
  assert.equal(r.ok, true);
});
test('断链被指出', () => {
  const r = validateChain([{ spanId: 'b', parentSpanId: 'missing' }]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.broken, ['b']);
});

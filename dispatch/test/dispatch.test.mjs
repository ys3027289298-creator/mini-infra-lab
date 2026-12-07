
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { match, pick, fallback, revert } from '../src/dispatch.mjs';

test('前缀匹配', () => {
  assert.equal(match([{ path: '/a', target: 'x' }], '/a/b').target, 'x');
});
test('精确匹配只认全等', () => {
  assert.equal(match([{ path: '/a', target: 'x', exact: true }], '/a/b').ok, false);
});
test('精确匹配全等通过', () => {
  assert.equal(match([{ path: '/a', target: 'x', exact: true }], '/a').ok, true);
});
test('长路径优先', () => {
  assert.equal(match([{ path: '/a', target: 'x' }, { path: '/a/b', target: 'y' }], '/a/b').target, 'y');
});
test('无匹配报错', () => {
  assert.equal(match([], '/a').reason, 'no_match');
});
test('优先级高的在前', () => {
  assert.equal(pick([{ path: '/a', priority: 1 }, { path: '/b', priority: 5 }])[0].path, '/b');
});
test('同优先级按长度', () => {
  assert.equal(pick([{ path: '/a' }, { path: '/abcd' }])[0].path, '/abcd');
});
test('无匹配走兜底', () => {
  assert.equal(fallback([], '/a', 'def').target, 'def');
});
test('有匹配用匹配', () => {
  assert.equal(fallback([{ path: '/a', target: 'x' }], '/a', 'def').target, 'x');
});
test('回退到健康的', () => {
  assert.equal(revert(['a', 'b'], ['b']).target, 'b');
});
test('全不健康返回空', () => {
  assert.equal(revert(['a'], []).ok, false);
});

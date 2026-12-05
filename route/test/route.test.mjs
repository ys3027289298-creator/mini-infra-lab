
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, match, specificity, sortBySpecificity, rewrite } from '../src/route.mjs';

test('编译提取变量名', () => {
  assert.deepEqual(compile('/u/:id').keys, ['id']);
});
test('字面量匹配', () => {
  assert.ok(match(['/a/b'], '/a/b'));
});
test('字面量不匹配', () => {
  assert.equal(match(['/a/b'], '/a/c'), null);
});
test('变量匹配并提取', () => {
  assert.equal(match(['/u/:id'], '/u/42').params.id, '42');
});
test('变量不解码斜杠', () => {
  assert.equal(match(['/u/:id'], '/u/a/b'), null);
});
test('通配匹配任意尾部', () => {
  assert.ok(match(['/s/*'], '/s/a/b/c'));
});
test('优先更具体的规则', () => {
  const rules = sortBySpecificity(['/u/:id', '/u/me']);
  assert.equal(match(rules, '/u/me').rule, '/u/me');
});
test('具体度按字面量算', () => {
  assert.ok(specificity('/a/b').score > specificity('/a/:x').score);
});
test('通配降低具体度', () => {
  assert.ok(specificity('/a/:x').score > specificity('/a/*').score);
});
test('重写替换变量', () => {
  assert.equal(rewrite('/v2/u/:id', { id: '9' }), '/v2/u/9');
});
test('重写时缺变量保留原样', () => {
  assert.equal(rewrite('/u/:id', {}), '/u/:id');
});
test('空路径不匹配', () => {
  assert.equal(match(['/a'], ''), null);
});

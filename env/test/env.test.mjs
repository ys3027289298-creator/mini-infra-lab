
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envName, mergeVars, diffEnv, auditVars } from '../src/env.mjs';

test('环境命名', () => {
  assert.equal(envName('shop', 'dev'), 'shop-dev');
});
test('非法层级返回 null', () => {
  assert.equal(envName('shop', 'test'), null);
});

test('基础变量生效', () => {
  const v = mergeVars({ base: { a: 1 } }, { tier: 'dev' });
  assert.equal(v.a, 1);
});
test('层级覆盖基础', () => {
  const v = mergeVars({ base: { a: 1 }, dev: { a: 2 } }, { tier: 'dev' });
  assert.equal(v.a, 2);
});
test('敏感变量不进低环境', () => {
  const v = mergeVars({ base: {}, dev: { k: 'x' }, secret: { k: true } }, { tier: 'dev' });
  assert.equal(v.k, undefined);
});
test('敏感变量可进生产', () => {
  const v = mergeVars({ base: {}, prod: { k: 'x' }, secret: { k: true } }, { tier: 'prod' });
  assert.equal(v.k, 'x');
});

test('找差异键', () => {
  const d = diffEnv({ a: 1, b: 2 }, { a: 1, b: 3 });
  assert.deepEqual(d.map((x) => x.key), ['b']);
});
test('无差异返回空', () => {
  assert.deepEqual(diffEnv({ a: 1 }, { a: 1 }), []);
});
test('只在一边出现也算差异', () => {
  assert.equal(diffEnv({ a: 1 }, {}).length, 1);
});

test('敏感变量内联要报错', () => {
  assert.equal(auditVars({ db: 'x' }, { secrets: ['db'] }).ok, false);
});
test('无敏感变量通过', () => {
  assert.equal(auditVars({ n: 'x' }, { secrets: ['db'] }).ok, true);
});

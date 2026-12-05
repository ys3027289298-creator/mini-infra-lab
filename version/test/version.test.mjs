
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, negotiate, deprecation, windowOk, cacheKey } from '../src/version.mjs';

const DAY = 86400000;
test('解析主版本', () => {
  assert.deepEqual(parse('v2'), { major: 2, minor: 0 });
});
test('解析主次版本', () => {
  assert.deepEqual(parse('1.5'), { major: 1, minor: 5 });
});
test('非法版本', () => {
  assert.equal(parse('x'), null);
});
test('正常协商', () => {
  assert.equal(negotiate('v2', { min: 1, max: 3 }).version, 2);
});
test('太高则降到最高', () => {
  const r = negotiate('v9', { min: 1, max: 3 });
  assert.equal(r.version, 3);
  assert.equal(r.downgraded, true);
});
test('太低则拒绝', () => {
  assert.equal(negotiate('v0', { min: 1, max: 3 }).reason, 'too_old');
});
test('非法版本拒绝', () => {
  assert.equal(negotiate('abc', { min: 1, max: 3 }).reason, 'bad_version');
});
test('未弃用正常', () => {
  assert.equal(deprecation({}).status, 200);
});
test('弃用窗口内给警告', () => {
  const d = deprecation({ deprecatedAt: 0, sunsetAt: 10 * DAY }, DAY);
  assert.equal(d.warning, true);
});
test('过了日落时间返回 410', () => {
  assert.equal(deprecation({ deprecatedAt: 0, sunsetAt: DAY }, 2 * DAY).status, 410);
});
test('窗口内剩余天数', () => {
  const d = deprecation({ deprecatedAt: 0, sunsetAt: 10 * DAY }, DAY);
  assert.equal(d.daysLeft, 9);
});
test('未设日落时间视为可以下线', () => {
  assert.equal(windowOk({ sunsetAt: null }, 0).ok, true);
});
test('还在宽限期内不可下线', () => {
  assert.equal(windowOk({ sunsetAt: 100, lastUsedAt: 0 }, 10, { graceDays: 30 }).ok, false);
});
test('过了宽限期可下线', () => {
  assert.equal(windowOk({ sunsetAt: 100, lastUsedAt: 0 }, 31 * DAY).ok, true);
});
test('版本在路径上', () => {
  assert.equal(cacheKey('/api', 2, 'path'), '/api/2');
});
test('版本在头里', () => {
  assert.equal(cacheKey('/api', 2, 'header'), '/api|v2');
});
test('版本在查询串', () => {
  assert.equal(cacheKey('/api', 2, 'query'), '/api?v=2');
});

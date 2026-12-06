
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parse, negotiate, defaultVersion, deprecation, windowOk,
  versionsToCover, rankPlacements, cacheKey, cacheKeyFor,
} from '../src/version.mjs';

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

// 默认版本：不带版本号说明客户端一定是最老的，默认值由最低维护版本定
test('缺省版本等于最低支持版本', () => {
  const r = negotiate(undefined, { min: 1, max: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.version, 1);
  assert.equal(r.defaulted, true);
});
test('空串也要当缺省而不是坏版本', () => {
  assert.equal(negotiate('', { min: 2, max: 3 }).version, 2);
});
test('defaultVersion 取最低维护版本', () => {
  assert.equal(defaultVersion({ min: 2 }), 2);
});
test('默认版本离最低版不超过两成误差', () => {
  const min = 2, def = defaultVersion({ min });
  assert.ok(Math.abs(def - min) / min <= 0.2);
});

// 容错：不认识的版本号按「小于它的最大已知版本」处理，即向下兼容
test('整数版本里的 1.5 向下取到 1', () => {
  const r = negotiate('1.5', { min: 1, max: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.version, 1);
  assert.equal(r.floored, true);
});
test('已知集合里的次版本能精确命中', () => {
  const r = negotiate('2.4', { min: 1, max: 3, known: ['1', '2', '2.4', '3'] });
  assert.equal(r.version, 2);
  assert.equal(r.floored, undefined);
});
test('低于最低已知版本时按 too_old 拒绝', () => {
  const r = negotiate('1.2', { min: 2, max: 3 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'too_old');
});
test('容错依据是大小关系单调：所有未知版本都被夹在相邻已知版本之间', () => {
  const known = ['1', '2', '3'];
  const r = negotiate('2.7', { min: 1, max: 3, known });
  assert.equal(r.version, 2);
  const key = (s) => { const p = parse(s); return p.major * 100 + p.minor; };
  assert.ok(key('2') < key('2.7') && key('2.7') < key('3'));
});

// 弃用与窗口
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

// 兼容的版本数：升级近似按半衰期衰减，覆盖到九成即可
test('覆盖九成用户约 3.32 个半衰期', () => {
  const n = versionsToCover({ coverage: 0.9 });
  assert.ok(Math.abs(n - 3.32) <= 0.01);
});
test('发布间隔越短要兼容的版本越多', () => {
  const slow = versionsToCover({ halfLifeDays: 30, releaseIntervalDays: 30 });
  const fast = versionsToCover({ halfLifeDays: 30, releaseIntervalDays: 7 });
  assert.ok(fast > slow);
});
test('参数非法返回 -1', () => {
  assert.equal(versionsToCover({ coverage: 1 }), -1);
});

// 版本号放哪里：按改造成本与可见性两项排序，结果稳定
test('成本优先选择', () => {
  const r = rankPlacements([
    { name: 'header', cost: 3, visibility: 2 },
    { name: 'path', cost: 6, visibility: 5 },
  ]);
  assert.equal(r.chosen, 'header');
});
test('同成本时可见性高的先选', () => {
  const r = rankPlacements([
    { name: 'header', cost: 3, visibility: 2 },
    { name: 'path', cost: 3, visibility: 5 },
  ]);
  assert.equal(r.chosen, 'path');
});
test('两项完全相同按名字定序，避免随机', () => {
  const a = rankPlacements([{ name: 'b', cost: 1, visibility: 1 }, { name: 'a', cost: 1, visibility: 1 }]);
  const b = rankPlacements([{ name: 'a', cost: 1, visibility: 1 }, { name: 'b', cost: 1, visibility: 1 }]);
  assert.equal(a.chosen, 'a');
  assert.equal(b.chosen, 'a');
});

// 缓存键必须带版本，否则老客户端会命中新格式
test('版本在路径上', () => {
  assert.equal(cacheKey('/api', 2, 'path'), '/api/2');
});
test('版本在头里', () => {
  assert.equal(cacheKey('/api', 2, 'header'), '/api|v2');
});
test('版本在查询串', () => {
  assert.equal(cacheKey('/api', 2, 'query'), '/api?v=2');
});
test('缺省位置也带版本，而不是裸键', () => {
  assert.equal(cacheKey('/api', 2), '/api|v2');
});
test('没有版本宁可不缓存', () => {
  assert.equal(cacheKey('/api', null), null);
});
test('不同版本得到不同的缓存键', () => {
  const keys = [1, 2, 3].map((v) => cacheKeyFor('/api', `v${v}`, { min: 1, max: 3 }));
  assert.equal(new Set(keys).size, 3);
});
test('缓存维度误差不超过两成：键数与支持版本数一致', () => {
  const support = [1, 2, 3, 4];
  const keys = support.map((v) => cacheKeyFor('/api', `v${v}`, { min: 1, max: 4 }));
  const diff = Math.abs(keys.length - support.length) / support.length;
  assert.ok(diff <= 0.2);
});
test('缺省请求也落进最低版的缓存维度', () => {
  assert.equal(cacheKeyFor('/api', undefined, { min: 2, max: 3 }), '/api|v2');
});

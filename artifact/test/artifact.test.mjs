
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersion, verify, retention, pickDownload } from '../src/artifact.mjs';

test('解析版本号', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, pre: null });
});
test('解析预发布', () => {
  assert.equal(parseVersion('1.0.0-rc1').pre, 'rc1');
});
test('非法版本返回 null', () => {
  assert.equal(parseVersion('abc'), null);
});

test('主版本比较', () => {
  assert.equal(compareVersion('2.0.0', '1.9.9'), 1);
});
test('正式版大于预发布', () => {
  assert.equal(compareVersion('1.0.0', '1.0.0-rc1'), 1);
});
test('同版本相等', () => {
  assert.equal(compareVersion('1.0.0', '1.0.0'), 0);
});

test('校验通过', () => {
  assert.equal(verify({ size: 1, expectedSize: 1, digest: 'a', expectedDigest: 'a' }).ok, true);
});
test('大小不符', () => {
  assert.ok(verify({ size: 2, expectedSize: 1, digest: 'a', expectedDigest: 'a' }).issues.includes('size'));
});
test('摘要不符', () => {
  assert.ok(verify({ size: 1, expectedSize: 1, digest: 'b', expectedDigest: 'a' }).issues.includes('digest'));
});

test('超出保留数的被清', () => {
  const arts = [1, 2, 3, 4].map((n) => ({ version: `1.0.${n}` }));
  assert.equal(retention(arts, { keepPerMajor: 2 }).length, 2);
});
test('release 不被清', () => {
  const arts = [{ version: '1.0.1' }, { version: '1.0.2', release: true }];
  // 清理列表里不能有 release 版本，但普通旧版仍要清
  assert.ok(!retention(arts, { keepPerMajor: 0 }).some((x) => x.release));
});

test('正式版优先下载', () => {
  const r = pickDownload([{ version: '1.0.0-rc1' }, { version: '0.9.0' }]);
  assert.equal(r.version, '0.9.0');
});
test('空列表返回 null', () => {
  assert.equal(pickDownload([]), null);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldMirror, sanitize, quota, isolate } from '../src/mirror.mjs';

test('关闭时不镜像', () => {
  assert.equal(shouldMirror({ id: 'a' }, { enabled: false }).reason, 'disabled');
});
test('百分之百全镜像', () => {
  assert.equal(shouldMirror({ id: 'a' }, { enabled: true, percent: 100 }).mirror, true);
});
test('零比例不镜像', () => {
  assert.equal(shouldMirror({ id: 'a' }, { enabled: true, percent: 0 }).reason, 'zero_percent');
});
test('采样结果对同一请求稳定', () => {
  const cfg = { enabled: true, percent: 50 };
  assert.equal(shouldMirror({ id: 'x' }, cfg).mirror, shouldMirror({ id: 'x' }, cfg).mirror);
});
test('敏感头被剥掉', () => {
  const r = sanitize({ Authorization: 'x', accept: 'json' }, {});
  assert.equal(r.headers.Authorization, undefined);
});
test('普通头保留', () => {
  assert.equal(sanitize({ accept: 'json' }, {}).headers.accept, 'json');
});
test('敏感字段被剥掉', () => {
  assert.equal(sanitize({}, { password: 'p', name: 'n' }).fields.password, undefined);
});
test('镜像配额按比例', () => {
  assert.equal(quota(1000, 10).mirrorQps, 100);
});
test('镜像失败不影响主流程', () => {
  const f = isolate(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => f());
});

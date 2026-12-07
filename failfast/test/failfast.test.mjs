
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, shortCircuit, probe, preferFail } from '../src/failfast.mjs';

test('依赖都正常', () => {
  assert.equal(check({ db: true }).ok, true);
});
test('依赖挂了列出名字', () => {
  assert.deepEqual(check({ db: false }).down, ['db']);
});
test('未熔断不拦', () => {
  assert.equal(shortCircuit({}, 0).block, false);
});
test('熔断期内拦', () => {
  assert.equal(shortCircuit({ downUntil: 100 }, 50).block, true);
});
test('熔断期过放行', () => {
  assert.equal(shortCircuit({ downUntil: 100 }, 200).expired, true);
});
test('探针成功恢复', () => {
  assert.equal(probe({ downUntil: 100 }, { ok: true }).downUntil, null);
});
test('探针失败累加次数', () => {
  assert.equal(probe({ downUntil: 100, attempts: 0 }, { ok: false }).attempts, 1);
});
test('失败代价低时倾向拒', () => {
  assert.equal(preferFail(1, 100).preferFail, true);
});
test('等待代价低时不拒', () => {
  assert.equal(preferFail(100, 1).preferFail, false);
});

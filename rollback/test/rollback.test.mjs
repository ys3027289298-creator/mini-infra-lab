
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canRollback, rollbackSteps, verifyRollback, estimateRollbackMs } from '../src/rollback.mjs';

test('向旧版本可回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 4, schemaBreaking: false }).ok, true);
});
test('同版本不能回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 5, schemaBreaking: false }).reason, 'not_backward');
});
test('schema 破坏不能回滚', () => {
  assert.equal(canRollback({ fromVersion: 5, toVersion: 4, schemaBreaking: true }).reason, 'schema_breaking');
});

test('分阶段覆盖全部实例', () => {
  const s = rollbackSteps({ instances: 9, stages: 3 });
  assert.equal(s.reduce((a, x) => a + x.size, 0), 9);
});
test('第一阶段先摘流量', () => {
  assert.equal(rollbackSteps({ instances: 4, stages: 2 })[0].action, 'drain');
});
test('后续阶段切版本', () => {
  assert.equal(rollbackSteps({ instances: 4, stages: 2 })[1].action, 'switch');
});
test('零实例返回空', () => {
  assert.deepEqual(rollbackSteps({ instances: 0 }), []);
});

test('回到基线判定通过', () => {
  assert.equal(verifyRollback({ errorRate: 0.011, baseline: 0.01 }).ok, true);
});
test('偏差过大不通过', () => {
  assert.equal(verifyRollback({ errorRate: 0.5, baseline: 0.01 }).ok, false);
});
test('给出偏差量', () => {
  assert.ok(Math.abs(verifyRollback({ errorRate: 0.02, baseline: 0.01 }).delta - 0.01) < 1e-9);
});

test('回滚耗时', () => {
  assert.equal(estimateRollbackMs(3, 1000), 3000);
});
test('非法参数返回 -1', () => {
  assert.equal(estimateRollbackMs(0, 100), -1);
});

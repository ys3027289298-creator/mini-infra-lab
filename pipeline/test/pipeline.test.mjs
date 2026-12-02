
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topoStages, levels, assertCanRun, cacheKey } from '../src/pipeline.mjs';

const stages = [
  { name: 'build' },
  { name: 'test', needs: ['build'] },
  { name: 'lint', needs: ['build'] },
  { name: 'deploy', needs: ['test', 'lint'] },
];
test('拓扑排序满足依赖', () => {
  const r = topoStages(stages);
  assert.equal(r.order[0], 'build');
  assert.equal(r.order[r.order.length - 1], 'deploy');
});
test('有环报错', () => {
  const r = topoStages([{ name: 'a', needs: ['b'] }, { name: 'b', needs: ['a'] }]);
  assert.equal(r.reason, 'cycle');
});
test('分层：同层可并行', () => {
  const l = levels(stages);
  assert.deepEqual(l[0], ['build']);
  assert.deepEqual(l[1].sort(), ['lint', 'test']);
});
test('最后一层是 deploy', () => {
  const l = levels(stages);
  assert.deepEqual(l[l.length - 1], ['deploy']);
});

test('依赖都通过可运行', () => {
  assert.equal(assertCanRun({ needs: ['a'] }, { a: 'ok' }).ok, true);
});
test('依赖失败则跳过', () => {
  assert.equal(assertCanRun({ needs: ['a'] }, { a: 'failed' }).reason, 'dependency_failed');
});
test('无依赖总可运行', () => {
  assert.equal(assertCanRun({}, {}).ok, true);
});

test('同输入同缓存键', () => {
  assert.equal(cacheKey(['a', 'b'], 'npm test'), cacheKey(['b', 'a'], 'npm test'));
});
test('命令变则键变', () => {
  assert.notEqual(cacheKey(['a'], 'x'), cacheKey(['a'], 'y'));
});
test('输入变则键变', () => {
  assert.notEqual(cacheKey(['a'], 'x'), cacheKey(['b'], 'x'));
});

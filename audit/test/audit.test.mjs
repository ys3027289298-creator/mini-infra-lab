
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrail } from '../src/audit.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('记录操作', () => {
  assert.equal(createTrail().record({ actor: 'u', action: 'login' }).ok, true);
});
test('缺字段被拒', () => {
  assert.equal(createTrail().record({ actor: 'u' }).reason, 'missing_fields');
});
test('序号递增', () => {
  const t = createTrail();
  t.record({ actor: 'u', action: 'a' });
  assert.equal(t.record({ actor: 'u', action: 'b' }).seq, 2);
});
test('按人查', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'x' });
  t.record({ actor: 'b', action: 'y' });
  assert.equal(t.query({ actor: 'a' }).length, 1);
});
test('按动作查', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'x' });
  t.record({ actor: 'a', action: 'y' });
  assert.equal(t.query({ action: 'x' }).length, 1);
});
test('按时间查', () => {
  const c = clock();
  const t = createTrail({ now: c.now });
  t.record({ actor: 'a', action: 'x' });
  c.tick(1000);
  t.record({ actor: 'a', action: 'y' });
  assert.equal(t.query({ from: 500 }).length, 1);
});
test('高敏操作单独列出', () => {
  const t = createTrail();
  t.record({ actor: 'a', action: 'view', level: 'read' });
  t.record({ actor: 'a', action: 'drop', level: 'admin' });
  assert.equal(t.highRisk().length, 1);
});
test('失败聚集告警', () => {
  const c = clock();
  const t = createTrail({ now: c.now });
  for (let i = 0; i < 5; i++) { t.record({ actor: 'bad', action: 'login', result: 'fail' }); c.tick(100); }
  assert.equal(t.suspicious().length, 1);
});
test('成功不触发告警', () => {
  const t = createTrail();
  for (let i = 0; i < 10; i++) t.record({ actor: 'u', action: 'x' });
  assert.deepEqual(t.suspicious(), []);
});

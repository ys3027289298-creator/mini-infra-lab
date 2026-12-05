
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, createStore } from '../src/config.mjs';

test('后者覆盖前者', () => {
  assert.deepEqual(resolve([{ a: 1, b: 2 }, { b: 3 }]), { a: 1, b: 3 });
});
test('空层为空对象', () => {
  assert.deepEqual(resolve([]), {});
});
test('三层依次覆盖', () => {
  assert.equal(resolve([{ a: 1 }, { a: 2 }, { a: 3 }]).a, 3);
});

const schema = {
  port: { type: 'number', required: true, range: [1, 65535] },
  name: { type: 'string' },
};
test('合法配置落地', () => {
  const s = createStore({ schema });
  assert.equal(s.apply({ port: 8080 }).ok, true);
});
test('缺必填报错', () => {
  const s = createStore({ schema });
  assert.ok(s.apply({}).issues.includes('port:missing'));
});
test('类型错报错', () => {
  const s = createStore({ schema });
  assert.ok(s.apply({ port: '80' }).issues.includes('port:type'));
});
test('越界报错', () => {
  const s = createStore({ schema });
  assert.ok(s.apply({ port: 99999 }).issues.includes('port:range'));
});
test('非法配置不落地', () => {
  const s = createStore({ schema });
  s.apply({ port: 80 });
  s.apply({ port: -1 });
  assert.equal(s.get().port, 80);
});
test('订阅收到更新', () => {
  const s = createStore({ schema });
  let got = null;
  s.subscribe((c) => { got = c; });
  s.apply({ port: 90 });
  assert.equal(got.port, 90);
});
test('版本号递增', () => {
  const s = createStore({ schema });
  s.apply({ port: 1 }); s.apply({ port: 2 });
  assert.equal(s.version, 2);
});
test('回滚恢复上一版', () => {
  const s = createStore({ schema });
  s.apply({ port: 1 });
  s.apply({ port: 2 });
  s.rollback();
  assert.equal(s.get().port, 1);
});
test('无历史不能回滚', () => {
  assert.equal(createStore().rollback().reason, 'no_history');
});

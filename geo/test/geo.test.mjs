
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nearest, residency, failover, cost } from '../src/geo.mjs';

const regions = [{ region: 'us' }, { region: 'eu' }, { region: 'ap', healthy: false }];
test('同区域精确命中', () => {
  assert.equal(nearest('eu', regions).exact, true);
});
test('无同区域时回退', () => {
  assert.equal(nearest('cn', regions).exact, false);
});
test('跳过不健康的', () => {
  assert.equal(nearest('ap', regions).region, 'us');
});
test('全都不健康返回 null', () => {
  assert.equal(nearest('x', [{ region: 'a', healthy: false }]), null);
});
test('驻留规则允许', () => {
  assert.equal(residency('eu', 'eu', [{ match: (r) => r === 'eu', allow: ['eu'] }]).ok, true);
});
test('驻留规则拒绝出境', () => {
  assert.equal(residency('eu', 'us', [{ match: (r) => r === 'eu', allow: ['eu'] }]).reason, 'residency');
});
test('无规则时放行', () => {
  assert.equal(residency('eu', 'us').ok, true);
});
test('故障转移分配份额', () => {
  const r = failover([{ region: 'a' }, { region: 'b' }]);
  assert.ok(Math.abs(r.plan[0].share - 0.5) < 1e-9);
});
test('单区域承载上限被夹住', () => {
  const r = failover([{ region: 'a', weight: 9 }, { region: 'b', weight: 1 }], { maxShift: 0.5 });
  assert.ok(r.shifted > 0);
});
test('全不健康无法转移', () => {
  assert.equal(failover([{ region: 'a', healthy: false }]).reason, 'none_healthy');
});
test('总成本含网络与处理', () => {
  assert.equal(cost(10, 5), 15);
});
test('权重可调', () => {
  assert.equal(cost(10, 5, { rtt: 2, process: 1 }), 25);
});

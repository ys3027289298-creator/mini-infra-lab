
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { split, unitCost, attribute, abnormal } from '../src/cost.mjs';

test('按比例分摊', () => {
  assert.deepEqual(split(100, { a: 1, b: 1 }), { a: 50, b: 50 });
});
test('空份额返回空', () => {
  assert.deepEqual(split(100, {}), {});
});
test('单位成本含固定与变动', () => {
  assert.equal(unitCost({ fixed: 100, variable: 10, volume: 10 }).total, 200);
});
test('量越大单位成本越低', () => {
  const a = unitCost({ fixed: 100, variable: 1, volume: 10 }).unit;
  const b = unitCost({ fixed: 100, variable: 1, volume: 100 }).unit;
  assert.ok(b < a);
});
test('零用量安全', () => {
  assert.equal(unitCost({ fixed: 1, variable: 1, volume: 0 }).reason, 'no_volume');
});
test('量增的贡献', () => {
  const a = attribute({ qty: 10, price: 5 }, { qty: 20, price: 5 });
  assert.equal(a.volume, 50);
});
test('价增的贡献', () => {
  const a = attribute({ qty: 10, price: 5 }, { qty: 10, price: 8 });
  assert.equal(a.price, 30);
});
test('总量差', () => {
  const a = attribute({ qty: 10, price: 5 }, { qty: 20, price: 8 });
  assert.equal(a.total, 110);
});
test('成本增速超用量判异常', () => {
  assert.equal(abnormal(0.3, 0.1).bad, true);
});
test('同步增长正常', () => {
  assert.equal(abnormal(0.1, 0.1).bad, false);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  riDiscount,
  idleStatus,
  idleCharge,
  fxConvert,
  amortize,
  explainable,
} from '../src/billing.mjs';

test('预留实例折扣按用量分，大部门拿得多', () => {
  const r = riDiscount(100, { a: 3, b: 1 }, 'usage');
  assert.equal(r.alloc.a, 75);
  assert.equal(r.alloc.b, 25);
});
test('预留实例折扣按平均分，护小部门', () => {
  const r = riDiscount(100, { a: 3, b: 1 }, 'even');
  assert.equal(r.alloc.a, 50);
  assert.equal(r.alloc.b, 50);
});
test('没有部门或权重全零被拒', () => {
  assert.equal(riDiscount(100, {}).reason, 'no_dept');
  assert.equal(riDiscount(100, { a: 0 }).reason, 'bad_weights');
});

test('连续零调用达到阈值判闲置', () => {
  const r = idleStatus([5, 0, 0, 0], 3);
  assert.equal(r.idle, true);
  assert.equal(r.streak, 3);
});
test('中间有一次调用就打断连续天数', () => {
  const r = idleStatus([0, 0, 1, 0, 0], 3);
  assert.equal(r.idle, false);
  assert.equal(r.streak, 2);
});
test('非法阈值被拒', () => {
  assert.equal(idleStatus([0], 0).reason, 'bad_threshold');
});
test('闲置成本挂创建方', () => {
  const r = idleCharge({ createdBy: 'dept-a', cost: 80 });
  assert.equal(r.chargeTo, 'dept-a');
  assert.equal(r.amount, 80);
  assert.equal(r.reclaim, true);
});

test('汇率口径不同账单不同', () => {
  const rates = { tradeRate: 7.1, settleRate: 7.2 };
  assert.equal(fxConvert(1000, rates, 'trade').converted, 7100);
  assert.equal(fxConvert(1000, rates, 'settle').converted, 7200);
});
test('默认用结算日汇率', () => {
  assert.equal(fxConvert(1000, { tradeRate: 7.1, settleRate: 7.2 }).basis, 'settle');
});
test('非法汇率被拒', () => {
  assert.equal(fxConvert(100, { tradeRate: 0, settleRate: 7 }, 'trade').ok, false);
});

test('折扣按月摊销，零头单独挂账', () => {
  const r = amortize(100, 3);
  assert.deepEqual(r.monthly, [33.33, 33.33, 33.33]);
  assert.equal(r.roundingAccount, 0.01);
});
test('各月摊销加挂账零头正好等于折扣总额', () => {
  const r = amortize(100, 3);
  const sum = r.monthly.reduce((a, b) => a + b, 0) + r.roundingAccount;
  assert.equal(Math.round(sum * 100) / 100, 100);
});
test('能整除时没有零头', () => {
  const r = amortize(120, 3);
  assert.deepEqual(r.monthly, [40, 40, 40]);
  assert.equal(r.roundingAccount, 0);
});

test('三处偏差都在两成以内，账单可解释', () => {
  const r = explainable({ inheritance: 0.1, logRetention: 0.2, idle: 0.05 });
  assert.equal(r.explainable, true);
  assert.deepEqual(r.offenders, []);
});
test('任一处超过两成即不可解释并指出责任项', () => {
  const r = explainable({ inheritance: 0.21, logRetention: 0.1, idle: 0.3 });
  assert.equal(r.explainable, false);
  assert.deepEqual(r.offenders, ['inheritance', 'idle']);
});

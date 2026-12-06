
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  settleByTag,
  settle,
  inheritTag,
  tagHistory,
  sharedByCalls,
  logCoverage,
} from '../src/apportion.mjs';

test('旧口径：无标签部门分子分母都是零，池子全摊给规范部门', () => {
  // 池子 900 就是账单涨三倍的那部分；b 没打标签，标签用量为零
  const bills = settleByTag(900, { a: 100, b: 100 }, { a: 900, b: 0 });
  assert.equal(bills.a, 1000);
  assert.equal(bills.b, 100);
});
test('新口径：按实际消耗分，无标签但有消耗的部门也进分母', () => {
  const bills = settle(900, { a: 100, b: 100 }, { a: 500, b: 500 });
  assert.equal(bills.a, 550);
  assert.equal(bills.b, 550);
});
test('两种口径下账单总额都守恒', () => {
  const own = { a: 100, b: 100 };
  const old = settleByTag(900, own, { a: 900, b: 0 });
  const now = settle(900, own, { a: 500, b: 500 });
  const sum = (x) => Object.values(x).reduce((p, q) => p + q, 0);
  assert.equal(sum(old), 1100);
  assert.equal(sum(now), 1100);
});
test('自有成本始终保留，池子为零时只剩自有', () => {
  const bills = settle(0, { a: 100, b: 200 }, { a: 1, b: 1 });
  assert.deepEqual(bills, { a: 100, b: 200 });
});

test('未显式打标时取最近祖先的标签', () => {
  const r = inheritTag([{ tag: 'platform' }, null, null]);
  assert.equal(r.tag, 'platform');
  assert.equal(r.inherited, true);
  assert.equal(r.from, 0);
});
test('资源自己填了标签则优先于祖先', () => {
  const r = inheritTag([{ tag: 'platform' }, null, { tag: 'dept-a' }]);
  assert.equal(r.tag, 'dept-a');
  assert.equal(r.inherited, false);
});
test('整条链都没标签则落进待分摊池', () => {
  const r = inheritTag([null, null]);
  assert.equal(r.tag, null);
  assert.equal(r.from, -1);
});

test('标签变更前后归属不同，历史账单按当时归属解释', () => {
  const h = tagHistory();
  h.change(1, 'a');
  h.change(15, 'b');
  assert.equal(h.ownerAt(14), 'a');
  assert.equal(h.ownerAt(15), 'b');
  assert.equal(h.ownerAt(40), 'b');
});
test('首次变更之前没有归属', () => {
  const h = tagHistory();
  assert.equal(h.ownerAt(0), null);
});
test('变更日期可列出来对账', () => {
  const h = tagHistory();
  h.change(1, 'a');
  h.change(15, 'b');
  assert.deepEqual(h.changeDays(), [1, 15]);
});

test('共享资源按调用量分摊', () => {
  const r = sharedByCalls(100, { a: 3, b: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.alloc.a, 75);
  assert.equal(r.alloc.b, 25);
});
test('全部零调用无法分摊', () => {
  assert.equal(sharedByCalls(100, { a: 0, b: 0 }).reason, 'no_calls');
});

test('日志只存七天，季度账单有 83 天没有明细支撑', () => {
  const r = logCoverage({ periodDays: 90, retentionDays: 7 });
  assert.equal(r.covered, 7);
  assert.equal(r.gap, 83);
  assert.equal(r.fullCoverage, false);
  assert.equal(r.dayPrecisionDays, 7);
});
test('按月快照补齐覆盖，但天级精度仍只有日志保留期', () => {
  const r = logCoverage({ periodDays: 90, retentionDays: 7, snapshotMonths: 3 });
  assert.equal(r.fullCoverage, true);
  assert.equal(r.gap, 0);
  assert.equal(r.dayPrecisionDays, 7);
});
test('非法周期被拒', () => {
  assert.equal(logCoverage({ periodDays: 0, retentionDays: 7 }).ok, false);
});

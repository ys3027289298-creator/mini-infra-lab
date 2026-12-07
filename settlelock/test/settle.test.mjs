
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settlementKey, createLedger, createPlainLedger, runSettlement, replayTwice } from '../src/settle.mjs';

test('结算键按业务日期与单号拼出', () => {
  assert.equal(settlementKey({ bizDate: '2026-12-07', statementId: 'S-1' }), 'settle:2026-12-07:S-1:CNY');
});
test('结算键缺字段抛错', () => {
  assert.throws(() => settlementKey({ bizDate: '2026-12-07' }), TypeError);
});

test('幂等账本同键第二次是 duplicate', () => {
  const l = createLedger();
  const a = l.append({ key: 'k', amount: 100 });
  const b = l.append({ key: 'k', amount: 100 });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(l.total(), 100);
});
test('裸账本同键写两次就记两笔（事故形态）', () => {
  const l = createPlainLedger();
  l.append({ key: 'k', amount: 100 });
  l.append({ key: 'k', amount: 100 });
  assert.equal(l.count(), 2);
  assert.equal(l.total(), 200);
});
test('未过账本时合计为 0', () => {
  assert.equal(createLedger().total(), 0);
});

test('跑一批结算返回入账与去重计数', () => {
  const l = createLedger();
  const batch = [
    { bizDate: '2026-12-07', statementId: 'S-1', amount: 100 },
    { bizDate: '2026-12-07', statementId: 'S-2', amount: 50 },
  ];
  const r = runSettlement(batch, l);
  assert.equal(r.applied.length, 2);
  assert.equal(r.duplicates.length, 0);
  assert.equal(r.total, 150);
});
test('同一批跑两次第二次全部去重', () => {
  const l = createLedger();
  const batch = [{ bizDate: '2026-12-07', statementId: 'S-1', amount: 100 }];
  runSettlement(batch, l);
  const r2 = runSettlement(batch, l);
  assert.equal(r2.duplicates.length, 1);
  assert.equal(l.total(), 100);
});

// ---- 重放两次结果一致 ----
test('同一批重放两次结算数相同', () => {
  const batch = [
    { bizDate: '2026-12-07', statementId: 'S-1', amount: 100 },
    { bizDate: '2026-12-07', statementId: 'S-2', amount: 250 },
  ];
  assert.equal(replayTwice(batch).identical, true);
});
test('重放两次金额都等于原始合计', () => {
  const batch = [{ bizDate: '2026-12-07', statementId: 'S-1', amount: 100 }];
  const r = replayTwice(batch);
  assert.equal(r.first.total, 100);
  assert.equal(r.second.total, 100);
});
test('空批重放两次也一致', () => {
  assert.equal(replayTwice([]).identical, true);
});

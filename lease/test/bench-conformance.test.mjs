import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLeaseScenario } from '../src/scenario.mjs';

// 与 bench/run-lease-bench.mjs 同一套检查纳入 node --test：
// CI 里 `node --test` 不需要先跑 bench 生成 JSON，也能核验全部结论。
test('bench conformance: 场景 pass 且每条 check 为真', () => {
  const r = runLeaseScenario();
  assert.equal(r.pass, true);
  for (const c of r.checks) {
    assert.equal(c.ok, true, c.name);
  }
});

test('bench conformance: 三个 headline 不变量（2 → 1、库存一次、重放幂等）', () => {
  const r = runLeaseScenario();
  assert.equal(r.headline.naive.shipments, 2);
  assert.equal(r.headline.fixed.shipments, 1);
  assert.equal(r.headline.fixed.wmsOutbound, 1);
  assert.equal(r.headline.fixed.stockAfter, 9);
  assert.equal(r.headline.fixed.replayDuplicates, 3);
  assert.equal(r.replay.identicalTrace, true);
});

test('bench conformance: 产物数据结构稳定（bench JSON 契约）', () => {
  const r = runLeaseScenario();
  for (const key of ['checks', 'decisionTrace', 'headline', 'policy', 'clockExperiment', 'ttlSweep', 'orderingExperiment', 'replay']) {
    assert.ok(key in r, `缺少字段 ${key}`);
  }
  assert.ok(Array.isArray(r.checks) && r.checks.length >= 10);
  assert.ok(r.clockExperiment.sweep.length >= 8);
  assert.ok(r.ttlSweep.rows.length >= 6);
});

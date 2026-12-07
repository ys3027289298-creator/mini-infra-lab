
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseMode, electSingleWorker, degradeActions, throughputCompare, CACHE_MODE } from '../src/degrade.mjs';

test('缓存健康时用分布式锁', () => {
  assert.equal(chooseMode({ ok: true }).mode, CACHE_MODE.HEALTHY);
});
test('缓存不可用时降级单 worker', () => {
  const r = chooseMode({ ok: false, reason: 'conn_refused' });
  assert.equal(r.mode, CACHE_MODE.DOWN);
  assert.equal(r.reason, 'conn_refused');
  assert.equal(r.allowConcurrent, false);
});
test('探测缺失视为不可用（fail-closed）', () => {
  assert.equal(chooseMode(null).mode, CACHE_MODE.DOWN);
});
test('探测超时按不可用', () => {
  assert.equal(chooseMode({ ok: false, reason: 'timeout' }).reason, 'timeout');
});
test('健康模式允许多 worker 并发', () => {
  assert.equal(chooseMode({ ok: true }).allowConcurrent, true);
});

test('选主按优先度再按 id 字典序', () => {
  const w = [{ id: 'b', priority: 2 }, { id: 'a', priority: 2 }, { id: 'c', priority: 1 }];
  assert.equal(electSingleWorker(w).id, 'a');
});
test('空候选返回 null', () => {
  assert.equal(electSingleWorker([]), null);
});
test('只有一个候选时就是它', () => {
  assert.equal(electSingleWorker([{ id: 'only' }]).id, 'only');
});

test('降级动作只有一个 run', () => {
  const w = [{ id: 'w1', priority: 2 }, { id: 'w2', priority: 1 }, { id: 'w3' }];
  const actions = degradeActions(w);
  assert.equal(actions.filter((a) => a.role === 'run').length, 1);
  assert.equal(actions.find((a) => a.role === 'run').id, 'w1');
});
test('其余 worker 全部跳过', () => {
  const actions = degradeActions([{ id: 'w1' }, { id: 'w2' }]);
  assert.equal(actions.filter((a) => a.role === 'skip').length, 1);
});
test('降级的正确性口径是单写者', () => {
  const t = throughputCompare({ workers: 3, batchMs: 45_000 });
  assert.equal(t.correctness, 'same_result_single_writer');
});

// ---- 吞吐对照 ----
test('3 个 worker 分布式吞吐约是单 worker 的 3 倍', () => {
  const t = throughputCompare({ workers: 3, batchMs: 45_000 });
  assert.equal(t.speedup, 3);
});
test('单 worker 吞吐与 worker 数无关', () => {
  const t1 = throughputCompare({ workers: 1, batchMs: 45_000 });
  const t5 = throughputCompare({ workers: 5, batchMs: 45_000 });
  assert.equal(t1.singlePerSec, t5.singlePerSec);
});
test('锁开销拉低吞吐', () => {
  const t = throughputCompare({ workers: 2, batchMs: 45_000, lockOverheadMs: 45_000 });
  assert.equal(t.distributedPerSec, 2 / 90_000);
});
test('竞争折减系数限制分布式吞吐上限', () => {
  const t = throughputCompare({ workers: 4, batchMs: 45_000, contentionFactor: 0.5 });
  assert.equal(t.distributedPerSec, (4 / 45_000) * 0.5);
});

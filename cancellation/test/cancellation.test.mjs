
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createNode, attach, cancel, check, cleanup,
  createDerivation, registrationCoverage, fenceRequest, compensationBudget, runCompensation,
  hashUnit, attemptFromHash, predictSettled, propagationPlan, choosePlan, replayCancel, conclusions,
  withinTolerance,
} from '../src/cancellation.mjs';

test('取消标记自身', () => {
  const n = createNode('a');
  cancel(n);
  assert.equal(n.cancelled, true);
});
test('取消广播到子节点', () => {
  const a = createNode('a');
  const b = attach(a, createNode('b'));
  cancel(a);
  assert.equal(b.cancelled, true);
});
test('取消递归到孙节点', () => {
  const a = createNode('a');
  const b = attach(a, createNode('b'));
  const c = attach(b, createNode('c'));
  cancel(a);
  assert.equal(c.cancelled, true);
});
test('已完成的节点不取消', () => {
  const n = createNode('a');
  n.done = true;
  cancel(n);
  assert.equal(n.cancelled, false);
});
test('挂到已取消父节点立即取消', () => {
  const a = createNode('a');
  cancel(a);
  const b = attach(a, createNode('b'));
  assert.equal(b.cancelled, true);
});
test('取消返回访问过的节点', () => {
  const a = createNode('a');
  attach(a, createNode('b'));
  assert.equal(cancel(a).size, 2);
});
test('检查未取消', () => {
  assert.equal(check(createNode('a')).aborted, false);
});
test('检查已取消', () => {
  const n = createNode('a');
  cancel(n);
  assert.equal(check(n).aborted, true);
});
test('清理统计释放数量', () => {
  assert.equal(cleanup({ id: 'a' }, [{ owner: 'a' }, { owner: 'b' }]).released, 1);
});

// ---- 订单取消：传播范围 -----
test('创建时登记派生任务', () => {
  const d = createDerivation({ orderId: 'o1', tasks: [{ id: 'ship', kind: 'shipment', service: 'stock' }] });
  assert.equal(d.size(), 1);
  assert.equal(d.covers('ship'), true);
});
test('重复登记同一派生任务不新增', () => {
  const d = createDerivation({ orderId: 'o1', tasks: [{ id: 'ship' }, { id: 'ship' }] });
  assert.equal(d.size(), 1);
});
test('缺 id 的派生任务被丢弃', () => {
  assert.equal(createDerivation({ orderId: 'o1', tasks: [{ kind: 'x' }] }).size(), 0);
});
test('取消范围覆盖全部已登记任务', () => {
  const d = createDerivation({ orderId: 'o1', tasks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  assert.equal(d.scope().length, 3);
});
test('漏登记的派生任务拉低覆盖度', () => {
  const d = createDerivation({ orderId: 'o1', tasks: [{ id: 'a' }] });
  const all = [{ id: 'a' }, { id: 'b' }]; // b 是下游自己又派生的
  const r = registrationCoverage(d, all);
  assert.equal(r.covered, 1);
  assert.equal(r.ratio, 0.5);
});
test('没有派生任务时覆盖度视为完整', () => {
  assert.equal(registrationCoverage(createDerivation({ orderId: 'o1' }), []).ratio, 1);
});

// ---- 版本校验：迟到请求 ----
test('版本一致的请求放行', () => {
  assert.equal(fenceRequest({ requestVersion: 3 }, { currentVersion: 3 }).accept, true);
});
test('取消后晚到的请求被丢弃并回滚', () => {
  // 扣减请求在取消前发出（版本 1），取消把版本推到 2，请求晚到
  const r = fenceRequest({ requestVersion: 1 }, { currentVersion: 2, cancelled: true });
  assert.equal(r.accept, false);
  assert.equal(r.reason, 'cancelled');
  assert.equal(r.rollback, true);
});
test('旧版本但订单未取消也算过期', () => {
  const r = fenceRequest({ requestVersion: 1 }, { currentVersion: 2 });
  assert.equal(r.reason, 'stale');
  assert.equal(r.rollback, true);
});
test('未来版本不采纳也不回滚', () => {
  const r = fenceRequest({ requestVersion: 5 }, { currentVersion: 2 });
  assert.equal(r.reason, 'future');
  assert.equal(r.rollback, false);
});

// ---- 补偿：重试上限由到账时间定 ----
test('重试上限按到账时间倒推', () => {
  // 首次 1s，退避 1s、2s、4s、8s：1+1+2+4+8 = 16 ≤ 20，下一次 +16 就超了
  const b = compensationBudget({ deadlineMs: 20000, firstAttemptMs: 1000, backoffMs: 1000 });
  assert.equal(b.maxRetries, 4);
  assert.equal(b.totalMs, 16000);
  assert.equal(b.fits, true);
});
test('短到账窗口只给一次尝试', () => {
  const b = compensationBudget({ deadlineMs: 1500, firstAttemptMs: 1000, backoffMs: 1000 });
  assert.equal(b.maxRetries, 0);
  assert.equal(b.fits, true);
});
test('首次尝试就超预算则不重试', () => {
  const b = compensationBudget({ deadlineMs: 500, firstAttemptMs: 1000 });
  assert.equal(b.fits, false);
  assert.equal(b.reason, 'first_attempt_exceeds_deadline');
});
test('非法预算不重试', () => {
  assert.equal(compensationBudget({ deadlineMs: 0 }).reason, 'bad_budget');
});
test('首次成功只试一次', () => {
  const r = runCompensation({ maxRetries: 4, attempt: () => true });
  assert.equal(r.tries, 1);
  assert.equal(r.escalated, false);
});
test('重试内成功即停', () => {
  const r = runCompensation({ maxRetries: 4, attempt: (i) => i >= 2 });
  assert.equal(r.tries, 3);
  assert.equal(r.ok, true);
});
test('用尽上限转人工而不是无限重试', () => {
  const r = runCompensation({ maxRetries: 2, attempt: () => false });
  assert.equal(r.tries, 3);
  assert.equal(r.escalated, true);
  assert.equal(r.reason, 'manual_intervention');
});
test('补偿尝试由哈希决定，同输入同结果', () => {
  const a = attemptFromHash('o1', 't1', 0.6);
  const b = attemptFromHash('o1', 't1', 0.6);
  const seq = [0, 1, 2, 3].map((i) => a(i));
  assert.deepEqual(seq, [0, 1, 2, 3].map((i) => b(i)));
});
test('哈希落在 [0,1)', () => {
  const h = hashUnit('o1|t1|0');
  assert.ok(h >= 0 && h < 1);
});
test('收口比例解析式', () => {
  // p=0.6，最多 3 次尝试 → 1 - 0.4^3 = 0.936
  assert.ok(Math.abs(predictSettled({ p: 0.6, maxRetries: 2 }) - 0.936) < 1e-9);
});
test('p=1 必然收口', () => {
  assert.equal(predictSettled({ p: 1, maxRetries: 0 }), 1);
});

// ---- 同步/异步传播对照 ----
test('同步传播一致性窗口小但扇出慢', () => {
  const p = propagationPlan('sync', { downstreams: 2, ackMs: 50 });
  assert.equal(p.consistencyWindowMs, 50);
  assert.equal(p.latencyMs, 100);
  assert.equal(p.needsCompensation, false);
});
test('异步传播快但窗口要大', () => {
  const p = propagationPlan('async', { messageDelayMs: 500, compensationMs: 200 });
  assert.equal(p.consistencyWindowMs, 700);
  assert.equal(p.latencyMs, 500);
  assert.equal(p.needsCompensation, true);
});
test('未知传播方式返回 null', () => {
  assert.equal(propagationPlan('weird'), null);
});
test('按窗口与复杂度加权挑方案', () => {
  const sync = propagationPlan('sync', { downstreams: 2, ackMs: 50 });
  const async = propagationPlan('async', { messageDelayMs: 500, compensationMs: 200 });
  // 窗口优先：同步窗口 50 < 异步 700
  assert.equal(choosePlan([sync, async]).mode, 'sync');
  // 复杂度优先：异步 2 也是低分，但窗口权重放大后仍是同步
  assert.equal(choosePlan([sync, async], { windowWeight: 10 }).mode, 'sync');
  // 只看复杂度且同分时按 mode 名字定序
  assert.equal(choosePlan([sync, async], { windowWeight: 0, complexityWeight: 0 }).mode, 'async');
});
test('无有效方案返回 null', () => {
  assert.equal(choosePlan([], {}), null);
});

// ---- 回放：反例与补完后的对照 ----
// 240 单。每单都有一次库存扣减请求与一个发货任务；偶数单另有一笔已完成支付。
// 奇数单的扣减请求在取消前发出、取消后才到（迟到的在途请求）。
function cancelScenario(n = 240) {
  const orders = [];
  for (let i = 0; i < n; i++) {
    const id = `o${i}`;
    const tasks = [{ id: `${id}-ship`, kind: 'shipment', qty: 1, completeAt: 100, registered: true }];
    if (i % 2 === 0) tasks.push({ id: `${id}-pay`, kind: 'payment', amount: 100, completeAt: 90, registered: true });
    orders.push({
      id,
      cancelAt: 150,
      deduct: { dispatchedAt: 120, arriveDelayMs: i % 2 ? 100 : 20, qty: 1, registered: true },
      tasks,
    });
  }
  return { orders };
}

test('只改状态时库存和钱都没收口', () => {
  const r = replayCancel(cancelScenario(), { mode: 'status', p: 0.6, compensation: { deadlineMs: 4000 } });
  assert.equal(r.metrics.leaked, true);
  assert.equal(r.metrics.settledOrders, 0);
  assert.equal(r.metrics.rejectShare, 0); // 迟到请求全部生效
  assert.equal(r.metrics.scopeCoverage, 0); // 下游一个都没收到取消
});
test('传播后库存零泄漏', () => {
  const r = replayCancel(cancelScenario(), { mode: 'propagate', compensation: { deadlineMs: 4000 } });
  assert.equal(r.metrics.stockLeaked, 0);
});
test('迟到请求全部被版本校验丢弃', () => {
  const r = replayCancel(cancelScenario(), { mode: 'propagate', compensation: { deadlineMs: 4000 } });
  assert.equal(r.metrics.crossings, 120);
  assert.equal(r.metrics.rejectShare, 1);
});
test('没收回的退款只剩转人工那部分', () => {
  const r = replayCancel(cancelScenario(), { mode: 'propagate', compensation: { deadlineMs: 4000 } });
  assert.equal(r.metrics.moneyUnsettled, r.metrics.moneyEscalated);
  assert.equal(r.metrics.leaked, false);
  assert.ok(r.metrics.escalated > 0); // 到账窗口内尽力重试后确实有转人工的
});
test('同一串取消重放两遍最终状态逐字段相同', () => {
  const a = replayCancel(cancelScenario(), { compensation: { deadlineMs: 4000 } });
  const b = replayCancel(cancelScenario(), { compensation: { deadlineMs: 4000 } });
  assert.deepEqual(a.results, b.results);
  assert.deepEqual(a.metrics, b.metrics);
});
test('重放与输入顺序无关', () => {
  const s = cancelScenario();
  const a = replayCancel(s, { compensation: { deadlineMs: 4000 } });
  const b = replayCancel({ orders: [...s.orders].reverse() }, { compensation: { deadlineMs: 4000 } });
  assert.deepEqual(a.results, b.results);
});
test('取消时间相同时按订单 id 定序', () => {
  const s = { orders: [
    { id: 'b', cancelAt: 0, tasks: [] },
    { id: 'a', cancelAt: 0, tasks: [] },
  ] };
  assert.deepEqual(replayCancel(s).results.map((r) => r.orderId), ['a', 'b']);
});
test('漏登记的派生任务让范围覆盖跌破一', () => {
  const s = { orders: [{
    id: 'o1', cancelAt: 150,
    tasks: [
      { id: 'known', kind: 'shipment', qty: 1, completeAt: 100, registered: true },
      { id: 'split', kind: 'shipment', qty: 1, completeAt: 200, registered: false }, // 下游自己拆的
    ],
  }] };
  const r = replayCancel(s);
  assert.equal(r.metrics.scopeCoverage, 0.5);
  assert.ok(r.metrics.stockLeaked > 0); // 漏掉的那个照跑照占
});

// ---- 三个盯住点 ----
test('三个盯住点全过且回放确定', () => {
  const session = { scenario: cancelScenario(), p: 0.6, compensation: { deadlineMs: 4000, firstAttemptMs: 1000, backoffMs: 1000 } };
  const r = conclusions(session);
  assert.equal(r.ok, true);
  assert.ok(r.checks.scope);
  assert.ok(r.checks.fence);
  assert.ok(r.checks.compensation);
  assert.ok(r.checks.deterministic);
  // 收口比例在预测与实测两成误差内
  assert.ok(Math.abs(r.observed.settleShare - r.predicted.settleShare) / r.predicted.settleShare <= 0.2);
});
test('反例的指标明显更差', () => {
  const r = conclusions({ scenario: cancelScenario(), compensation: { deadlineMs: 4000 } });
  assert.ok(r.naiveMetrics.stockLeaked > 0);
  assert.ok(r.naiveMetrics.moneyUnsettled > r.metrics.moneyUnsettled);
  assert.equal(r.naiveMetrics.scopeCoverage, 0);
});
test('两成误差口径', () => {
  assert.equal(withinTolerance(1, 0.9), true);
  assert.equal(withinTolerance(1, 0.7), false);
});

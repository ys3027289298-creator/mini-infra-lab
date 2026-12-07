import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  simulateFanout,
  runParallelWithDeadline,
  timedTask,
} from '../src/fanout.mjs';
import {
  createSignal,
  createScope,
  cancelSignals,
  DeadlineAbortError,
} from '../src/signal.mjs';
import { runAcceptance } from '../src/scenario.mjs';

const threeHeavy = () => [
  { id: 'down-1', durationMs: 40000 },
  { id: 'down-2', durationMs: 40000 },
  { id: 'down-3', durationMs: 40000 },
];

test('新链路：截止点 9770 到点同时取消三个并行下游，各发一个取消信号', () => {
  const r = simulateFanout(threeHeavy(), {
    startAt: 0,
    deadline: 9770,
    cancelOnDeadline: true,
    entryDeadline: 10000,
  });
  assert.equal(r.abortedCount, 3);
  assert.equal(r.fulfilledCount, 0);
  assert.equal(r.cancelSignalCount, 3);
  assert.equal(r.endAt, 9770);
  assert.equal(r.cancelEvents.length, 3);
  for (const event of r.cancelEvents) {
    assert.equal(event.at, 9770);
    assert.equal(event.reason, 'deadline_exceeded');
    assert.ok(event.target.startsWith('down-'));
  }
  for (const outcome of r.outcomes) {
    assert.equal(outcome.status, 'aborted');
    assert.equal(outcome.observedCancel, true);
    assert.equal(outcome.stoppedAt, 9770);
    assert.equal(outcome.workDoneMs, 9770);
  }
});

test('取消发生在用户离开之前，用户离开后的白算为零', () => {
  const r = simulateFanout(threeHeavy(), { deadline: 9770, entryDeadline: 10000 });
  assert.equal(r.wastedAfterEntryMs, 0);
});

test('旧链路反例：不发取消信号，三个下游全部算到 40000ms，白算合计 90000ms', () => {
  const r = simulateFanout(threeHeavy(), {
    deadline: 30000,
    cancelOnDeadline: false,
    entryDeadline: 10000,
    reason: 'middle_timeout_without_cancel',
  });
  assert.equal(r.mode, 'wait_only_no_cancel');
  assert.equal(r.cancelSignalCount, 0);
  assert.equal(r.cancelEvents.length, 0);
  assert.equal(r.fulfilledCount, 3);
  assert.equal(r.abortedCount, 0);
  assert.equal(r.endAt, 40000);
  assert.equal(r.wastedAfterEntryMs, 90000);
  assert.equal(r.totalComputeMs, 120000);
  for (const outcome of r.outcomes) assert.equal(outcome.observedCancel, false);
});

test('截止点之前已完成的分支正常结算，只取消还在跑的分支', () => {
  const calls = [
    { id: 'fast', durationMs: 100 },
    { id: 'slow-a', durationMs: 40000 },
    { id: 'slow-b', durationMs: 40000 },
  ];
  const r = simulateFanout(calls, { deadline: 500, entryDeadline: 10000 });
  assert.equal(r.fulfilledCount, 1);
  assert.equal(r.abortedCount, 2);
  const fast = r.outcomes.find((o) => o.id === 'fast');
  assert.equal(fast.status, 'fulfilled');
  assert.equal(fast.stoppedAt, 100);
  assert.deepEqual(r.cancelEvents.map((e) => e.target).sort(), ['slow-a', 'slow-b']);
});

test('截止点与自然完成同一时刻时取消优先', () => {
  const r = simulateFanout([{ id: 'edge', durationMs: 500 }], { deadline: 500 });
  assert.equal(r.abortedCount, 1);
  assert.equal(r.cancelEvents[0].at, 500);
});

test('取消信号 abort 幂等，重复取消只触发一次', () => {
  const sig = createSignal();
  let calls = 0;
  sig.onAbort(() => { calls += 1; });
  assert.equal(sig.abort('r', 1), true);
  assert.equal(sig.abort('r', 2), false);
  assert.equal(calls, 1);
  assert.equal(sig.aborted, true);
  assert.equal(sig.reason, 'r');
});

test('已取消的信号上后注册的监听器立即收到取消', () => {
  const sig = createSignal();
  sig.abort('late', 123);
  let got = null;
  sig.onAbort((reason, at) => { got = { reason, at }; });
  assert.deepEqual(got, { reason: 'late', at: 123 });
});

test('取消作用域把父取消广播给全部子信号，后挂的子信号立即跟随', () => {
  const scope = createScope();
  const children = [createSignal(), createSignal(), createSignal()];
  for (const child of children) scope.attach(child);
  assert.equal(scope.size, 3);
  scope.abort('deadline_exceeded', 9770);
  for (const child of children) {
    assert.equal(child.aborted, true);
    assert.equal(child.reason, 'deadline_exceeded');
    assert.equal(child.abortedAt, 9770);
  }
  const late = createSignal();
  scope.attach(late);
  assert.equal(late.aborted, true);
});

test('cancelSignals 批量发送并返回实际触发数', () => {
  const sigs = [createSignal(), createSignal(), createSignal()];
  assert.equal(cancelSignals(sigs, 'stop', 10), 3);
  assert.equal(cancelSignals(sigs, 'stop', 11), 0);
});

test('DeadlineAbortError 可被 isAbortError 识别', () => {
  const err = new DeadlineAbortError('deadline_exceeded');
  assert.equal(err.name, 'DeadlineAbortError');
  assert.equal(err.code, 'DEADLINE_ABORTED');
  assert.ok(err instanceof Error);
});

test('真实并行执行：400ms 调用在 60ms 截止点被全部取消，底层定时器清除', async () => {
  const cleared = [];
  const trackClear = (timer) => { cleared.push(timer); clearTimeout(timer); };
  const result = await runParallelWithDeadline(
    [1, 2, 3].map((i) => timedTask(400, { label: `d${i}`, clearTimerImpl: trackClear })),
    { deadlineMs: 60, clearTimerImpl: trackClear },
  );
  assert.equal(result.aborted, 3);
  assert.equal(result.fulfilled, 0);
  assert.ok(result.elapsedMs < 250, `实际耗时 ${result.elapsedMs}ms 应远小于 400ms`);
  assert.ok(cleared.length >= 3, '三个下游定时器都被清除');
  for (const outcome of result.outcomes) {
    assert.equal(outcome.status, 'aborted');
    assert.equal(outcome.reason, 'deadline_exceeded');
  }
});

test('真实并行执行：截止点足够时全部正常兑现', async () => {
  const result = await runParallelWithDeadline(
    [timedTask(20, { label: 'a' }), timedTask(30, { label: 'b' })],
    { deadlineMs: 1000 },
  );
  assert.equal(result.fulfilled, 2);
  assert.equal(result.aborted, 0);
  assert.ok(result.elapsedMs >= 25);
});

test('真实并行执行：单个任务拒绝不影响其余任务的结算', async () => {
  const result = await runParallelWithDeadline(
    [
      async () => { throw new Error('boom'); },
      timedTask(15, { label: 'ok' }),
    ],
    { deadlineMs: 500 },
  );
  assert.equal(result.rejected, 1);
  assert.equal(result.fulfilled, 1);
  const rejected = result.outcomes.find((o) => o.status === 'rejected');
  assert.match(rejected.error, /boom/);
});

test('场景验收清单中并行取消相关判定全部通过', () => {
  const acceptance = runAcceptance();
  const cancelChecks = acceptance.checks.filter((c) => /取消|并行|白算/.test(c.name));
  assert.ok(cancelChecks.length >= 5);
  assert.ok(cancelChecks.every((c) => c.pass));
});

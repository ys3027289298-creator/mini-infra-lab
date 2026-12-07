// 并行调用：中间层同时调三个下游，每个分支拿到同一份下传截止点。
// 截止点到了但分支还没回来，必须立刻向全部分支发取消信号并停止，
// 不能只是不再等待。这里有两层实现：
//   1. simulateFanout：虚拟时间事件推演，数字精确、测试与 demo 可重复；
//   2. runParallelWithDeadline / timedTask：真实定时器版本，证明取消能停掉在途工作。

import { createSignal, createScope, DeadlineAbortError } from './signal.mjs';

// 确定性推演一次并行扇出。
// calls: [{ id, durationMs }] 每个下游的脚本化计算耗时。
// options:
//   startAt            开始时刻（虚拟毫秒）
//   deadline           下传截止点（绝对虚拟时刻）
//   cancelOnDeadline   true=到点给所有在途分支发取消（新链路）；
//                      false=编排层不再等但不发取消，下游算完为止（旧链路）
//   entryDeadline      入口/用户离开时刻，用于统计“用户走后白算”的工作量
//   reason             取消原因
export function simulateFanout(calls, options = {}) {
  const {
    startAt = 0,
    deadline = Infinity,
    cancelOnDeadline = true,
    entryDeadline = null,
    reason = 'deadline_exceeded',
  } = options;

  const signals = new Map();
  for (const call of calls ?? []) signals.set(call.id, createSignal());

  const workers = (calls ?? []).map((call) => ({
    id: call.id,
    durationMs: call.durationMs,
    startAt,
    finishAt: startAt + call.durationMs,
    status: 'running', // running | fulfilled | aborted
    stoppedAt: null,
    workDoneMs: 0,
    observedCancel: false,
    signal: signals.get(call.id),
  }));

  const cancelEvents = [];
  let cursor = startAt;

  for (let guard = 0; guard <= workers.length + 1; guard += 1) {
    const running = workers.filter((w) => w.status === 'running');
    if (running.length === 0) break;

    const nextFinishAt = Math.min(...running.map((w) => w.finishAt));
    const hasCancelPoint = cancelOnDeadline && Number.isFinite(deadline) && deadline >= cursor;
    const cancelAt = hasCancelPoint ? deadline : Infinity;

    if (cancelAt <= nextFinishAt) {
      // 截止点先到（同一时刻也算取消优先）：向所有在途分支广播取消信号
      cursor = cancelAt;
      for (const worker of running) {
        const fired = worker.signal.abort(reason, cancelAt);
        if (!fired) continue;
        worker.observedCancel = true;
        worker.status = 'aborted';
        worker.stoppedAt = cancelAt;
        worker.workDoneMs = Math.max(0, cancelAt - worker.startAt);
        cancelEvents.push({ at: cancelAt, target: worker.id, reason });
      }
      break;
    }

    // 最早自然完成的分支结算
    const done = running.find((w) => w.finishAt === nextFinishAt);
    cursor = nextFinishAt;
    done.status = 'fulfilled';
    done.stoppedAt = nextFinishAt;
    done.workDoneMs = done.durationMs;
  }

  let wastedAfterEntryMs = 0;
  let totalComputeMs = 0;
  for (const worker of workers) {
    totalComputeMs += worker.workDoneMs;
    if (entryDeadline !== null && entryDeadline !== undefined) {
      const stopAt = worker.stoppedAt ?? worker.finishAt;
      // 计算区间 [startAt, stopAt] 与“用户离开之后”[entryDeadline, ∞) 的交集长度
      wastedAfterEntryMs += Math.max(0, stopAt - Math.max(worker.startAt, entryDeadline));
    }
  }

  return {
    startAt,
    deadline: Number.isFinite(deadline) ? deadline : null,
    mode: cancelOnDeadline ? 'cancel_at_deadline' : 'wait_only_no_cancel',
    endAt: Math.max(...workers.map((w) => w.stoppedAt ?? w.startAt)),
    outcomes: workers.map(({ signal, ...rest }) => rest),
    cancelEvents,
    cancelSignalCount: cancelEvents.length,
    fulfilledCount: workers.filter((w) => w.status === 'fulfilled').length,
    abortedCount: workers.filter((w) => w.status === 'aborted').length,
    totalComputeMs,
    wastedAfterEntryMs,
  };
}

// 把一个定时慢调用包装成 task：durationMs 后兑现；收到取消信号立刻清掉定时器并失败，
// 这样下层的计算/等待真正停下来，而不是 Promise 被遗忘。
export function timedTask(durationMs, options = {}) {
  const {
    label = 'downstream',
    timerImpl = globalThis.setTimeout,
    clearTimerImpl = globalThis.clearTimeout,
  } = options;
  return (signal) =>
    new Promise((resolve, reject) => {
      const timer = timerImpl(() => resolve({ label, durationMs }), durationMs);
      signal.onAbort(() => {
        clearTimerImpl(timer);
        reject(new DeadlineAbortError('deadline_exceeded'));
      });
    });
}

// 真实并行执行：tasks 是 (signal) => Promise 的数组。
// deadlineMs 内全部完成则正常返回；到点未完成的任务，其信号全部 abort，
// 每个任务按自己的结算结果返回（fulfilled / aborted / rejected）。
export async function runParallelWithDeadline(tasks, options = {}) {
  const {
    deadlineMs,
    timerImpl = globalThis.setTimeout,
    clearTimerImpl = globalThis.clearTimeout,
  } = options;
  if (!(deadlineMs >= 0)) throw new Error('deadlineMs 必须是非负数');

  const scope = createScope();
  const startedAt = Date.now();
  const deadlineTimer = timerImpl(() => {
    scope.abort('deadline_exceeded', Date.now());
  }, deadlineMs);

  const outcomes = await Promise.all(
    (tasks ?? []).map(
      (task, index) =>
        new Promise((resolve) => {
          const signal = createSignal();
          scope.attach(signal);
          let settled = false;
          const finish = (outcome) => {
            if (settled) return;
            settled = true;
            resolve(outcome);
          };

          signal.onAbort((reason, at) => {
            finish({ index, status: 'aborted', reason, cancelledAt: at });
          });

          let taskPromise;
          try {
            taskPromise = task(signal);
          } catch (error) {
            finish({ index, status: 'rejected', error: String(error?.message ?? error) });
            return;
          }
          Promise.resolve(taskPromise).then(
            (value) => finish({ index, status: 'fulfilled', value, finishedAt: Date.now() }),
            (error) =>
              finish({
                index,
                status: 'rejected',
                aborted: error instanceof DeadlineAbortError || error?.code === 'DEADLINE_ABORTED',
                error: String(error?.message ?? error),
              }),
          );
        }),
    ),
  );

  clearTimerImpl(deadlineTimer);
  return {
    outcomes,
    aborted: outcomes.filter((o) => o.status === 'aborted').length,
    fulfilled: outcomes.filter((o) => o.status === 'fulfilled').length,
    rejected: outcomes.filter((o) => o.status === 'rejected').length,
    elapsedMs: Date.now() - startedAt,
  };
}

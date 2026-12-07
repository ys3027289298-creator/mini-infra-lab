// 取消信号：截止点到了、上游放弃了，都必须把取消信号发给每一个在途调用。
// 只在等待侧不再 await 不算取消，下层的计算还会继续占用资源。

export class DeadlineAbortError extends Error {
  constructor(reason = 'aborted') {
    super(`调用已取消: ${reason}`);
    this.name = 'DeadlineAbortError';
    this.code = 'DEADLINE_ABORTED';
    this.reason = reason;
  }
}

export function isAbortError(error) {
  return (
    error instanceof DeadlineAbortError ||
    error?.code === 'DEADLINE_ABORTED' ||
    error?.name === 'AbortError'
  );
}

// 一个可广播的取消信号：abort 幂等，监听器收到 (reason, at)，单个监听器异常不影响其余分支
export function createSignal() {
  const listeners = new Set();
  const signal = {
    aborted: false,
    reason: null,
    abortedAt: null,
    onAbort(fn) {
      if (typeof fn !== 'function') return () => {};
      if (signal.aborted) {
        try {
          fn(signal.reason, signal.abortedAt);
        } catch {
          // 监听器自身的错误不能挡住取消广播
        }
        return () => {};
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort(reason = 'cancelled', at = Date.now()) {
      if (signal.aborted) return false;
      signal.aborted = true;
      signal.reason = reason;
      signal.abortedAt = at;
      for (const fn of [...listeners]) {
        try {
          fn(reason, at);
        } catch {
          // 同上
        }
      }
      listeners.clear();
      return true;
    },
  };
  return signal;
}

// 取消作用域：一个父信号下面挂多个并行子信号。
// 父取消 -> 广播给全部子信号；后挂的子信号若父已取消，立即跟随，不漏掉并行分支。
export function createScope(parent = null) {
  const signal = createSignal();
  const children = new Set();

  if (parent) {
    parent.onAbort((reason, at) => signal.abort(reason, at));
  }
  signal.onAbort((reason, at) => {
    for (const child of children) child.abort(reason, at);
  });

  return {
    signal,
    attach(child) {
      children.add(child);
      if (signal.aborted) child.abort(signal.reason ?? 'parent_aborted', signal.abortedAt ?? 0);
      return child;
    },
    detach(child) {
      children.delete(child);
      return child;
    },
    abort(reason, at) {
      return signal.abort(reason, at);
    },
    get size() {
      return children.size;
    },
  };
}

// 向一组信号各发一次取消，返回本轮真正触发的信号数（已取消的不重复计数）
export function cancelSignals(signals, reason, at) {
  let triggered = 0;
  for (const signal of signals ?? []) {
    if (signal && typeof signal.abort === 'function' && signal.abort(reason, at)) triggered += 1;
  }
  return triggered;
}

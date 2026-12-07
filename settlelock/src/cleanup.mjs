// 兜底释放：任务异常退出时锁没释放，要等过期，这段等待里所有请求都在排队。
//
// 三层兜底，按触发时机从快到慢：
//   1. 正常完成 / 可捕获异常：业务侧 finally 里 release（每条路径都要有）；
//   2. 进程退出（exit / SIGINT / SIGTERM / uncaughtException）：注册的
//      exit handler 按注册顺序同步释放，释放记录同步写库——写库必须是
//      同步的，进程退出时异步回调不会被调度；
//   3. 以上都没走到（kill -9、断电）：只能等 TTL 过期，由定时任务
//      sweep 扫掉并落库（store.mjs 的 sweep，reason='ttl_sweep'）。
//
// 关键点：兜底释放的「记录」和「释放动作」都不能只依赖 async。
// 这里的 createExitCleanup 不直接绑 process，而是接收一个 emitter 接口，
// 便于单测且不污染测试进程；真实进程里传 process 即可。

// 同步落库接口：db 至少要有一个同步的 recordCleanup(entry) 方法。
// 返回 undefined 时视为写入失败——调用方要把失败数计进 summary，
// 不能假装写成功了。
export function createCleanupLog({ recordCleanup }) {
  const entries = [];
  let failures = 0;
  return {
    // 同步写：进程退出路径上不允许 await。
    write(entry) {
      const row = { at: entry.at, key: entry.key, holder: entry.holder, token: entry.token ?? null, reason: entry.reason, ok: entry.ok !== false };
      entries.push(row);
      if (typeof recordCleanup === 'function') {
        try {
          recordCleanup(row);
        } catch {
          failures += 1;
          row.ok = false;
        }
      }
      return row;
    },
    get entries() { return entries; },
    get failures() { return failures; },
  };
}

// 退出兜底：登记「进程退出时要释放的锁」，并在退出事件上统一释放 + 落库。
//   release:     (key, holder, { token, at, reason }) => result，通常是 store.release
//   currentTime: 同步取时间
//   emitter:     { on(event, fn) } / { off }，真实进程传 process
//   events:      要监听的退出事件，默认覆盖正常退出和信号
// 每个事件处理器都必须是同步的；一旦开始退出就不再接受新的锁登记。
export function createExitCleanup({
  release,
  currentTime = () => Date.now(),
  cleanupLog,
  emitter,
  events = ['exit', 'SIGINT', 'SIGTERM', 'uncaughtException'],
} = {}) {
  const pending = new Map(); // key -> { holder, token, resource }
  let draining = false;
  let released = 0;
  let failed = 0;
  const handlers = [];

  function register(key, { holder, token, resource = null } = {}) {
    if (draining) return { ok: false, reason: 'shutting_down' };
    pending.set(key, { holder, token, resource });
    return { ok: true, registered: pending.size };
  }

  function unregister(key) {
    pending.delete(key);
  }

  // 同步执行：按逆序释放，逐条写清理记录；单条失败不阻断其余条目。
  function drain(reason = 'process_exit') {
    if (draining) return summary();
    draining = true;
    const at = currentTime();
    const items = [...pending.entries()].reverse();
    for (const [key, info] of items) {
      let result;
      try {
        result = release(key, info.holder, { token: info.token, at, reason });
      } catch (err) {
        result = { ok: false, reason: 'release_exception', error: String(err?.message ?? err) };
      }
      const ok = Boolean(result?.ok);
      if (ok) released += 1; else failed += 1;
      cleanupLog?.write({
        key, holder: info.holder, token: info.token, at, reason,
        ok,
        resource: info.resource,
      });
    }
    pending.clear();
    return summary();
  }

  function summary() {
    return { draining, released, failed, left: pending.size };
  }

  function attach() {
    if (!emitter || typeof emitter.on !== 'function') return 0;
    for (const ev of events) {
      const fn = () => drain(`process_exit:${ev}`);
      handlers.push([ev, fn]);
      emitter.on(ev, fn);
    }
    return handlers.length;
  }

  function detach() {
    if (emitter && typeof emitter.off === 'function') {
      for (const [ev, fn] of handlers) emitter.off(ev, fn);
    }
    handlers.length = 0;
  }

  return {
    register,
    unregister,
    drain,
    attach,
    detach,
    summary,
    get pending() { return [...pending.keys()]; },
  };
}

// 一个最小的递归结算例子：同一批任务递归调用时会再次尝试加锁。
// 锁键只由资源决定，重入靠比较锁记录里的 holder 识别自己，
// 不会把同批任务卡死。返回每层的加锁结果，便于测试断言「第 2 层拿到 reentrant」。
export function recursiveSettle(store, holder, resource, { depth = 3, at = 0, ttlMs } = {}) {
  const key = `settle:${resource}`;
  const results = [];
  for (let level = 1; level <= depth; level++) {
    const r = store.acquire(key, holder, { at, ttlOverride: ttlMs });
    if (!r.ok) return { ok: false, failedAt: level, results, reason: r.reason };
    results.push({ level, reentrant: Boolean(r.reentrant), token: r.token });
  }
  // 释放按层级逆序；最后一层（depth 降到 0）才真正删键。
  for (let level = depth; level >= 1; level--) {
    if (level === 1) store.release(key, holder, { at, reason: 'done' });
  }
  return { ok: true, results };
}

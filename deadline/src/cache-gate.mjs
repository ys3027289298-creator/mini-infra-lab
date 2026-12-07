// 缓存路径的截止点约束：命中缓存省掉的是计算，省不掉时间检查。
// 缓存本身也可能慢（网络缓存、序列化大对象），读缓存之前先查截止点，
// 读取过程中再用取消信号竞速；慢缓存超过剩余时间就及时退，不陪它等到底。

import { createSignal, isAbortError, DeadlineAbortError } from './signal.mjs';

// 读缓存前的第一道检查：截止点已到就直接退，连缓存都不碰
export function cacheGateBeforeRead(deadline, now) {
  const remainingMs = Math.max(0, deadline - now);
  if (remainingMs <= 0) {
    return { proceed: false, outcome: 'deadline_exceeded', reason: 'deadline_exceeded', remainingMs: 0 };
  }
  return { proceed: true, remainingMs };
}

// 确定性推演一次缓存读（虚拟时间）：
// readMs 是缓存自身耗时；读完时刻晚于截止点就判 cache_deadline 并发出取消。
export function simulateCacheRead(options = {}) {
  const { key = null, readMs = 0, deadline = Infinity, now = 0, hit = true, value = undefined } = options;
  const gate = cacheGateBeforeRead(deadline, now);
  if (!gate.proceed) {
    return {
      key,
      hit: false,
      outcome: 'deadline_exceeded',
      checkedBeforeRead: true,
      readMs: 0,
      waitedMs: 0,
      signalSent: false,
      remainingMs: 0,
    };
  }
  const finishAt = now + readMs;
  if (finishAt > deadline) {
    return {
      key,
      hit: false,
      outcome: 'cache_deadline',
      checkedBeforeRead: true,
      startedAt: now,
      abortedAt: deadline,
      readMs,
      waitedMs: deadline - now,
      signalSent: true,
      remainingMs: 0,
    };
  }
  return {
    key,
    hit: Boolean(hit),
    outcome: hit ? 'cache_hit' : 'cache_miss',
    checkedBeforeRead: true,
    startedAt: now,
    finishedAt: finishAt,
    readMs,
    waitedMs: readMs,
    signalSent: false,
    value: hit ? value : undefined,
    remainingMs: deadline - finishAt,
  };
}

// 慢缓存适配器：get(key, signal) 在 delayMs 后返回；信号触发时清定时器并以取消失败
export function createSlowCache(options = {}) {
  const { delayMs = 0, value = 'cached-value', fail = false } = options;
  return {
    async get(key, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DeadlineAbortError(signal.reason ?? 'cache_aborted'));
          return;
        }
        const timer = setTimeout(() => {
          if (fail) {
            reject(new Error('cache backend unavailable'));
            return;
          }
          resolve({ key, value, at: Date.now() });
        }, delayMs);
        signal?.onAbort?.(() => {
          clearTimeout(timer);
          reject(new DeadlineAbortError('cache_deadline'));
        });
      });
    },
  };
}

// 带截止点的缓存读（真实异步）：截止点到点 abort 本次缓存读；
// 缓存故障照常抛出，由上层决定回源还是降级。
export async function readCacheWithDeadline(cache, key, options = {}) {
  const { deadline, now = () => Date.now(), parentSignal = null } = options;
  const current = now();
  const gate = cacheGateBeforeRead(deadline, current);
  if (!gate.proceed) {
    return { key, hit: false, outcome: 'deadline_exceeded', remainingMs: 0 };
  }

  const signal = createSignal();
  if (parentSignal) {
    parentSignal.onAbort((reason, at) => signal.abort(reason, at));
  }
  const waitMs = Math.max(0, deadline - now());
  const deadlineTimer = setTimeout(() => signal.abort('deadline_exceeded', now()), waitMs);

  try {
    const entry = await cache.get(key, signal);
    clearTimeout(deadlineTimer);
    if (signal.aborted) {
      return { key, hit: false, outcome: 'cache_deadline', reason: signal.reason };
    }
    return { key, hit: true, outcome: 'cache_hit', value: entry?.value, readAt: now() };
  } catch (error) {
    clearTimeout(deadlineTimer);
    if (isAbortError(error) || signal.aborted) {
      return { key, hit: false, outcome: 'cache_deadline', reason: signal.reason ?? 'deadline_exceeded' };
    }
    throw error;
  }
}

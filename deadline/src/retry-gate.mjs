// 重试的剩余时间门：重试会消耗剩余时间，不看还剩多少就重试，
// 剩余不足时大概率还是超时，属于负收益。最小剩余时间按一次调用的典型耗时定出。

const RETRYABLE_KINDS = new Set(['timeout', 'unavailable', 'reset', 'connection_reset']);

// 最小剩余时间 = 一次典型调用耗时（可乘系数）；需要等待退避时再加上退避时长
export function minRemainingForRetry(typicalCallMs, { factor = 1, backoffMs = 0 } = {}) {
  const typical = Math.max(0, Number(typicalCallMs) || 0);
  const backoff = Math.max(0, Number(backoffMs) || 0);
  return Math.ceil(typical * factor) + backoff;
}

// 只看时间这一维：剩余时间够不够再跑一次典型调用
export function canRetryByRemaining(options = {}) {
  const { remainingMs = 0, typicalCallMs = 0, factor = 1, backoffMs = 0 } = options;
  const minRemainingMs = minRemainingForRetry(typicalCallMs, { factor, backoffMs });
  const allow = remainingMs >= minRemainingMs;
  return {
    allow,
    remainingMs: Math.max(0, remainingMs),
    minRemainingMs,
    shortBy: Math.max(0, minRemainingMs - remainingMs),
  };
}

// 综合重试判定：错误类型可重试 + 次数未到上限 + 剩余时间够下一次调用
// attempt 表示已经完成的尝试次数（第一次失败后 attempt=1）
export function retryDecision(options = {}) {
  const {
    kind = 'unknown',
    attempt = 0,
    maxAttempts = 3,
    deadline,
    now = 0,
    typicalCallMs = 0,
    factor = 1,
    backoffMs = 0,
  } = options;

  const remainingMs = Math.max(0, deadline - now);
  if (!RETRYABLE_KINDS.has(kind)) {
    return { retry: false, reason: 'not_retryable', kind, remainingMs };
  }
  if (attempt >= maxAttempts) {
    return { retry: false, reason: 'max_attempts', attempt, maxAttempts, remainingMs };
  }
  const gate = canRetryByRemaining({ remainingMs, typicalCallMs, factor, backoffMs });
  if (!gate.allow) {
    return { retry: false, reason: 'insufficient_remaining', kind, attempt, ...gate };
  }
  return { retry: true, reason: 'ok', kind, attempt, ...gate };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 带截止点的重试循环：每次失败后先过时间门，低于最小剩余就停止，不做无用重试。
// call({ attempt, signal }) 抛错时可带 kind（timeout/unavailable/...）。
// onEvent 接收过程事件，demo 与测试据此统计被省下的重试。
export async function runWithRetry(options = {}) {
  const {
    call,
    deadline,
    now = () => Date.now(),
    maxAttempts = 3,
    typicalCallMs = 1000,
    factor = 1,
    backoff = () => 0,
    sleep = defaultSleep,
    onEvent = null,
  } = options;

  const events = [];
  const emit = (event) => {
    events.push(event);
    if (typeof onEvent === 'function') onEvent(event);
  };

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (deadline - now() <= 0) {
      emit({ type: 'skip', attempt, reason: 'deadline_exceeded' });
      return { ok: false, attempts: attempt - 1, reason: 'deadline_exceeded', events, lastError };
    }

    try {
      const value = await call({ attempt });
      emit({ type: 'success', attempt });
      return { ok: true, value, attempts: attempt, events };
    } catch (error) {
      lastError = error;
      const kind = error?.kind ?? error?.code ?? 'timeout';
      emit({ type: 'failure', attempt, kind, message: String(error?.message ?? error) });

      if (attempt >= maxAttempts) {
        emit({ type: 'giveup', attempt, reason: 'max_attempts' });
        return { ok: false, attempts: attempt, reason: 'max_attempts', error, events };
      }

      const backoffMs = typeof backoff === 'function' ? backoff(attempt) : backoff;
      const decision = retryDecision({
        kind,
        attempt,
        maxAttempts,
        deadline,
        now: now(),
        typicalCallMs,
        factor,
        backoffMs,
      });

      if (!decision.retry) {
        emit({ type: 'retry_skipped', attempt, reason: decision.reason, remainingMs: decision.remainingMs, minRemainingMs: decision.minRemainingMs });
        return { ok: false, attempts: attempt, reason: decision.reason, error, events, decision };
      }

      emit({ type: 'backoff', attempt, waitMs: backoffMs });
      if (backoffMs > 0) await sleep(backoffMs);
    }
  }

  return { ok: false, attempts: maxAttempts, reason: 'max_attempts', error: lastError, events };
}


// 熔断：三态 + 爬坡放量、独立触发的半开入口、连续成功试探、缓存共享状态、只读快照。
//
// 这次事故的根因：半开入口原本只靠 canPass() 在业务调用路上懒触发，
// 而打开熔断时把恢复定时器一起停掉了——零流量（或调用全部被拒）时没有任何东西
// 能把状态从 open 推到 half_open，于是熔断开了 40 分钟，最后靠人手动关。
// 修法是把“进入半开”的触发条件从被熔断的调用里独立出来：
//   1) 打开瞬间自挂一个独立恢复定时器（也可由外部健康探测驱动）；
//   2) 半开要求连续 successThreshold 次成功，单次偶然成功不放行；
//   3) 试探通过后按 ramp.stages 比例逐步放量，任一档失败立刻重开。
// 所有时间都走注入的 now()，状态迁移不含随机数，同一失败串重放两次迁移完全一致。

// 确定性比例门：累计额度，每来一次调用加 ratio，攒够 1 放行一次。
// ratio=0.1 时恰好每 10 次放行 1 次，没有 Math.random，重放可复现。
export function createRatioGate(ratio) {
  let credit = 0;
  return function admit() {
    credit += ratio;
    if (credit >= 1 - 1e-12) {
      credit = credit - 1;
      if (credit < 0) credit = 0;
      return true;
    }
    return false;
  };
}

// 缓存：计数和熔断状态都写这里，多实例共享同一份。
// 生产里换成 Redis 适配器只需实现 get/set/delete（值统一 JSON 字符串）。
export class MemoryCache {
  constructor({ now = () => Date.now() } = {}) {
    this.map = new Map();
    this.now = now;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expireAt !== undefined && this.now() >= entry.expireAt) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }
  set(key, value, { ttlMs } = {}) {
    this.map.set(key, { value, expireAt: ttlMs > 0 ? this.now() + ttlMs : undefined });
    return value;
  }
  delete(key) { return this.map.delete(key); }
  has(key) { return this.get(key) !== undefined; }
  keys() { return [...this.map.keys()]; }
  clear() { this.map.clear(); }
}

// 手工定时器驱动：测试里用 advance(ms) 精确触发到期回调，不依赖真实墙钟。
export function createManualTimers(start = 0) {
  let elapsed = start;
  let nextId = 0;
  const queue = [];
  return {
    now: () => elapsed,
    setTimeout(fn, ms) {
      const id = ++nextId;
      queue.push({ id, at: elapsed + Math.max(0, ms | 0), fn });
      queue.sort((a, b) => a.at - b.at || a.id - b.id);
      return id;
    },
    clearTimeout(id) {
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1);
    },
    // 推进虚拟时间并触发所有到期回调；回调里新挂的定时器按新时刻排队
    advance(ms) {
      const target = elapsed + Math.max(0, ms | 0);
      elapsed = target;
      const due = queue.splice(0, queue.length).filter((q) => q.at <= target);
      for (const q of due) q.fn();
      return due.length;
    },
    pending() { return queue.length; },
  };
}

const realTimers = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    // 恢复定时器不能拖住进程退出，也不该让测试进程挂住
    if (typeof handle.unref === 'function') handle.unref();
    return handle;
  },
  clearTimeout(handle) { clearTimeout(handle); },
};

const DEFAULT_RAMP = null;

export function createBreaker({
  name = 'default',
  failureThreshold = 3,
  successThreshold = 2,
  openMs = 1000,
  halfOpenProbes,
  ramp = DEFAULT_RAMP,
  now = () => Date.now(),
  autoTimer = true,
  timers = realTimers,
  initial = null,
  onSnapshot = null,
} = {}) {
  // ---- 内部状态（可由缓存快照水合）----
  let state = initial?.state ?? 'closed'; // closed | open | half_open | ramping
  let failures = initial?.failures ?? 0;
  let successes = initial?.successes ?? 0; // 半开里连续成功次数
  let probesUsed = initial?.probesUsed ?? 0;
  let openedAt = initial?.openedAt ?? 0;
  let halfOpenAt = initial?.halfOpenAt ?? 0;
  let closedAt = initial?.closedAt ?? 0;
  let trips = initial?.trips ?? 0;
  let triggerSource = initial?.triggerSource ?? null; // timer | probe | lazy
  let history = Array.isArray(initial?.history) ? initial.history.slice(-200) : [];
  let rampState = initial?.ramp ? { ...initial.ramp } : null;
  let rampGate = ramp ? createRatioGate(rampState?.ratio ?? ramp.stages[0]) : null;
  let recoveryTimer = null;

  const probeQuota = halfOpenProbes ?? successThreshold;
  const emit = (snapshot) => { try { onSnapshot?.(snapshot); } catch { /* 缓存写失败不该影响熔断判定 */ } };
  const snapshot = () => ({
    name,
    state,
    failures,
    failureThreshold,
    successes,
    successThreshold,
    consecutiveSuccesses: successes,
    probesUsed,
    probeQuota,
    openMs,
    openedAt,
    halfOpenAt,
    closedAt,
    now: now(),
    trips,
    triggerSource,
    ramp: rampState
      ? { ...rampState, stages: ramp.stages, stageMs: ramp.stageMs ?? 0, stageSuccesses: ramp.stageSuccesses ?? 1 }
      : null,
    history: history.slice(-30),
  });
  const persist = () => emit(snapshot());

  function pushEvent(from, to, reason, extra = {}) {
    const ev = { at: now(), from, to, reason, ...extra };
    history.push(ev);
    if (history.length > 200) history = history.slice(-200);
    persist();
    return ev;
  }

  function clearRecoveryTimer() {
    if (recoveryTimer !== null) {
      timers.clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  }

  // 独立触发的核心：打开熔断时就把恢复定时器挂上。
  // 它不属于任何一次被熔断的调用，调用路全被拒、零流量，它照样会响。
  function armRecoveryTimer() {
    clearRecoveryTimer();
    if (!autoTimer) return;
    recoveryTimer = timers.setTimeout(() => {
      recoveryTimer = null;
      if (state === 'open') enterHalfOpen('timer');
    }, openMs);
  }

  function enterHalfOpen(source) {
    if (state !== 'open') return false;
    clearRecoveryTimer(); // 触发已完成，定时器生命周期到此结束
    state = 'half_open';
    halfOpenAt = now();
    successes = 0;
    probesUsed = 0;
    triggerSource = source;
    pushEvent('open', 'half_open', source === 'timer' ? 'independent_timer'
      : source === 'probe' ? 'external_probe' : 'lazy_canpass', { source });
    return true;
  }

  function trip(reason = 'failure_threshold') {
    state = 'open';
    openedAt = now();
    trips += 1;
    successes = 0;
    probesUsed = 0;
    triggerSource = null;
    rampState = null;
    rampGate = null;
    pushEvent('closed', 'open', reason, { failures, failureThreshold });
    armRecoveryTimer();
  }

  function reopen(reason) {
    const from = state;
    state = 'open';
    openedAt = now();
    trips += 1;
    successes = 0;
    probesUsed = 0;
    triggerSource = null;
    rampState = null; // 爬坡中失败：放量作废，回到完整熔断，冷却后重新试探
    rampGate = null;
    pushEvent(from, 'open', reason);
    armRecoveryTimer();
  }

  function completeProbes() {
    if (ramp) {
      state = 'ramping';
      rampState = { index: 0, ratio: ramp.stages[0], stageAt: now(), stageSuccesses: 0 };
      rampGate = createRatioGate(ramp.stages[0]);
      pushEvent('half_open', 'ramping', 'consecutive_probes_passed', {
        successes, stages: ramp.stages,
      });
    } else {
      state = 'closed';
      closedAt = now();
      pushEvent('half_open', 'closed', 'consecutive_probes_passed', { successes });
    }
  }

  function advanceRampIfReady(t) {
    if (state !== 'ramping' || !rampState || !ramp) return null;
    const dwellMs = ramp.stageMs ?? 0;
    const needStreak = ramp.stageSuccesses ?? 1;
    const dwellOk = t - rampState.stageAt >= dwellMs;
    const streakOk = rampState.stageSuccesses >= needStreak;
    if (!dwellOk || !streakOk) return null;
    if (rampState.index >= ramp.stages.length - 1) {
      state = 'closed';
      closedAt = t;
      rampState = null;
      rampGate = null;
      return pushEvent('ramping', 'closed', 'ramp_complete', { ratio: 1 });
    }
    rampState.index += 1;
    rampState.ratio = ramp.stages[rampState.index];
    rampState.stageAt = t;
    rampState.stageSuccesses = 0;
    rampGate = createRatioGate(rampState.ratio);
    return pushEvent('ramping', 'ramping', 'ramp_stage', {
      stage: rampState.index, ratio: rampState.ratio,
    });
  }

  function admitHalfOpen() {
    if (probesUsed >= probeQuota) {
      return { ok: false, reason: 'probe_quota', probesUsed, quota: probeQuota };
    }
    const probe = probesUsed;
    probesUsed += 1;
    persist();
    return { ok: true, half: true, probe, probesUsed, quota: probeQuota };
  }

  function admitRamp() {
    const ratio = rampState.ratio;
    const admitted = rampGate();
    persist();
    return {
      ok: admitted,
      half: false,
      ramp: true,
      ratio,
      stage: rampState.index,
      stageCount: ramp.stages.length,
      reason: admitted ? undefined : 'ramp_ratio',
    };
  }

  const api = {
    get name() { return name; },
    get state() { return state; },
    get trips() { return trips; },
    get failures() { return failures; },
    get successes() { return successes; },
    get lastClosedAt() { return closedAt; },
    get history() { return history.slice(); },

    // 只读快照：服务端状态接口和界面都读它，不提供任何改状态的入口
    snapshot,

    // 显式时间驱动：测试/仿真在推进时钟后调用，独立触发不依赖业务调用
    tick(t = now()) {
      const events = [];
      if (state === 'open' && t - openedAt >= openMs) {
        if (enterHalfOpen('timer')) events.push(history[history.length - 1]);
      }
      if (state === 'ramping') {
        const ev = advanceRampIfReady(t);
        if (ev) events.push(ev);
      }
      return events;
    },
    //  delta 风格：把虚拟/当前时间向前推 ms 再泵一次
    advance(ms) { return this.tick(now() + ms); },
    pump() { return this.tick(now()); },

    // 外部健康探测的独立入口：探针确认下游就绪后，用它把 open 推进半开。
    // 之后的试探结果仍走 record()，连续成功规则不变。
    triggerHalfOpen(source = 'probe') {
      return enterHalfOpen(source === 'timer' ? 'timer' : 'probe');
    },

    // 先判断能不能放行：闭合全放；开态冷却由独立定时器负责，
    // 这里保留懒触发只是兜底（没有独立驱动时旧行为仍然成立）。
    canPass() {
      if (state === 'closed') return { ok: true };
      if (state === 'open') {
        if (now() - openedAt >= openMs) {
          enterHalfOpen('lazy');
          return admitHalfOpen();
        }
        return { ok: false, left: Math.max(0, openMs - (now() - openedAt)) };
      }
      if (state === 'half_open') return admitHalfOpen();
      if (state === 'ramping') return admitRamp();
      return { ok: false, reason: 'unknown_state' };
    },

    // 记录一次调用/试探的结果
    record(ok) {
      if (ok) {
        failures = 0;
        if (state === 'half_open') {
          successes += 1; // 必须连续：失败分支会把它清零并重开
          if (successes >= successThreshold) completeProbes();
        } else if (state === 'ramping' && rampState) {
          rampState.stageSuccesses += 1;
          advanceRampIfReady(now());
        }
      } else if (state === 'half_open') {
        reopen('half_open_probe_failed');
      } else if (state === 'ramping') {
        reopen('ramp_failure');
      } else if (state === 'closed') {
        failures += 1;
        if (failures >= failureThreshold) trip();
      }
      // open 状态下飞行请求的失败不重复计熔断、不刷新 openedAt
      persist();
      return state;
    },

    // 把一次受保护调用走完整：canPass -> fn -> record。
    // 被比例门/配额拦下时不执行 fn，返回 skipped，由上游决定排队或重试。
    async call(fn) {
      const gate = this.canPass();
      if (!gate.ok) return { ok: false, skipped: true, gate };
      try {
        const value = await fn();
        this.record(true);
        return { ok: true, value, gate };
      } catch (error) {
        this.record(false);
        return { ok: false, error, gate };
      }
    },

    // 停止独立定时器（测试收尾/进程退出）；不改变当前状态
    dispose() { clearRecoveryTimer(); },
  };

  // 水合了一个 open 快照时，独立定时器也要按剩余冷却重新挂上，
  // 否则多实例重启后又会回到“没人触发半开”的老问题。
  if (initial?.state === 'open') armRecoveryTimer();
  return api;
}

// 缓存支撑的熔断：计数与状态序列化进 store，构造时先读缓存水合。
// store 只需实现 get/set；内存用 MemoryCache，接 Redis 时包一层 JSON 适配器即可。
export function createCachedBreaker({
  store,
  key = 'circuit:default',
  name,
  ...options
} = {}) {
  if (!store) throw new Error('createCachedBreaker 需要 store（MemoryCache 或 Redis 适配器）');
  const raw = store.get(key);
  const initial = raw == null ? null : (typeof raw === 'string' ? JSON.parse(raw) : raw);
  const breaker = createBreaker({
    ...options,
    name: name ?? initial?.name ?? key,
    initial,
    onSnapshot: (snapshot) => { store.set(key, JSON.stringify(snapshot)); },
  });
  // 确保缓存里至少有一份当前状态（含初始 closed）
  store.set(key, JSON.stringify(breaker.snapshot()));
  return breaker;
}

// 只读注册表：状态服务从这里（或直接从缓存）读所有熔断器的快照。
export class BreakerRegistry {
  constructor() { this.breakers = new Map(); }
  add(name, breaker) { this.breakers.set(name, breaker); return breaker; }
  get(name) { return this.breakers.get(name); }
  list() {
    return [...this.breakers.entries()].map(([n, b]) => b.snapshot());
  }
  has(name) { return this.breakers.has(name); }
}

// 失败率熔断：按窗口内的比例，比连续计数更稳
export function failureRate(window, { threshold = 0.5, minSamples = 10 } = {}) {
  if (!window?.length) return { rate: 0, trip: false };
  const bad = window.filter((x) => !x).length;
  const rate = bad / window.length;
  return { rate, trip: window.length >= minSamples && rate >= threshold };
}

// 误差校验：预测与实测偏差不超过 tol（默认两成）
export function withinTolerance(predicted, actual, tol = 0.2) {
  if (!Number.isFinite(predicted) || !Number.isFinite(actual)) return false;
  if (predicted === 0) return actual === 0;
  return Math.abs(actual - predicted) / Math.abs(predicted) <= tol + 1e-12;
}


// 熔断：三态、阈值、半开探测、恢复
export function createBreaker({ failureThreshold = 3, successThreshold = 2, openMs = 1000, now = () => Date.now() } = {}) {
  let state = 'closed';
  let failures = 0;
  let successes = 0;
  let openedAt = 0;
  return {
    get state() { return state; },
    // 先判断能不能放行：开态要等冷却，冷却后进半开
    canPass() {
      if (state === 'closed') return { ok: true };
      if (state === 'open') {
        if (now() - openedAt >= openMs) { state = 'half_open'; successes = 0; return { ok: true, half: true }; }
        return { ok: false, left: openMs - (now() - openedAt) };
      }
      return { ok: true, half: true };
    },
    record(ok) {
      if (ok) {
        failures = 0;
        if (state === 'half_open') {
          successes++;
          if (successes >= successThreshold) state = 'closed';
        }
      } else {
        failures++;
        if (state === 'half_open') { state = 'open'; openedAt = now(); successes = 0; }
        else if (failures >= failureThreshold) { state = 'open'; openedAt = now(); }
      }
      return state;
    },
  };
}

// 失败率熔断：按窗口内的比例，比连续计数更稳
export function failureRate(window, { threshold = 0.5, minSamples = 10 } = {}) {
  if (!window?.length) return { rate: 0, trip: false };
  const bad = window.filter((x) => !x).length;
  const rate = bad / window.length;
  return { rate, trip: window.length >= minSamples && rate >= threshold };
}

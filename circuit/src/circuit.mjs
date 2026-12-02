
// 熔断：三态、阈值、半开探测、恢复
// halfOpenProbes：半开时单独发放的探测配额，不能把正常流量混进来，
// 否则探测请求会被真实流量淹没，永远成功不了、熔断打不开。
export function createBreaker({ failureThreshold = 3, successThreshold = 2, openMs = 1000, halfOpenProbes = 3, now = () => Date.now() } = {}) {
  let state = 'closed';
  let failures = 0;
  let successes = 0;
  let probesUsed = 0;
  let openedAt = 0;
  let trips = 0;
  let closedAt = 0;
  return {
    get state() { return state; },
    get trips() { return trips; },
    // 先判断能不能放行：开态要等冷却，冷却后进半开
    canPass() {
      if (state === 'closed') return { ok: true };
      if (state === 'open') {
        if (now() - openedAt >= openMs) { state = 'half_open'; successes = 0; probesUsed = 0; return { ok: true, half: true, probe: probesUsed++ }; }
        return { ok: false, left: openMs - (now() - openedAt) };
      }
      // 半开：只放探测配额，配额用完就拒绝，等下一轮冷却
      if (probesUsed >= halfOpenProbes) return { ok: false, reason: 'probe_quota', left: 0 };
      return { ok: true, half: true, probe: probesUsed++ };
    },
    record(ok) {
      if (ok) {
        failures = 0;
        if (state === 'half_open') {
          successes++;
          if (successes >= successThreshold) { state = 'closed'; closedAt = now(); }
        }
      } else {
        failures++;
        // 已经开态时不再重复计一次熔断，飞行中的请求失败不该刷新熔断次数
        if (state === 'open') return state;
        if (state === 'half_open') { state = 'open'; openedAt = now(); probesUsed = 0; successes = 0; trips++; }
        else if (failures >= failureThreshold) { state = 'open'; openedAt = now(); trips++; }
      }
      return state;
    },
    get lastClosedAt() { return closedAt; },
  };
}

// 失败率熔断：按窗口内的比例，比连续计数更稳
export function failureRate(window, { threshold = 0.5, minSamples = 10 } = {}) {
  if (!window?.length) return { rate: 0, trip: false };
  const bad = window.filter((x) => !x).length;
  const rate = bad / window.length;
  return { rate, trip: window.length >= minSamples && rate >= threshold };
}

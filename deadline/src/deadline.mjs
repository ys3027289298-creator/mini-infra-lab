
// 截止时间：剩余时间传播、逐层扣减、超时判定
export function remaining(deadline, now) {
  return Math.max(0, deadline - now);
}

// 传播：上游的剩余时间要减去本层处理耗时，再传给下游，不能各算各的
export function propagate(deadline, now, { localCost = 0 } = {}) {
  const left = remaining(deadline, now) - localCost;
  if (left <= 0) return { ok: false, reason: "deadline_exceeded" };
  return { ok: true, deadline: now + left, left };
}

// 超时：下游的超时不能超过剩余时间，否则本层会先于下游断
export function downstreamTimeout(deadline, now, desired) {
  const left = remaining(deadline, now);
  return Math.min(desired, left);
}

// 判定：剩余时间太小就别再发起调用，省下资源
export function tooLate(deadline, now, { min = 50 } = {}) {
  return { late: remaining(deadline, now) < min, left: remaining(deadline, now) };
}

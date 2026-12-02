
// 故障注入：概率、范围、恢复、影响面估算
export function shouldInject({ rate, rand = Math.random, targetMatched = true }) {
  if (!targetMatched) return false;
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return rand() < rate;
}

// 影响面：注入比例乘目标实例数，超过阈值要审批
export function blastRadius(instances, rate, { maxAbsolute = 10 } = {}) {
  const affected = Math.ceil(instances * rate);
  return { affected, tooBig: affected > maxAbsolute, ratio: rate };
}

// 实验时长：超过就一定恢复，防止忘了关
export function withinWindow(startAt, now, durationMs) {
  return now - startAt < durationMs;
}

// 恢复：注入的故障必须能撤销，撤销要幂等
export function createExperiment({ id, rate, targets }) {
  let active = false;
  return {
    start() { active = true; return { ok: true, id }; },
    stop() { if (!active) return { ok: false, reason: 'not_active' }; active = false; return { ok: true, restored: targets.length }; },
    get active() { return active; },
    describe() { return { id, rate, targets: [...targets] }; },
  };
}

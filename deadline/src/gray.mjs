// 灰度验证：新的截止点传播链路与旧的固定超时链路同时跑一段时间。
// 按请求标识做确定性分桶，同一请求重试/复放总是落在同一侧，便于对照与复现；
// 两条泳道用同一套指标汇总，新链路在浪费、取消、无用重试上显著优于旧链路后再全量。

// 稳定哈希分桶：FNV-1a，桶号 0..9999（支持百分位小数），不依赖随机数
export function stableBucket(id, salt = '') {
  const text = `${salt}:${id === undefined || id === null ? '' : String(id)}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 10000;
}

export function createGrayRouter(options = {}) {
  const { percent = 50, salt = 'deadline-propagation' } = options;
  if (!(percent >= 0 && percent <= 100)) throw new Error('percent 必须在 0..100 之间');
  // percent=50 -> 桶阈值 5000，桶号 < 阈值走新链路
  const threshold = Math.round(percent * 100);

  return {
    percent,
    salt,
    threshold,
    bucket(id) {
      return stableBucket(id, salt);
    },
    route(request) {
      const id = typeof request === 'string' || typeof request === 'number' ? request : request?.id;
      return stableBucket(id, salt) < threshold ? 'new' : 'old';
    },
  };
}

export function splitByLane(requests, router) {
  const lanes = { new: [], old: [] };
  for (const request of requests ?? []) {
    lanes[router.route(request)].push(request);
  }
  return lanes;
}

// 汇总一条泳道的对照指标
export function summarizeLane(runs) {
  return (runs ?? []).reduce(
    (acc, run) => ({
      requests: acc.requests + 1,
      succeeded: acc.succeeded + (run?.ok ? 1 : 0),
      wastedAfterEntryMs: acc.wastedAfterEntryMs + (run?.wastedAfterEntryMs ?? 0),
      totalComputeMs: acc.totalComputeMs + (run?.totalComputeMs ?? 0),
      cancelSignals: acc.cancelSignals + (run?.cancelSignalCount ?? 0),
      uselessRetries: acc.uselessRetries + (run?.uselessRetries ?? 0),
      deadlineBails: acc.deadlineBails + (run?.deadlineBails ?? 0),
    }),
    {
      requests: 0,
      succeeded: 0,
      wastedAfterEntryMs: 0,
      totalComputeMs: 0,
      cancelSignals: 0,
      uselessRetries: 0,
      deadlineBails: 0,
    },
  );
}

// 全量判定：样本够、新链路没有白算、失败率不超阈值，且对照组确实复现了浪费
export function rolloutDecision(options = {}) {
  const {
    newLane,
    oldLane,
    minRequests = 30,
    maxNewWasteMs = 0,
    maxNewFailureRate = 0.05,
  } = options;
  const reasons = [];

  if (newLane.requests < minRequests) {
    reasons.push(`新链路样本不足：${newLane.requests} < ${minRequests}`);
  }
  if (newLane.wastedAfterEntryMs > maxNewWasteMs) {
    reasons.push(`新链路仍有用户离开后的白算：${newLane.wastedAfterEntryMs}ms`);
  }
  const newFailureRate = newLane.requests > 0 ? 1 - newLane.succeeded / newLane.requests : 1;
  if (newFailureRate > maxNewFailureRate) {
    reasons.push(`新链路失败率 ${(newFailureRate * 100).toFixed(1)}% 超过阈值 ${(maxNewFailureRate * 100).toFixed(0)}%`);
  }
  if (!oldLane || oldLane.wastedAfterEntryMs <= 0) {
    reasons.push('旧链路对照组没有复现白算，灰度对照没有验证到差异');
  }
  if (oldLane && oldLane.requests < minRequests) {
    reasons.push(`旧链路样本不足：${oldLane.requests} < ${minRequests}`);
  }

  return {
    promote: reasons.length === 0,
    reasons,
    newFailureRate,
    oldWasteMs: oldLane?.wastedAfterEntryMs ?? 0,
    newWasteMs: newLane.wastedAfterEntryMs,
  };
}

function buildReport({ router, lanes, newRuns, oldRuns, decisionOptions }) {
  const newLane = summarizeLane(newRuns);
  const oldLane = summarizeLane(oldRuns);
  const decision = rolloutDecision({ newLane, oldLane, ...decisionOptions });
  return {
    percent: router.percent,
    counts: { new: lanes.new.length, old: lanes.old.length },
    laneIds: lanes,
    newLane,
    oldLane,
    decision,
  };
}

// 跑一批灰度请求：按路由分泳道，分别执行新旧流水线（流水线返回同步指标）
export function runGrayExperiment(options = {}) {
  const { requests = [], router, runNew, runOld, decisionOptions = {} } = options;
  if (!router) throw new Error('需要提供 gray router');
  const lanes = splitByLane(requests, router);
  const newRuns = lanes.new.map((request) => runNew(request));
  const oldRuns = lanes.old.map((request) => runOld(request));
  return buildReport({ router, lanes, newRuns, oldRuns, decisionOptions });
}

// 异步版本：流水线是真实 async 调用时使用，等待全部泳道结算后再汇总判定
export async function runGrayExperimentAsync(options = {}) {
  const { requests = [], router, runNew, runOld, decisionOptions = {} } = options;
  if (!router) throw new Error('需要提供 gray router');
  const lanes = splitByLane(requests, router);
  const [newRuns, oldRuns] = await Promise.all([
    Promise.all(lanes.new.map((request) => runNew(request))),
    Promise.all(lanes.old.map((request) => runOld(request))),
  ]);
  return buildReport({ router, lanes, newRuns, oldRuns, decisionOptions });
}

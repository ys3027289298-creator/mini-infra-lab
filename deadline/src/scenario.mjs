// 端到端事故重演与验收：把题述的三层超时事故用确定性虚拟时间完整重放，
// 旧链路复现“用户第 10 秒离开、下游继续算到 40 秒、90 秒工作量白费”，
// 新链路验证“截止点下传 -> 扣开销留余量 -> 并行全取消 -> 缓存/重试都受约束 -> 灰度对照”。
// demo.mjs 与测试共用 runAcceptance()，同一份判定标准。

import { createConfigTable, oldStackView } from './config-table.mjs';
import { propagateWithOverhead } from './overhead.mjs';
import { simulateFanout } from './fanout.mjs';
import { simulateCacheRead } from './cache-gate.mjs';
import { retryDecision } from './retry-gate.mjs';
import { createGrayRouter, runGrayExperiment } from './gray.mjs';

export const STORY = Object.freeze({
  entryTimeoutMs: 10000, // 入口/上游配 10 秒，也是用户耐心
  middleTimeoutMs: 30000, // 中间层自己配 30 秒
  bottomTimeoutMs: 60000, // 最下层配 60 秒
  downstreamDurationMs: 40000, // 下游一次重计算要 40 秒
  fanout: 3, // 中间层同时调三个下游
  measuredOverheadMs: 200, // 中间层序列化/鉴权/缓存实测 p95 约 200ms
  marginRatio: 0.15, // 通常留 15% 余量
  typicalCallMs: 40000, // 一次下游调用的典型耗时，用作重试最小剩余
});

export function buildFanoutCalls(story = STORY) {
  return Array.from({ length: story.fanout }, (_, index) => ({
    id: `down-${index + 1}`,
    durationMs: story.downstreamDurationMs,
  }));
}

// 旧链路：固定超时各配各的；编排层在自己的超时处不再等待，但取消信号一个不发
export function replayOldChain(story = STORY) {
  const table = createConfigTable();
  const stack = oldStackView(table);
  const fanout = simulateFanout(buildFanoutCalls(story), {
    startAt: 0,
    deadline: story.middleTimeoutMs,
    cancelOnDeadline: false,
    entryDeadline: story.entryTimeoutMs,
    reason: 'middle_timeout_without_cancel',
  });

  return {
    world: 'old',
    stack,
    userDepartureAt: story.entryTimeoutMs,
    middleWaitGaveUpAt: story.middleTimeoutMs,
    bottomConfiguredTimeoutMs: story.bottomTimeoutMs,
    downstreamDurationMs: story.downstreamDurationMs,
    fanout,
    cancelSignalsSent: fanout.cancelSignalCount,
    // 墙钟层面：用户走后计算还持续的时长（单条链路）
    wallClockWastedMs: Math.max(0, story.downstreamDurationMs - story.entryTimeoutMs),
    // 工作量层面：三个并行分支各自白算 30s，合计 90s
    wastedAfterEntryMs: fanout.wastedAfterEntryMs,
  };
}

// 新链路：入口截止点 10000 诞生，逐层扣减后把绝对截止点传给下游
export function replayNewChain(story = STORY) {
  const propagated = propagateWithOverhead(story.entryTimeoutMs, 0, {
    measuredOverheadMs: story.measuredOverheadMs,
    marginRatio: story.marginRatio,
  });

  // 中间层自己的缓存查询：主链路里是快路径，耗时已包含在实测开销中
  const cache = simulateCacheRead({
    key: 'result:order-42',
    readMs: 12,
    deadline: propagated.ok ? propagated.downstreamDeadline : story.entryTimeoutMs,
    now: 0,
    hit: true,
    value: { orderId: 'order-42', status: 'paid' },
  });

  const fanout = simulateFanout(buildFanoutCalls(story), {
    startAt: 0,
    deadline: propagated.ok ? propagated.downstreamDeadline : 0,
    cancelOnDeadline: true,
    entryDeadline: story.entryTimeoutMs,
    reason: 'deadline_exceeded',
  });

  // 重试门的两个代表性判定：剩余够一次典型调用才重试；不够就跳过
  const retryAllowed = retryDecision({
    kind: 'timeout',
    attempt: 1,
    maxAttempts: 3,
    deadline: story.entryTimeoutMs,
    now: 2000, // 第一次尝试花了 2s 后失败
    typicalCallMs: 5000, // 这类调用典型耗时 5s
  });
  const retryDenied = retryDecision({
    kind: 'timeout',
    attempt: 1,
    maxAttempts: 3,
    deadline: story.entryTimeoutMs,
    now: 9000, // 已经花掉 9s
    typicalCallMs: story.typicalCallMs, // 重下游典型耗时 40s
  });

  return {
    world: 'new',
    entryDeadline: story.entryTimeoutMs,
    propagated,
    cache,
    fanout,
    cancelSignalsSent: fanout.cancelSignalCount,
    wastedAfterEntryMs: fanout.wastedAfterEntryMs,
    retry: { allowed: retryAllowed, denied: retryDenied },
  };
}

// 缓存慢路径对照：缓存读本身要 500ms，而剩余截止点只有 300ms
export function replaySlowCacheCase() {
  return simulateCacheRead({ key: 'result:slow', readMs: 500, deadline: 300, now: 0, hit: true });
}

// 反例重演：只把最下层的固定超时从 60s 调小到 5s。
// 中间层等待下游用的是自己的 30s 超时，且没有截止点传播与取消信号，
// 所以中间层照样在 30s 才停止等待，40s 的重计算照样跑完，白算不变。
export function replayBottomOnlyShrink(options = {}) {
  const { bottomTimeoutMs = 5000, story = STORY } = options;
  const fanout = simulateFanout(buildFanoutCalls(story), {
    startAt: 0,
    deadline: story.middleTimeoutMs,
    cancelOnDeadline: false,
    entryDeadline: story.entryTimeoutMs,
    reason: 'middle_timeout_without_cancel',
  });
  return {
    world: 'bottom-timeout-only-shrunk',
    bottomConfiguredTimeoutMs: bottomTimeoutMs,
    middleTimeoutMs: story.middleTimeoutMs,
    middleWaitGaveUpAt: story.middleTimeoutMs,
    cancelSignalsSent: fanout.cancelSignalCount,
    downstreamEndAt: fanout.endAt,
    wastedAfterEntryMs: fanout.wastedAfterEntryMs,
    unchanged:
      story.middleTimeoutMs === 30000 &&
      fanout.endAt === story.downstreamDurationMs &&
      fanout.wastedAfterEntryMs === story.fanout * (story.downstreamDurationMs - story.entryTimeoutMs),
    fanout,
  };
}

// 灰度实验：一批确定性请求按 50% 分桶，新旧两条流水线各跑各的模拟重演
export function replayGrayRollout(options = {}) {
  const { requestCount = 120, percent = 50 } = options;
  const router = createGrayRouter({ percent, salt: 'deadline-chain-gray' });
  const requests = Array.from({ length: requestCount }, (_, index) => ({ id: `req-${index + 1}` }));

  const runNew = () => {
    const chain = replayNewChain();
    return {
      ok: true,
      wastedAfterEntryMs: chain.wastedAfterEntryMs,
      totalComputeMs: chain.fanout.totalComputeMs,
      cancelSignalCount: chain.cancelSignalsSent,
      uselessRetries: 0,
      deadlineBails: 1,
    };
  };
  const runOld = () => {
    const chain = replayOldChain();
    return {
      ok: true,
      wastedAfterEntryMs: chain.wastedAfterEntryMs,
      totalComputeMs: chain.fanout.totalComputeMs,
      cancelSignalCount: chain.cancelSignalsSent,
      uselessRetries: 0,
      deadlineBails: 0,
    };
  };

  return runGrayExperiment({
    requests,
    router,
    runNew,
    runOld,
    decisionOptions: { minRequests: 20, maxNewWasteMs: 0, maxNewFailureRate: 0.05 },
  });
}

// 统一验收清单：demo 打印、测试断言、外部校验脚本都可以引用这份判定
export function runAcceptance() {
  const oldChain = replayOldChain();
  const newChain = replayNewChain();
  const slowCache = replaySlowCacheCase();
  const bottomShrink = replayBottomOnlyShrink();
  const gray = replayGrayRollout();

  const checks = [
    {
      name: '三层固定超时为 10000/30000/60000ms，合计 100000ms',
      pass:
        oldChain.stack.byLayer.entry === 10000 &&
        oldChain.stack.byLayer.middle === 30000 &&
        oldChain.stack.byLayer.bottom === 60000 &&
        oldChain.stack.sumMs === 100000,
    },
    {
      name: '反例：只调小最下层超时不改变中间层 30s 等待，白算仍是 90000ms',
      pass:
        bottomShrink.middleWaitGaveUpAt === 30000 &&
        bottomShrink.cancelSignalsSent === 0 &&
        bottomShrink.wastedAfterEntryMs === 90000 &&
        bottomShrink.unchanged === true,
    },
    {
      name: '旧链路用户第 10000ms 离开后，三个下游各白算 30000ms，合计 90000ms',
      pass: oldChain.wastedAfterEntryMs === 90000,
    },
    {
      name: '旧链路取消信号数为 0，三个下游全部算到 40000ms',
      pass: oldChain.cancelSignalsSent === 0 && oldChain.fanout.fulfilledCount === 3,
    },
    {
      name: '旧链路墙钟多占 30000ms（40000-10000）',
      pass: oldChain.wallClockWastedMs === 30000,
    },
    {
      name: '中间开销扣减额 = ceil(200×1.15) = 230ms',
      pass: newChain.propagated.ok && newChain.propagated.deductedMs === 230,
    },
    {
      name: '下传的下游截止点是绝对时刻 9770ms（10000-230）',
      pass: newChain.propagated.downstreamDeadline === 9770,
    },
    {
      name: '新链路在 9770ms 同时取消全部三个下游，取消信号 3 个',
      pass:
        newChain.fanout.abortedCount === 3 &&
        newChain.fanout.cancelSignalCount === 3 &&
        newChain.fanout.cancelEvents.length === 3,
    },
    {
      name: '每个取消事件都带目标分支和 deadline_exceeded 原因',
      pass: newChain.fanout.cancelEvents.every(
        (event) => event.at === 9770 && event.reason === 'deadline_exceeded' && event.target.startsWith('down-'),
      ),
    },
    {
      name: '新链路所有分支在用户离开前停止，用户离开后的白算为 0',
      pass: newChain.wastedAfterEntryMs === 0 && newChain.fanout.endAt === 9770,
    },
    {
      name: '主链路缓存快读在截止点内命中',
      pass: newChain.cache.outcome === 'cache_hit' && newChain.cache.hit === true,
    },
    {
      name: '慢缓存（500ms）超过剩余（300ms）时判定 cache_deadline 并发出取消',
      pass: slowCache.outcome === 'cache_deadline' && slowCache.signalSent === true && slowCache.abortedAt === 300,
    },
    {
      name: '重试门：剩余 8000ms 不少于典型 5000ms，允许重试',
      pass: newChain.retry.allowed.retry === true && newChain.retry.allowed.reason === 'ok',
    },
    {
      name: '重试门：剩余 1000ms 少于典型 40000ms，以 insufficient_remaining 拒绝重试',
      pass:
        newChain.retry.denied.retry === false &&
        newChain.retry.denied.reason === 'insufficient_remaining' &&
        newChain.retry.denied.shortBy === 39000,
    },
    {
      name: '灰度 120 个请求两泳道都有足够样本且分桶稳定',
      pass: gray.counts.new >= 20 && gray.counts.old >= 20 && gray.counts.new + gray.counts.old === 120,
    },
    {
      name: '灰度新泳道白算为 0，旧泳道复现全部浪费',
      pass: gray.newLane.wastedAfterEntryMs === 0 && gray.oldLane.wastedAfterEntryMs === gray.counts.old * 90000,
    },
    {
      name: '灰度对照结论为可全量推广（promote）',
      pass: gray.decision.promote === true,
    },
  ];

  return {
    checks,
    allPass: checks.every((check) => check.pass),
    oldChain,
    newChain,
    slowCache,
    bottomShrink,
    gray,
  };
}

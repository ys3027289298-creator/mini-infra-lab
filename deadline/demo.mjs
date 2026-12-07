#!/usr/bin/env node
// deadline 模块端到端演示与验收入口：
//   node deadline/demo.mjs
// 确定性虚拟时间重演 10s/30s/60s 三层超时事故，并对真实定时器下的
// 并行取消、慢缓存退避、重试剩余门做实证；任一验收断言失败则退出码非 0。
import {
  STORY,
  runAcceptance,
  replayOldChain,
  replayNewChain,
  replaySlowCacheCase,
  replayGrayRollout,
  replayBottomOnlyShrink,
} from './src/scenario.mjs';
import { propagateWithOverhead, summarizeMeasurements } from './src/overhead.mjs';
import { runParallelWithDeadline, timedTask } from './src/fanout.mjs';
import { readCacheWithDeadline, createSlowCache } from './src/cache-gate.mjs';
import { runWithRetry } from './src/retry-gate.mjs';

let failures = 0;
function check(condition, message) {
  if (!condition) {
    failures += 1;
    console.error(`  ✗ ${message}`);
    throw new Error(`验收断言失败: ${message}`);
  }
  console.log(`  ✓ ${message}`);
}
function section(title) {
  console.log(`\n${title}`);
  console.log('-'.repeat(72));
}
function fmtEvents(events) {
  return events.map((e) => `t=${String(e.at).padStart(6)}ms ${e.target} <- 取消(${e.reason})`).join('\n    ');
}

async function main() {
  console.log('deadline 截止点传播 · 三层超时事故重演与验收');
  console.log('=' .repeat(72));

  // ---------- [1] 事故全貌与旧链路 ----------
  section('[1] 事故全貌：超时每层各配各的，配置在数据库配置表里');
  const oldChain = replayOldChain();
  console.log('  配置表（固定超时，改一次要发一次版）:');
  for (const [layer, ms] of Object.entries(oldChain.stack.byLayer)) {
    console.log(`    ${layer.padEnd(7)} timeoutMs=${String(ms).padStart(6)}`);
  }
  console.log(`    合计 ${oldChain.stack.sumMs}ms = ${oldChain.stack.sumMs / 1000}s；入口第 ${STORY.entryTimeoutMs / 1000}s 用户离开`);
  console.log('  旧链路时间线（虚拟时间推演）:');
  console.log(`    t=0        请求从入口进入，中间层并行调 ${STORY.fanout} 个下游，每个重计算 ${STORY.downstreamDurationMs}ms`);
  console.log(`    t=10000    入口/上游超时返回，用户离开；取消信号发出 0 个`);
  console.log(`    t=30000    中间层等到自己的 ${STORY.middleTimeoutMs / 1000}s 超时，不再等待`);
  console.log(`    t=40000    三个下游才全部算完（最下层 ${STORY.bottomTimeoutMs / 1000}s 超时未触发）`);
  console.log('  旧链路指标:', JSON.stringify({
    cancelSignals: oldChain.cancelSignalsSent,
    fulfilled: oldChain.fanout.fulfilledCount,
    wallClockWastedMs: oldChain.wallClockWastedMs,
    wastedAfterEntryMs: oldChain.wastedAfterEntryMs,
  }));
  check(oldChain.stack.sumMs === 100000, '三层超时加起来 100 秒');
  check(oldChain.cancelSignalsSent === 0, '旧链路不发取消信号，下游计算无人叫停');
  check(oldChain.wastedAfterEntryMs === 90000, '用户走后合计白算 90000ms（3 个下游 × 30s）');

  const shrunk = replayBottomOnlyShrink();
  console.log('  反例对照：只把最下层超时 60000 -> 5000ms:');
  console.log('    中间层等待上限仍是自己的 30000ms，取消信号仍为 0，下游仍算到 40000ms');
  console.log('    指标:', JSON.stringify({
    bottomTimeoutMs: shrunk.bottomConfiguredTimeoutMs,
    middleWaitGaveUpAt: shrunk.middleWaitGaveUpAt,
    cancelSignals: shrunk.cancelSignalsSent,
    downstreamEndAt: shrunk.downstreamEndAt,
    wastedAfterEntryMs: shrunk.wastedAfterEntryMs,
  }));
  check(shrunk.middleWaitGaveUpAt === 30000, '只调小最下层超时，中间层照样等到自己的 30s 超时');
  check(shrunk.cancelSignalsSent === 0 && shrunk.downstreamEndAt === 40000, '没有截止点传播和取消，下游计算照旧跑完');
  check(shrunk.wastedAfterEntryMs === 90000, '白算量没有任何下降，证明这条路无效');

  // ---------- [2] 截止点下传 + 中间开销扣减 ----------
  section('[2] 改成传绝对截止点：剩余时间扣掉中间层实测开销与 15% 余量');
  const overheadSamples = [100, 120, 140, 150, 160, 170, 180, 185, 190, 195, 198, 199, 200, 200, 200, 200, 200, 200, 200, 200];
  const measured = summarizeMeasurements(overheadSamples);
  console.log('  中间层开销实测采样（序列化+鉴权+查缓存，ms）:', overheadSamples.join(','));
  console.log(`  汇总: 样本 ${measured.count} 个，中位数 ${measured.median}，p95=${measured.p95}，最大 ${measured.max}；扣减依据取 p95`);
  const measuredOverheadMs = measured.p95;
  const propagated = propagateWithOverhead(STORY.entryTimeoutMs, 0, {
    measuredOverheadMs,
    marginRatio: STORY.marginRatio,
  });
  console.log(`  余量比例 ${STORY.marginRatio * 100}% -> 扣减额 ${propagated.deductedMs}ms`);
  console.log(`  入口截止点 D0=${STORY.entryTimeoutMs}ms -> 下游截止点 Dn=${propagated.downstreamDeadline}ms`);
  console.log('  传绝对时间点：每层直接用 now 与截止点比较，不用各自把剩余毫秒再减一遍');
  check(measuredOverheadMs === 200, '实测 p95 汇总值为 200ms，扣多少由实测耗时定出');
  check(propagated.ok, '扣减后仍有正预算，传播成功');
  check(propagated.deductedMs === 230, '扣减额 = ceil(200 × 1.15) = 230ms');
  check(propagated.downstreamDeadline === 9770, '下传截止点为 9770ms，比入口截止点早 230ms');

  // ---------- [3] 并行三下游：确定性取消 + 真实定时器实证 ----------
  section('[3] 并行调用：截止点到了立刻放弃全部，并发出取消信号');
  const newChain = replayNewChain();
  console.log('  新链路并行推演结果:');
  console.log(`    模式=${newChain.fanout.mode}  结束时刻 t=${newChain.fanout.endAt}ms`);
  console.log('    取消事件:');
  console.log(`    ${fmtEvents(newChain.fanout.cancelEvents)}`);
  console.log('  各分支结局:', JSON.stringify(newChain.fanout.outcomes.map((o) => ({
    id: o.id, status: o.status, stoppedAt: o.stoppedAt, observedCancel: o.observedCancel,
  }))));
  check(newChain.fanout.abortedCount === 3, '三个并行下游全部在截止点被放弃');
  check(newChain.fanout.cancelSignalCount === 3, '向三个分支各发了一个取消信号');
  check(newChain.wastedAfterEntryMs === 0, '所有计算在用户离开（t=10000）之前停止，白算为 0');

  console.log('  真实定时器实证：3 个 400ms 的在途调用，60ms 截止点，记录底层定时器清除');
  const clearedTimers = [];
  const trackClear = (timer) => {
    clearedTimers.push(timer);
    clearTimeout(timer);
  };
  const realFanout = await runParallelWithDeadline(
    [1, 2, 3].map((i) => timedTask(400, { label: `real-down-${i}`, clearTimerImpl: trackClear })),
    { deadlineMs: 60, clearTimerImpl: trackClear },
  );
  console.log('  真实并行结果:', JSON.stringify({
    aborted: realFanout.aborted,
    fulfilled: realFanout.fulfilled,
    elapsedMs: realFanout.elapsedMs,
    clearedTimerCount: clearedTimers.length,
  }));
  check(realFanout.aborted === 3, '真实异步的三个在途调用都收到取消并结算为 aborted');
  check(realFanout.elapsedMs < 250, `约 60ms 即整体返回（实际 ${realFanout.elapsedMs}ms），没有等满 400ms`);
  check(clearedTimers.length >= 3, '三个下游的底层定时器都被清除，计算真正停下');

  // ---------- [4] 缓存路径也受截止点约束 ----------
  section('[4] 缓存路径：命中不花计算时间，但慢缓存一样要受截止点约束');
  const slowCacheSim = replaySlowCacheCase();
  console.log('  慢缓存推演: 缓存读耗时 500ms，剩余截止点 300ms ->', JSON.stringify({
    outcome: slowCacheSim.outcome, abortedAt: slowCacheSim.abortedAt, signalSent: slowCacheSim.signalSent,
  }));
  check(slowCacheSim.outcome === 'cache_deadline', '慢缓存超过截止点时判定 cache_deadline 并发出取消');

  const fastHit = newChain.cache;
  console.log('  主链路快缓存:', JSON.stringify({ outcome: fastHit.outcome, readMs: fastHit.readMs }));
  check(fastHit.outcome === 'cache_hit', '截止点内的缓存命中正常返回');

  console.log('  真实慢缓存实证：200ms 延迟缓存 vs 60ms 截止点');
  const cacheResult = await readCacheWithDeadline(createSlowCache({ delayMs: 200, value: 'x' }), 'k', {
    deadline: Date.now() + 60,
  });
  console.log('  真实缓存读结果:', JSON.stringify(cacheResult));
  check(cacheResult.outcome === 'cache_deadline', '真实慢缓存被截止点取消，及时退回');
  const expiredCache = await readCacheWithDeadline(createSlowCache({ delayMs: 10 }), 'k', {
    deadline: Date.now() - 1,
  });
  check(expiredCache.outcome === 'deadline_exceeded', '截止点已过时读缓存前直接退出，不碰缓存');

  // ---------- [5] 重试最小剩余门 ----------
  section('[5] 重试门：剩余时间低于一次典型调用耗时就不重试');
  const allow = newChain.retry.allowed;
  const deny = newChain.retry.denied;
  console.log('  判定 A（第一次尝试花 2s 后超时，典型调用 5s）:', JSON.stringify({
    retry: allow.retry, reason: allow.reason, remainingMs: allow.remainingMs, minRemainingMs: allow.minRemainingMs,
  }));
  console.log('  判定 B（已花 9s，重下游典型 40s）:', JSON.stringify({
    retry: deny.retry, reason: deny.reason, remainingMs: deny.remainingMs, minRemainingMs: deny.minRemainingMs, shortBy: deny.shortBy,
  }));
  check(allow.retry === true, '剩余 8000ms ≥ 典型 5000ms，重试放行');
  check(deny.retry === false && deny.reason === 'insufficient_remaining', '剩余 1000ms < 典型 40000ms，拒绝无用重试');

  let failOnceCalls = 0;
  const skipResult = await runWithRetry({
    deadline: Date.now() + 80,
    typicalCallMs: 1000,
    maxAttempts: 3,
    backoff: () => 0,
    call: async () => {
      failOnceCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      const error = new Error('下游超时');
      error.kind = 'timeout';
      throw error;
    },
  });
  const skippedEvent = skipResult.events.find((e) => e.type === 'retry_skipped');
  console.log('  真实重试循环（预算 80ms、典型耗时 1000ms）:', JSON.stringify({
    ok: skipResult.ok, reason: skipResult.reason, attempts: skipResult.attempts, calls: failOnceCalls,
    skipped: skippedEvent?.reason,
  }));
  check(skipResult.ok === false && skipResult.reason === 'insufficient_remaining', '真实循环在首次失败后被时间门拦下');
  check(failOnceCalls === 1, '只发起了第一次调用，没有做负收益重试');

  let retryCalls = 0;
  const retryOk = await runWithRetry({
    deadline: Date.now() + 2000,
    typicalCallMs: 20,
    maxAttempts: 3,
    backoff: (attempt) => 5 * attempt,
    call: async () => {
      retryCalls += 1;
      if (retryCalls < 2) {
        const error = new Error('连接重置');
        error.kind = 'reset';
        throw error;
      }
      return 'recovered';
    },
  });
  console.log('  真实重试循环（预算充足、首次 reset）:', JSON.stringify({
    ok: retryOk.ok, value: retryOk.value, attempts: retryOk.attempts, calls: retryCalls,
  }));
  check(retryOk.ok === true && retryOk.attempts === 2 && retryCalls === 2, '剩余充足时重试照常进行并成功');

  // ---------- [6] 灰度新旧对照 ----------
  section('[6] 灰度验证：新旧两套同时跑，按请求标识确定性分桶对照');
  const gray = replayGrayRollout({ requestCount: 120, percent: 50 });
  console.log('  分桶结果:', JSON.stringify(gray.counts), '（同一请求标识多次路由结果一致）');
  console.log('  新泳道指标:', JSON.stringify(gray.newLane));
  console.log('  旧泳道指标:', JSON.stringify(gray.oldLane));
  console.log('  全量判定:', JSON.stringify(gray.decision));
  check(gray.counts.new >= 20 && gray.counts.old >= 20, '两个泳道都有足够样本');
  check(gray.newLane.wastedAfterEntryMs === 0, '新链路泳道白算总量为 0');
  check(gray.oldLane.wastedAfterEntryMs === gray.counts.old * 90000, '旧链路泳道如实复现浪费');
  check(gray.decision.promote === true, '对照达标，允许新链路全量推广');

  // ---------- [7] 统一验收清单 ----------
  section('[7] 统一验收清单（runAcceptance，测试共用）');
  const acceptance = runAcceptance();
  for (const item of acceptance.checks) {
    check(item.pass, item.name);
  }

  console.log('\n' + '='.repeat(72));
  if (failures > 0) {
    console.error(`DEMO FAILED: ${failures} 项断言失败`);
    process.exitCode = 1;
    return;
  }
  console.log('全部验收通过：截止点下传、开销扣减、并行取消信号、缓存截止检查、重试剩余门、灰度对照均成立');
  console.log('DEMO OK');
}

main().catch((error) => {
  console.error('\n演示异常中断:', error?.stack ?? error);
  process.exit(1);
});

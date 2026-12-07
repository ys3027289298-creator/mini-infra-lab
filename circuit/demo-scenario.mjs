
// 给只读状态面板用的实时脚本场景：真实墙钟 + 真实独立定时器，
// 周期性重演“故障 -> 熔断自动打开 -> 独立定时器触发半开 -> 连续试探成功 -> 比例放量 -> 闭合”。
// 不依赖任何外部下游：downstreamCall 按脚本时间线决定成功/失败。
import { createBreaker, BreakerRegistry } from './src/circuit.mjs';

const CYCLE_MS = 60_000;
const FAULT_START_MS = 5_000;   // 每个周期第 5 秒开始故障
const FAULT_END_MS = 18_000;    // 第 18 秒下游（含数据库）恢复

export function downstreamHealthyAt(elapsedInCycle) {
  return elapsedInCycle < FAULT_START_MS || elapsedInCycle >= FAULT_END_MS;
}

// 脚本化的下游调用：故障窗口内 reject，其余成功
export function fakeDownstream(healthy) {
  return new Promise((resolve, reject) => {
    // 模拟一点调用耗时，保持演示节奏真实
    setTimeout(() => (healthy ? resolve({ ok: true }) : reject(new Error('downstream unavailable'))), 20);
  });
}

export function createDemoRegistry({ name = 'order-service（演示下游）', intervalMs = 500 } = {}) {
  const breaker = createBreaker({
    name,
    failureThreshold: 3,
    successThreshold: 3,      // 连续 3 次试探成功才算过，单次偶然成功不放行
    openMs: 6_000,            // 独立恢复定时器：打开 6s 后触发半开，不依赖调用
    halfOpenProbes: 3,
    ramp: {
      stages: [0.25, 0.5, 1], // 闭合后按 25% -> 50% -> 100% 逐步放开
      stageMs: 2_500,
      stageSuccesses: 2,
    },
    autoTimer: true,
  });
  const registry = new BreakerRegistry();
  registry.add(name, breaker);

  const cycleStart = Date.now();
  let stopped = false;
  let tickCount = 0;

  const driver = setInterval(async () => {
    if (stopped) return;
    tickCount += 1;
    const elapsed = (Date.now() - cycleStart) % CYCLE_MS;
    const healthy = downstreamHealthyAt(elapsed);
    // 每拍来一次调用，走完整 canPass -> 下游 -> record 链路
    await breaker.call(() => fakeDownstream(healthy));
  }, intervalMs);
  if (typeof driver.unref === 'function') driver.unref();

  return {
    registry,
    breaker,
    stop() {
      stopped = true;
      clearInterval(driver);
      breaker.dispose();
    },
  };
}

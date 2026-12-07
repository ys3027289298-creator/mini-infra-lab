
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

// 截止点传播链路的完整实现按职责拆在同目录各模块，这里统一再导出，
// 既有 import { remaining, propagate, ... } 不受影响：
//   overhead.mjs     实测开销汇总、15% 余量扣减、截止点/预算换算、超时夹紧
//   signal.mjs       取消信号与取消作用域（父取消广播给全部并行子调用）
//   fanout.mjs       并行扇出的虚拟时间推演 + 真实定时器取消执行器
//   cache-gate.mjs   缓存路径的截止点检查与慢缓存竞速取消
//   retry-gate.mjs   重试最小剩余时间门与带截止点的重试循环
//   config-table.mjs 数据库配置表模型与 10/30/60 分层超时视图
//   gray.mjs         灰度确定性分桶、双泳道指标对照与全量判定
//   scenario.mjs     事故完整重演与统一验收清单 runAcceptance
export * from './overhead.mjs';
export * from './signal.mjs';
export * from './fanout.mjs';
export * from './cache-gate.mjs';
export * from './retry-gate.mjs';
export * from './config-table.mjs';
export * from './gray.mjs';
export * from './scenario.mjs';

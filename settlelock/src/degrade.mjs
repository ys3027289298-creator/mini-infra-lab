// 降级：锁存在服务端的缓存里，缓存本身挂了，所有锁同时失效。
// 这种情况下不能假装锁还在，也不能让所有 worker 一起上——
// 先降级成单 worker：只放一个 worker 跑结算，其余退出等待，宁可慢也不能重复算。
//
// 判定链条：
//   缓存健康  → 分布式锁，所有 worker 并发跑，靠锁互斥；
//   缓存不可用 → 单 worker，用「主节点存活租约」这类的进程内排他选出唯一执行者；
//               其余 worker 直接跳过本批，不重试、不抢。
// 降级状态下的正确性由「同一时刻只有一个 worker 在跑」保证，
// 不是由锁保证——所以这里的 reasoning 必须显式可测。

export const CACHE_MODE = Object.freeze({
  HEALTHY: 'distributed_lock',
  DOWN: 'single_worker',
});

// 从缓存探测结果选出模式。探测至少要有「锁服务能否读写」的结果；
// 探测本身超时也算不可用（fail-closed，不能 fail-open 成多 worker）。
export function chooseMode(probe) {
  if (!probe || probe.ok !== true) {
    return { mode: CACHE_MODE.DOWN, reason: probe?.reason ?? 'probe_failed', allowConcurrent: false };
  }
  return { mode: CACHE_MODE.HEALTHY, reason: 'cache_ok', allowConcurrent: true };
}

// 单 worker 选主：给每个 worker 一个固定的选举权重（优先度 + id），
// 权重相同按 id 字典序，保证结果确定、所有 worker 一致选出同一个。
export function electSingleWorker(workers) {
  const sorted = [...workers].sort((a, b) => ((b.priority ?? 0) - (a.priority ?? 0)) || String(a.id).localeCompare(String(b.id)));
  if (!sorted.length) return null;
  return { id: sorted[0].id, priority: sorted[0].priority ?? 0, candidates: sorted.map((w) => w.id) };
}

// 每个 worker 在降级模式下的动作：选中的跑，其余跳过。
export function degradeActions(workers) {
  const leader = electSingleWorker(workers);
  return workers.map((w) => ({
    id: w.id,
    role: leader && w.id === leader.id ? 'run' : 'skip',
    reason: leader && w.id === leader.id ? 'single_worker_leader' : 'single_worker_standby',
  }));
}

// 从分布式锁切到单 worker的吞吐代价：
// 假设 n 个 worker、单批耗时 d、锁开销 lockOverhead 每批。
// 分布式下理想吞吐 ≈ n/d（受锁竞争限制，用 contentionFactor ≤1 折减）；
// 单 worker 吞吐 = 1/d，与 n 无关。
export function throughputCompare({ workers, batchMs, lockOverheadMs = 0, contentionFactor = 1 }) {
  const n = Math.max(1, workers);
  const ideal = n / (batchMs + lockOverheadMs);
  const distributed = ideal * Math.max(0, Math.min(1, contentionFactor));
  const single = 1 / (batchMs + lockOverheadMs);
  return {
    workers: n,
    distributedPerSec: distributed,
    singlePerSec: single,
    speedup: single > 0 ? distributed / single : Infinity,
    // 正确性不跟吞吐走：降级只是慢，不会重复算。
    correctness: 'same_result_single_writer',
  };
}

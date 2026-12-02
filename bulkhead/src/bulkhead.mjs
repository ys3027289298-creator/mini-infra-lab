
// 舱壁：池隔离、并发上限、排队、拒绝策略
export function createBulkhead({ limit = 2, queueLimit = 2 } = {}) {
  let running = 0;
  const queue = [];
  const run = () => {
    while (running < limit && queue.length) {
      const job = queue.shift();
      running++;
      // 先释放槽位再 resolve，否则 await 返回时计数还没减
      job.fn().then(
        (v) => { running--; job.resolve(v); run(); },
        (e) => { running--; job.reject(e); run(); }
      );
    }
  };
  return {
    // 舱壁满了要么排队要么立刻拒绝，不能无限等
    submit(fn) {
      if (running >= limit && queue.length >= queueLimit) {
        return Promise.reject(new Error('bulkhead_full'));
      }
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        run();
      });
    },
    get stats() { return { running, queued: queue.length, limit }; },
  };
}

// 按依赖分组：每个下游一个舱壁，一个慢了不拖累其他
export function groupWalls(deps, limitEach) {
  const m = new Map();
  for (const d of deps) if (!m.has(d)) m.set(d, createBulkhead({ limit: limitEach }));
  return m;
}

// 超时也要释放槽位，否则泄漏的槽位会让舱壁永久满
export async function withSlot(bh, fn, ms) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), ms); });
  try { return await Promise.race([bh.submit(fn), timeout]); }
  finally { clearTimeout(timer); }
}

// 舱壁大小：按 Little 定律用「该下游 P99 耗时 × 目标 QPS」估并发，
// 不是先拍一个总数再平摊。P99 用毫秒，QPS 用每秒请求数。
export function bulkheadSize({ p99Ms, targetQps, headroom = 1.2, min = 1 } = {}) {
  if (!(p99Ms > 0) || !(targetQps > 0)) return null;
  if (!(headroom > 0)) headroom = 1;
  const concurrency = (p99Ms / 1000) * targetQps * headroom;
  return Math.max(min, Math.ceil(concurrency));
}

// 按下游逐个算尺寸：慢下游自己的 P99 大，拿到的槽位就多，
// 但不会占别的下游的份额。deps 形如 { name, p99Ms, targetQps }。
export function planGroupedWalls(deps, { headroom = 1.2 } = {}) {
  const plan = new Map();
  for (const d of deps ?? []) {
    const size = bulkheadSize({ p99Ms: d.p99Ms, targetQps: d.targetQps, headroom });
    if (size === null) continue;
    const key = d.name;
    // 同名下游出现多次时取较大尺寸，避免后出现的配置把前一个覆盖小
    plan.set(key, Math.max(plan.get(key) ?? 0, size));
  }
  return plan;
}

// 隔离粒度：按下游分组，一组慢不占别组的槽位
export function isolationGroups(deps, options = {}) {
  const plan = planGroupedWalls(deps, options);
  return [...plan.entries()].map(([name, limit]) => ({ name, limit }));
}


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

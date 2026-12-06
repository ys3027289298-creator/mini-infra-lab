// 排队：超过链路阈值的请求排队而不是直接拒绝，用户看到转圈但要有明确提示。
// 队列长度必须有界——否则等待请求各自占着内存，队列本身会把服务拖垮。
// 长度定法（题给）：队列容量 = 能接受的最大等待时间 × 处理速率。

// 有界队列容量：W 秒内处理速率 r（个/秒）能消化的请求数，就是队列上限
export function queueCapacity({ maxWaitSec, ratePerSec }) {
  if (!(maxWaitSec > 0)) throw new Error('maxWaitSec must be positive');
  if (!(ratePerSec > 0)) throw new Error('ratePerSec must be positive');
  return Math.ceil(maxWaitSec * ratePerSec);
}

// 预计等待秒数：position 是请求在队列中的 1 基位置（含自己），
// FIFO 下排到它处理完约需 position / ratePerSec
export function etaSec({ position, ratePerSec }) {
  if (!(ratePerSec > 0)) throw new Error('ratePerSec must be positive');
  if (!(position >= 1)) throw new Error('position must be >= 1');
  return position / ratePerSec;
}

// 内存上界：容量 × 每个排队项占用的字节，用来核对队列不会吃光内存
export function maxMemoryBytes({ capacity, itemBytes }) {
  if (!(itemBytes >= 0)) throw new Error('itemBytes must be >= 0');
  return capacity * itemBytes;
}

// 用户提示：排队中给明确的前方人数与预计等待；队列满给稍后重试
export function queuePrompt({ position, ratePerSec }) {
  const eta = etaSec({ position, ratePerSec });
  return {
    code: 'queued',
    retryAfterSec: Math.ceil(eta),
    message: `当前排队中，前面还有 ${position - 1} 人，预计等待约 ${Math.ceil(eta)} 秒，请不要关闭页面`,
  };
}

export function fullPrompt() {
  return {
    code: 'queue_full',
    status: 503,
    retryAfterSec: 30,
    message: '当前抢购人数过多，排队通道已满，请稍后再试',
  };
}

// 有界 FIFO 队列。时钟可注入，测试里不用真的等待。
export function createBoundedQueue({ capacity, ratePerSec, now = () => 0 } = {}) {
  if (!(capacity >= 1)) throw new Error('capacity must be >= 1');
  if (!(ratePerSec > 0)) throw new Error('ratePerSec must be positive');
  const items = [];
  let served = 0;

  return {
    // 入队：满了拒绝（调用方返回 fullPrompt），否则给出位置与 ETA
    enqueue(id) {
      if (items.length >= capacity) {
        return { accepted: false, reason: 'queue_full', capacity, length: items.length };
      }
      items.push({ id: String(id), enqueuedAt: now() });
      const position = items.length;
      const eta = etaSec({ position, ratePerSec });
      return { accepted: true, position, etaSec: eta, prompt: queuePrompt({ position, ratePerSec }) };
    },
    // 出队一个（处理完成）；空队列返回 null
    dequeue() {
      const item = items.shift();
      if (!item) return null;
      served += 1;
      return item;
    },
    // 按经过时间推进处理：每秒处理 ratePerSec 个，不足一个的部分不提前算
    drain(elapsedSec) {
      const n = Math.min(items.length, Math.floor(elapsedSec * ratePerSec));
      const done = [];
      for (let i = 0; i < n; i++) done.push(items.shift());
      served += n;
      return { served: n, remaining: items.length, done };
    },
    get length() { return items.length; },
    get servedCount() { return served; },
    // 队首等待时长（用注入时钟），用于监控最老请求是否超过最大等待
    oldestWaitMs(t = now()) {
      return items.length ? t - items[0].enqueuedAt : 0;
    },
    stats() {
      return { length: items.length, capacity, served, utilization: items.length / capacity };
    },
  };
}

// 超时清队：最老请求等待超过 maxWaitMs 的项应当被移除并转失败/重试，
// 防止用户在队列里等到超过可接受时间（也释放这些项占用的内存）
export function expireWaiting(queue, maxWaitMs, nowMs) {
  // 队列实现不暴露内部数组，这里用 dequeue 逐个检查队首；
  // 约定调用方在 expire 前已通过 oldestWaitMs 判定，此函数按 FIFO 清掉所有超时项。
  let expired = 0;
  for (;;) {
    const wait = queue.oldestWaitMs(nowMs);
    if (queue.length === 0 || wait < maxWaitMs) break;
    queue.dequeue();
    expired += 1;
  }
  return { expired, remaining: queue.length };
}

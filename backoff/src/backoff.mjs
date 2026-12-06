
// 退避策略：指数翻倍、带下限的乘性抖动、触顶后保持并加小随机
// 事故里的旧策略是固定 1s、2s 翻倍：几十万客户端同时断开，就同一时刻重连。

// 基准退避：baseMs * 2^attempt，封顶 maxMs
export function baseDelay(attempt, { baseMs = 1000, maxMs = 300000 } = {}) {
  if (!(baseMs > 0)) throw new RangeError('baseMs 必须为正数');
  const n = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * 2 ** n);
}

// 校验随机源：必须返回 [0,1] 的有限数
function unit(rand) {
  const u = typeof rand === 'function' ? rand() : rand;
  if (typeof u !== 'number' || !Number.isFinite(u) || u < 0 || u > 1) {
    throw new RangeError('rand 必须返回 [0,1] 之间的数');
  }
  return u;
}

// 正文公式：实际等待 = 下限 + 基础退避 × U(0,1)
// floorMs 是硬下限：U 再接近 0，等待也不会退回秒级以下。
// 反例是只加随机不加下限：rand 取到接近 0 时等于没有退避。
export function floorJitter(attempt, opts = {}) {
  const { floorMs = 1000, rand = Math.random } = opts;
  if (!(floorMs >= 0)) throw new RangeError('floorMs 不能为负');
  const base = baseDelay(attempt, opts);
  const u = unit(rand);
  return Math.floor(floorMs + base * u);
}

// 按「重连请求能被摊开的程度」定抖动范围：wait = floorMs + U × spanMs
// 同一波客户端因此被摊到 spanMs 这么长的窗口里（复盘场景里是接近一分钟）
export function windowJitter({ floorMs = 1000, spanMs = 60000, rand = Math.random } = {}) {
  if (!(spanMs > 0)) throw new RangeError('spanMs 必须为正数');
  const u = unit(rand);
  return Math.floor(floorMs + spanMs * u);
}

// 上限保持：退避翻倍到上限后不再翻，固定在上限，并在每次失败时加一个小随机量。
// 保持加随机会让持续重试的请求一直分散，而不是重新排成整齐的一波。
export function capHold({ maxMs = 300000, spreadMs = 5000, rand = Math.random } = {}) {
  if (!(spreadMs >= 0)) throw new RangeError('spreadMs 不能为负');
  const u = unit(rand);
  return maxMs + Math.floor(u * spreadMs);
}

// 一次失败后的等待：未触顶走带下限的翻倍抖动；触顶走上限保持 + 小幅加性抖动。
// 上限取值由用户能接受的恢复时间决定，不能让客户端翻到几十分钟像永远连不上。
export function waitForAttempt(attempt, opts = {}) {
  const { baseMs = 1000, maxMs = 300000 } = opts;
  const n = Math.max(0, Math.floor(attempt));
  const raw = baseMs * 2 ** n;
  if (raw >= maxMs) return capHold(opts);
  return floorJitter(n, opts);
}

// 有状态退避器：每次重连失败调 next()，连接成功后 reset()
export function createBackoff(opts = {}) {
  let attempt = 0;
  return {
    get attempt() { return attempt; },
    next() {
      const delay = waitForAttempt(attempt, opts);
      attempt += 1;
      return delay;
    },
    reset() { attempt = 0; },
  };
}

// 反例对照：没有下限的纯随机退避，rand=0 时等待为 0，等于立刻发起重连
export function bareJitter(baseMs, rand = Math.random) {
  if (!(baseMs > 0)) throw new RangeError('baseMs 必须为正数');
  return Math.floor(baseMs * unit(rand));
}

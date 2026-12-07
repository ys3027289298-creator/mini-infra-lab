
// 退避：指数、上限、重置、抖动
export function delay(attempt, { baseMs = 100, maxMs = 30000, factor = 2 } = {}) {
  return Math.min(maxMs, baseMs * Math.pow(factor, Math.max(0, attempt)));
}

// 抖动：全抖动在零到上限之间随机，能彻底打散
export function jitter(limit, rand = Math.random) {
  return Math.floor(rand() * limit);
}

// 重置：成功后要清零，否则偶尔一次失败会让后续一直退避很久
export function reset(state) {
  return { ...state, attempts: 0, lastDelay: 0 };
}

// 上限：单次等待不能超过用户耐心，超了要转异步或者直接失败
export function tooLong(ms, { maxWaitMs = 5000 } = {}) {
  return { tooLong: ms > maxWaitMs, ms };
}

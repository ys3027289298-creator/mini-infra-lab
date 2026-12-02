
// 指标：计数器、直方图、分位数、滑动窗口
export function createCounter() {
  let v = 0;
  return { inc(n = 1) { v += n; return v; }, get value() { return v; }, reset() { v = 0; } };
}

// 直方图：桶是上界，累计计数，用于算分位
export function createHistogram(bounds = [10, 50, 100, 500]) {
  const buckets = bounds.map((b) => ({ le: b, n: 0 }));
  let total = 0, sum = 0;
  return {
    observe(v) {
      total++; sum += v;
      const i = buckets.findIndex((b) => v <= b.le);
      if (i >= 0) buckets[i].n++;
      return this;
    },
    // 分位：在桶里按线性插值估，桶越粗误差越大
    quantile(q) {
      if (total === 0 || q < 0 || q > 1) return null;
      const target = q * total;
      let acc = 0;
      for (let i = 0; i < buckets.length; i++) {
        const prev = acc;
        acc += buckets[i].n;
        if (acc >= target) {
          const lower = i === 0 ? 0 : buckets[i - 1].le;
          const span = buckets[i].le - lower;
          const within = acc === prev ? 0 : (target - prev) / (acc - prev);
          return lower + span * within;
        }
      }
      return buckets[buckets.length - 1].le;
    },
    get count() { return total; },
    get avg() { return total ? sum / total : 0; },
    buckets() { return buckets.map((b) => ({ ...b })); },
  };
}

// 滑动窗口：只保留最近 N 个样本，避免老数据影响告警
export function createWindow(size = 10) {
  const buf = [];
  return {
    push(v) { buf.push(v); if (buf.length > size) buf.shift(); return buf.length; },
    values() { return [...buf]; },
    avg() { return buf.length ? buf.reduce((a, b) => a + b, 0) / buf.length : 0; },
  };
}

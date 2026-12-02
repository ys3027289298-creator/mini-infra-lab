
// 指标：计数器、直方图、分位数、滑动窗口、多实例聚合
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

// ---------------------------------------------------------------------------
// 多实例聚合：固定时间窗、增量语义、重启识别、去重
//
// 旧做法是每实例每分钟上报累积值，聚合端把各实例“最新值”加起来。它有三个坑：
//   1. 实例重启后累积值归零，聚合值先掉一截再涨回来，看起来像尖峰；
//   2. 各实例上报时刻不对齐，把不同时间窗的值混在一个聚合点里；
//   3. 上报失败重试会把同一条计数算两遍。
// 下面这些函数把三件事分别管住：语义、对齐、去重。
// ---------------------------------------------------------------------------

export const REPORT_SEMANTICS = Object.freeze({ increment: 'increment', snapshot: 'snapshot' });

// 固定时间窗：所有上报都落到同一个窗口起点，不再各自“最近一分钟”
export function windowStart(at, windowMs) {
  if (!Number.isFinite(at) || !(windowMs > 0)) return null;
  return Math.floor(at / windowMs) * windowMs;
}

// 去重键：实例 + 时间窗 + 序号。采集端重试时必须复用同一个序号，
// 这样同一份数据无论传几次，键都一样，聚合端只认第一次。
export function dedupeKey({ instance, window, seq } = {}) {
  if (instance === undefined || window === undefined || seq === undefined) return null;
  return `${instance}|${window}|${seq}`;
}

// 校验并规整上报：显式 window 必须是窗口起点，否则按 at 算。
// 返回值按实例、时刻、序号排序，保证同一批数据换顺序重算结果不变。
function normalize(reports, windowMs, { requireValue = false } = {}) {
  const valid = [];
  const invalid = [];
  for (const r of reports ?? []) {
    if (!r || r.instance === undefined || !Number.isFinite(r.at)) {
      invalid.push({ report: r, reason: 'missing_instance_or_at' });
      continue;
    }
    const start = r.window ?? windowStart(r.at, windowMs);
    if (!Number.isFinite(start) || start % windowMs !== 0) {
      invalid.push({ report: r, reason: 'bad_window' });
      continue;
    }
    const raw = r.value === undefined ? 1 : Number(r.value);
    if (!Number.isFinite(raw) || raw < 0) {
      invalid.push({ report: r, reason: 'bad_value' });
      continue;
    }
    if (r.seq === undefined) {
      invalid.push({ report: r, reason: 'missing_seq' });
      continue;
    }
    if (requireValue && r.value === undefined) {
      invalid.push({ report: r, reason: 'missing_value' });
      continue;
    }
    valid.push({ instance: String(r.instance), at: r.at, window: start, seq: String(r.seq), value: raw });
  }
  valid.sort((a, b) =>
    a.instance.localeCompare(b.instance) ||
    a.at - b.at ||
    a.seq.localeCompare(b.seq) ||
    a.value - b.value);
  return { valid, invalid };
}

// 重试的数据键相同，只留一份；键冲突的值取排序后的第一份，结果不依赖传入顺序
function splitDuplicates(valid) {
  const seen = new Set();
  const kept = [];
  const duplicates = [];
  for (const r of valid) {
    const key = dedupeKey(r);
    if (seen.has(key)) { duplicates.push(key); continue; }
    seen.add(key);
    kept.push(r);
  }
  return { kept, duplicates };
}

function addToBucket(buckets, start, instance, value) {
  let b = buckets.get(start);
  if (!b) { b = { start, total: 0, samples: 0, perInstance: new Map() }; buckets.set(start, b); }
  b.total += value;
  b.samples++;
  b.perInstance.set(instance, (b.perInstance.get(instance) ?? 0) + value);
}

function finishBuckets(buckets, windowMs) {
  const windows = [...buckets.values()]
    .sort((a, b) => a.start - b.start)
    .map((b) => ({
      start: b.start,
      total: b.total,
      samples: b.samples,
      // 对象键按实例名排序，保证同一份数据重算/换序后 JSON 也一样
      perInstance: Object.fromEntries(
        [...b.perInstance.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    }));
  return {
    windowMs,
    windows,
    total: windows.reduce((s, w) => s + w.total, 0),
  };
}

// 增量上报：每条记录就是“这个窗口里新增了多少”，重启不影响总量。
// 默认 value=1，适合每次请求打一条；也可以一次报一个批次。
export function aggregateIncrements(reports = [], { windowMs = 60000 } = {}) {
  const { valid, invalid } = normalize(reports, windowMs);
  const { kept, duplicates } = splitDuplicates(valid);
  const buckets = new Map();
  for (const r of kept) addToBucket(buckets, r.window, r.instance, r.value);
  return {
    ok: invalid.length === 0,
    semantics: REPORT_SEMANTICS.increment,
    alignment: 'fixed',
    dedupe: 'instance|window|seq',
    accepted: kept.length,
    duplicates,
    invalid,
    ...finishBuckets(buckets, windowMs),
  };
}

// 快照上报：值是从启动以来的累积计数。要先把快照变成增量：
//   - 正常：delta = 本次值 - 上次值；
//   - 重启：本次值 < 上次值，说明计数器归零过，delta 取本次值（重启后的新增）；
//   - 第一条：没有上一次值可比，只当基线，增量记 0。若把整段历史累积算进
//     当前窗口，聚合端每次重启或中途接管都会看到一个假尖峰。
// 重启点单独留档，便于把跳变从业务曲线上摘出去。
// baselines 可以传已知基线（从上次聚合结果接续，避免重放起点不同导致总量不同）。
export function aggregateSnapshots(reports = [], { windowMs = 60000, baselines = {} } = {}) {
  const { valid, invalid } = normalize(reports, windowMs, { requireValue: true });
  const { kept, duplicates } = splitDuplicates(valid);
  const buckets = new Map();
  const restarts = [];
  const initials = [];
  const last = new Map();
  const seeded = baselines instanceof Map ? baselines : new Map(Object.entries(baselines));
  for (const [k, v] of seeded) if (Number.isFinite(v)) last.set(String(k), v);
  for (const r of kept) {
    const prev = last.get(r.instance);
    let delta;
    if (prev === undefined) {
      delta = 0;
      initials.push({ instance: r.instance, at: r.at, window: r.window, value: r.value });
    } else if (r.value < prev) {
      delta = r.value;
      restarts.push({ instance: r.instance, at: r.at, window: r.window, previous: prev, value: r.value });
    } else {
      delta = r.value - prev;
    }
    last.set(r.instance, r.value);
    addToBucket(buckets, r.window, r.instance, delta);
  }
  return {
    ok: invalid.length === 0,
    semantics: REPORT_SEMANTICS.snapshot,
    alignment: 'fixed',
    dedupe: 'instance|window|seq',
    accepted: kept.length,
    duplicates,
    invalid,
    restarts,
    initials,
    // 最终快照，可当作下一次重放的 baselines，保证接续后总量一致
    finalSnapshots: Object.fromEntries([...last.entries()].sort(([a], [b]) => a.localeCompare(b))),
    ...finishBuckets(buckets, windowMs),
  };
}

// 尖峰高度：重启实例的历史累积值 / 聚合窗口内的平均值。
// 实例跑得越久，历史累积越大，重启造成的跳变越明显。例如累积 7200、
// 窗口均值 2400，尖峰就是基线的 3 倍（对应跑了约两小时的实例）。
export function spikeRatio(historicalCumulative, baselineAverage) {
  if (!Number.isFinite(historicalCumulative) || historicalCumulative < 0) return null;
  if (!Number.isFinite(baselineAverage) || baselineAverage <= 0) return null;
  return historicalCumulative / baselineAverage;
}

// 两种上传策略的对照：
//   - local：采集端先按实例+窗口局部聚合，只传统计值。带宽省，但原始点没了，排查难。
//   - raw：原始点全传，聚合端再算。可回溯、可重放，但数据量大。
// 两项指标都算出来，按偏好排序：prefer='bandwidth' 先比字节数，
// prefer='replay' 先比可回溯性。返回排序后的候选和最终选择。
export function compareUploadStrategies({
  instances = 0,
  eventsPerInstance = 0,
  windows = 1,
  bytesPerPoint = 32,
  bytesPerSummary = 40,
  prefer = 'bandwidth',
} = {}) {
  if (instances < 0 || eventsPerInstance < 0 || windows < 0) return null;
  const local = {
    name: 'local',
    bytes: instances * windows * bytesPerSummary,
    replayable: false,
    detail: '每实例每窗口一条汇总，原始点丢弃',
  };
  const raw = {
    name: 'raw',
    bytes: instances * eventsPerInstance * bytesPerPoint,
    replayable: true,
    detail: '原始点全传，聚合端可重算',
  };
  const replayFirst = (a, b) => Number(b.replayable) - Number(a.replayable) || a.bytes - b.bytes;
  const bandwidthFirst = (a, b) => a.bytes - b.bytes || Number(b.replayable) - Number(a.replayable);
  const ranked = [local, raw].sort(prefer === 'replay' ? replayFirst : bandwidthFirst);
  return { local, raw, ranked, pick: ranked[0].name, prefer };
}


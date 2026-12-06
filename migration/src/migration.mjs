
// 在线数据迁移：扩容后主动把该迁的数据迁过去。迁移是在线做的，
// 同一个键会在新旧两处同时存在，靠「双写窗口 + 抽样校验 + 切流」收口。

// 迁移阶段：planned → dual_write → migrating → verifying → cutover → done
// 校验不过可以回 migrating 补数据；cutover 后也能 rollback 回 migrating。
export const PHASES = ['planned', 'dual_write', 'migrating', 'verifying', 'cutover', 'done', 'aborted'];

const TRANSITIONS = {
  planned: { begin: 'dual_write' },
  dual_write: { copy_start: 'migrating', abort: 'aborted' },
  migrating: { copy_done: 'verifying', abort: 'aborted' },
  verifying: { verify_pass: 'cutover', verify_fail: 'migrating', abort: 'aborted' },
  cutover: { finish: 'done', rollback: 'migrating' },
  done: {},
  aborted: {},
};

// 状态机：非法事件保持原状态（和 drain 模块的 nextState 同一风格）
export function nextPhase(phase, event) {
  return TRANSITIONS[phase]?.[event] ?? phase;
}

export function isTerminal(phase) {
  return phase === 'done' || phase === 'aborted';
}

// 双写窗口由迁移耗时定出：至少覆盖拷贝耗时，再加 safety 余量兜住尾部写入。
// copyMs=10000、默认余量 20% → 12000ms。窗口短于拷贝会漏写。
export function dualWriteWindowMs(copyMs, { safety = 0.2 } = {}) {
  if (!Number.isFinite(copyMs) || copyMs < 0) {
    throw new RangeError('copyMs must be a non-negative finite number');
  }
  return Math.ceil(copyMs * (1 + safety));
}

export function windowCoversCopy(windowMs, copyMs) {
  return windowMs >= copyMs;
}

// 每个阶段的写入目标：双写期新旧都写；双写结束（verifying 起）只写新处，
// 校验不过回 migrating 会重新打开双写；切流后旧处只留作回滚兜底。
export function writeTargets(phase) {
  switch (phase) {
    case 'planned': return ['old'];
    case 'dual_write':
    case 'migrating': return ['old', 'new'];
    case 'verifying':
    case 'cutover':
    case 'done': return ['new'];
    case 'aborted': return [];
    default: return [];
  }
}

// 抽样比例由数据重要程度定：越重要抽得越密，核心数据全量比对
export const SAMPLE_RATIO = { low: 0.01, normal: 0.05, high: 0.2, critical: 1 };

export function sampleRatioFor(importance) {
  if (typeof importance === 'number') return Math.min(1, Math.max(0, importance));
  return SAMPLE_RATIO[importance] ?? SAMPLE_RATIO.normal;
}

function fnv(s) {
  let x = 2166136261;
  for (const c of String(s)) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x >>> 0;
}

// 确定性抽样：同一批键每次抽出的子集一致，出问题可复现；
// 用哈希阈值近似按比例抽样，避免依赖随机数。
export function planSample(keys, importance, { hash = fnv } = {}) {
  const ratio = sampleRatioFor(importance);
  if (ratio >= 1) return [...keys];
  return keys.filter((k) => (hash(String(k)) % 100000) / 100000 < ratio);
}

// 抽样比对：逐条比较新旧两份值，返回不一致的键
export function compareSamples(records, { equal = (a, b) => a === b } = {}) {
  const mismatches = [];
  let matched = 0;
  for (const r of records) {
    if (equal(r.oldValue, r.newValue)) matched++;
    else mismatches.push(r.key);
  }
  const sampled = records.length;
  return { sampled, matched, mismatches, mismatchRatio: sampled ? mismatches.length / sampled : 0 };
}

// 校验结论：不一致比例不超过 tolerance 才允许切流，否则回迁移阶段补数据
export function verifyDecision(report, { tolerance = 0 } = {}) {
  const pass = report.mismatchRatio <= tolerance;
  return { pass, action: pass ? 'cutover' : 'repair', tolerance, mismatchRatio: report.mismatchRatio };
}

// 迁移协调器：注入两个存储（只要有 async/sync 的 get/set 即可），
// 把状态机、双写、拷贝、抽样校验、切流读串成一条在线迁移路径。
export function createMigration({ oldStore, newStore, equal } = {}) {
  if (!oldStore || !newStore) throw new TypeError('oldStore and newStore are required');
  let phase = 'planned';

  async function write(key, value) {
    const targets = writeTargets(phase);
    const written = [];
    for (const t of targets) {
      const store = t === 'old' ? oldStore : newStore;
      if (typeof store.set === 'function') {
        await store.set(key, value);
        written.push(t);
      }
    }
    return { key, phase, targets: written };
  }

  // 拷单个键：旧处没有就跳过（可能是双写后才出现的新键，已在新处）
  async function copyKey(key) {
    const value = await oldStore.get?.(key);
    if (value === undefined || value === null) return { key, copied: false, reason: 'old_miss' };
    await newStore.set(key, value);
    return { key, copied: true };
  }

  async function copyAll(keys) {
    const results = [];
    for (const key of keys) results.push(await copyKey(key));
    return results;
  }

  function advance(event) {
    phase = nextPhase(phase, event);
    return phase;
  }

  // 双写窗口结束后做抽样校验：按重要度抽键，比对新旧值并给出切流结论
  async function verify(keys, importance = 'normal') {
    const sample = planSample(keys, importance);
    const records = [];
    for (const key of sample) {
      records.push({ key, oldValue: await oldStore.get?.(key), newValue: await newStore.get?.(key) });
    }
    const report = compareSamples(records, { equal });
    return { ...report, sampleSize: sample.length, importance: sampleRatioFor(importance), decision: verifyDecision(report) };
  }

  // 切流前读旧处（迁移期间的稳定来源，也就是「可能读到旧的」那份）；
  // done 之后读新处。调用方不应在 verifying 阶段就把读切到新处。
  async function read(key) {
    const store = phase === 'done' ? newStore : oldStore;
    return store.get?.(key);
  }

  return {
    get phase() { return phase; },
    advance, write, copyKey, copyAll, verify, read,
    targets: () => writeTargets(phase),
  };
}

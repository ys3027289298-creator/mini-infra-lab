
// 回滚：版本对比、数据兼容、分阶段、验证
export function canRollback({ fromVersion, toVersion, schemaBreaking }) {
  if (toVersion >= fromVersion) return { ok: false, reason: 'not_backward' };
  if (schemaBreaking) return { ok: false, reason: 'schema_breaking' };
  return { ok: true };
}

// 分阶段回滚：先停流量再切版本，避免新旧混跑
export function rollbackSteps({ instances, stages = 2 }) {
  if (instances <= 0 || stages <= 0) return [];
  const per = Math.ceil(instances / stages);
  const out = [];
  let done = 0;
  for (let s = 0; s < stages && done < instances; s++) {
    const size = Math.min(per, instances - done);
    out.push({ stage: s + 1, size, action: s === 0 ? 'drain' : 'switch' });
    done += size;
  }
  return out;
}

// 验证：回滚后关键指标要回到基线范围内
export function verifyRollback({ errorRate, baseline, tolerance = 0.01 }) {
  return { ok: Math.abs(errorRate - baseline) <= tolerance, delta: errorRate - baseline };
}

// 回滚耗时：按阶段数乘单阶段耗时估，超过总预算就先扩容量
export function estimateRollbackMs(stages, perStageMs) {
  if (stages <= 0 || perStageMs <= 0) return -1;
  return stages * perStageMs;
}

// —— 变更清单：回滚按清单逐项回，不是只回镜像 ——
// 四类变更的回滚难度不同，耗时按类计（同类多条变更共用一次准备/脚本）：
// 镜像秒级、配置分钟级、数据库要跑反向脚本、缓存等过期或主动清。
export const CHANGE_CLASSES = ['image', 'config', 'database', 'cache'];

export const DEFAULT_CLASS_MS = {
  image: 5_000,        // 秒级：切回旧镜像
  config: 60_000,      // 分钟级：配置中心回上一版并生效
  database: 1_200_000, // 二十分钟：数据库反向脚本
  cache: 5_000,        // 主动清缓存
};

// 数据库变更按形态分可逆性：加字段可逆，删字段不可逆
const DB_KIND_REVERSIBLE = {
  add_column: true,
  add_index: true,
  create_table: true,
  add_constraint: true,
  drop_column: false,
  drop_table: false,
  rename_column: false,
  alter_type: false,
  delete_data: false,
};

// 分类一条变更：类别、可逆性、是否卡审批
export function classifyChange(change = {}) {
  if (!CHANGE_CLASSES.includes(change.class)) return { ok: false, reason: 'unknown_class' };
  let reversible;
  if (change.reversible !== undefined) reversible = change.reversible === true;
  else if (change.class === 'database') reversible = DB_KIND_REVERSIBLE[change.kind] ?? false;
  else reversible = true; // 镜像有旧制品、配置有历史、缓存可重建
  return {
    ok: true,
    class: change.class,
    kind: change.kind ?? null,
    reversible,
    // 不可逆的要单独走审批；已批的不再挂起
    requiresApproval: reversible === false && change.approved !== true,
  };
}

// 清单摘要：四类各多少条、哪些不可逆、哪些在等审批
export function manifestSummary(manifest = []) {
  const counts = {};
  for (const c of CHANGE_CLASSES) counts[c] = 0;
  const unknown = [];
  const irreversible = [];
  const pendingApproval = [];
  for (const ch of manifest) {
    const c = classifyChange(ch);
    if (!c.ok) { unknown.push(ch?.id ?? null); continue; }
    counts[c.class]++;
    if (!c.reversible) irreversible.push(ch.id ?? null);
    if (c.requiresApproval) pendingApproval.push(ch.id ?? null);
  }
  return {
    classes: [...CHANGE_CLASSES],
    present: CHANGE_CLASSES.filter((c) => counts[c] > 0),
    counts,
    total: manifest.length,
    unknown,
    irreversible,
    pendingApproval,
  };
}

// 回滚耗时：各类之和是总量，最长的一类决定实际恢复时间。
// classMs 可覆盖单类估算；缓存默认主动清，purge:false 时按 TTL 等过期。
export function estimateManifestMs(manifest = [], { classMs = {}, cacheWaitMs = 0 } = {}) {
  const present = new Set(manifest.map((ch) => ch?.class).filter((c) => CHANGE_CLASSES.includes(c)));
  const unknownTtl = [];
  const byClass = {};
  for (const c of CHANGE_CLASSES) {
    if (!present.has(c)) { byClass[c] = 0; continue; }
    if (classMs[c] !== undefined) { byClass[c] = Math.max(0, classMs[c]); continue; }
    if (c === 'cache') {
      // 等过期要有 TTL 才能估；没有就记成未知，别拿主动清的 5 秒冒充
      const waits = [];
      for (const ch of manifest) {
        if (ch?.class !== 'cache' || ch.purge !== false) continue;
        const ttl = Number(ch.ttlMs ?? cacheWaitMs);
        if (Number.isFinite(ttl) && ttl > 0) waits.push(ttl);
        else unknownTtl.push(ch.id ?? null);
      }
      byClass[c] = waits.length ? Math.max(...waits) : DEFAULT_CLASS_MS.cache;
      continue;
    }
    byClass[c] = DEFAULT_CLASS_MS[c];
  }
  let criticalClass = null;
  for (const c of CHANGE_CLASSES) {
    if (!present.has(c)) continue;
    if (criticalClass === null || byClass[c] > byClass[criticalClass]) criticalClass = c;
  }
  const totalMs = CHANGE_CLASSES.reduce((a, c) => a + byClass[c], 0);
  return {
    byClass,
    totalMs,
    criticalClass,
    criticalMs: criticalClass ? byClass[criticalClass] : 0,
    unknownTtl,
    complete: unknownTtl.length === 0,
  };
}

// 回滚顺序：先回应用还是先回数据库，看新版本写入的数据老版本能否忽略。
// 能忽略 → 应用先回，服务先恢复，数据库随后；不能忽略 → 数据库（和缓存）先回，
// 否则老版本读到新格式数据会解析失败。缓存是派生数据，始终在应用切回前处理。
const ORDER_RANK = {
  ignorable: { image: 0, config: 0, database: 1, cache: 2 },
  strict: { database: 0, cache: 1, image: 2, config: 2 },
};

const CLASS_ACTION = {
  image: 'switch_image',
  config: 'restore_config',
  database: 'run_reverse_script',
  cache: 'purge_cache',
};

export function rollbackOrder(manifest = [], { canOldIgnoreNewData = true } = {}) {
  const ranks = canOldIgnoreNewData ? ORDER_RANK.ignorable : ORDER_RANK.strict;
  return [...manifest]
    .filter((ch) => CHANGE_CLASSES.includes(ch?.class))
    .sort((a, b) => {
      const r = ranks[a.class] - ranks[b.class];
      if (r) return r;
      const ci = CHANGE_CLASSES.indexOf(a.class) - CHANGE_CLASSES.indexOf(b.class);
      if (ci) return ci;
      const ak = String(a.id ?? '');
      const bk = String(b.id ?? '');
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    })
    .map((ch) => {
      const c = classifyChange(ch);
      return {
        id: ch.id ?? null,
        class: ch.class,
        action: ch.class === 'cache' && ch.purge === false ? 'wait_cache_ttl' : CLASS_ACTION[ch.class],
        reversible: c.reversible,
        requiresApproval: c.requiresApproval,
      };
    });
}

// 回滚计划：清单摘要 + 顺序 + 耗时；有未知类别或未审批的不可逆变更就不放行
export function rollbackPlan(manifest = [], opts = {}) {
  const summary = manifestSummary(manifest);
  const steps = rollbackOrder(manifest, opts);
  const timing = estimateManifestMs(manifest, opts);
  const reason = summary.unknown.length
    ? 'unknown_class'
    : summary.pendingApproval.length
      ? 'approval_required'
      : timing.complete
        ? null
        : 'unknown_cache_ttl';
  return { ok: reason === null, reason, summary, steps, timing };
}

// 验证：回滚后不能只看进程起来了，关键指标要回到基线。
// tolerance 为数字表示所有指标同一个绝对容差，也可传 {metric: 容差}。
export function verifyBaseline({ observed = {}, baseline = {}, tolerance = 0 } = {}) {
  const metrics = {};
  const failed = [];
  const missing = [];
  const tolOf = (k) => Math.abs(typeof tolerance === 'number' ? tolerance : (tolerance?.[k] ?? 0));
  for (const k of Object.keys(baseline)) {
    const seen = observed[k];
    if (!Number.isFinite(seen) || !Number.isFinite(baseline[k])) { missing.push(k); continue; }
    const delta = seen - baseline[k];
    const limit = tolOf(k);
    const ok = Math.abs(delta) <= limit;
    metrics[k] = { ok, observed: seen, baseline: baseline[k], delta, tolerance: limit };
    if (!ok) failed.push(k);
  }
  return { ok: missing.length === 0 && failed.length === 0, metrics, failed, missing };
}

// 完整回滚报告：进程状态与指标一起判，避免“进程活着但功能没恢复”
export function verifyRollbackReport({ processUp = false, observed = {}, baseline = {}, tolerance = 0 } = {}) {
  const m = verifyBaseline({ observed, baseline, tolerance });
  let reason = null;
  if (!processUp) reason = 'not_running';
  else if (m.missing.length) reason = 'missing_metric';
  else if (m.failed.length) reason = 'metric_off_baseline';
  return {
    ok: processUp === true && m.ok,
    reason,
    processUp,
    metrics: m.metrics,
    failed: m.failed,
    missing: m.missing,
  };
}

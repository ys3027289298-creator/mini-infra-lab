
// 操作审计：谁在什么时候做了什么，可追溯、可检索、防篡改
const LEVELS = { read: 1, write: 2, admin: 3 };

export function createTrail({ now = () => Date.now() } = {}) {
  const entries = [];
  const seen = new Map(); // opId -> seq，重放去重用
  return {
    record({ actor, action, target, result = 'ok', level = 'read', opId, onBehalfOf }) {
      if (!actor || !action) return { ok: false, reason: 'missing_fields' };
      // 同一批操作重放两次：opId 已记过就跳过，审计条数不翻倍
      if (opId !== undefined) {
        if (seen.has(opId)) return { ok: true, seq: seen.get(opId), duplicate: true };
        const seq = entries.length + 1;
        seen.set(opId, seq);
        entries.push({ seq, actor, action, target, result, level, opId, onBehalfOf, at: now() });
        return { ok: true, seq };
      }
      const seq = entries.length + 1;
      entries.push({ seq, actor, action, target, result, level, onBehalfOf, at: now() });
      return { ok: true, seq };
    },
    // 检索：审计日志要能按人、按动作、按时间段查
    query({ actor, action, from, to } = {}) {
      return entries.filter((e) =>
        (actor === undefined || e.actor === actor) &&
        (action === undefined || e.action === action) &&
        (from === undefined || e.at >= from) &&
        (to === undefined || e.at <= to));
    },
    // 高敏操作要单独告警
    highRisk(minLevel = 'admin') {
      const lv = LEVELS[minLevel] ?? 3;
      return entries.filter((e) => LEVELS[e.level] >= lv);
    },
    // 异常：同一人在短时间内大量失败，可能是攻击
    suspicious({ windowMs = 60000, threshold = 5 } = {}) {
      const byActor = new Map();
      for (const e of entries) {
        if (e.result === 'ok') continue;
        if (!byActor.has(e.actor)) byActor.set(e.actor, []);
        byActor.get(e.actor).push(e.at);
      }
      const out = [];
      for (const [actor, times] of byActor) {
        for (let i = 0; i + threshold - 1 < times.length; i++) {
          if (times[i + threshold - 1] - times[i] <= windowMs) { out.push({ actor, count: threshold }); break; }
        }
      }
      return out;
    },
    get size() { return entries.length; },
  };
}

// ── 1. 埋点位置：由「所有能改这张表的路径」定出，漏一条就有洞 ──────────────
// 接口入口不止一个（HTTP、内部工具、定时任务、MQ 消费），所以埋点要落在
// 「数据变更的那个点」（表写方法），而不是某个入口。
export function buildCoverageChecklist(tableWriters, instrumented) {
  const have = new Set(instrumented);
  const missing = tableWriters.filter((p) => !have.has(p));
  return {
    total: tableWriters.length,
    covered: tableWriters.length - missing.length,
    missing,
    ok: missing.length === 0,
  };
}

// ── 2. 发起人透传：记「实际发起人」，不只是服务账号这个调用方 ──────────────
// 内部工具用服务账号代调，真实操作人要像 trace 上下文一样随调用透传下来。
export function injectDelegation(ctx, headers = {}) {
  return {
    ...headers,
    'actor-id': ctx.caller,
    ...(ctx.onBehalfOf ? { 'on-behalf-of': ctx.onBehalfOf } : {}),
  };
}

export function extractDelegation(headers) {
  if (!headers?.['actor-id']) return null;
  return { caller: headers['actor-id'], onBehalfOf: headers['on-behalf-of'] ?? null };
}

// 审计记录里的实际责任人：有代调就记发起人，否则记调用方
export function realActor(identity) {
  return identity.onBehalfOf ?? identity.caller;
}

// ── 3. 按月分区：提前量由「最长查询回溯期」定出，回溯 N 个月就提前 N 个建好 ──
export function monthKey(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function shiftMonth(key, delta) {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// 给定当前月、回溯月数，返回必须存在的分区：最早回溯月 → 当前月
export function requiredPartitions(nowTs, lookbackMonths) {
  const cur = monthKey(nowTs);
  const out = [];
  for (let i = lookbackMonths; i >= 0; i--) out.push(shiftMonth(cur, -i));
  return out;
}

// 记录落进「还没建」的分区时，按现有分区路由的查询会把「找不到」当成「没有」
export function missingPartitions(nowTs, lookbackMonths, existing) {
  const have = new Set(existing);
  return requiredPartitions(nowTs, lookbackMonths).filter((p) => !have.has(p));
}

// ── 4. 独立写入 + 分级：审计不与业务同事务，写全记、读只记敏感的 ───────────
// 同事务的反例：业务回滚会把审计一起回滚，等于没记。
// 这里独立写入：审计失败只记账，绝不抛出阻塞业务。
export async function audited(business, trail, entry, { onAuditError } = {}) {
  let businessError = null;
  let result;
  try {
    result = await business();
  } catch (e) {
    businessError = e;
  }
  try {
    trail.record({ ...entry, result: businessError ? 'fail' : 'ok' });
  } catch (e) {
    if (onAuditError) onAuditError(e);
  }
  if (businessError) throw businessError;
  return result;
}

// 取舍：细则越全覆盖越好，但存储成本高、写入慢；按操作类型分级。
export function shouldAudit({ opType, sensitive = false }) {
  if (opType === 'write' || opType === 'admin') return true;
  return opType === 'read' && sensitive;
}

// ── 5. 两种存储拓扑对照：按查询耗时与改造成本两项排序选一个 ────────────────
// 集中式：查得方便（一次关联），但要改所有服务；
// 各服务自持：改动小，但跨服务关联要分别查、耗时高。
export function chooseStorageTopology(options, { wQuery = 0.5, wCost = 0.5, tolerance = 0.2 } = {}) {
  const qMax = Math.max(...options.map((o) => o.queryMs));
  const cMax = Math.max(...options.map((o) => o.refactorCost));
  const scored = options
    .map((o) => ({
      ...o,
      score: wQuery * (o.queryMs / qMax) + wCost * (o.refactorCost / cMax),
    }))
    .sort((a, b) => a.score - b.score);
  return { pick: scored[0].name, ranked: scored.map(({ name, score }) => ({ name, score })), tolerance };
}

// 两次估算的关键结论是否在 ±20% 内一致（覆盖数、提前量、选型）
export function withinTolerance(a, b, tolerance = 0.2) {
  return Math.abs(a - b) <= Math.max(a, b) * tolerance;
}


// 废弃标记：登记、扫描使用、报告、静默期
export function register(registry, name, { since, removeAt, replacement = null } = {}) {
  if (registry.has(name)) return { ok: false, reason: 'exists' };
  if (!since) return { ok: false, reason: 'need_since' };
  registry.set(name, { name, since, removeAt: removeAt ?? null, replacement, silent: false });
  return { ok: true };
}

// 扫描：从调用记录里找出还在用废弃项的地方，按调用方聚合
export function scan(calls, registry) {
  const hits = new Map();
  for (const c of calls) {
    if (!registry.has(c.name)) continue;
    const k = c.caller ?? 'unknown';
    if (!hits.has(k)) hits.set(k, new Set());
    hits.get(k).add(c.name);
  }
  return [...hits.entries()].map(([caller, names]) => ({ caller, names: [...names] }));
}

// 报告：没人用的可以立刻删，有人用的要按最后使用时间判断
export function report(hits, lastUsed, now, { graceDays = 30, dayMs = 86400000 } = {}) {
  const users = hits.map((h) => h.caller);
  if (!users.length) return { removable: true, users: [], reason: 'no_usage' };
  const latest = Math.max(...users.map((u) => lastUsed.get(u) ?? 0));
  const ok = now >= latest + graceDays * dayMs;
  return { removable: ok, users, earliestRemoval: latest + graceDays * dayMs };
}

// 静默：标记成静默之后不再产生告警，但仍然记录，避免刷屏让人忽略真正的问题
export function silence(entry, until, now) {
  if (!entry) return { ok: false, reason: 'not_found' };
  if (until <= now) return { ok: false, reason: 'bad_until' };
  entry.silentUntil = until;
  return { ok: true };
}

export function shouldWarn(entry, now) {
  if (!entry) return false;
  if (entry.silentUntil && now < entry.silentUntil) return false;
  return true;
}

// 覆盖：网关不是唯一入口时，每个入口都要埋点，否则外部合作方的调用不会进统计
export function coverage(entries, { gatewayOnly = false } = {}) {
  if (gatewayOnly && entries.some((e) => !e.gateway)) {
    return { complete: false, reason: 'gateway_not_only', entries: entries.map((e) => e.name) };
  }
  const missing = entries.filter((e) => !e.instrumented).map((e) => e.name);
  return { complete: missing.length === 0, missing };
}

// 多入口扫描：各入口分开上报，合并后再聚合。漏一个入口就会误判「没人用」
export function scanAll(perEntry, registry) {
  const calls = Object.entries(perEntry).flatMap(([entry, list]) => list.map((c) => ({ ...c, entry })));
  return scan(calls, registry);
}

// 删除前提：统计覆盖完整且扫描无调用。只凭「标了废弃」不是没人用的证据
export function canRemove({ coverageComplete, hits }, lastUsed, now, opts = {}) {
  if (!coverageComplete) return { removable: false, reason: 'coverage_incomplete' };
  return report(hits, lastUsed, now, opts);
}

// 跟踪：按调用量从大到小排，靠前的单独沟通，靠后的批量通知
export function prioritize(usage, { topN = 5 } = {}) {
  const sorted = [...usage].sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0));
  return { individual: sorted.slice(0, topN), batch: sorted.slice(topN) };
}

// 期限：对方改造要多久不知道，问到的用回答，问不到用保守默认值
export function deadlineFor({ askedDays, defaultDays = 90 } = {}, now, { dayMs = 86400000 } = {}) {
  const days = askedDays ?? defaultDays;
  if (!(days > 0)) return { ok: false, reason: 'bad_days' };
  return { ok: true, days, source: askedDays == null ? 'default' : 'asked', deadline: now + days * dayMs };
}

// 内部服务的负责人：没有就找代码最后修改人，不一定是负责人，但至少知道背景
export function findOwner({ owner, lastModifiedBy } = {}) {
  if (owner) return { owner, basis: 'declared' };
  if (lastModifiedBy) return { owner: lastModifiedBy, basis: 'last_commit' };
  return { owner: null, basis: 'none' };
}

// 降级期：由「对方发现并联系我们」的耗时定，取历史最大值，没有样本给保守下限
export function degradeWindow(observedMs = [], { minMs = 7 * 86400000 } = {}) {
  const observed = observedMs.filter((x) => Number.isFinite(x) && x >= 0);
  return Math.max(minMs, ...observed);
}

// 时间线：通知日 + 改造期限得到最后期限，再加降级期才是删除日
export function timeline({ notifiedAt, migrateDays, degradeMs = 7 * 86400000 }, { dayMs = 86400000 } = {}) {
  if (!Number.isFinite(notifiedAt)) return { ok: false, reason: 'bad_notified_at' };
  if (migrateDays == null || migrateDays <= 0) return { ok: false, reason: 'bad_days' };
  const deadline = notifiedAt + migrateDays * dayMs;
  return { ok: true, deadline, degradeUntil: deadline + degradeMs };
}

// 阶段：期限后先降级，返回明确的 410，而不是连不上被当成故障；降级期过完才移除
export function phase({ deadline, degradeUntil } = {}, now) {
  if (deadline == null || now < deadline) return { phase: 'active' };
  if (degradeUntil == null || now < degradeUntil) {
    return {
      phase: 'degraded',
      response: { status: 410, code: 'deprecated_endpoint', message: '该接口已废弃，请迁移到替代接口' },
    };
  }
  return { phase: 'removed' };
}

// 文档状态：从注解生成，不手写，避免废弃接口在文档里还标成推荐
export function docStatus(annotation = {}) {
  if (annotation.deprecated) return { status: 'deprecated', replacement: annotation.replacement ?? null };
  return { status: annotation.recommended ? 'recommended' : 'stable' };
}

// 文档漂移：文档写的状态和注解生成的不一致就列出来，提醒同步
export function docDrift(docs, annotations) {
  const out = [];
  for (const d of docs) {
    const want = docStatus(annotations[d.name]).status;
    if (d.status !== want) out.push({ name: d.name, doc: d.status, annotation: want });
  }
  return out;
}

// 两条路对照：先通知再删 vs 先限流再删。各算推进速度与投诉量，按权重挑一条
export function compareStrategies(plans, { speedWeight = 1, complaintWeight = 1 } = {}) {
  const scored = plans.map((p) => ({
    ...p,
    score: (p.migrateDays ?? Infinity) * speedWeight + (p.complaints ?? 0) * complaintWeight,
  }));
  scored.sort((a, b) => a.score - b.score);
  return { pick: scored[0] ?? null, scored };
}

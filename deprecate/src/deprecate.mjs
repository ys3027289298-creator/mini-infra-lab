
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

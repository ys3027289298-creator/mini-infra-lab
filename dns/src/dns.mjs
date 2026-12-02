
// DNS：记录优先级、TTL 衰减、故障转移、缓存
export function pickRecord(records) {
  const alive = records.filter((r) => r.up !== false);
  if (!alive.length) return null;
  return alive.reduce((a, b) => ((b.priority ?? 0) > (a.priority ?? 0) ? b : a));
}

// TTL 剩余：解析结果要按 TTL 过期，过期必须重新查
export function ttlLeft(record, now) {
  const age = now - record.at;
  return Math.max(0, record.ttl * 1000 - age);
}

export function isStale(record, now) {
  return ttlLeft(record, now) === 0;
}

// 故障转移：主记录挂了切备用，恢复后要切回（按优先级）
export function failover(records) {
  const primary = records.filter((r) => r.priority === Math.max(...records.map((x) => x.priority ?? 0)));
  const primaryUp = primary.some((r) => r.up !== false);
  if (primaryUp) return { active: 'primary', index: records.indexOf(primary.find((r) => r.up !== false)) };
  const backup = records.findIndex((r) => r.up !== false);
  return backup < 0 ? { active: 'none', index: -1 } : { active: 'backup', index: backup };
}

// 缓存键：大小写与末尾点要归一，否则同一域名会缓存多份
export function normalizeName(name) {
  return String(name ?? '').toLowerCase().replace(/\.$/, '');
}

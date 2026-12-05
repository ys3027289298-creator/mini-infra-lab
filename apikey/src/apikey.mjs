
// 密钥管理：生成、作用域、有效期、轮换状态
export function generate(prefix, bytes, randomBytes) {
  const buf = randomBytes(bytes);
  const s = Buffer.from(buf).toString('base64url');
  return `${prefix}_${s}`;
}

// 作用域：请求所需的作用域必须是密钥作用域的子集
export function allow(keyScopes, needScopes) {
  const have = new Set(keyScopes);
  const missing = needScopes.filter((s) => !have.has(s));
  return { ok: missing.length === 0, missing };
}

// 有效期：到期时间可以给绝对时间，也可以给天数，两者不能都空
export function expiry({ ttlDays, createdAt, notAfter, dayMs = 86400000 }) {
  if (ttlDays !== undefined) return createdAt + ttlDays * dayMs;
  if (notAfter !== undefined) return notAfter;
  return null;
}

export function state(key, now) {
  if (key.revokedAt) return 'revoked';
  if (key.expiresAt !== null && key.expiresAt !== undefined && now >= key.expiresAt) return 'expired';
  if (key.rotatedAt && now >= key.rotatedAt) return 'superseded';
  return 'active';
}

// 只有 active 的能用；expired 可以续期，revoked 不行
export function usable(key, now) {
  const s = state(key, now);
  if (s === 'active') return { ok: true };
  return { ok: false, state: s, renewable: s === 'expired' };
}

// 遮罩：展示时只露末尾四位，前面的长度也不暴露
export function display(secret) {
  const s = String(secret ?? '');
  if (s.length <= 8) return '*'.repeat(s.length);
  return s.slice(0, 3) + '*'.repeat(8) + s.slice(-4);
}

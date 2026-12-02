
// 密钥：轮换、有效期、访问审计、禁止落日志
export function createVault({ now = () => Date.now(), maxAgeMs = 86400000 } = {}) {
  const secrets = new Map();
  const audit = [];
  return {
    put(name, value) {
      if (!value || String(value).length < 8) return { ok: false, reason: 'too_short' };
      secrets.set(name, { value, at: now(), version: (secrets.get(name)?.version ?? 0) + 1 });
      return { ok: true };
    },
    // 读取要记审计：谁在什么时候取了哪个密钥
    get(name, actor) {
      const s = secrets.get(name);
      if (!s) return { ok: false, reason: 'not_found' };
      audit.push({ name, actor, at: now() });
      return { ok: true, value: s.value };
    },
    // 过期：超过最大存活期就该轮换
    needsRotation(name) {
      const s = secrets.get(name);
      if (!s) return null;
      return now() - s.at >= maxAgeMs;
    },
    rotate(name, value) {
      if (!secrets.has(name)) return { ok: false, reason: 'not_found' };
      return this.put(name, value);
    },
    auditLog() { return [...audit]; },
  };
}

// 脱敏：日志里出现密钥要打码，不能靠人自觉
export function mask(text, secrets) {
  let out = String(text ?? '');
  for (const s of secrets) if (s) out = out.split(s).join('***');
  return out;
}

// 最小长度：熵越高越短也可接受，这里按长度粗判
export function strength(value) {
  const s = String(value ?? '');
  let classes = 0;
  if (/[a-z]/.test(s)) classes++;
  if (/[A-Z]/.test(s)) classes++;
  if (/\d/.test(s)) classes++;
  if (/[^a-zA-Z0-9]/.test(s)) classes++;
  return { length: s.length, classes, ok: s.length >= 8 && classes >= 2 };
}

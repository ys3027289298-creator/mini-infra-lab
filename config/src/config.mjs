
// 配置中心：分层覆盖、热更新、版本、校验
export function resolve(layers) {
  const out = {};
  for (const l of layers) for (const [k, v] of Object.entries(l)) out[k] = v;
  return out;
}

export function createStore({ schema = {} } = {}) {
  const history = [];
  let current = {};
  const subs = new Set();
  const validate = (cfg) => {
    const issues = [];
    for (const [k, spec] of Object.entries(schema)) {
      const v = cfg[k];
      if (v === undefined) { if (spec.required) issues.push(`${k}:missing`); continue; }
      if (spec.type && typeof v !== spec.type) issues.push(`${k}:type`);
      if (spec.range && (v < spec.range[0] || v > spec.range[1])) issues.push(`${k}:range`);
    }
    return issues;
  };
  return {
    // 更新前先校验，非法配置不落地
    apply(next) {
      const issues = validate(next);
      if (issues.length) return { ok: false, issues };
      history.push({ ...current });
      current = { ...next };
      for (const f of subs) f(current);
      return { ok: true, version: history.length };
    },
    get() { return { ...current }; },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    // 回滚到上一版
    rollback() {
      if (!history.length) return { ok: false, reason: 'no_history' };
      current = history.pop();
      for (const f of subs) f(current);
      return { ok: true };
    },
    get version() { return history.length; },
  };
}

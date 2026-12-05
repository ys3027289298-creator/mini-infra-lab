
// 环境隔离：命名、变量注入、敏感变量、环境差异检查
export function envName(base, tier) {
  if (!['dev', 'staging', 'prod'].includes(tier)) return null;
  return `${base}-${tier}`;
}

// 变量注入：同名覆盖，但敏感变量不能从低环境带到高环境
export function mergeVars(layers, { tier } = {}) {
  const out = { ...layers.base };
  for (const k of Object.keys(layers[tier] ?? {})) {
    if (layers.secret?.[k] && tier !== 'prod') continue;
    out[k] = layers[tier][k];
  }
  return out;
}

// 差异检查：两个环境的关键变量不同就会出问题，要能提前发现
export function diffEnv(a, b, { keys } = {}) {
  const ks = keys ?? [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return ks.filter((k) => a[k] !== b[k]).map((k) => ({ key: k, a: a[k], b: b[k] }));
}

// 敏感变量：必须来自密钥管理，不能写进配置文件
export function auditVars(vars, { secrets = [] } = {}) {
  const inline = secrets.filter((k) => vars[k] !== undefined);
  return { ok: inline.length === 0, inline };
}

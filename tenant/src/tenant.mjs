
// 多租户：租户识别、隔离级别、配额、跨租户防护
export function resolve(request, { from = 'header', key = 'x-tenant-id' } = {}) {
  if (from === 'header') return { tenant: request.headers?.[key] ?? null, source: 'header' };
  if (from === 'path') {
    const m = new RegExp(`^/([^/]+)/`).exec(request.path ?? '');
    return { tenant: m ? m[1] : null, source: 'path' };
  }
  if (from === 'subdomain') {
    const host = String(request.host ?? '');
    const sub = host.split('.')[0];
    return { tenant: host.split('.').length > 2 ? sub : null, source: 'subdomain' };
  }
  return { tenant: null, source: 'none' };
}

// 隔离：共享库靠行级过滤，独立库靠连接，两者不能混
export function isolation(level, resource) {
  if (level === 'row') return { filter: `tenant_id = ${resource.tenant}`, db: resource.sharedDb };
  if (level === 'schema') return { schema: `t_${resource.tenant}`, db: resource.sharedDb };
  if (level === 'database') return { db: `db_${resource.tenant}`, schema: null };
  return { error: 'unknown_level' };
}

// 越权：请求里的租户和资源归属的租户不一致要立刻拒绝
export function guard(requestTenant, resourceTenant) {
  if (!requestTenant) return { ok: false, reason: 'no_tenant' };
  if (requestTenant !== resourceTenant) return { ok: false, reason: 'cross_tenant', requestTenant, resourceTenant };
  return { ok: true };
}

// 配额：租户配额用尽时不该影响其他租户，要能单独限流
export function quotaLevel(used, limit, { warnAt = 0.8 } = {}) {
  const ratio = limit > 0 ? used / limit : Infinity;
  return { ratio, level: ratio >= 1 ? 'blocked' : ratio >= warnAt ? 'warn' : 'ok' };
}

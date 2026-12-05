// tenantscope — 多租户隔离的三个单点
// 1) 租户条件只在数据访问层生成一次；2) 缓存键必须含租户；3) 异步任务显式携带租户

const SCOPE_BRAND = Symbol.for('tenantscope.scope');
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class TenantScopeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TenantScopeError';
    this.code = code;
    Object.assign(this, details);
  }
}

function fail(code, message, details = {}) {
  throw new TenantScopeError(code, message, details);
}

// 空串与 null 等价：空租户不是「不过滤」，后面必须拒绝
function normalizeTenant(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

// 标识符白名单：值永远走参数绑定，不拼进 SQL 文本
function ident(name, what = 'identifier') {
  const text = String(name);
  if (!text.split('.').every((part) => IDENT.test(part))) {
    fail('invalid_identifier', `${what} 不是合法标识符：${text}`, { what, name: text });
  }
  return text;
}

function lastSegment(column) {
  return String(column).split('.').pop().toLowerCase();
}

const TENANT_COLUMN_NAMES = new Set(['tenant_id', 'tenant', 'tid', 'owner_tenant', 'tenantid']);

function looksLikeTenantColumn(column) {
  return TENANT_COLUMN_NAMES.has(lastSegment(column));
}

// ---------- 识别与作用域 ----------

// 请求里取租户；取不到返回 null，由作用域负责拒绝
export function resolveTenant(request, { from = 'header', key = 'x-tenant-id' } = {}) {
  let tenant = null;
  if (from === 'header') {
    tenant = request?.headers?.[key];
  } else if (from === 'path') {
    const m = /^\/([^/]+)(?:\/|$)/.exec(String(request?.path ?? ''));
    tenant = m ? m[1] : null;
  } else if (from === 'subdomain') {
    const host = String(request?.host ?? '');
    const parts = host.split('.');
    tenant = parts.length > 2 ? parts[0] : null;
  } else {
    fail('unknown_source', `未知的租户来源：${from}`, { from });
  }
  return normalizeTenant(tenant);
}

// 作用域是唯一能生成租户条件的入口：空租户直接在这里拒绝
export function scopedTenant(tenant, { column = 'tenant_id' } = {}) {
  const value = normalizeTenant(tenant);
  if (!value) fail('missing_tenant', '租户为空时拒绝执行，而不是退化成不过滤');
  const scope = {
    [SCOPE_BRAND]: true,
    tenant: value,
    column: ident(column, 'tenant column'),
  };
  return scope;
}

export function isScopedTenant(value) {
  return !!value && value[SCOPE_BRAND] === true;
}

function assertScope(scope) {
  if (!isScopedTenant(scope)) {
    fail('unscoped', '查询必须来自 scopedTenant()，数据访问层之外不能手拼租户条件');
  }
  return scope;
}

// ---------- 条件生成：每条查询只在数据访问层生成一次 ----------

export function tenantPredicate(scope) {
  const s = assertScope(scope);
  return { column: s.column, tenant: s.tenant, sql: `${s.column} = ?`, params: [s.tenant] };
}

// 数据访问层总入口。insert 不接受外部已有的 where：主键写入一律盖章，不让上层挑条件
export function buildQuery(scope, { table, where = {}, insert = false } = {}) {
  const s = assertScope(scope);
  if (!table) fail('missing_table', '查询缺少表名');
  const tableName = ident(table, 'table');

  if (insert) {
    const bound = { ...where };
    for (const key of Object.keys(bound)) {
      if (looksLikeTenantColumn(key) && normalizeTenant(bound[key]) !== s.tenant) {
        fail('tenant_override', `写入条件试图改写租户列 ${key}`, { column: key });
      }
    }
    const columns = [];
    const params = [];
    for (const [key, value] of Object.entries(bound)) {
      columns.push(ident(key, 'column'));
      params.push(value);
    }
    const stamped = !columns.some((c) => lastSegment(c) === lastSegment(s.column));
    if (stamped) {
      columns.push(s.column);
      params.push(s.tenant);
    }
    return {
      op: 'insert',
      table: tableName,
      sql: `INSERT INTO ${tableName} (${columns.join(', ')})`,
      params,
      // 盖章与显式写入都只有一份租户值，且由本函数产生
      tenantPredicates: [tenantPredicate(s)],
    };
  }

  const clause = tenantPredicate(s);
  for (const key of Object.keys(where)) {
    // 读路径同理：租户条件只此一处生成，上层再传一遍就是两套口径
    if (looksLikeTenantColumn(key)) {
      fail('tenant_override', `查询条件里不应出现租户列 ${key}，由 buildQuery 统一注入`, { column: key });
    }
  }
  const conditions = [clause.sql];
  const params = [...clause.params];
  for (const [key, value] of Object.entries(where)) {
    conditions.push(`${ident(key, 'column')} = ?`);
    params.push(value);
  }
  return {
    op: 'select',
    table: tableName,
    sql: `SELECT * FROM ${tableName} WHERE ${conditions.join(' AND ')}`,
    params,
    tenantPredicates: [clause],
  };
}

// ---------- 缓存键：维度由「哪些输入会影响结果」决定 ----------

export function cacheKey(scopeOrDimensions, dimensions = {}) {
  let tenant;
  let fields = dimensions;
  if (typeof scopeOrDimensions === 'string' || scopeOrDimensions == null) {
    tenant = normalizeTenant(scopeOrDimensions);
  } else if (isScopedTenant(scopeOrDimensions)) {
    tenant = scopeOrDimensions.tenant;
  } else {
    // 兼容旧的「键就是租户」写法：对象里的 tenant 当租户，其余当维度
    const { tenant: t, ...rest } = scopeOrDimensions;
    tenant = normalizeTenant(t);
    fields = rest;
  }
  if (!tenant) fail('missing_tenant', '缓存键不含租户会把 A 的结果发给 B', { key: 'tenant' });

  const parts = [`t=${encodeURIComponent(tenant)}`];
  const entries = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, value] of entries) {
    // 只把会影响结果的维度放进键里；没有值的维度（undefined）不进入键
    parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(JSON.stringify(value))}`);
  }
  return parts.join('&');
}

// 说明键为什么是这个样子：哪些维度进了键、哪些被排除以及原因
export function explainCacheKey(dimensions, { excluded = {} } = {}) {
  const included = [];
  const skipped = [];
  for (const [name, value] of Object.entries(dimensions)) {
    if (name === 'tenant' || excluded[name]) continue;
    if (value === undefined) {
      // 没传的维度不进键，但要让调用方看见它被跳过了
      skipped.push({ name, reason: 'undefined' });
      continue;
    }
    included.push(name);
  }
  for (const [name, reason] of Object.entries(excluded)) skipped.push({ name, reason });
  return { tenantDimension: true, included, excluded: skipped };
}

// ---------- 异步任务：显式携带租户，不依赖上下文继承 ----------
export function createTenantTask(task) {
  if (task == null || typeof task !== 'object') fail('invalid_task', '任务必须是一个对象');
  const value = normalizeTenant(task.tenant);
  if (!value) fail('missing_tenant', '任务没有显式租户：线程切换后上下文为空，条件会退化成不过滤');
  if (!task.run || typeof task.run !== 'function') fail('invalid_task', '任务缺少 run()');
  return Object.freeze({
    tenant: value,
    run: task.run,
    payload: task.payload ?? null,
    meta: task.meta ?? null,
  });
}

export function runTenantTask(task) {
  const t = createTenantTask(task);
  // 运行环境拿到的是不可变的租户值，不读取任何请求上下文
  return Promise.resolve(t.run({ tenant: t.tenant, payload: t.payload, meta: t.meta }));
}

// 重试沿用创建时锁定的租户；租户在创建时冻结，重试不可能换人
export function retryTenantTask(task, { attempts = 1, retryable = () => true } = {}) {
  const t = createTenantTask(task);
  const max = Math.floor(Number(attempts));
  if (!(max >= 1)) fail('invalid_attempts', `重试次数必须为正整数：${attempts}`, { attempts });
  const runOnce = async (attempt) => {
    try {
      const ctx = { tenant: t.tenant, payload: t.payload, meta: t.meta, attempt };
      return { ok: true, attempt, tenant: t.tenant, value: await Promise.resolve(t.run(ctx)) };
    } catch (error) {
      return { ok: false, attempt, tenant: t.tenant, error };
    }
  };
  return (async () => {
    let last;
    for (let attempt = 1; attempt <= max; attempt++) {
      last = await runOnce(attempt);
      if (last.ok) return last;
      if (!retryable(last.error, attempt)) return last;
    }
    return last;
  })();
}

// ---------- 隔离级别：行级共用库 vs 每租户独立库（两者各算一次，按两项排序） ----------

export const ISOLATION_LEVELS = {
  row: {
    level: 'row',
    sharesDatabase: true,
    perTenantConnections: 0,
    perTenantMigrationBatches: 0,
    migrationCost: 'none',
    // 行级省资源，但依赖每条语句都拼对，单点漏掉即越界
    strength: 0.35,
  },
  database: {
    level: 'database',
    sharesDatabase: false,
    perTenantConnections: 1,
    perTenantMigrationBatches: 1,
    migrationCost: 'high_per_tenant',
    // 物理隔离：一条语句漏拼也读不到别人库
    strength: 1,
  },
};

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

// 各算一次资源占用与隔离强度，然后按这两项排序
export function isolationTradeoff(level, { tenantCount = 1, sharedDbConnections = 1 } = {}) {
  const spec = ISOLATION_LEVELS[level];
  if (!spec) fail('unknown_level', `未知隔离级别：${level}`, { level });
  const n = Math.max(1, Math.floor(Number(tenantCount) || 1));
  const resource = spec.sharesDatabase ? sharedDbConnections : n * spec.perTenantConnections;
  return {
    level,
    tenantCount: n,
    resource,
    resourcePerTenant: resource / n,
    strength: spec.strength,
    migrationCost: spec.migrationCost,
  };
}

// 默认排序口径：强度优先，同强度比资源；两项都按显式值比较，不随租户数漂移
export function rankIsolation(levels, { tenantCount = 1, sharedDbConnections = 1, weights = { strength: 0.7, resource: 0.3 } } = {}) {
  const w = {
    strength: clamp01(Number(weights.strength) || 0),
    resource: clamp01(Number(weights.resource) || 0),
  };
  const spec = {};
  for (const level of levels) spec[level] = isolationTradeoff(level, { tenantCount, sharedDbConnections });
  const maxResource = Math.max(1, ...levels.map((l) => spec[l].resource));
  for (const level of levels) {
    const item = spec[level];
    item.resourceScore = 1 - item.resource / maxResource;
    item.score = w.strength * item.strength + w.resource * item.resourceScore;
  }
  return levels
    .map((level) => spec[level])
    .sort((a, b) => b.score - a.score || b.strength - a.strength || a.resource - b.resource);
}

// ---------- 三数总结：稳定只取决于「式子里固定了什么」 ----------
// equivalentQuery: 同样可见范围的重复查询指纹
export function equivalentQuery(query) {
  return JSON.stringify([query.op, query.table, query.params]);
}

export function replayVisibleRows(first, second) {
  const sameScope = first.visibleScope === second.visibleScope;
  const sameRows = equivalentQuery(first.query) === equivalentQuery(second.query);
  return { sameVisibleScope: sameScope && sameRows };
}

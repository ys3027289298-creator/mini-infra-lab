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

// ===========================================================================
// 分层配置加载：三层优先级 + 来源追踪 + 空值语义 + 全键清单启动检查
//
// 裁决式子（题面）：最终值 = 优先级最高且「被设置」的那一层。
//
//   层            角色                优先级数字   典型载体
//   default       默认配置文件         1（最低）    config/data/default.json
//   local         本地覆盖             2            config/data/local.json / --local
//   env           环境变量覆盖         3（最高）    process.env 按 MANIFEST[*].env 映射
//
// 「被设置」不是简单的「变量存在」：空字符串的语义由该键是否允许为空决定——
//   allowEmpty:false（默认）: '' 视为未设置，继续向更低优先级层回落；
//   allowEmpty:true         : '' 是显式的「设成空」，按所在层优先级生效
//                            （例如 log.file="" 表示输出到 stdout）。
//
// 缺失键在启动期（BOOT_PHASE.MANIFEST_CHECK，早于 LISTEN）对照 MANIFEST
// 一次性全部报出，而不是等业务代码第一次取用某个键时才炸。
// ===========================================================================

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 层级优先级：数字越大优先级越高；这是「层级的优先级」这个结论的唯一代码来源。
export const LAYER_PRIORITY = Object.freeze({ default: 1, local: 2, env: 3 });
// 从低优先级到高优先级的规范层序。
export const LAYER_NAMES = Object.freeze(['default', 'local', 'env']);
export const LAYER_LABELS = Object.freeze({
  default: '默认配置文件',
  local: '本地覆盖',
  env: '环境变量',
});

// 启动阶段序号：缺失键检查固定在 MANIFEST_CHECK(2)，早于 READY(3)/LISTEN(4)。
// 这是「缺失键的检查时机」这个结论的可核对编码。
export const BOOT_PHASE = Object.freeze({
  LOAD_LAYERS: 0,
  RESOLVE: 1,
  MANIFEST_CHECK: 2,
  READY: 3,
  LISTEN: 4,
});
export const MISSING_CHECK_PHASE = BOOT_PHASE.MANIFEST_CHECK;

// 空值策略：默认不允许空串作为有效值（空串按未设置回落）；
// 每个键可用 allowEmpty:true 显式区分「设成空」与「没设」。
export const EMPTY_POLICY = Object.freeze({
  defaultAllowEmpty: false,
  // 空串在该键上是否算「被设置」
  emptyStringIsSet(spec) { return spec?.allowEmpty === true; },
});

// 所有配置键的权威清单（key 为点分路径）。代码与运行时报告都以它为准，
// 文档只是它的副本——文档会落后于代码，清单不会。
//
// 字段：
//   env          对应的环境变量名（env 层映射用）
//   type         'string' | 'number' | 'boolean'（env 来的字符串会按此转换）
//   required     所有环境都必需
//   requiredIn   仅在这些运行环境标签下必需（跨环境键，如只在 test/prod 读取的支付密钥）
//   allowEmpty   是否允许显式空串；false 时空串按未设置回落
//   secret       来源报告中脱敏（只暴露来源层，不暴露敏感值，控制内部结构泄漏）
//   range/enum   数值范围 / 枚举校验
export const MANIFEST = Object.freeze({
  'db.host': {
    env: 'DB_HOST', type: 'string', required: true,
    desc: '数据库主机',
  },
  'db.port': {
    env: 'DB_PORT', type: 'number', required: true, range: [1, 65535],
    desc: '数据库端口',
  },
  'db.name': {
    env: 'DB_NAME', type: 'string', required: true,
    desc: '数据库名',
  },
  'db.user': {
    env: 'DB_USER', type: 'string', required: true,
    desc: '数据库用户',
  },
  'db.password': {
    env: 'DB_PASSWORD', type: 'string', required: false, allowEmpty: false, secret: true,
    desc: '数据库密码；空串不算设置，回落到文件层',
  },
  'log.level': {
    env: 'LOG_LEVEL', type: 'string', enum: ['debug', 'info', 'warn', 'error'],
    desc: '日志级别',
  },
  'log.file': {
    env: 'LOG_FILE', type: 'string', allowEmpty: true,
    desc: '日志文件路径；显式空串表示输出到 stdout',
  },
  'server.port': {
    env: 'SERVER_PORT', type: 'number', required: true, range: [1, 65535],
    desc: 'HTTP 服务监听端口',
  },
  'feature.rollout': {
    env: 'FEATURE_ROLLOUT', type: 'boolean',
    desc: '灰度开关',
  },
  // 跨环境键：共享代码在 test/prod 都会读取支付网关密钥，
  // 但它最初只在生产配置里提供——test 层缺失时，启动检查必须拦下。
  'payments.gatewayKey': {
    env: 'PAYMENTS_GATEWAY_KEY', type: 'string', requiredIn: ['test', 'prod'],
    allowEmpty: false, secret: true,
    desc: '支付网关密钥；test/prod 必需，local 不要求',
  },
});

// 原始值在该键策略下是否算「被设置」。
// 注意：只把精确空串 '' 纳入空值策略；空白字符串 '   ' 是一个真实设置值，
// 会照常参与类型/范围校验（例如端口会因越界被拦）。
export function isLayerValueSet(raw, spec) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'string' && raw.length === 0 && EMPTY_POLICY.emptyStringIsSet(spec) === false) {
    return false;
  }
  return true;
}

// 按清单类型把层里的原始值（环境变量一律是字符串）转换成可用值。
// 转换不了时原样返回，交由校验报 type，而不是静默变成 NaN。
export function coerceValue(raw, spec) {
  if (typeof raw !== 'string' || !spec?.type) return raw;
  if (spec.type === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  if (spec.type === 'boolean') {
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    return raw;
  }
  return raw;
}

export function readJsonLayer(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// 应用启动引导的一键装配：按规范位置读取 default/local 文件层，
// 把 envVars（默认 process.env）映射成 env 层，再交给 resolveConfig。
// 应用在启动时调用本函数 → renderStartup 打印来源 → assertReady 过闸后再 listen。
// 路径相对于本模块（config/src/）解析，因此从任意 cwd 启动都能找到随仓数据。
export function loadStartupConfig({
  env = process.env.APP_ENV || 'local',
  envVars = process.env,
  defaultPath,
  localPath,
  loadDefaultLocal = true,
  strictUnknown = false,
  manifest = MANIFEST,
} = {}) {
  const configDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const resolvedDefaultPath = defaultPath || join(configDir, 'data', 'default.json');
  const defaultValues = readJsonLayer(resolvedDefaultPath);

  let localValues = {};
  const resolvedLocalPath = localPath
    || (loadDefaultLocal && env === 'local' ? join(configDir, 'data', 'local.json') : null);
  if (resolvedLocalPath && existsSync(resolvedLocalPath)) {
    localValues = readJsonLayer(resolvedLocalPath);
  }

  const { values: envValues } = envLayerFromProcess(envVars, manifest);
  return resolveConfig({
    layers: { default: defaultValues, local: localValues, env: envValues },
    env,
    manifest,
    strictUnknown,
  });
}

// 把 process.env（或任意 env 映射）按 MANIFEST 的 env 名映射成点分键的 env 层。
// 用 hasOwnProperty 保留「变量被设成空串」这一事实——空串语义由 resolveConfig
// 结合 allowEmpty 裁决，而不是在这里提前丢弃。
export function envLayerFromProcess(envVars = process.env, manifest = MANIFEST) {
  const values = {};
  const set = [];
  for (const [key, spec] of Object.entries(manifest)) {
    if (spec.env && Object.prototype.hasOwnProperty.call(envVars, spec.env)) {
      values[key] = envVars[spec.env];
      set.push({ key, env: spec.env, raw: envVars[spec.env] });
    }
  }
  return { values, set };
}

function displayValue(value, spec) {
  if (spec?.secret) return '***';
  if (value === undefined) return '<未设置>';
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

// 生成确定性的来源报告文本：只依赖输入，不含时间/随机/绝对路径，
// 因此同一份环境重放两次输出逐字相同。
export function formatProvenance(rows, { manifest = MANIFEST, env = 'local' } = {}) {
  const keyWidth = Math.max(6, ...rows.map((r) => r.key.length));
  const lines = [
    `配置来源报告 env=${env}｜规则：最终值 = 优先级最高且被设置的层（env(3) > local(2) > default(1)）`,
    '',
  ];
  for (const row of rows) {
    const spec = manifest[row.key] ?? {};
    const key = row.key.padEnd(keyWidth);
    if (row.missing) {
      const need = spec.required
        ? '所有环境必需'
        : Array.isArray(spec.requiredIn) && spec.requiredIn.length
          ? `仅 ${spec.requiredIn.join('/')} 环境必需`
          : '可选键';
      lines.push(`  ${key}  <缺失>  ← 无任何已设置层（${need}）`);
      continue;
    }
    const value = displayValue(row.value, spec).padEnd(18);
    const source = `${row.source}(${row.priority})`.padEnd(11);
    const where = row.source === 'env' && spec.env
      ? `环境变量 ${spec.env}`
      : LAYER_LABELS[row.source] ?? row.source;
    const tags = [];
    if (row.explicitEmpty) tags.push('allowEmpty 显式空值');
    if (spec.secret) tags.push('secret 已脱敏');
    lines.push(`  ${key}  = ${value} ← ${source} ${where}${tags.length ? `（${tags.join('，')}）` : ''}`);
  }
  return lines.join('\n');
}

// 分层解析 + 清单校验的主入口。纯函数：相同输入必然得到相同结果。
//
// options:
//   layers         { default: {点分键:值}, local: {...}, env: {...} }，任一层可省略
//   env            运行环境标签 'local' | 'test' | 'prod'，决定 requiredIn
//   manifest       键清单（默认 MANIFEST）
//   strictUnknown  清单外键是否升级为错误（默认仅警告）
export function resolveConfig({ layers = {}, env = 'local', manifest = MANIFEST, strictUnknown = false } = {}) {
  const layerList = LAYER_NAMES
    .filter((name) => layers && Object.prototype.hasOwnProperty.call(layers, name))
    .map((name) => ({ name, priority: LAYER_PRIORITY[name], values: layers[name] ?? {} }));

  const config = {};
  const sources = {};
  const rows = [];
  const errors = [];
  const warnings = [];

  for (const [key, spec] of Object.entries(manifest)) {
    // 从最高优先级层向最低优先级层找第一个「被设置」的值。
    let chosen = null;
    for (let i = layerList.length - 1; i >= 0; i -= 1) {
      const layer = layerList[i];
      const raw = layer.values ? layer.values[key] : undefined;
      if (isLayerValueSet(raw, spec)) {
        chosen = { layer, raw };
        break;
      }
    }

    if (!chosen) {
      const row = {
        key, source: null, layer: null, priority: 0, envName: spec.env ?? null,
        raw: undefined, value: undefined, explicitEmpty: false, missing: true,
      };
      sources[key] = row;
      rows.push(row);
      const required = spec.required === true
        || (Array.isArray(spec.requiredIn) && spec.requiredIn.includes(env));
      if (required) errors.push(`${key}:missing`);
      continue;
    }

    const { layer, raw } = chosen;
    const value = coerceValue(raw, spec);
    const explicitEmpty = typeof raw === 'string' && raw === '' && spec.allowEmpty === true;
    config[key] = value;
    const row = {
      key,
      source: layer.name,
      layer: layer.name,
      priority: layer.priority,
      envName: spec.env ?? null,
      raw,
      value,
      explicitEmpty,
      missing: false,
    };
    sources[key] = row;
    rows.push(row);

    if (spec.type) {
      const typeOk = spec.type === 'number'
        ? typeof value === 'number' && Number.isFinite(value)
        : spec.type === 'boolean'
          ? typeof value === 'boolean'
          : typeof value === spec.type;
      if (!typeOk) errors.push(`${key}:type`);
    }
    if (spec.range && typeof value === 'number' && (value < spec.range[0] || value > spec.range[1])) {
      errors.push(`${key}:range`);
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      errors.push(`${key}:enum`);
    }
  }

  // 清单外的键：多为拼写错误或未登记配置。报告里可见，但默认不阻断启动。
  const manifestKeys = new Set(Object.keys(manifest));
  const unknownKeys = new Set();
  for (const layer of layerList) {
    for (const key of Object.keys(layer.values ?? {})) {
      if (!manifestKeys.has(key)) unknownKeys.add(key);
    }
  }
  for (const key of [...unknownKeys].sort()) {
    const code = `${key}:unknown`;
    if (strictUnknown) errors.push(code);
    else warnings.push(code);
  }

  const report = formatProvenance(rows, { manifest, env });
  const issues = [...new Set([...errors, ...warnings])];

  return {
    ok: errors.length === 0,
    env,
    config,
    sources,
    rows,
    issues,
    errors: [...errors],
    warnings: [...warnings],
    report,
  };
}

// 启动时打印的完整文本：来源报告 + 清单校验结论。
export function renderStartup(loaded) {
  const out = [loaded.report, ''];
  if (loaded.ok) {
    out.push(`启动校验通过：清单 ${loaded.rows.length} 个键均已按 env=${loaded.env} 的要求解析（警告 ${loaded.warnings.length} 条）。`);
  } else {
    out.push(`启动校验失败：${loaded.errors.length} 个错误，必须在监听端口/接流量之前修复：`);
    for (const code of loaded.errors) out.push(`  ✗ ${code}`);
  }
  if (loaded.warnings.length > 0) {
    out.push(`警告（不阻断启动）：`);
    for (const code of loaded.warnings) out.push(`  ! ${code}`);
  }
  return out.join('\n');
}

export class ConfigStartupError extends Error {
  constructor(loaded) {
    super(`配置启动校验失败：${loaded.errors.join(', ')}`);
    this.name = 'ConfigStartupError';
    this.issues = [...loaded.issues];
    this.errors = [...loaded.errors];
  }
}

// 启动闸门：校验不过就抛错，让进程在服务起来之前失败（fail fast）。
export function assertReady(loaded) {
  if (!loaded.ok) throw new ConfigStartupError(loaded);
  return loaded;
}

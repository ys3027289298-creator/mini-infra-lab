
// 流量镜像：生产流量复制到测试环境验证新版本
// 三条红线：
//   1. 脱敏口径只有一个事实源，测试环境入口与镜像直写两条通道共用，
//      进入测试环境的数据里敏感字段命中数必须为零
//   2. 镜像用独立账号，权限只覆盖它该写的表，借管理员账号等于绕过表级限制
//   3. 不开全局全量开关，采样比例由测试环境容量反推，三个控制点误差不超过两成

// ---------- 脱敏口径：单一事实源，两条通道都只能从这里取规则 ----------

// 按值识别：不管字段名叫什么，值长得像手机号/身份证就必须处理
export const SENSITIVE_TYPES = {
  phone: { label: '手机号', pattern: /^1[3-9]\d{9}$/ },
  idCard: { label: '身份证号', pattern: /^\d{17}[\dXx]$/ },
};

// 按键识别：字段名本身就标明了敏感性，即便值不匹配格式也不能放过
const SENSITIVE_KEYS = {
  phone: 'phone', mobile: 'phone',
  idcard: 'idCard', id_card: 'idCard', idcardno: 'idCard',
};

// 敏感头：镜像的是真实请求，凭证类头必须先剥掉
const DROP_HEADERS = ['authorization', 'cookie', 'x-api-key'];

// FNV-1a 32 位：替身只由原始值决定，同一段流量重放两次得到完全相同的结果
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function detectType(value) {
  const s = String(value ?? '');
  for (const [type, { pattern }] of Object.entries(SENSITIVE_TYPES)) {
    if (pattern.test(s)) return type;
  }
  return null;
}

// 替身带固定标记：重放或二次脱敏时识别得出，保证脱敏幂等
function isMasked(s) {
  return s.includes('*') || s.startsWith('PHONE_') || s.startsWith('IDCARD_') || s.startsWith('MASK_');
}

// 保格式替身：长度和外观不变，测试环境的格式校验仍可验证；
// 含掩码字符因此不会再命中敏感规则，脱敏天然幂等
export function maskValue(type, value) {
  const s = String(value ?? '');
  const tag = fnv1a(s).toString(36).padStart(7, '0');
  if (type === 'phone') {
    return /^\d{11}$/.test(s) ? `${s.slice(0, 3)}****${s.slice(7)}` : `PHONE_${tag}`;
  }
  if (type === 'idCard') {
    return /^[\dXx]{18}$/.test(s) ? `${s.slice(0, 6)}********${s.slice(14)}` : `IDCARD_${tag}`;
  }
  return `MASK_${tag}`;
}

// 递归脱敏一条记录，返回脱敏后的副本与命中数
export function sanitizeRecord(record, seen = new WeakSet()) {
  if (record == null || typeof record !== 'object') return { value: record, hits: 0 };
  if (seen.has(record)) return { value: record, hits: 0 };
  seen.add(record);

  let hits = 0;
  if (Array.isArray(record)) {
    const value = record.map((item) => {
      const r = sanitizeRecord(item, seen);
      hits += r.hits;
      return r.value;
    });
    return { value, hits };
  }

  const value = {};
  for (const [k, v] of Object.entries(record)) {
    const keyType = SENSITIVE_KEYS[k.toLowerCase()];
    if (typeof v === 'string') {
      if (isMasked(v)) { value[k] = v; continue; } // 已是替身，二次脱敏保持不变
      const type = keyType ?? detectType(v);
      if (type) { value[k] = maskValue(type, v); hits++; continue; }
    }
    const r = sanitizeRecord(v, seen);
    hits += r.hits;
    value[k] = r.value;
  }
  return { value, hits };
}

// 验收式子：进入测试环境的数据里敏感字段命中数必须为零。
// 按值全量扫描，专门用来证明镜像这条后门也被口径盖住了
export function countSensitiveHits(record, seen = new WeakSet()) {
  if (record == null || typeof record !== 'object') {
    return typeof record === 'string' && detectType(record) ? 1 : 0;
  }
  if (seen.has(record)) return 0;
  seen.add(record);
  let hits = 0;
  for (const v of Object.values(record)) {
    if (typeof v === 'string') { if (detectType(v)) hits++; }
    else hits += countSensitiveHits(v, seen);
  }
  return hits;
}

// 双通道入口：测试环境入口和镜像直写都调这一个函数，不存在第二套口径
export function sanitize(headers, fields) {
  const h = { ...headers };
  for (const k of Object.keys(h)) {
    if (DROP_HEADERS.includes(k.toLowerCase())) delete h[k];
  }
  const { value, hits } = sanitizeRecord(fields ?? {});
  return { headers: h, fields: value, hits };
}

// ---------- 采样：比例由测试环境容量反推，不做全局全量开关 ----------

export function shouldMirror(request, config) {
  if (!config.enabled) return { mirror: false, reason: 'disabled' };
  const pct = config.percent ?? 0;
  if (pct <= 0) return { mirror: false, reason: 'zero_percent' };
  if (pct >= 100) return { mirror: true };
  // 确定性采样：同一请求标识结果恒定，重放可复现
  return fnv1a(String(request.id ?? '')) % 100 < pct
    ? { mirror: true }
    : { mirror: false, reason: 'sampled_out' };
}

// 容量反推：测试库能接住多少镜像流量，比例就是多少；
// QPS 与写入字节两个约束取瓶颈，全量镜像等于把生产流量翻倍
export function percentFromCapacity({ mainQps, spareQps, spareBytesPerSec, avgRowBytes }) {
  const byQps = mainQps > 0 ? spareQps / mainQps : 0;
  let byBytes = Infinity;
  if (spareBytesPerSec != null && avgRowBytes > 0 && mainQps > 0) {
    byBytes = (spareBytesPerSec / avgRowBytes) / mainQps;
  }
  const percent = Math.max(0, Math.min(100, Math.floor(Math.min(byQps, byBytes) * 100)));
  return { percent, estimatedMirrorQps: Math.floor(mainQps * percent / 100) };
}

// 镜像配额：预期落库 QPS，供下游容量核对
export function quota(mainQps, percent) {
  return { mirrorQps: Math.floor(mainQps * percent / 100) };
}

// ---------- 账号：镜像独立账号，最小权限，越界写直接被拒 ----------

export function createMirrorAccount({ name = 'mirror-writer', tables, allowOps = ['INSERT'] } = {}) {
  const grants = new Map((tables ?? []).map((t) => [t, new Set(allowOps)]));
  return {
    name,
    can(table, op) { return grants.get(table)?.has(op) === true; },
    // 模拟一次落库：不在授权表或不在授权操作内，一律拒绝
    write(table, op, row) {
      if (!this.can(table, op)) return { ok: false, reason: 'access_denied', table, op };
      return { ok: true, table, op, row };
    },
    grants() { return [...grants].map(([t, ops]) => ({ table: t, ops: [...ops] })); },
  };
}

// 权限漂移：实际授权与应有授权的差异占比，20% 是测量外沿；
// 多出的表（越权）无论占比多低都应视为硬失败
export function permissionDrift(grantedTables, intendedTables) {
  const g = new Set(grantedTables);
  const i = new Set(intendedTables);
  const extra = [...g].filter((t) => !i.has(t));
  const missing = [...i].filter((t) => !g.has(t));
  const ratio = (extra.length + missing.length) / Math.max(1, i.size);
  return { extra, missing, drift: ratio, ok: extra.length === 0 && ratio <= 0.2 };
}

// ---------- 误差口径：三个控制点的实测值与目标值偏差不超过两成 ----------

export function withinTolerance(actual, target, { tolerance = 0.2 } = {}) {
  if (target === 0) return { ok: actual === 0, error: actual === 0 ? 0 : Infinity };
  const error = Math.abs(actual - target) / Math.abs(target);
  return { ok: error <= tolerance, error };
}

// ---------- 落库路线对照：按安全边界与可用性两个指标选型 ----------

export const LANDING_OPTIONS = [
  {
    id: 'sanitize-before-write',
    desc: '写库前脱敏，两条通道共用同一口径，落库的已是替身数据',
    security: 0.9, usability: 0.8, antiPattern: false,
  },
  {
    id: 'replay-without-store',
    desc: '只回放不落库，最安全，但库里没有数据，看不出数据类问题',
    security: 1.0, usability: 0.3, antiPattern: false,
  },
  {
    id: 'entry-only-masking',
    desc: '只在测试环境入口脱敏，镜像直写是无人看管的后门，真实 PII 直接落库',
    security: 0.0, usability: 0.7, antiPattern: true,
  },
];

export function scoreLanding(option, weights = { security: 0.5, usability: 0.5 }) {
  return option.security * weights.security + option.usability * weights.usability;
}

// 反模式永远不入选；其余路线按安全边界 × 可用性加权挑一条
export function chooseLanding(options = LANDING_OPTIONS, weights) {
  return options
    .filter((o) => !o.antiPattern)
    .map((o) => ({ ...o, score: scoreLanding(o, weights) }))
    .sort((a, b) => b.score - a.score)[0] ?? null;
}

// ---------- 隔离：镜像失败不能反噬主链路 ----------

export function isolate(fn) {
  return (...args) => {
    try {
      const r = fn(...args);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* 镜像失败不影响主流程 */ }
  };
}

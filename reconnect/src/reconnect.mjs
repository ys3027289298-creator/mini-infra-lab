
// 服务端下发重连时刻：另一条路线是客户端不再自己算退避，
// 由服务端凭全局负载分配重连槽位（Retry-After / 调度下发）。
// 与客户端本地抖动相比：本地路线无协调、可离线自治、靠版本发布；
// 服务端路线可控性强、摊开最均匀，但需要协议、调度与状态，复杂度更高。

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

// FNV-1a 32 位哈希（模块独立）
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// 服务端按网关负载给出建议等待：负载越高档位越久，封顶；
// 再叠加 ±10% 小抖动，避免同一档位的客户端收到完全相同的时刻又齐步。
export function suggestDelay(loadRatio, { baseMs = 1000, maxMs = 300000, rand = Math.random } = {}) {
  if (!Number.isFinite(loadRatio) || loadRatio < 0) throw new RangeError('loadRatio 必须是非负有限数');
  const band = Math.floor(loadRatio * 4); // 每 0.25 负载一个翻倍档
  const doubled = Math.min(maxMs, baseMs * 2 ** band);
  const u = rand();
  if (typeof u !== 'number' || !Number.isFinite(u) || u < 0 || u > 1) {
    throw new RangeError('rand 必须返回 [0,1] 之间的数');
  }
  return Math.floor(doubled * (0.9 + 0.2 * u));
}

// 把一批客户端分配进服务端时间槽：每个槽有容量上限；
// 先用标识哈希选首选槽，槽满则顺序顺延到下一个有空位的槽。
// 分配结果天然分散，且每个时间桶的请求数不超过 slotCapacity。
export function assignSlots(clientIds, {
  nowMs = 0,
  slotMs = 10000,
  slotCapacity = 50,
  horizonMs = 600000,
  hash = fnv1a,
} = {}) {
  if (!(slotMs > 0) || !(horizonMs > 0)) throw new RangeError('slotMs/horizonMs 必须为正数');
  if (!(slotCapacity > 0)) throw new RangeError('slotCapacity 必须为正数');
  const slotCount = Math.floor(horizonMs / slotMs);
  const used = new Array(slotCount).fill(0);
  const assignments = [];

  for (const id of clientIds) {
    const start = hash(String(id)) % slotCount;
    let placed = -1;
    for (let step = 0; step < slotCount; step++) {
      const b = (start + step) % slotCount;
      if (used[b] < slotCapacity) { placed = b; used[b] += 1; break; }
    }
    if (placed === -1) {
      assignments.push({ client: id, slot: -1, delayMs: horizonMs, at: nowMs + horizonMs, overflow: true });
    } else {
      assignments.push({ client: id, slot: placed, delayMs: placed * slotMs, at: nowMs + placed * slotMs, overflow: false });
    }
  }
  return { assignments, used, slotCount, overflowCount: assignments.filter((a) => a.overflow).length };
}

// 客户端仲裁：服务端指令优先；没有指令才用本地退避；
// 无论哪条路都受客户端上限约束（用户能接受的最长恢复时间）。
export function resolveWait({ localMs = 1000, serverMs = null, maxMs = 300000 } = {}) {
  if (!(maxMs >= 0)) throw new RangeError('maxMs 不能为负');
  const cap = Math.max(0, maxMs);
  if (serverMs == null) return clamp(Math.floor(localMs), 0, cap);
  return clamp(Math.floor(serverMs), 0, cap);
}

// 解析 Retry-After：支持 delta-seconds（纯秒数）与 HTTP 日期两种形式，返回延迟毫秒
export function parseRetryAfter(value, { nowMs = Date.now() } = {}) {
  if (value == null) return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.round(Number(s) * 1000));
  const t = Date.parse(s);
  if (!Number.isNaN(t)) return Math.max(0, t - nowMs);
  return null;
}

// 把毫秒延迟格式化成 Retry-After 的秒数字符串（向上取整，宁晚勿早）
export function formatRetryAfter(delayMs) {
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new RangeError('delayMs 必须是非负有限数');
  return String(Math.ceil(delayMs / 1000));
}

// 两条路线的取舍矩阵：实现复杂度与可控性各有侧重
export const STRATEGY_TRADEOFFS = [
  {
    strategy: 'local-jitter',
    coordination: '客户端各自计算，无需服务端参与',
    control: '弱：分散质量取决于抖动范围与种子组成',
    complexity: '低：策略随客户端版本发布即可',
    autonomy: '网关不可达时仍能按本地策略重连',
  },
  {
    strategy: 'server-directed',
    coordination: '服务端下发重连时刻（Retry-After/调度槽）',
    control: '强：按实时容量全局摊开，峰值可控',
    complexity: '高：需要协议字段、调度器与状态',
    autonomy: '首次请求前仍需本地兜底，否则无指令可用',
  },
];

// 路线选择：服务端具备调度能力且客户端受管时用服务端下发，否则退回本地抖动
export function chooseStrategy({ serverDirectiveSupported = false, managedClients = false } = {}) {
  if (serverDirectiveSupported && managedClients) return 'server-directed';
  return 'local-jitter';
}

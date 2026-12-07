// 分层超时配置表：每一层的超时各自存在数据库配置表里，各配各的，
// 改一个值要发一次版。问题在于这些固定值之间没有任何剩余时间约束：
// 入口 10s、中间 30s、最下 60s，加起来 100s，入口第 10s 放弃后，
// 下层仍按自己的超时/耗时继续占资源。新机制以入口截止点为准向下传播，
// 表里的固定超时保留为各层的绝对上限兜底。

export const STORY_LAYERS = [
  {
    layer: 'entry',
    timeoutMs: 10000,
    role: '入口/上游',
    note: '入口超时也是用户耐心上限，请求截止点从这里诞生',
  },
  {
    layer: 'middle',
    timeoutMs: 30000,
    role: '中间层',
    measuredOverheadMs: 200,
    marginRatio: 0.15,
    note: '序列化、鉴权、查缓存的实测开销，下传前扣掉并留 15% 余量',
  },
  {
    layer: 'bottom',
    timeoutMs: 60000,
    role: '最下层',
    note: '最下游，固定超时只能作为上限，实际受传播下来的截止点夹紧',
  },
];

// 配置表的内存模型（生产里对应数据库表 + 发布流程）
export function createConfigTable(rows = STORY_LAYERS) {
  const table = new Map((rows ?? []).map((row) => [row.layer, { ...row }]));

  return {
    get(layer) {
      const row = table.get(layer);
      return row ? { ...row } : undefined;
    },
    all() {
      return [...table.values()].map((row) => ({ ...row }));
    },
    // 配置校验：超时必须是正整数；开销与余量也要合法
    validate() {
      const issues = [];
      for (const row of table.values()) {
        if (!Number.isInteger(row.timeoutMs) || row.timeoutMs <= 0) {
          issues.push(`${row.layer}:timeoutMs 必须是正整数`);
        }
        if (row.measuredOverheadMs !== undefined && !(row.measuredOverheadMs >= 0)) {
          issues.push(`${row.layer}:measuredOverheadMs 必须非负`);
        }
        if (row.marginRatio !== undefined && !(row.marginRatio >= 0 && row.marginRatio <= 1)) {
          issues.push(`${row.layer}:marginRatio 必须在 0..1`);
        }
      }
      return { ok: issues.length === 0, issues };
    },
    get sumTimeoutMs() {
      return [...table.values()].reduce((sum, row) => sum + row.timeoutMs, 0);
    },
    get size() {
      return table.size;
    },
  };
}

// 旧世界视图：每层只认自己的配置值，求和展示这套“各配各的”预算栈
export function oldStackView(table) {
  const byLayer = {};
  for (const row of table.all()) byLayer[row.layer] = row.timeoutMs;
  return { byLayer, sumMs: table.sumTimeoutMs };
}

// 新机制视图：任一下层的有效超时都被父链路剩余时间夹住
export function boundLayerTimeout(deadline, now, configuredTimeoutMs) {
  const remainingMs = Math.max(0, deadline - now);
  return {
    configuredTimeoutMs,
    remainingMs,
    effectiveTimeoutMs: Math.min(configuredTimeoutMs, remainingMs),
    boundByDeadline: configuredTimeoutMs > remainingMs,
  };
}

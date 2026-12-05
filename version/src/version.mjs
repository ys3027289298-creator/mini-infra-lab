
// 接口版本：协商、弃用、兼容窗口
export function parse(v) {
  const m = /^v?(\d+)(?:\.(\d+))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: +m[1], minor: m[2] === undefined ? 0 : +m[2] };
}

// 协商：客户端要的版本高于服务端，降到服务端最高；低于最低支持版本，拒绝
export function negotiate(want, { min, max }) {
  const w = parse(want);
  if (!w) return { ok: false, reason: 'bad_version' };
  const lo = parse(min), hi = parse(max);
  if (w.major < lo.major) return { ok: false, reason: 'too_old', min: lo.major };
  if (w.major > hi.major) return { ok: true, version: hi.major, downgraded: true };
  return { ok: true, version: w.major };
}

// 弃用：标了弃用但还在窗口内的要给警告头，过了窗口直接 410
export function deprecation(state, now) {
  // 用 === undefined 而不是 falsy：时间戳 0 是一个合法时刻
  const dep = state.deprecatedAt;
  if (dep === undefined || dep === null) return { status: 200 };
  const sun = state.sunsetAt;
  if (sun !== undefined && sun !== null && now >= sun) return { status: 410, reason: 'sunset' };
  const daysLeft = sun !== undefined && sun !== null ? Math.ceil((sun - now) / 86400000) : null;
  return { status: 200, warning: true, daysLeft };
}

// 兼容窗口：一个旧版本至少要维护到「最后一个使用它的客户端升级完成」
export function windowOk({ sunsetAt, lastUsedAt }, now, { graceDays = 30, dayMs = 86400000 } = {}) {
  if (sunsetAt === undefined || sunsetAt === null) return { ok: true };
  const limit = lastUsedAt + graceDays * dayMs;
  return { ok: now >= limit, earliest: limit };
}

// 路由：版本号放在路径、头、还是查询串，决定缓存键的组成
export function cacheKey(base, version, where) {
  if (where === 'path') return `${base}/${version}`;
  if (where === 'header') return `${base}|v${version}`;
  if (where === 'query') return `${base}?v=${version}`;
  return base;
}

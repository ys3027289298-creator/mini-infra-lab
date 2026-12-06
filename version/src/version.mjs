
// 接口版本：协商、弃用、兼容窗口、缓存键与版本号的位置
export function parse(v) {
  const m = /^v?(\d+)(?:\.(\d+))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: +m[1], minor: m[2] === undefined ? 0 : +m[2] };
}

// 版本比较：主版本优先；次版本只用来判断「小于它的最大已知版本」
function cmp(a, b) {
  return a.major - b.major || a.minor - b.minor;
}

// 已知版本集合：没显式给就按 [min, max] 的主版本连续列
function knownOf(known, lo, hi) {
  if (Array.isArray(known) && known.length) {
    return known.map((k) => (typeof k === 'object' && k !== null ? k : parse(k))).filter(Boolean);
  }
  const out = [];
  for (let m = lo.major; m <= hi.major; m++) out.push({ major: m, minor: 0 });
  return out;
}

// 缺省版本由最低维护版本定：不带版本号的客户端一定是最老的，
// 所以默认值只能是最低支持版本，不能是最新版
export function defaultVersion({ min } = {}) {
  const lo = parse(min);
  return lo ? lo.major : null;
}

// 协商：
// - 不带版本 => 最低支持版本（否则老客户端会拿到它不认识的格式）
// - 不认识的版本 => 向下兼容，取小于它的最大已知版本（依据是版本号大小关系单调）
// - 低于最低支持 => 拒绝；高于最高 => 降到最高
export function negotiate(want, { min, max, known } = {}) {
  const lo = parse(min), hi = parse(max);
  if (!lo || !hi) return { ok: false, reason: 'bad_policy' };
  if (want === undefined || want === null || String(want).trim() === '') {
    return { ok: true, version: lo.major, defaulted: true };
  }
  const w = parse(want);
  if (!w) return { ok: false, reason: 'bad_version' };
  if (cmp(w, lo) < 0) return { ok: false, reason: 'too_old', min: lo.major };
  const vs = knownOf(known, lo, hi).filter((v) => cmp(v, lo) >= 0 && cmp(v, hi) <= 0);
  if (cmp(w, hi) > 0) {
    const top = vs.length ? vs.reduce((a, b) => (cmp(a, b) >= 0 ? a : b)) : hi;
    return { ok: true, version: top.major, downgraded: true };
  }
  const hit = vs.find((v) => cmp(v, w) === 0);
  if (hit) return { ok: true, version: hit.major };
  // 不认识的版本号（比如整数版本里出现 1.5）按向下兼容处理
  const below = vs.filter((v) => cmp(v, w) < 0).sort(cmp).at(-1);
  if (below) return { ok: true, version: below.major, floored: true };
  return { ok: false, reason: 'too_old', min: lo.major };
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

// 兼容版本数：客户端升级近似按半衰期衰减，覆盖到九成用户即可；
// 一个半衰期里发多少个版本由发布间隔决定。兼容得多则改得慢但用户无感。
export function versionsToCover({ coverage = 0.9, halfLifeDays = 1, releaseIntervalDays = null } = {}) {
  if (!(coverage > 0 && coverage < 1) || !(halfLifeDays > 0)) return -1;
  const halfLives = Math.log(1 / (1 - coverage)) / Math.log(2);
  const perHalfLife = releaseIntervalDays > 0 ? halfLifeDays / releaseIntervalDays : 1;
  return halfLives * perHalfLife;
}

// 版本号放哪里：头不改路径但代理要透传，路径显式但地址会散。
// 两项打分（改造成本越低越好、可见性越高越好），先成本后可见性；
// 完全相同时按名字定序，保证同一组输入每次选出同一个
export function rankPlacements(placements) {
  const rows = placements.map((p) => ({ ...p }));
  rows.sort((a, b) => a.cost - b.cost || b.visibility - a.visibility || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { chosen: rows[0]?.name ?? null, ranking: rows };
}

// 缓存键必须带版本：不同版本的响应格式不同，键里没版本会把新格式发给老客户端。
// 没有版本就宁可不缓存，也不把错格式发出去
export function cacheKey(base, version, where = 'header') {
  if (version === undefined || version === null || String(version).trim() === '') return null;
  if (where === 'path') return `${base}/${version}`;
  if (where === 'query') return `${base}?v=${version}`;
  return `${base}|v${version}`;
}

// 先协商再组键：缺省与向下兼容都由协商统一决定，缓存维度不会漏版本
export function cacheKeyFor(base, want, { min, max, known, where = 'header' } = {}) {
  const n = negotiate(want, { min, max, known });
  if (!n.ok) return null;
  return cacheKey(base, n.version, where);
}

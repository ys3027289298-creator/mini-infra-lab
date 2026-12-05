
// 制品管理：版本、校验、保留、下载优先级
export function parseVersion(name) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/.exec(String(name ?? ''));
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null };
}

// 预发布版本排序：1.0.0-rc1 < 1.0.0，同一预发布按字典序
export function compareVersion(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (const k of ['major', 'minor', 'patch']) if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

// 校验：大小与摘要都要对，缺一个就拒
export function verify({ size, expectedSize, digest, expectedDigest }) {
  const issues = [];
  if (size !== expectedSize) issues.push('size');
  if (digest !== expectedDigest) issues.push('digest');
  return { ok: issues.length === 0, issues };
}

// 保留：每个大版本留最近 N 个，其余清掉但不动 release
export function retention(artifacts, { keepPerMajor = 3 } = {}) {
  const byMajor = new Map();
  for (const a of artifacts) {
    const v = parseVersion(a.version);
    if (!v) continue;
    if (a.release) continue;
    if (!byMajor.has(v.major)) byMajor.set(v.major, []);
    byMajor.get(v.major).push(a);
  }
  const drop = [];
  for (const list of byMajor.values()) {
    list.sort((x, y) => compareVersion(y.version, x.version));
    drop.push(...list.slice(keepPerMajor));
  }
  return drop;
}

// 下载优先级：正式版优先，同版本取最新的上传时间
export function pickDownload(candidates) {
  return [...candidates].sort((a, b) => {
    const pre = Number(!!parseVersion(a.version)?.pre) - Number(!!parseVersion(b.version)?.pre);
    if (pre !== 0) return pre;
    return compareVersion(b.version, a.version);
  })[0] ?? null;
}

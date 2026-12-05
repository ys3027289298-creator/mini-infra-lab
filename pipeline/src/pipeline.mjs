
// CI 流水线：阶段依赖、并行、失败短路、缓存
export function topoStages(stages) {
  const deps = new Map(stages.map((s) => [s.name, s.needs ?? []]));
  const out = [];
  const done = new Set();
  let guard = 0;
  while (out.length < stages.length && guard++ < 1000) {
    for (const s of stages) {
      if (done.has(s.name)) continue;
      if ((deps.get(s.name) ?? []).every((d) => done.has(d))) {
        out.push(s.name);
        done.add(s.name);
      }
    }
  }
  return out.length === stages.length ? { ok: true, order: out } : { ok: false, reason: 'cycle' };
}

// 并行：同层可并行，层与层之间要等
export function levels(stages) {
  const deps = new Map(stages.map((s) => [s.name, s.needs ?? []]));
  const level = new Map();
  const resolve = (n, seen = new Set()) => {
    if (level.has(n)) return level.get(n);
    if (seen.has(n)) return -1;
    seen.add(n);
    const d = deps.get(n) ?? [];
    const v = d.length ? Math.max(...d.map((x) => resolve(x, seen))) + 1 : 0;
    level.set(n, v);
    return v;
  };
  const out = [];
  for (const s of stages) {
    const l = resolve(s.name);
    if (!out[l]) out[l] = [];
    out[l].push(s.name);
  }
  return out;
}

// 失败短路：依赖失败时后续阶段直接跳过，不浪费资源
export function assertCanRun(stage, results) {
  const failed = (stage.needs ?? []).filter((n) => results[n] !== 'ok');
  return failed.length ? { ok: false, reason: 'dependency_failed', failed } : { ok: true };
}

// 缓存：键由输入文件与命令算，命中就跳过
export function cacheKey(inputs, command) {
  let h = 0x811c9dc5;
  const s = [...inputs].sort().join(',') + '|' + command;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

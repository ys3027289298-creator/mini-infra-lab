
// 路由分发：匹配、优先级、兜底、回退
export function match(rules, path) {
  const hit = rules.filter((r) => (r.exact ? path === r.path : path.startsWith(r.path)));
  if (!hit.length) return { ok: false, reason: "no_match" };
  const best = hit.sort((a, b) => b.path.length - a.path.length)[0];
  return { ok: true, target: best.target, rule: best.path };
}

// 优先级：显式优先级高于路径长度，同优先级按路径长度
export function pick(rules) {
  return [...rules].sort((a, b) => ((b.priority ?? 0) - (a.priority ?? 0)) || (b.path.length - a.path.length));
}

// 兜底：没有匹配的要有默认目标，不能返回空
export function fallback(rules, path, def) {
  const r = match(rules, path);
  return { target: r.ok ? r.target : def, matched: r.ok };
}

// 回退：目标不可用时按顺序回退，回退顺序由优先级定出
export function revert(targets, healthy) {
  const ok = targets.find((t) => healthy.includes(t));
  return { target: ok ?? null, ok: Boolean(ok) };
}

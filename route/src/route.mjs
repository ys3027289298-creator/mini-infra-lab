
// 路由规则：前缀匹配、优先级、变量提取、最具体优先
export function compile(rule) {
  const keys = [];
  const pattern = rule.replace(/:[A-Za-z_]\w*/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; });
  return { re: new RegExp('^' + pattern.replace(/\*/g, '.*') + '$'), keys, rule };
}

// 匹配：按注册顺序取第一个命中的，但更具体的规则应优先
export function match(rules, path) {
  for (const r of rules) {
    const c = typeof r === 'string' ? compile(r) : r;
    const m = c.re.exec(path);
    if (!m) continue;
    const params = {};
    c.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    return { rule: c.rule, params };
  }
  return null;
}

// 优先级：字面量比变量更具体，段数多的更具体
export function specificity(rule) {
  const segs = rule.split('/').filter(Boolean);
  let literal = 0, variable = 0, wildcard = 0;
  for (const s of segs) {
    if (s === '*') wildcard++;
    else if (s.startsWith(':')) variable++;
    else literal++;
  }
  return { literal, variable, wildcard, segs: segs.length, score: literal * 10 + variable * 5 - wildcard * 3 };
}

export function sortBySpecificity(rules) {
  return [...rules].sort((a, b) => specificity(b).score - specificity(a).score);
}

// 重写：匹配后改写路径，要保留提取出的变量
export function rewrite(target, params) {
  return target.replace(/:[A-Za-z_]\w*/g, (m) => params[m.slice(1)] ?? m);
}

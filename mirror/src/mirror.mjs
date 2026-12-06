
// 流量镜像：采样、脱敏、复制配额、异步不阻塞主链路
export function shouldMirror(request, config) {
  if (!config.enabled) return { mirror: false, reason: "disabled" };
  const pct = config.percent ?? 0;
  if (pct <= 0) return { mirror: false, reason: "zero_percent" };
  if (pct >= 100) return { mirror: true };
  // 用请求标识做确定性采样，同一个用户每次结果一致，便于复现
  let h = 0;
  for (const c of String(request.id ?? "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 100 < pct ? { mirror: true } : { mirror: false, reason: "sampled_out" };
}

// 脱敏：镜像出去的是真实请求，敏感头和字段必须先剥掉
export function sanitize(headers, fields) {
  const drop = ["authorization", "cookie", "x-api-key"];
  const h = { ...headers };
  for (const k of Object.keys(h)) if (drop.includes(k.toLowerCase())) delete h[k];
  const f = { ...fields };
  for (const k of config_sensitive) delete f[k];
  return { headers: h, fields: f };
}
const config_sensitive = ["password", "idCard", "phone"];

// 配额：镜像流量不能超过主流量的比例，否则等于把流量翻倍
export function quota(mainQps, percent) {
  return { mirrorQps: Math.floor(mainQps * percent / 100) };
}

// 隔离：镜像请求失败不能影响主链路，必须异步且吞掉错误
export function isolate(fn) {
  return (...args) => {
    try { const r = fn(...args); if (r && typeof r.catch === "function") r.catch(() => {}); }
    catch { /* 镜像失败不影响主流程 */ }
  };
}

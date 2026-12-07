
// 降级：级别、开关、回退值、恢复
export function level(load, { high = 0.8, medium = 0.5 } = {}) {
  if (load >= high) return "full";
  if (load >= medium) return "partial";
  return "none";
}

// 开关：降级范围由级别定出，级别越高关掉的功能越多
export function shouldDisable(feature, lv) {
  const rank = { none: 0, partial: 1, full: 2 };
  const need = feature.cost ?? 1;
  return { disable: rank[lv] >= need };
}

// 回退：降级时要有兜底值，不能直接报错
export function fallback(result, lv) {
  if (lv === "none") return result;
  return { ...result, degraded: true, value: result.cached ?? result.default ?? null };
}

// 恢复：恢复要逐级，不能一次放开
export function recover(lv) {
  const order = ["full", "partial", "none"];
  const i = order.indexOf(lv);
  return i < 0 ? lv : order[Math.min(order.length - 1, i + 1)];
}

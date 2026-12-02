
// 证书：到期检测、轮换窗口、SAN 匹配、链完整性
export function daysLeft(notAfterMs, now) {
  return Math.floor((notAfterMs - now) / 86400000);
}

// 该不该轮换：剩余天数小于轮换提前量就要动手，留出部署时间
export function needsRenewal(notAfterMs, now, { aheadDays = 30 } = {}) {
  const d = daysLeft(notAfterMs, now);
  return { days: d, renew: d <= aheadDays, expired: d < 0 };
}

// 域名匹配：通配符只覆盖一级，且不匹配裸域
export function matchesHost(host, pattern) {
  const h = String(host).toLowerCase();
  const p = String(pattern).toLowerCase();
  if (p === h) return true;
  if (!p.startsWith('*.')) return false;
  const suffix = p.slice(1);
  if (!h.endsWith(suffix)) return false;
  const prefix = h.slice(0, h.length - suffix.length);
  return prefix.length > 0 && !prefix.includes('.');
}

// 链完整性：每个证书的 issuer 要等于上一个的 subject
export function validateChain(chain) {
  if (!chain?.length) return { ok: false, reason: 'empty' };
  for (let i = 0; i < chain.length - 1; i++) {
    if (chain[i].issuer !== chain[i + 1].subject) return { ok: false, reason: 'broken', at: i };
  }
  return { ok: true };
}

// 轮换提前量：按部署耗时与吊销传播时间反推，太短会来不及
export function renewalAheadDays(deployDays, propagationDays) {
  if (deployDays < 0 || propagationDays < 0) return -1;
  return deployDays + propagationDays + 7;
}

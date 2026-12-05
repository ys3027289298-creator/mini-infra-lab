
// 告警：抑制、聚合、静默期、升级
export function createAlerter({ dedupeMs = 60000, now = () => Date.now() } = {}) {
  const recent = new Map();
  const silenced = new Set();
  const out = [];
  return {
    // 同类告警在窗口内只发一次，避免刷屏
    fire(alert) {
      if (silenced.has(alert.name)) return { ok: false, reason: 'silenced' };
      const last = recent.get(alert.name);
      const t = now();
      if (last !== undefined && t - last < dedupeMs) return { ok: false, reason: 'deduped', left: dedupeMs - (t - last) };
      recent.set(alert.name, t);
      out.push({ ...alert, at: t });
      return { ok: true };
    },
    silence(name) { silenced.add(name); return true; },
    unsilence(name) { return silenced.delete(name); },
    // 抑制：上游挂了，下游的告警都是噪音
    suppress(upstreamDown, names) {
      return upstreamDown ? names : [];
    },
    sent() { return [...out]; },
    // 升级：同一条持续超过阈值就升一级
    escalate(alert, { afterMs = 300000 } = {}) {
      const first = out.find((a) => a.name === alert.name);
      if (!first) return 'unknown';
      return now() - first.at > afterMs ? 'escalated' : 'normal';
    },
  };
}

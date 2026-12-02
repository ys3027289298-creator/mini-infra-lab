
// 操作审计：谁在什么时候做了什么，可追溯、可检索、防篡改
const LEVELS = { read: 1, write: 2, admin: 3 };

export function createTrail({ now = () => Date.now() } = {}) {
  const entries = [];
  return {
    record({ actor, action, target, result = 'ok', level = 'read' }) {
      if (!actor || !action) return { ok: false, reason: 'missing_fields' };
      entries.push({ seq: entries.length + 1, actor, action, target, result, level, at: now() });
      return { ok: true, seq: entries.length };
    },
    // 检索：审计日志要能按人、按动作、按时间段查
    query({ actor, action, from, to } = {}) {
      return entries.filter((e) =>
        (actor === undefined || e.actor === actor) &&
        (action === undefined || e.action === action) &&
        (from === undefined || e.at >= from) &&
        (to === undefined || e.at <= to));
    },
    // 高敏操作要单独告警
    highRisk(minLevel = 'admin') {
      const lv = LEVELS[minLevel] ?? 3;
      return entries.filter((e) => LEVELS[e.level] >= lv);
    },
    // 异常：同一人在短时间内大量失败，可能是攻击
    suspicious({ windowMs = 60000, threshold = 5 } = {}) {
      const byActor = new Map();
      for (const e of entries) {
        if (e.result === 'ok') continue;
        if (!byActor.has(e.actor)) byActor.set(e.actor, []);
        byActor.get(e.actor).push(e.at);
      }
      const out = [];
      for (const [actor, times] of byActor) {
        for (let i = 0; i + threshold - 1 < times.length; i++) {
          if (times[i + threshold - 1] - times[i] <= windowMs) { out.push({ actor, count: threshold }); break; }
        }
      }
      return out;
    },
    get size() { return entries.length; },
  };
}

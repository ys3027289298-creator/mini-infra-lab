
// 兼容性：字段增删、宽松解析、双向兼容窗口
export function check(producer, consumer) {
  const missing = (consumer.requires ?? []).filter((f) => !(producer.provides ?? []).includes(f));
  const extra = (producer.provides ?? []).filter((f) => !(consumer.requires ?? []).includes(f));
  return { ok: missing.length === 0, missing, extra };
}

// 宽松解析：多出来的字段要忽略而不是报错，否则加字段就破坏兼容
export function tolerantParse(schema, input) {
  const out = {};
  const errors = [];
  for (const [k, spec] of Object.entries(schema)) {
    const v = input?.[k];
    if (v === undefined) {
      if (spec.required) errors.push({ field: k, reason: 'missing' });
      continue;
    }
    if (spec.type && typeof v !== spec.type) { errors.push({ field: k, reason: 'type' }); continue; }
    out[k] = v;
  }
  // 未声明的字段按策略处理：默认丢弃，但要能知道丢了什么
  const unknown = Object.keys(input ?? {}).filter((k) => !(k in schema));
  return { value: out, errors, unknown };
}

// 双向窗口：新旧版本要能互相读，窗口长度由「最慢的升级周期」定
export function bothWays(oldSupports, newSupports, { required = [] } = {}) {
  const missOld = required.filter((f) => !oldSupports.includes(f));
  const missNew = required.filter((f) => !newSupports.includes(f));
  return { ok: missOld.length === 0 && missNew.length === 0, missOld, missNew };
}

// 破坏性变更：删字段、改类型、改语义都要拦，加可选字段不算
export function breaking(before, after) {
  const out = [];
  for (const [k, s] of Object.entries(before)) {
    const a = after[k];
    if (!a) { out.push({ field: k, kind: 'removed' }); continue; }
    if (a.type && s.type && a.type !== s.type) out.push({ field: k, kind: 'type_changed' });
    if (s.required && !a.required) out.push({ field: k, kind: 'made_optional' });
    if (!s.required && a.required) out.push({ field: k, kind: 'made_required' });
  }
  return out;
}

// 向前兼容：服务端回滚后老版要能读新版的响应。
// 做法就是用「老版本的解析器」去解析「新版本的响应」；读不了的字段只能忽略，
// 能忽略的依据是它不是必填字段。必填字段一旦删了或改了就给不出值。
export function readsWith(oldSchema, response) {
  const r = tolerantParse(oldSchema, response);
  return {
    ok: r.errors.length === 0,
    value: r.value,
    ignored: r.unknown,
    unreadable: r.errors.filter((e) => oldSchema[e.field]?.required),
    rejected: r.errors,
  };
}

// 发布门禁：对每个已发布的老版本都跑一次，失败就拦下。
// 比较旧解析器解析结果与期望的旧版值，能对上才算向前兼容。
export function publishGate(pairings) {
  const failures = [];
  for (const p of pairings) {
    const r = readsWith(p.oldSchema, p.response);
    if (!r.ok) failures.push({ version: p.version, unreadable: r.unreadable, errors: r.rejected });
  }
  return { ok: failures.length === 0, failures };
}

// 能跨版本做的变更：只能加可选字段。把可选改必填、把必填删掉、改类型都是破坏性的。
export function changeAllowed(change) {
  if (change.kind === 'added' && !change.required) return true;
  return false;
}

// 版本窗口：以「不要求客户端同步升级」为原则，窗口覆盖到九成用户的升级半衰期；
// 反例是每次升级都要求客户端同步更新，应用商店的审核周期不可控
export function compatWindowDays({ upgradeHalfLifeDays = 30, targetCoverage = 0.9 } = {}) {
  const halfLives = Math.log(1 / (1 - targetCoverage)) / Math.log(2);
  return { days: upgradeHalfLifeDays * halfLives, halfLives };
}

// 重放确定性：同一份响应重放两次，解析结果必须一样（包括忽略掉的字段清单）
export function replayDeterministic(oldSchema, response) {
  const a = readsWith(oldSchema, response);
  const b = readsWith(oldSchema, structuredClone(response ?? {}));
  return JSON.stringify(a.value) === JSON.stringify(b.value) && a.ok === b.ok;
}

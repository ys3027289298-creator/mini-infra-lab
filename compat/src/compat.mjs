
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

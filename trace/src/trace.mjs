
// 跨服务追踪：上下文注入、提取、采样继承、span 关联
export function inject(ctx, headers = {}) {
  return {
    ...headers,
    'trace-id': ctx.traceId,
    'span-id': ctx.spanId,
    ...(ctx.parentSpanId ? { 'parent-span-id': ctx.parentSpanId } : {}),
    ...(ctx.sampled !== undefined ? { sampled: String(ctx.sampled) } : {}),
  };
}

export function extract(headers) {
  if (!headers?.['trace-id'] || !headers?.['span-id']) return null;
  const sampled = headers.sampled;
  return {
    traceId: headers['trace-id'],
    spanId: headers['span-id'],
    parentSpanId: headers['parent-span-id'] ?? null,
    sampled: sampled === undefined ? true : sampled === 'true',
  };
}

// 采样继承：上游决定不采，下游就别采，否则链路断成几截
export function childContext(parent, newSpanId, { forceSample } = {}) {
  return {
    traceId: parent.traceId,
    spanId: newSpanId,
    parentSpanId: parent.spanId,
    sampled: forceSample ?? parent.sampled,
  };
}

// 链路完整性：每个 span 的 parent 必须存在，断链说明中间有服务没透传
export function validateChain(spans) {
  const ids = new Set(spans.map((s) => s.spanId));
  const broken = spans.filter((s) => s.parentSpanId && !ids.has(s.parentSpanId));
  return { ok: broken.length === 0, broken: broken.map((s) => s.spanId), count: spans.length };
}

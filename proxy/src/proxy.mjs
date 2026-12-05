
// 反向代理：路由匹配、头改写、超时、重试策略
export function matchRoute(path, routes) {
  let best = null;
  for (const r of routes) {
    if (r.prefix && path.startsWith(r.prefix)) {
      if (!best || r.prefix.length > best.prefix.length) best = r;
    }
    if (r.exact && path === r.exact) return r;
  }
  return best;
}

// 头改写：加转发头，剥掉内部头，防止外部伪造
export function rewriteHeaders(headers, { clientIp, strip = ['x-internal-token'] } = {}) {
  const out = { ...headers };
  for (const k of strip) delete out[k];
  if (clientIp) out['x-forwarded-for'] = out['x-forwarded-for'] ? out['x-forwarded-for'] + ', ' + clientIp : clientIp;
  return out;
}

// 超时：代理超时要大于上游超时，否则代理先断、上游还在跑
export function proxyTimeout(upstreamTimeoutMs, { slackMs = 500 } = {}) {
  return upstreamTimeoutMs + slackMs;
}

// 重试：幂等方法才重试，POST 重试可能重复下单
export function retryable(method, status) {
  const idempotent = ['GET', 'HEAD', 'PUT', 'DELETE'].includes(String(method).toUpperCase());
  if (!idempotent) return false;
  return status === 502 || status === 503 || status === 504;
}

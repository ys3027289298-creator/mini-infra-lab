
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

// 分位数：余量按网络往返的分位数定，默认 p99。
// 取 99 而不是 50，是因为超时误判（把还在跑的请求掐断）的代价比多等一会高得多。
export function quantile(samples, q = 0.99) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  if (q <= 0) return sorted[0];
  if (q >= 1) return sorted[sorted.length - 1];
  // 最近秩法：秩向上取整，保证取到的点不低于目标分位，宁可多等也不误判
  const rank = Math.ceil(q * sorted.length);
  return sorted[Math.min(rank, sorted.length) - 1];
}

// 代理超时 = 应用超时 + 余量，余量取 RTT 的 p99（两侧往返各算一次）。
// 代理必须比应用晚断：应用 10s 超时、代理只给 5s，就会出现应用还在跑、代理先报 502。
export function timeoutBudget(appTimeoutMs, rttSamples, { q = 0.99, hops = 1 } = {}) {
  const slack = quantile(rttSamples, q) * hops;
  return { proxyTimeoutMs: appTimeoutMs + slack, slackMs: slack };
}

// 连接复用：后端回收空闲连接时不通知代理，代理拿一条已关闭的连接发请求就收到 connection reset。
// 探活间隔由「空闲连接被回收的典型时长」定出：取回收时长的一半，在被回收之前探一次。
// 太密浪费连接、太疏会撞上已关闭的连接。
export function probeInterval(idleRecycleMs, { factor = 0.5 } = {}) {
  if (!(idleRecycleMs > 0)) return 0;
  return idleRecycleMs * factor;
}

// 取连接前判断这条空闲连接还能不能用：年龄超过探活间隔就要先探活，不能直接发。
export function isStale(conn, nowMs, { idleRecycleMs, factor = 0.5 } = {}) {
  if (!conn) return true;
  if (conn.closed || conn.reset) return true;
  const idleMs = nowMs - conn.lastUsedAt;
  return idleMs >= probeInterval(idleRecycleMs, { factor });
}

// 连接池取连接：优先复用，但命中陈旧连接时先探活；探活失败或无可用连接才新建。
export function acquire(pool, nowMs, opts = {}) {
  const conn = pool.shift();
  if (!conn) return { action: 'create', conn: null };
  if (isStale(conn, nowMs, opts)) return { action: 'probe', conn };
  return { action: 'reuse', conn };
}

// 请求发出去才收到 reset：连接是在池子里被后端静默关掉的。
// 幂等请求可以换新连接重试一次，非幂等不能重发（可能已经到后端了）。
export function handleReset({ method, retried = false }) {
  const idempotent = ['GET', 'HEAD', 'PUT', 'DELETE'].includes(String(method).toUpperCase());
  if (!idempotent || retried) return { retry: false, reason: retried ? 'already_retried' : 'non_idempotent' };
  return { retry: true, reason: 'stale_connection' };
}

// 转发头只能在一层生成：哪层更靠近客户端就由哪层生成，靠近客户端的那层拿到的地址才真实。
// 代理和应用各加一次，头里会有两个值，下游有的取第一个、有的直接拒绝，解析不一致。
export function forwardingLayer(topology, { layers = ['edge', 'proxy', 'app'] } = {}) {
  const idx = layers.indexOf(topology.clientFacing);
  if (idx < 0) return { layer: null, error: 'unknown_client_facing_layer' };
  return { layer: layers[idx], others: layers.filter((l) => l !== layers[idx]) };
}

// 入口层生成转发头：先剥掉请求自带的同名头（外部可伪造），再写入真实客户端地址。
// 下游各层只透传、绝不再追加，保证全链路只有一个生成点。
export function buildForwardedHeaders(headers, clientIp, { header = 'x-forwarded-for' } = {}) {
  const out = { ...headers };
  delete out[header];
  if (clientIp != null) out[header] = String(clientIp);
  return out;
}

// 非入口层只能透传：发现自己不是生成层时，追加转发头就是错误，应原样转发。
export function forwardOnly(headers, { layer, topology, header = 'x-forwarded-for' } = {}) {
  const owner = forwardingLayer(topology).layer;
  if (layer === owner) return { pass: false, reason: 'this_layer_owns_header' };
  return { pass: true, header: headers[header] ?? null };
}

// 应用侧取真实客户端地址：从转发头最左端（最早写入、最靠近客户端的一跳）取。
// 头缺失或被剥成空值时返回 null，调用方必须按未知地址处理，不能回退成代理地址，
// 否则限流和风控会把所有用户算成同一个。
export function clientAddress(headers, { header = 'x-forwarded-for' } = {}) {
  const raw = headers[header];
  if (!raw) return null;
  const first = String(raw).split(',')[0].trim();
  return first || null;
}

// 两种部署对照：每机一个 sidecar 就近但配置分散；集中入口统一但是单点。
// 按延迟与故障半径两项排序选一个：两项都要算，缺一项的方案不参与选择。
export function chooseTopology(options) {
  const valid = options.filter((o) => typeof o.latencyMs === 'number' && typeof o.blastRadius === 'number');
  if (!valid.length) return null;
  return [...valid].sort((a, b) => a.latencyMs - b.latencyMs || a.blastRadius - b.blastRadius)[0];
}

// 同一串请求重放两次要给同样的响应码。
// 陈旧连接导致的 502 属于传输层故障，重放时换条连接即可消除；其余状态码原样归一化，
// 整个函数不碰时间、随机数等外部状态，同样的输入必然得到同样的输出。
export function replayStatus(status, { transportRetriable = false } = {}) {
  if (status === 502 && transportRetriable) return { status: 502, retriable: true, normalized: 502 };
  return { status, retriable: false, normalized: status };
}

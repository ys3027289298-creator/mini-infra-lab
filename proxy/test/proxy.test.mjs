
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchRoute, rewriteHeaders, proxyTimeout, retryable,
  quantile, timeoutBudget, probeInterval, isStale, acquire, handleReset,
  forwardingLayer, buildForwardedHeaders, forwardOnly, clientAddress,
  chooseTopology, replayStatus,
} from '../src/proxy.mjs';

const routes = [{ prefix: '/api/a', target: 'a' }, { prefix: '/api', target: 'b' }, { exact: '/', target: 'root' }];
test('最长前缀优先', () => {
  assert.equal(matchRoute('/api/a/x', routes).target, 'a');
});
test('短前缀兜底', () => {
  assert.equal(matchRoute('/api/b', routes).target, 'b');
});
test('精确匹配优先', () => {
  assert.equal(matchRoute('/', routes).target, 'root');
});
test('无匹配返回 null', () => {
  assert.equal(matchRoute('/x', routes), null);
});

test('剥离内部头', () => {
  assert.equal(rewriteHeaders({ 'x-internal-token': 's' })['x-internal-token'], undefined);
});
test('追加转发 IP', () => {
  assert.equal(rewriteHeaders({}, { clientIp: '1.1.1.1' })['x-forwarded-for'], '1.1.1.1');
});
test('已有转发头则追加', () => {
  const h = rewriteHeaders({ 'x-forwarded-for': '2.2.2.2' }, { clientIp: '1.1.1.1' });
  assert.equal(h['x-forwarded-for'], '2.2.2.2, 1.1.1.1');
});

test('代理超时大于上游', () => {
  assert.equal(proxyTimeout(1000, { slackMs: 500 }), 1500);
});
test('默认留出余量', () => {
  assert.ok(proxyTimeout(1000) > 1000);
});

test('GET 网关错误可重试', () => {
  assert.equal(retryable('GET', 502), true);
});
test('POST 不重试', () => {
  assert.equal(retryable('POST', 502), false);
});
test('4xx 不重试', () => {
  assert.equal(retryable('GET', 404), false);
});

// ---- 分位数与超时预算 ----
test('p99 取高位样本而不是中位数', () => {
  const rtt = Array.from({ length: 99 }, (_, i) => i + 1); // 1..99
  assert.equal(quantile(rtt, 0.99), 99);
  assert.equal(quantile(rtt, 0.5), 50);
});
test('空样本分位数为 0', () => {
  assert.equal(quantile([], 0.99), 0);
});
test('代理超时 = 应用超时 + p99 余量，且严格大于应用超时', () => {
  const rtt = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  const { proxyTimeoutMs, slackMs } = timeoutBudget(10000, rtt);
  assert.equal(slackMs, 100);
  assert.equal(proxyTimeoutMs, 10100);
  assert.ok(proxyTimeoutMs > 10000);
});
test('多跳链路按跳数放大余量', () => {
  const rtt = [100];
  assert.equal(timeoutBudget(1000, rtt, { hops: 2 }).slackMs, 200);
});
test('超时余量与参考值误差不超过两成', () => {
  // 100 个样本，p99 落在第 99 个，参考余量取 99ms
  const rtt = Array.from({ length: 100 }, (_, i) => i + 1);
  const { slackMs } = timeoutBudget(10000, rtt);
  const ref = 99;
  assert.ok(Math.abs(slackMs - ref) / ref <= 0.2, `slack ${slackMs} 偏离参考 ${ref} 超过 20%`);
});
test('复现事故：代理 5s、应用 10s 时预算判定代理超时不足', () => {
  const rtt = [50, 80, 120];
  const { proxyTimeoutMs } = timeoutBudget(10000, rtt);
  assert.ok(proxyTimeoutMs > 10000);
  assert.ok(5000 < proxyTimeoutMs, '旧的 5s 代理超时必然短于正确预算');
});

// ---- 连接复用与探活 ----
test('探活间隔为典型回收时长的一半', () => {
  assert.equal(probeInterval(60000), 30000);
});
test('探活间隔与回收时长的一半误差不超过两成', () => {
  const interval = probeInterval(60000);
  const ref = 30000;
  assert.ok(Math.abs(interval - ref) / ref <= 0.2);
});
test('非法回收时长返回 0，不产生负间隔', () => {
  assert.equal(probeInterval(0), 0);
  assert.equal(probeInterval(-1), 0);
});
test('空闲超过探活间隔判为陈旧', () => {
  const conn = { lastUsedAt: 0, closed: false };
  assert.equal(isStale(conn, 30000, { idleRecycleMs: 60000 }), true);
});
test('空闲未到探活间隔可直接复用', () => {
  const conn = { lastUsedAt: 0, closed: false };
  assert.equal(isStale(conn, 10000, { idleRecycleMs: 60000 }), false);
});
test('已关闭或已重置的连接一律陈旧', () => {
  assert.equal(isStale({ lastUsedAt: 0, closed: true }, 1, { idleRecycleMs: 60000 }), true);
  assert.equal(isStale({ lastUsedAt: 0, reset: true }, 1, { idleRecycleMs: 60000 }), true);
});
test('空池新建连接', () => {
  assert.deepEqual(acquire([], 1000, { idleRecycleMs: 60000 }), { action: 'create', conn: null });
});
test('新鲜连接直接复用', () => {
  const conn = { lastUsedAt: 9000, closed: false };
  assert.equal(acquire([conn], 10000, { idleRecycleMs: 60000 }).action, 'reuse');
});
test('陈旧连接先探活再决定，不能直接发请求', () => {
  const conn = { lastUsedAt: 0, closed: false };
  assert.equal(acquire([conn], 40000, { idleRecycleMs: 60000 }).action, 'probe');
});
test('连接被重置：幂等请求换新连接重试一次', () => {
  assert.deepEqual(handleReset({ method: 'GET' }), { retry: true, reason: 'stale_connection' });
});
test('连接被重置：POST 不重试，请求可能已到后端', () => {
  assert.equal(handleReset({ method: 'POST' }).retry, false);
});
test('已经重试过的不再重试，防止重试风暴', () => {
  assert.equal(handleReset({ method: 'GET', retried: true }).retry, false);
});

// ---- 转发头唯一生成点 ----
test('靠近客户端的一层拥有转发头生成权', () => {
  assert.equal(forwardingLayer({ clientFacing: 'edge' }).layer, 'edge');
  assert.equal(forwardingLayer({ clientFacing: 'proxy' }).layer, 'proxy');
});
test('未知入口层报错而不是默认选一层', () => {
  assert.equal(forwardingLayer({ clientFacing: 'cdn-x' }).error, 'unknown_client_facing_layer');
});
test('入口层剥掉外部伪造的同名头再写真实地址', () => {
  const h = buildForwardedHeaders({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7' }, '1.1.1.1');
  assert.equal(h['x-forwarded-for'], '1.1.1.1');
});
test('无客户端地址时剥除伪造头且不补值', () => {
  const h = buildForwardedHeaders({ 'x-forwarded-for': '6.6.6.6' }, null);
  assert.equal(h['x-forwarded-for'], undefined);
});
test('非生成层只能透传，追加即被拒绝', () => {
  const topo = { clientFacing: 'edge' };
  assert.equal(forwardOnly({ 'x-forwarded-for': '1.1.1.1' }, { layer: 'app', topology: topo }).pass, true);
  assert.equal(forwardOnly({}, { layer: 'edge', topology: topo }).pass, false);
});
test('应用取转发头最左端的真实客户端地址', () => {
  assert.equal(clientAddress({ 'x-forwarded-for': '1.1.1.1, 10.0.0.1' }), '1.1.1.1');
});
test('转发头缺失返回 null，禁止回退成代理地址', () => {
  assert.equal(clientAddress({}), null);
  assert.equal(clientAddress({ 'x-forwarded-for': '   ' }), null);
});
test('全链路只有一个生成点：两层各自生成会产生两个值', () => {
  // 反例固化：代理和应用各加一次，头变成逗号拼接的两个值
  const byProxy = buildForwardedHeaders({}, '1.1.1.1');
  const doubleWrite = rewriteHeaders(byProxy, { clientIp: '10.0.0.9' });
  assert.equal(doubleWrite['x-forwarded-for'], '1.1.1.1, 10.0.0.9');
  // 正确做法：应用只透传，clientAddress 仍取到最左端真实地址
  assert.equal(clientAddress(byProxy), '1.1.1.1');
});

// ---- 部署拓扑选择 ----
const sidecar = { name: 'sidecar', latencyMs: 2, blastRadius: 1 };
const central = { name: 'central', latencyMs: 8, blastRadius: 10 };
test('按延迟优先、故障半径次序排序，sidecar 就近胜出', () => {
  assert.equal(chooseTopology([central, sidecar]).name, 'sidecar');
});
test('延迟相同时按故障半径排序', () => {
  const a = { name: 'a', latencyMs: 5, blastRadius: 10 };
  const b = { name: 'b', latencyMs: 5, blastRadius: 2 };
  assert.equal(chooseTopology([a, b]).name, 'b');
});
test('缺任一指标的方案不参与选择', () => {
  assert.equal(chooseTopology([{ name: 'x', latencyMs: 1 }, sidecar]).name, 'sidecar');
  assert.equal(chooseTopology([{ name: 'x' }]), null);
});

// ---- 重放确定性 ----
test('同串请求重放两次，响应码一致', () => {
  const seq = [200, 502, 429, 500];
  const first = seq.map((s) => replayStatus(s, { transportRetriable: s === 502 }).normalized);
  const second = seq.map((s) => replayStatus(s, { transportRetriable: s === 502 }).normalized);
  assert.deepEqual(first, second);
  assert.deepEqual(first, [200, 502, 429, 500]);
});
test('传输层 502 标记可重试但归一化状态码不变', () => {
  const r = replayStatus(502, { transportRetriable: true });
  assert.equal(r.retriable, true);
  assert.equal(r.normalized, 502);
});
test('业务 502 不可重试', () => {
  assert.equal(replayStatus(502).retriable, false);
});
test('无外部状态依赖：连跑多次结果完全相同', () => {
  const rtt = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  const runs = Array.from({ length: 3 }, () => [
    timeoutBudget(10000, rtt).proxyTimeoutMs,
    probeInterval(60000),
    forwardingLayer({ clientFacing: 'edge' }).layer,
  ]);
  assert.deepEqual(runs[0], runs[1]);
  assert.deepEqual(runs[1], runs[2]);
});

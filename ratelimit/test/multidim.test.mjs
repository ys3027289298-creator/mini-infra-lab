
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMultiDimensionLimiter,
  createSlidingCounterStore,
  resolveRequestDimensions,
  normalizeEndpoint,
  RATE_LIMIT_DIMENSIONS,
  withinTolerance,
} from '../src/ratelimit.mjs';

const W = 60_000;

test('三个维度常量固定为 user/ip/endpoint', () => {
  assert.deepEqual([...RATE_LIMIT_DIMENSIONS], ['user', 'ip', 'endpoint']);
});

test('接口标识去掉 query 与 hash', () => {
  assert.equal(normalizeEndpoint('/api/x?a=1&b=2'), '/api/x');
  assert.equal(normalizeEndpoint('/api/y#frag'), '/api/y');
  assert.equal(normalizeEndpoint(null), '');
});

test('已登录请求解析出三个维度键', () => {
  const dims = resolveRequestDimensions({ userId: 'alice', ip: '10.0.0.1', endpoint: '/api/feed?x=1' });
  assert.deepEqual(dims.map((d) => `${d.dim}:${d.key}`), [
    'user:u:alice',
    'ip:ip:10.0.0.1',
    'endpoint:ep:/api/feed',
  ]);
});

test('未登录请求的 user 维度回退为 IP，IP 维度仍独立计数', () => {
  const dims = resolveRequestDimensions({ ip: '172.16.0.9', endpoint: '/api/login' });
  assert.deepEqual(dims.map((d) => `${d.dim}:${d.key}`), [
    'user:anon:172.16.0.9',
    'ip:ip:172.16.0.9',
    'endpoint:ep:/api/login',
  ]);
});

test('wanted 白名单可只启用部分维度（对照旧策略）', () => {
  const dims = resolveRequestDimensions(
    { userId: 'bob', ip: '1.1.1.1', endpoint: '/x' },
    ['ip'],
  );
  assert.deepEqual(dims, [{ dim: 'ip', key: 'ip:1.1.1.1' }]);
});

test('放行当且仅当所有维度都未超限（AND 语义）', () => {
  const limiter = createMultiDimensionLimiter({
    dimensions: { user: 2, ip: 100, endpoint: 100 },
    windowMs: W,
  });
  const req = { userId: 'u1', ip: '2.2.2.2', endpoint: '/api/a' };
  assert.equal(limiter.check(req, 0).ok, true);
  assert.equal(limiter.check(req, 1000).ok, true);
  const third = limiter.check(req, 2000);
  assert.equal(third.ok, false);
  assert.deepEqual(third.rejectedBy, ['user']);
  assert.equal(third.status, 429);
  // 被拒请求不写入任何维度：ip/endpoint 计数仍为 2
  assert.equal(limiter.store.count('ip:2.2.2.2', W, 2000), 2);
  assert.equal(limiter.store.count('ep:/api/a', W, 2000), 2);
});

test('任一维度超限都会拒绝，并列出全部违规维度', () => {
  const store = createSlidingCounterStore();
  const limiter = createMultiDimensionLimiter({
    dimensions: { user: 100, ip: 1, endpoint: 1 },
    windowMs: W,
    store,
  });
  const req = { userId: 'u9', ip: '9.9.9.9', endpoint: '/api/z' };
  assert.equal(limiter.check(req, 0).ok, true);
  const second = limiter.check(req, 1);
  assert.equal(second.ok, false);
  // ip 与 endpoint 同时到顶
  assert.deepEqual(second.rejectedBy.sort(), ['endpoint', 'ip']);
  assert.equal(second.violated.length, 2);
});

test('各维度用各自的窗口与限额，窗口滑过后恢复', () => {
  let t = 0;
  const limiter = createMultiDimensionLimiter({
    dimensions: { user: { limit: 1, windowMs: 100 }, ip: 10, endpoint: 10 },
    now: () => t,
  });
  const req = { userId: 'u', ip: '1.1.1.1', endpoint: '/e' };
  assert.equal(limiter.check(req).ok, true); // t=0
  t = 50;
  assert.equal(limiter.check(req).ok, false); // user 窗口 100ms 未滑出
  t = 101;
  assert.equal(limiter.check(req).ok, true); // 旧时间戳已过期
});

test('NAT 共用出口：宽松 IP 维度不误伤，紧用户维度仍管个人', () => {
  const limiter = createMultiDimensionLimiter({
    dimensions: { user: 20, ip: 1000, endpoint: 1000 },
    windowMs: W,
  });
  // 100 名写字楼用户共用一个出口 IP，每人 5 次请求（IP 聚合 500 < 1000）
  let rejectedNormal = 0;
  for (let u = 0; u < 100; u += 1) {
    for (let k = 0; k < 5; k += 1) {
      const r = limiter.check({ userId: `office-${u}`, ip: 'nat-office', endpoint: k % 2 ? '/api/profile' : '/api/feed' }, u * 100 + k);
      if (!r.ok) rejectedNormal += 1;
    }
  }
  assert.equal(rejectedNormal, 0);
  // 单个用户刷屏仍被 user 维度拦下（30 次中前 20 次放行）
  let userRejects = 0;
  for (let k = 0; k < 30; k += 1) {
    const r = limiter.check({ userId: 'single-abuser', ip: 'nat-office', endpoint: '/api/feed' }, 50000 + k);
    if (!r.ok && r.rejectedBy.includes('user')) userRejects += 1;
  }
  assert.equal(userRejects, 10);
});

test('非法限额直接报错而不是静默放行', () => {
  const limiter = createMultiDimensionLimiter({ dimensions: { user: 0 } });
  assert.throws(() => limiter.check({ userId: 'u' }, 0), /正整数 limit/);
});

test('容差判定工具：两成带内通过、带外失败', () => {
  assert.equal(withinTolerance(800, 100 * 8, 0.2), true);
  assert.equal(withinTolerance(1600, 100 * 8 * 2, 0.2), true);
  assert.equal(withinTolerance(500, 800, 0.2), false);
  assert.equal(withinTolerance(2, 1, 0.2), false);
  assert.equal(withinTolerance(1, 1, 0.2), true);
});

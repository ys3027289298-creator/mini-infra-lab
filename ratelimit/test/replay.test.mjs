
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMultiDimensionLimiter, runTrace } from '../src/ratelimit.mjs';
import { buildIncidentTrace, buildSeededTrace, SCENARIO_SEED } from '../src/scenario.mjs';

const MULTI_CONFIG = { user: 20, ip: 400, endpoint: 600 };
const W = 60_000;

// 两个独立世界：各自全新的限流器/存储，相同配置、相同请求串与时间戳。
function runTwoWorlds(trace, dimensions = MULTI_CONFIG) {
  const worldA = createMultiDimensionLimiter({ dimensions, windowMs: W });
  const worldB = createMultiDimensionLimiter({ dimensions, windowMs: W });
  const ra = runTrace(worldA, trace);
  const rb = runTrace(worldB, trace);
  return { ra, rb };
}

test('同一串事故请求重放两次：拒绝次数相同且决策序列逐字段相同', () => {
  const trace = buildIncidentTrace();
  const { ra, rb } = runTwoWorlds(trace);
  assert.equal(ra.rejected, rb.rejected);
  assert.equal(ra.rejected, 496); // 场景解析值
  assert.deepEqual(rb.decisions, ra.decisions);
  assert.deepEqual(rb.rejectReasons, ra.rejectReasons);
});

test('同一串种子流量重放两次：任意策略下拒绝次数都一致', () => {
  const trace = buildSeededTrace(SCENARIO_SEED, 400);
  for (const dimensions of [
    { ip: 30 },
    { user: 8 },
    { user: 8, ip: 60, endpoint: 200 },
  ]) {
    const { ra, rb } = runTwoWorlds(trace, dimensions);
    assert.equal(rb.rejected, ra.rejected, `policy=${JSON.stringify(dimensions)}`);
    assert.deepEqual(rb.decisions, ra.decisions, `policy=${JSON.stringify(dimensions)}`);
  }
});

test('流量构造本身确定性：同种子两次生成的 trace 深相等', () => {
  assert.deepEqual(buildSeededTrace(7, 120), buildSeededTrace(7, 120));
  assert.notDeepEqual(buildSeededTrace(7, 120), buildSeededTrace(8, 120));
  assert.deepEqual(buildIncidentTrace(), buildIncidentTrace());
});

test('重放不依赖墙钟：不显式传 t 之外的时钟也能由注入时间戳决定', () => {
  // 两个限流器都用默认 now（Date.now），但 runTrace 总是显式传 req.t，
  // 判定路径不调用 now()，结果只由 trace 时间戳决定。
  const trace = [
    { t: 0, userId: 'u', ip: '1.1.1.1', endpoint: '/e' },
    { t: 1, userId: 'u', ip: '1.1.1.1', endpoint: '/e' },
    { t: 2, userId: 'u', ip: '1.1.1.1', endpoint: '/e' },
  ];
  const a = runTrace(createMultiDimensionLimiter({ dimensions: { user: 2 } }), trace);
  const b = runTrace(createMultiDimensionLimiter({ dimensions: { user: 2 } }), trace);
  assert.equal(a.rejected, 1);
  assert.equal(b.rejected, 1);
  assert.deepEqual(b.decisions, a.decisions);
});

test('把决策日志当作脚本重放：用记录的 ok 序列复核计数结论', () => {
  const trace = buildIncidentTrace();
  const { ra } = runTwoWorlds(trace);
  // 决策日志是纯数据：按日志重算放行/拒绝，与 runTrace 汇总一致
  const replayRejected = ra.decisions.filter((d) => !d.ok).length;
  const replayAdmitted = ra.decisions.filter((d) => d.ok).length;
  assert.equal(replayRejected, ra.rejected);
  assert.equal(replayAdmitted, ra.admitted);
  assert.equal(replayAdmitted + replayRejected, trace.length);
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createBreaker,
  createCachedBreaker,
  MemoryCache,
  BreakerRegistry,
  createManualTimers,
  createRatioGate,
} from '../src/circuit.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; return t; } }; }

test('初始闭合且快照可读', () => {
  const b = createBreaker({ name: 'x' });
  assert.equal(b.state, 'closed');
  const s = b.snapshot();
  assert.equal(s.name, 'x');
  assert.equal(s.state, 'closed');
  assert.ok(Array.isArray(s.history));
});

test('连续失败到阈值自动打开并计数', () => {
  const b = createBreaker({ failureThreshold: 2, autoTimer: false });
  b.record(false);
  assert.equal(b.state, 'closed');
  b.record(false);
  assert.equal(b.state, 'open');
  assert.equal(b.trips, 1);
  assert.equal(b.snapshot().failures, 2);
});

test('独立定时器在零业务调用时把 open 推进 half_open', () => {
  const mt = createManualTimers(0);
  const b = createBreaker({ failureThreshold: 1, openMs: 100, now: mt.now, timers: mt, autoTimer: true });
  b.record(false);
  assert.equal(b.state, 'open');
  assert.equal(mt.pending(), 1, '打开时自挂了独立恢复定时器');
  // 不调用 canPass，只驱动定时器
  mt.advance(100);
  assert.equal(b.state, 'half_open');
  assert.equal(b.history.at(-1).reason, 'independent_timer');
  assert.equal(mt.pending(), 0);
});

test('tick 时间泵与 advance 都能独立触发半开', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now, autoTimer: false });
  b.record(false);
  c.tick(100);
  b.tick();
  assert.equal(b.state, 'half_open');
  assert.equal(b.history.at(-1).reason, 'independent_timer');

  const b2 = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now, autoTimer: false });
  b2.record(false);
  assert.equal(b2.advance(100).length >= 1, true);
  assert.equal(b2.state, 'half_open');
});

test('真实墙钟定时器路径：打开后无需调用自动半开', async () => {
  const b = createBreaker({ failureThreshold: 1, openMs: 30, autoTimer: true });
  b.record(false);
  assert.equal(b.state, 'open');
  await sleep(100);
  assert.equal(b.state, 'half_open');
  b.dispose();
});

test('外部健康探测入口可独立触发半开', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, openMs: 100_000, now: c.now, autoTimer: false });
  b.record(false);
  assert.equal(b.triggerHalfOpen('probe'), true);
  assert.equal(b.state, 'half_open');
  assert.equal(b.history.at(-1).reason, 'external_probe');
  assert.equal(b.triggerHalfOpen('probe'), false, '非 open 状态不能重复触发');
});

test('半开必须连续成功 N 次：单次成功不闭合，失败清零并重开', () => {
  const c = clock();
  const b = createBreaker({ failureThreshold: 1, successThreshold: 3, openMs: 100, now: c.now, autoTimer: false });
  b.record(false);
  c.tick(100); b.tick();
  assert.equal(b.state, 'half_open');

  b.record(true);
  assert.equal(b.state, 'half_open');
  assert.equal(b.successes, 1);
  b.record(true);
  assert.equal(b.state, 'half_open');
  assert.equal(b.successes, 2);

  b.record(false); // 一次偶然之后的失败：连续串作废，立刻重开
  assert.equal(b.state, 'open');
  assert.equal(b.trips, 2);
  assert.equal(b.snapshot().successes, 0);

  c.tick(100); b.tick();
  b.record(true); b.record(true); b.record(true);
  assert.equal(b.state, 'closed');
  assert.equal(b.lastClosedAt, 200);
});

test('半开探测配额独立发放，用完拒绝正常流量', () => {
  const c = clock();
  const b = createBreaker({
    failureThreshold: 1, successThreshold: 3, halfOpenProbes: 2, openMs: 100, now: c.now, autoTimer: false,
  });
  b.record(false);
  c.tick(100); b.tick();
  const p1 = b.canPass();
  const p2 = b.canPass();
  const p3 = b.canPass();
  assert.equal(p1.ok, true);
  assert.equal(p1.probe, 0);
  assert.equal(p2.ok, true);
  assert.equal(p2.probe, 1);
  assert.equal(p3.ok, false);
  assert.equal(p3.reason, 'probe_quota');
});

test('比例门确定性：精确放行比例且同序列两次一致', () => {
  const g = createRatioGate(0.1);
  let admitted = 0;
  for (let i = 0; i < 1000; i++) if (g()) admitted += 1;
  assert.equal(admitted, 100);

  const g2 = createRatioGate(0.25);
  let admitted2 = 0;
  for (let i = 0; i < 100; i++) if (g2()) admitted2 += 1;
  assert.equal(admitted2, 25);

  const run = () => {
    const gate = createRatioGate(0.1);
    return Array.from({ length: 50 }, () => (gate() ? '1' : '0')).join('');
  };
  assert.equal(run(), run());
});

test('闭合后按档位比例逐步放量，时间与连续成功都满足才进档', () => {
  const c = clock();
  const b = createBreaker({
    failureThreshold: 1, successThreshold: 1, openMs: 100, now: c.now, autoTimer: false,
    ramp: { stages: [0.2, 0.5, 1], stageMs: 1000, stageSuccesses: 1 },
  });
  b.record(false);
  c.tick(100); b.tick();
  b.record(true); // 试探通过 -> ramping，第 0 档 20%
  assert.equal(b.state, 'ramping');
  assert.equal(b.snapshot().ramp.ratio, 0.2);

  // 20% 门：10 次调用确定性放行 2 次，成功结果计入档内连续成功
  let admitted = 0;
  for (let i = 0; i < 10; i++) { const g = b.canPass(); if (g.ok) { admitted += 1; b.record(true); } }
  assert.equal(admitted, 2);

  // 停留时间不足不进档
  c.tick(500); b.tick();
  assert.equal(b.snapshot().ramp.index, 0);

  // 停留满 -> 进 50% 档
  c.tick(500); b.tick();
  assert.equal(b.snapshot().ramp.index, 1);
  assert.equal(b.snapshot().ramp.ratio, 0.5);
  for (let i = 0; i < 4; i++) { const g = b.canPass(); if (g.ok) b.record(true); } // 放行 2 次

  c.tick(1000); b.tick();
  assert.equal(b.snapshot().ramp.index, 2);
  assert.equal(b.snapshot().ramp.ratio, 1);
  const g1 = b.canPass();
  assert.equal(g1.ok, true); // 100% 档全放
  b.record(true);

  c.tick(1000); b.tick(); // 末档观察满 -> 闭合
  assert.equal(b.state, 'closed');
  const reasons = b.history.map((e) => e.reason);
  assert.ok(reasons.includes('ramp_stage'));
  assert.ok(reasons.includes('ramp_complete'));
});

test('放量期任何失败立刻重开并作废爬坡', () => {
  const c = clock();
  const b = createBreaker({
    failureThreshold: 1, successThreshold: 1, openMs: 100, now: c.now, autoTimer: false,
    ramp: { stages: [0.5, 1], stageMs: 1000, stageSuccesses: 1 },
  });
  b.record(false);
  c.tick(100); b.tick();
  b.record(true);
  assert.equal(b.state, 'ramping');
  b.record(false);
  assert.equal(b.state, 'open');
  assert.equal(b.history.at(-1).reason, 'ramp_failure');
  assert.equal(b.snapshot().ramp, null);
  assert.equal(b.trips, 2);
});

test('缓存 TTL 过期读不到', () => {
  const c = clock();
  const store = new MemoryCache({ now: c.now });
  store.set('k', { v: 1 }, { ttlMs: 50 });
  assert.deepEqual(store.get('k'), { v: 1 });
  c.tick(60);
  assert.equal(store.get('k'), undefined);
});

test('缓存支撑的熔断：计数与状态落缓存，新实例水合一致', () => {
  const store = new MemoryCache();
  const c1 = createCachedBreaker({ store, key: 'order', name: 'order', failureThreshold: 2, autoTimer: false });
  c1.record(false); c1.record(false);
  assert.equal(c1.state, 'open');
  const raw = JSON.parse(store.get('order'));
  assert.equal(raw.state, 'open');
  assert.equal(raw.failures, 2);

  const c2 = createCachedBreaker({ store, key: 'order', failureThreshold: 2, autoTimer: false });
  assert.equal(c2.state, 'open');
  assert.equal(c2.failures, 2);
  assert.equal(c2.trips, 1);

  const reg = new BreakerRegistry();
  reg.add('order', c2);
  const list = reg.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'order');
  assert.equal(reg.get('order').state, 'open');
});

test('水合一个 open 快照时独立定时器会重新挂上', () => {
  const c = clock();
  const seed = createBreaker({ failureThreshold: 1, openMs: 100, now: c.now, autoTimer: false });
  seed.record(false);
  const snap = seed.snapshot();

  const mt = createManualTimers(0);
  const restored = createBreaker({ initial: snap, openMs: 100, now: mt.now, timers: mt, autoTimer: true });
  assert.equal(restored.state, 'open');
  assert.equal(mt.pending(), 1);
  mt.advance(100);
  assert.equal(restored.state, 'half_open');
});

test('call 包装：被比例/熔断拒绝时不执行下游；成功与失败正确记账', async () => {
  const open = createBreaker({ failureThreshold: 1, autoTimer: false });
  open.record(false);
  let called = 0;
  const skipped = await open.call(async () => { called += 1; });
  assert.equal(skipped.skipped, true);
  assert.equal(called, 0);

  const good = createBreaker();
  const ok = await good.call(async () => 'payload');
  assert.equal(ok.ok, true);
  assert.equal(ok.value, 'payload');
  assert.equal(good.state, 'closed');

  const bad = createBreaker({ failureThreshold: 1, autoTimer: false });
  const failed = await bad.call(async () => { throw new Error('boom'); });
  assert.equal(failed.ok, false);
  assert.match(String(failed.error.message), /boom/);
  assert.equal(bad.state, 'open');
});

test('同一失败串构建两个熔断器，迁移序列一致（确定性）', () => {
  function run() {
    const mt = createManualTimers(0);
    const b = createBreaker({
      failureThreshold: 2, successThreshold: 2, openMs: 50, now: mt.now, timers: mt, autoTimer: true,
      ramp: { stages: [0.5, 1], stageMs: 100, stageSuccesses: 1 },
    });
    b.record(false); b.record(false);
    mt.advance(50);
    b.canPass(); b.record(true); b.record(true);
    b.tick(mt.now() + 100);
    return b.history.map((e) => [e.from, e.to, e.reason]);
  }
  assert.deepEqual(run(), run());
});

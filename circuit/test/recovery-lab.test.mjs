
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FAULT_CLASSES,
  runAcceptance,
  evaluateClass,
  simulateTimed,
  simulateContinuous,
  chooseStrategy,
  sweepTimedCooldown,
  withinTolerance,
  predictTimed,
  predictContinuous,
  formatReport,
} from '../src/recovery-lab.mjs';

test('三个故障类别下两条路线都完成恢复且指标为正', () => {
  for (const key of Object.keys(FAULT_CLASSES)) {
    const c = evaluateClass(key);
    assert.ok(c.timed.recoveryMs > 0, `${key} timed 有恢复时刻`);
    assert.ok(c.continuous.recoveryMs > 0, `${key} continuous 有恢复时刻`);
    assert.ok(c.timed.probeRequests >= c.cls.need, `${key} 定时探测数不少于连续门槛`);
    assert.ok(c.continuous.probeRequests > c.timed.probeRequests, `${key} 持续探测多路流量`);
    assert.equal(c.ok, true, `${key} 两成误差与确定性验收应通过`);
  }
});

test('同一故障串重放两次：时间线与动作逐字段一致', () => {
  const t1 = simulateTimed(FAULT_CLASSES.dbDependent);
  const t2 = simulateTimed(FAULT_CLASSES.dbDependent);
  assert.deepEqual(t1.timeline, t2.timeline);
  assert.deepEqual(t1.actions, t2.actions);
  assert.equal(t1.recoveryMs, t2.recoveryMs);
  assert.equal(t1.probeRequests, t2.probeRequests);

  const c1 = simulateContinuous(FAULT_CLASSES.cascading);
  const c2 = simulateContinuous(FAULT_CLASSES.cascading);
  assert.deepEqual(c1.timeline, c2.timeline);
  assert.deepEqual(c1.actions, c2.actions);
});

test('解析预测与回放实测误差在两成以内', () => {
  for (const key of Object.keys(FAULT_CLASSES)) {
    const cls = FAULT_CLASSES[key];
    const timed = simulateTimed(cls);
    const continuous = simulateContinuous(cls);
    assert.ok(withinTolerance(predictTimed(cls).recoveryMs, timed.recoveryMs, 0.2));
    assert.ok(withinTolerance(predictTimed(cls).probeRequests, timed.probeRequests, 0.2));
    assert.ok(withinTolerance(predictContinuous(cls).recoveryMs, continuous.recoveryMs, 0.2));
    assert.ok(withinTolerance(predictContinuous(cls).probeRequests, continuous.probeRequests, 0.2));
  }
  assert.equal(withinTolerance(100, 119, 0.2), true);
  assert.equal(withinTolerance(100, 121, 0.2), false);
  assert.equal(withinTolerance(0, 0, 0.2), true);
});

test('chooseStrategy 按恢复速度与探测开销的加权归一打分', () => {
  const fastCheap = chooseStrategy(
    { timed: { recoveryMs: 100, probeRequests: 2 }, continuous: { recoveryMs: 200, probeRequests: 20 } },
    { speed: 0.5, overhead: 0.5 },
  );
  assert.equal(fastCheap.chosen, 'timed');

  // 速度差极大但开销权重高时，开销极低的慢路线胜出
  const overheadFirst = chooseStrategy(
    { timed: { recoveryMs: 1000, probeRequests: 1 }, continuous: { recoveryMs: 100, probeRequests: 100 } },
    { speed: 0.2, overhead: 0.8 },
  );
  assert.equal(overheadFirst.chosen, 'timed');

  // 速度权重高时，快路线胜出
  const speedFirst = chooseStrategy(
    { timed: { recoveryMs: 1000, probeRequests: 1 }, continuous: { recoveryMs: 100, probeRequests: 100 } },
    { speed: 0.9, overhead: 0.1 },
  );
  assert.equal(speedFirst.chosen, 'continuous');
});

test('按故障类别给推荐：短故障选定时，阶段就绪/长依赖类选持续', () => {
  const acceptance = runAcceptance();
  assert.equal(acceptance.ok, true);
  assert.equal(acceptance.checks.allReplayDeterministic, true);
  const byKey = Object.fromEntries(acceptance.classes.map((c) => [c.key, c.recommendation.chosen]));
  assert.equal(byKey.transient, 'timed');
  assert.equal(byKey.dbDependent, 'continuous');
  assert.equal(byKey.cascading, 'continuous');
});

test('定时冷却 ±20% 扫掠：低估冷却会探到坏窗口、重开并显著拖慢恢复', () => {
  const sweep = sweepTimedCooldown('dbDependent');
  const early = sweep.find((s) => s.factor === 0.8);
  const nominal = sweep.find((s) => s.factor === 1);
  const late = sweep.find((s) => s.factor === 1.2);
  assert.ok(early.reopens >= 1);
  assert.ok(early.recoveryMs > nominal.recoveryMs * 1.2);
  assert.ok(late.recoveryMs >= nominal.recoveryMs); // 冷却定太长也要多等
  // 扫掠本身确定性
  assert.deepEqual(sweepTimedCooldown('dbDependent'), sweep);
});

test('持续探测在冷却错位场景下恢复时刻不依赖冷却对齐', () => {
  const cls = FAULT_CLASSES.dbDependent;
  const c = simulateContinuous(cls);
  // 下游 90s 就绪，2s 间隔：首个健康探针在 90s，3 连成功在 94s
  assert.equal(c.halfOpenAt, 90_000);
  assert.equal(c.probePassAt, 94_000);
  assert.equal(c.probeRequests, 48); // t=0 起每 2s 一发，到 94s 共 48 发
});

test('formatReport 输出关键指标与验收结论', () => {
  const report = formatReport(runAcceptance());
  assert.ok(report.includes('定时试探'));
  assert.ok(report.includes('持续探测'));
  assert.ok(report.includes('验收: PASS'));
  assert.ok(report.includes('两成误差校验'));
});

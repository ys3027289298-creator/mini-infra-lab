
// 恢复触发的两条路线对照：
//   timed       定时试探——熔断打开后挂独立定时器，冷却到点进半开，再发一串连续探测；
//               简单、探测流量小，但定时器不知道下游何时真的恢复，冷却短了会探到坏窗口、
//               一次探测失败就重开并再等一个冷却（“可能探不到”）。
//   continuous  持续探测——独立健康探针按固定间隔一直打（含熔断期间），
//               下游一真正就绪就能被连续成功串捕捉到，不依赖冷却对齐；
//               代价是多出一路持续探测流量，熔断越久探针越多。
//
// 仿真全部用整数毫秒 tick，没有随机数、不读墙钟；同一条故障串重放两次，
// 状态迁移日志和指标逐字段相同。规划给出的预测与回放实测用 withinTolerance(0.2)
// 校验“三个小决定”（触发时机、试探次数、放量节奏）的误差不超过两成。

import { withinTolerance } from './circuit.mjs';

export { withinTolerance };

export const STEP_MS = 1000;
const END_PADDING_MS = 120_000;

// 故障类别画像：故障性质决定 need（连续成功次数）、冷却/探测节奏和爬坡档位。
// actual.readyMs 是下游“真正能服务”的时刻——对 dbDependent 类，服务端 60s 就起来，
// 但数据库 90s 才连通，就绪以 90s 为准（对应事故里“恢复后要先能连通数据库”）。
export const FAULT_CLASSES = {
  transient: {
    key: 'transient',
    label: '瞬时抖动 / 单实例重启',
    actual: { serverReadyMs: 10_000, readyMs: 10_000 },
    need: 2,
    timed: { cooldownMs: 10_000, gapMs: 1_000 },
    continuous: { intervalMs: 2_000 },
    ramp: { stages: [0.25, 0.5, 1], stageMs: 2_000, stageSuccesses: 2 },
    // 短故障里开销/简单性更值钱
    weights: { speed: 0.4, overhead: 0.6 },
    // 该类的恢复速度 SLO 与探测开销预算：选型时两条指标都要对照
    slo: { maxRecoveryMs: 20_000, maxProbes: 10 },
  },
  dbDependent: {
    key: 'dbDependent',
    label: '服务恢复后还要先连通数据库',
    actual: { serverReadyMs: 60_000, readyMs: 90_000 },
    need: 3,
    // 定时路线按“完整恢复画像”定冷却，对齐到 DB 可连通时刻，而不是服务进程起来的时刻
    timed: { cooldownMs: 90_000, gapMs: 1_000 },
    continuous: { intervalMs: 2_000 },
    ramp: { stages: [0.1, 0.25, 0.5, 1], stageMs: 5_000, stageSuccesses: 3 },
    // 依赖恢复有阶段差、误判代价高，速度权重更高
    weights: { speed: 0.65, overhead: 0.35 },
    slo: { maxRecoveryMs: 120_000, maxProbes: 20 },
  },
  cascading: {
    key: 'cascading',
    label: '级联故障 / 依赖链长',
    actual: { serverReadyMs: 120_000, readyMs: 150_000 },
    need: 4,
    timed: { cooldownMs: 150_000, gapMs: 1_000 },
    continuous: { intervalMs: 3_000 },
    ramp: { stages: [0.05, 0.1, 0.25, 0.5, 1], stageMs: 10_000, stageSuccesses: 4 },
    weights: { speed: 0.75, overhead: 0.25 },
    slo: { maxRecoveryMs: 200_000, maxProbes: 30 },
  },
};

export function healthyAt(scenario, t) {
  return t >= scenario.readyMs;
}

// 爬坡总时长：每一档（含放到 100% 的最后一档）都要停留 stageMs 观察稳定，
// 与 circuit.mjs 里 ramping 状态的推进口径一致。
export function rampDurationMs(ramp) {
  const stages = ramp?.stages ?? [1];
  return stages.length * (ramp?.stageMs ?? 0);
}

// 爬坡段的时间线：第 i 档在 start + i*stageMs 进入，全部档观察完在 start + n*stageMs 闭合
function rampTimeline(ramp, startAt) {
  const events = [];
  const stages = ramp?.stages ?? [1];
  const dwell = ramp?.stageMs ?? 0;
  for (let i = 0; i < stages.length; i++) {
    events.push({ at: startAt + i * dwell, event: 'ramp_stage', stage: i, ratio: stages[i] });
  }
  events.push({ at: startAt + stages.length * dwell, event: 'ramp_complete', ratio: 1 });
  return { events, endAt: startAt + stages.length * dwell };
}

function finishResult(strategy, { timeline, actions, probes, reopens, halfOpenAt, probePassAt, ramp, need, params }) {
  const rampInfo = rampTimeline(ramp, probePassAt);
  const rampedAt = rampInfo.endAt;
  return {
    strategy,
    params,
    need,
    timeline: [...timeline, ...rampInfo.events],
    actions,
    probeRequests: probes,
    reopens,
    halfOpenAt: halfOpenAt ?? null,
    probePassAt: probePassAt ?? null, // 连续试探通过、进入放量的时刻（相对熔断打开 t=0）
    rampedAt,                         // 比例放量到 100% 的时刻
    recoveryMs: probePassAt ?? null,  // 恢复速度指标：打开 -> 试探通过
    fullRecoveryMs: rampedAt ?? null,
    rampMs: rampedAt - (probePassAt ?? rampedAt),
  };
}

// 定时试探：open 后等 cooldown，进半开，每 gapMs 发一个探测；
// 探测失败立即重开并重新等一个 cooldown；连续 need 个成功则通过。
export function simulateTimed(cls, overrides = {}) {
  const sc = cls.actual;
  const need = overrides.need ?? cls.need;
  const cooldownMs = overrides.cooldownMs ?? cls.timed.cooldownMs;
  const gapMs = overrides.gapMs ?? cls.timed.gapMs;
  const ramp = overrides.ramp ?? cls.ramp;
  const end = sc.readyMs + END_PADDING_MS + need * gapMs + rampDurationMs(ramp);

  const timeline = [{ at: 0, event: 'open', trigger: 'failure_threshold' }];
  const actions = [];
  let probes = 0;
  let reopens = 0;
  let state = 'open';
  let openedAt = 0;
  let streak = 0;
  let halfOpenAt = null;
  let probePassAt = null;
  let nextProbeAt = null;

  for (let t = 0; t <= end; t += STEP_MS) {
    if (state === 'open' && t - openedAt >= cooldownMs) {
      state = 'half_open';
      halfOpenAt = t;
      streak = 0;
      nextProbeAt = t; // 进半开的这个 tick 就发第一个探测
      timeline.push({ at: t, event: 'half_open', trigger: 'independent_timer', cooldownMs });
    }
    if (state === 'half_open' && t >= nextProbeAt) {
      probes += 1;
      const ok = healthyAt(sc, t);
      actions.push({ at: t, kind: 'probe', channel: 'timed', n: probes, ok });
      nextProbeAt = t + gapMs;
      if (ok) {
        streak += 1;
        if (streak >= need) {
          probePassAt = t;
          timeline.push({ at: t, event: 'probes_passed', consecutive: need });
          state = 'ramping';
          break;
        }
      } else {
        reopens += 1;
        state = 'open';
        openedAt = t;
        streak = 0;
        timeline.push({ at: t, event: 'open', reason: 'probe_failed', probeNo: probes });
      }
    }
  }
  return finishResult('timed', { timeline, actions, probes, reopens, halfOpenAt, probePassAt, ramp, need,
    params: { cooldownMs, gapMs } });
}

// 持续探测：独立探针从 t=0 起每 intervalMs 打一次；连续 need 个健康结果直接完成
// open -> half_open -> 通过（同一串探针既是触发也是确认），探针计数包含熔断期间的探测。
export function simulateContinuous(cls, overrides = {}) {
  const sc = cls.actual;
  const need = overrides.need ?? cls.need;
  const intervalMs = overrides.intervalMs ?? cls.continuous.intervalMs;
  const ramp = overrides.ramp ?? cls.ramp;
  const end = sc.readyMs + END_PADDING_MS + need * intervalMs + rampDurationMs(ramp);

  const timeline = [{ at: 0, event: 'open', trigger: 'failure_threshold' }];
  const actions = [];
  let probes = 0;
  let streak = 0;
  let halfOpenAt = null;
  let probePassAt = null;
  let nextProbeAt = 0;

  for (let t = 0; t <= end; t += STEP_MS) {
    if (t < nextProbeAt) continue;
    nextProbeAt = t + intervalMs;
    probes += 1;
    const ok = healthyAt(sc, t);
    actions.push({ at: t, kind: 'probe', channel: 'continuous', n: probes, ok });
    if (ok) {
      if (streak === 0) {
        // 赢的那串连续成功的第一个：独立探测在这里把状态推进入半开
        halfOpenAt = t;
        timeline.push({ at: t, event: 'half_open', trigger: 'external_probe' });
      }
      streak += 1;
      if (streak >= need) {
        probePassAt = t;
        timeline.push({ at: t, event: 'probes_passed', consecutive: need });
        break;
      }
    } else {
      if (streak > 0) {
        timeline.push({ at: t, event: 'open', reason: 'probe_failed', probeNo: probes });
      }
      streak = 0;
      halfOpenAt = null;
    }
  }
  return finishResult('continuous', { timeline, actions, probes, reopens: 0, halfOpenAt, probePassAt, ramp, need,
    params: { intervalMs } });
}

// 解析预测（干净一轮、无失败重开）：与仿真同一套时间口径，
// 用于和实测做两成误差校验；tick 量化只带来一档 STEP 的偏差。
export function predictTimed(cls) {
  const { readyMs } = cls.actual;
  const { cooldownMs: C, gapMs: g } = cls.timed;
  const need = cls.need;
  const firstAt = Math.max(C, readyMs); // 规划对齐时 C≈readyMs
  const recoveryMs = firstAt + (need - 1) * g;
  return { recoveryMs, probeRequests: need, rampMs: rampDurationMs(cls.ramp),
    fullRecoveryMs: recoveryMs + rampDurationMs(cls.ramp) };
}

export function predictContinuous(cls) {
  const { readyMs } = cls.actual;
  const I = cls.continuous.intervalMs;
  const need = cls.need;
  const firstHealthy = Math.ceil(readyMs / I) * I;
  const recoveryMs = firstHealthy + (need - 1) * I;
  const probeRequests = recoveryMs / I + 1; // t=0 那发也算
  return { recoveryMs, probeRequests, rampMs: rampDurationMs(cls.ramp),
    fullRecoveryMs: recoveryMs + rampDurationMs(cls.ramp) };
}

// 多指标选型：两个指标各自在两条路线之间做 min-max 归一（越快/越少越好），
// 再按故障类别的权重加权，总分低者胜。规则透明、确定性、可单测。
export function chooseStrategy(results, weights = { speed: 0.5, overhead: 0.5 }) {
  const entries = Object.entries(results);
  const speeds = entries.map(([, r]) => r.recoveryMs);
  const overheads = entries.map(([, r]) => r.probeRequests);
  const sMin = Math.min(...speeds); const sMax = Math.max(...speeds);
  const oMin = Math.min(...overheads); const oMax = Math.max(...overheads);
  const norm = (v, min, max) => (max === min ? 0 : (v - min) / (max - min));
  const scored = entries.map(([strategy, r]) => {
    const speedNorm = norm(r.recoveryMs, sMin, sMax);
    const overheadNorm = norm(r.probeRequests, oMin, oMax);
    const score = weights.speed * speedNorm + weights.overhead * overheadNorm;
    return { strategy, score: Number(score.toFixed(6)), speedNorm, overheadNorm };
  }).sort((a, b) => a.score - b.score || a.strategy.localeCompare(b.strategy));
  return { chosen: scored[0].strategy, scored };
}

// 稳健选型：名义指标用上面的加权评分；再把定时路线的冷却放在规划误差 ±20% 带里扫一遍，
// 若定时在最坏情况下突破该类恢复 SLO，而持续探测仍满足速度 SLO，则按故障类别权重改选持续探测
// （长依赖/阶段就绪类故障宁可多一路探针流量，也不能把恢复押在冷却对齐上）。
export function recommendForClass(cls, evaluated, sweep) {
  const scoreChoice = evaluated.choice.chosen;
  const slo = cls.slo ?? { maxRecoveryMs: Infinity, maxProbes: Infinity };
  const timedWorst = sweep.reduce((w, s) => ({
    recoveryMs: Math.max(w.recoveryMs, s.recoveryMs),
    probeRequests: Math.max(w.probeRequests, s.probeRequests),
  }), { recoveryMs: 0, probeRequests: 0 });
  const continuous = evaluated.continuous;
  const timedAlignmentRisky = timedWorst.recoveryMs > slo.maxRecoveryMs;
  const continuousMeetsSpeed = continuous.recoveryMs <= slo.maxRecoveryMs;
  if (timedAlignmentRisky && continuousMeetsSpeed && cls.weights.speed >= cls.weights.overhead) {
    return {
      chosen: 'continuous',
      basis: 'robust_slo',
      reason: `定时冷却在 ±20% 误差带内最坏恢复 ${timedWorst.recoveryMs}ms 超过 SLO ${slo.maxRecoveryMs}ms；`
        + `持续探测 ${continuous.recoveryMs}ms 仍满足速度 SLO（探针 ${continuous.probeRequests} 次 vs 预算 ${slo.maxProbes}）`,
      timedWorst,
      scoreChoice,
    };
  }
  return {
    chosen: scoreChoice,
    basis: 'weighted_metrics',
    reason: `两条路线名义指标加权得分最低者胜出；定时在 ±20% 误差带内最坏恢复 ${timedWorst.recoveryMs}ms 未破 SLO ${slo.maxRecoveryMs}ms`,
    timedWorst,
    scoreChoice,
  };
}

// 同一条故障串重放两次，迁移日志与指标必须逐字段相同
export function replayDeterministic(run) {
  const a = run();
  const b = run();
  const pa = JSON.stringify({ timeline: a.timeline, actions: a.actions, recoveryMs: a.recoveryMs,
    probeRequests: a.probeRequests, reopens: a.reopens, rampedAt: a.rampedAt });
  const pb = JSON.stringify({ timeline: b.timeline, actions: b.actions, recoveryMs: b.recoveryMs,
    probeRequests: b.probeRequests, reopens: b.reopens, rampedAt: b.rampedAt });
  return { deterministic: pa === pb, first: a, second: b };
}

// 单个故障类的完整评估：两条路线各跑一次（并双放校验确定性），
// 三个决定（触发时机 / 试探次数 / 放量节奏）的预测-实测误差都在两成内。
export function evaluateClass(key) {
  const cls = FAULT_CLASSES[key];
  if (!cls) throw new Error(`未知故障类别: ${key}`);

  const timedRun = replayDeterministic(() => simulateTimed(cls));
  const continuousRun = replayDeterministic(() => simulateContinuous(cls));
  const timed = timedRun.first;
  const continuous = continuousRun.first;
  const prediction = { timed: predictTimed(cls), continuous: predictContinuous(cls) };

  const choice = chooseStrategy(
    { timed, continuous },
    cls.weights,
  );
  const sweep = sweepTimedCooldown(key);
  const recommendation = recommendForClass(cls, { choice, timed, continuous }, sweep);

  // 三个小决定的两成校验（对被选中的路线；两条路线的预测也一并校验）
  const decisionChecks = {
    triggerTiming: {
      timed: withinTolerance(prediction.timed.recoveryMs, timed.recoveryMs, 0.2),
      continuous: withinTolerance(prediction.continuous.recoveryMs, continuous.recoveryMs, 0.2),
    },
    probeCount: {
      timed: withinTolerance(prediction.timed.probeRequests, timed.probeRequests, 0.2),
      continuous: withinTolerance(prediction.continuous.probeRequests, continuous.probeRequests, 0.2),
    },
    rampPace: {
      timed: withinTolerance(prediction.timed.rampMs, timed.rampMs, 0.2) || timed.rampMs === 0,
      continuous: withinTolerance(prediction.continuous.rampMs, continuous.rampMs, 0.2) || continuous.rampMs === 0,
    },
    replayDeterministic: timedRun.deterministic && continuousRun.deterministic,
  };
  const toleranceOk = Object.values(decisionChecks.triggerTiming).every(Boolean)
    && Object.values(decisionChecks.probeCount).every(Boolean)
    && Object.values(decisionChecks.rampPace).every(Boolean);

  return {
    key, label: cls.label, cls,
    timed: summarize(timed),
    continuous: summarize(continuous),
    prediction,
    choice,
    sweep,
    recommendation,
    decisionChecks,
    ok: toleranceOk && decisionChecks.replayDeterministic,
  };
}

function summarize(r) {
  return {
    strategy: r.strategy,
    recoveryMs: r.recoveryMs,
    fullRecoveryMs: r.fullRecoveryMs,
    probeRequests: r.probeRequests,
    reopens: r.reopens,
    halfOpenAt: r.halfOpenAt,
    probePassAt: r.probePassAt,
    rampMs: r.rampMs,
    timeline: r.timeline,
    actions: r.actions,
  };
}

// 冷却偏差扫掠：规划冷却在 ±20% 估计误差带内时，定时路线的恢复速度与探测开销
// 如何变化——量化“定时器可能探不到”的代价。
export function sweepTimedCooldown(key, factors = [0.8, 1, 1.2]) {
  const cls = FAULT_CLASSES[key];
  return factors.map((f) => {
    const cooldownMs = Math.round(cls.timed.cooldownMs * f / STEP_MS) * STEP_MS;
    const r = simulateTimed(cls, { cooldownMs });
    return { factor: f, cooldownMs, recoveryMs: r.recoveryMs, probeRequests: r.probeRequests, reopens: r.reopens };
  });
}

export function runAcceptance(keys = Object.keys(FAULT_CLASSES)) {
  const classes = keys.map(evaluateClass);
  const checks = {
    allToleranceWithin20Pct: classes.every((c) => c.ok),
    allReplayDeterministic: classes.every((c) => c.decisionChecks.replayDeterministic),
    everyClassHasChoice: classes.every((c) => ['timed', 'continuous'].includes(c.choice.chosen)),
  };
  return { ok: Object.values(checks).every(Boolean), checks, classes };
}

// 纯文本对照表，给 demo / 日志 / 评审直接看
export const STRATEGY_LABEL = { timed: '定时试探', continuous: '持续探测' };

export function formatReport(acceptance) {
  const lines = [];
  lines.push('熔断恢复触发路线对照（同一故障串，确定性重放）：定时试探 vs 持续探测');
  lines.push('='.repeat(78));
  for (const c of acceptance.classes) {
    lines.push(`\n[${c.key}] ${c.label}`);
    lines.push(`  真正就绪时刻 readyMs=${c.cls.actual.readyMs}ms（服务端 ${c.cls.actual.serverReadyMs}ms），连续成功门槛 need=${c.cls.need}`);
    lines.push('  路线          恢复ms   全恢复ms  探测次数  重开次数  预测恢复ms  预测探测');
    for (const s of ['timed', 'continuous']) {
      const r = c[s]; const p = c.prediction[s];
      lines.push(`  ${STRATEGY_LABEL[s].padEnd(10)} ${String(r.recoveryMs).padStart(7)} ${String(r.fullRecoveryMs).padStart(9)} `
        + `${String(r.probeRequests).padStart(7)} ${String(r.reopens).padStart(8)} `
        + `${String(p.recoveryMs).padStart(10)} ${String(p.probeRequests).padStart(8)}`);
    }
    lines.push(`  指标加权选型 -> ${STRATEGY_LABEL[c.choice.chosen]}  (得分 ${c.choice.scored.map((x) => `${STRATEGY_LABEL[x.strategy]}=${x.score}`).join(', ')})`);
    lines.push(`  按类推荐     -> ${STRATEGY_LABEL[c.recommendation.chosen]}（${c.recommendation.basis}）：${c.recommendation.reason}`);
    lines.push(`  两成误差校验: 触发=${JSON.stringify(c.decisionChecks.triggerTiming)} `
      + `次数=${JSON.stringify(c.decisionChecks.probeCount)} 节奏=${JSON.stringify(c.decisionChecks.rampPace)} `
      + `双放一致=${c.decisionChecks.replayDeterministic}`);
    const sweep = c.sweep;
    lines.push('  定时冷却 ±20% 扫掠: ' + sweep.map((s) => `×${s.factor}(C=${s.cooldownMs})->恢复${s.recoveryMs}/探测${s.probeRequests}/重开${s.reopens}`).join(' ; '));
  }
  lines.push('\n' + '='.repeat(78));
  lines.push(`验收: ${acceptance.ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(acceptance.checks)}`);
  return lines.join('\n');
}

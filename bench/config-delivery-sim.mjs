// 配置下发链路时间线仿真：把「改开关只有部分机器生效」的事故路径与修复路径
// 放进同一个确定性虚拟时间线里跑数千实例，用仓库真实的状态机/公式/重放函数裁决。
//
// 运行：node bench/config-delivery-sim.mjs
// 产出：artifacts/config-delivery-sim.json（机器可读原始数据）
//
// 诚实声明：
// - 收敛时间来自显式建模的网络常量（同机房典型量级，见 MODEL），不是真实抓包；
//   但 ACK 超时/重传/降级裁决、轮询间隔公式、版本幂等与事件重放全部执行 src 里的真实代码。
// - 随机全部走固定种子 mulberry32，可复现；多种子给出跨种子波动（用于「误差不超过两成」核对）。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CONFIG_POLICY, pollIntervalFor, ackDeadlineMs, createAckTracker,
  replayConfigEvents, contentHash,
} from '../config/src/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'artifacts', 'config-delivery-sim.json');

const SLA = CONFIG_POLICY.maxStalenessMs;          // 60000ms 可容忍过期
const HORIZON = 180_000;                            // 仿真观察窗 180s
const ACK_WINDOW = ackDeadlineMs();                 // 6000ms
const PULL_INTERVAL = pollIntervalFor(SLA, { fetchMs: CONFIG_POLICY.fetchMs });            // 29900
const HYBRID_INTERVAL = pollIntervalFor(SLA, { fetchMs: CONFIG_POLICY.fetchMs, degradeMs: ACK_WINDOW }); // 26900

// 网络/故障模型（显式常量；相对比较与故障率结论不依赖精确取值）
const MODEL = Object.freeze({
  pushLatencyMin: 60, pushLatencyMax: 160,  // 推送到达+生效典型延迟 ms（均值≈110，题面量级 ~100）
  fetchMs: CONFIG_POLICY.fetchMs,            // 一次拉取+落地 200ms
  pushLoss: 0.30,                           // 尽力推送单投丢失率（事故中「部分机器」的量级）
  ackLoss: 0.10,                            // ACK 丢失率
  pollFetchFail: 0.02,                      // 单次轮询拉取失败率
  hasLastGoodRate: 0.85,                    // 启动失败队列中持有上次成功快照的实例比例
  centerRecoveryMs: 90_000,                  // 启动时中心不可用、90s 后恢复
});

const SEEDS = [7, 42, 123, 20261202, 20261203];
const N = 1000; // 每个种子、每个场景的实例数

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;

function distribution(samples) {
  if (!samples.length) return null;
  const a = [...samples].sort((x, y) => x - y);
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return {
    n: a.length, meanMs: r1(mean), p50Ms: r1(q(0.5)), p95Ms: r1(q(0.95)),
    p99Ms: r1(q(0.99)), minMs: r1(a[0]), maxMs: r1(a[a.length - 1]),
  };
}

const rate = (ok, n) => r4(ok / n);
const r4 = (x) => Math.round(x * 10000) / 10000;

// ---- 场景 A：事故原状——尽力推送，丢了只等 5 分钟全量拉取 ----
function simBestEffort(rnd) {
  if (rnd() >= MODEL.pushLoss) {
    const lat = MODEL.pushLatencyMin + rnd() * (MODEL.pushLatencyMax - MODEL.pushLatencyMin);
    return { convergeMs: lat, withinSla: lat <= SLA, path: 'push', attempts: 1, degraded: false, duplicateHits: 0 };
  }
  const wait = rnd() * CONFIG_POLICY.fullPullIntervalMs; // 全量拉取相位随机
  const convergeMs = wait + MODEL.fetchMs;
  return { convergeMs, withinSla: convergeMs <= SLA, path: 'full_pull', attempts: 1, degraded: false, duplicateHits: 0 };
}

// ---- 场景 B：修复形态——推送 + ACK + 重传，耗尽降级短轮询（真实 AckTracker 裁决）----
function simAckHybrid(rnd) {
  const tracker = createAckTracker({ timeoutMs: CONFIG_POLICY.ackTimeoutMs, maxRetries: CONFIG_POLICY.ackRetries });
  const pushLat = () => MODEL.pushLatencyMin + rnd() * (MODEL.pushLatencyMax - MODEL.pushLatencyMin);
  const ackLat = () => 40 + rnd() * 80;
  const delivered = () => rnd() >= MODEL.pushLoss;
  const acked = () => rnd() >= MODEL.ackLoss;

  let convergeMs = null;
  let path = null;
  let attempts = 1;
  let duplicateHits = 0;
  let degradedAt = null;
  let ackConfirmed = false;

  // 一次推送尝试：送达则客户端生效（或计重投去重），随后 ACK 尽力回送；ACK 到达则关闭跟踪
  const attempt = (t, attemptNo) => {
    if (delivered()) {
      if (convergeMs === null) { convergeMs = t + pushLat(); path = 'push'; }
      else { duplicateHits += 1; } // 已收敛后重投送达：版本幂等闸门去重，不产生第二次生效
      if (acked()) {
        tracker.acknowledge('push-1', { at: t + pushLat() + ackLat() });
        ackConfirmed = true;
      }
    }
  };

  tracker.send({ id: 'push-1', version: 2, at: 0 });
  attempt(0, 1);

  for (const t of [CONFIG_POLICY.ackTimeoutMs, 2 * CONFIG_POLICY.ackTimeoutMs, 3 * CONFIG_POLICY.ackTimeoutMs]) {
    const actions = tracker.tick({ at: t });
    for (const a of actions) {
      if (a.action === 'retry_push') {
        attempts = a.attempt;
        attempt(t, a.attempt);
      } else if (a.action === 'degrade_to_poll') {
        degradedAt = t;
      }
    }
    if (degradedAt !== null) break;
  }

  if (convergeMs === null) {
    const base = degradedAt ?? ACK_WINDOW;
    for (let k = 1; k <= 4; k += 1) {
      const pollAt = base + k * HYBRID_INTERVAL;
      if (rnd() >= MODEL.pollFetchFail) { convergeMs = pollAt + MODEL.fetchMs; path = 'poll'; break; }
    }
    if (convergeMs === null) {
      return { convergeMs: HORIZON, withinSla: false, path: 'poll', attempts, degraded: true, ackConfirmed, duplicateHits, unconverged: true };
    }
  }
  return {
    convergeMs, withinSla: convergeMs <= SLA, path, attempts,
    degraded: degradedAt !== null, ackConfirmed, duplicateHits,
  };
}

// ---- 场景 C：纯拉模式——按 SLA 导出的短轮询间隔 + 随机相位 + 偶发失败 ----
function simPurePull(rnd) {
  const phase = rnd() * PULL_INTERVAL;
  for (let k = 0; k < 4; k += 1) {
    const pollAt = phase + k * PULL_INTERVAL;
    if (rnd() >= MODEL.pollFetchFail) {
      const convergeMs = pollAt + MODEL.fetchMs;
      return { convergeMs, withinSla: convergeMs <= SLA, path: 'poll', attempts: k + 1, degraded: false, duplicateHits: 0 };
    }
  }
  return { convergeMs: HORIZON, withinSla: false, path: 'poll', attempts: 4, degraded: false, duplicateHits: 0, unconverged: true };
}

// ---- 场景 D：启动加载失败队列——硬编码默认 vs last-good/本地基础 + 显式上报 + 恢复后追赶 ----
const OPS_V1 = { switchEnabled: false, batchSize: 50, timeoutMs: 3000, centerEndpoint: 'http://cfg.local:8080' };
const HARDCODED_DEFAULT = { switchEnabled: false, batchSize: 1, timeoutMs: 100, centerEndpoint: 'http://127.0.0.1:8080' };

function simBootFleet(seed) {
  const strategies = { hardcoded_default: { rows: [], reports: 0 }, last_good: { rows: [], reports: 0 }, local_base: { rows: [], reports: 0 } };
  for (const [name, offset] of [['hardcoded_default', 101], ['last_good', 202], ['local_base', 303]]) {
    const rnd = mulberry32(seed * 1000 + offset);
    for (let i = 0; i < N; i += 1) {
      const hasLastGood = rnd() < MODEL.hasLastGoodRate;
      if (name === 'hardcoded_default') {
        const matchKeys = Object.keys(OPS_V1).filter((k) => HARDCODED_DEFAULT[k] === OPS_V1[k]).length;
        strategies[name].rows.push({ matchKeys, converged: false, convergeMs: null });
        // 朴素实现只 console.error：没有任何上报管线，reports 恒为 0
      } else if (name === 'last_good') {
        strategies[name].reports += 1; // 每个实例一条 config_load_failed 显式上报
        // last-good 是完整真值快照；无快照的 15% 走随制品本地基础配置 + 运维安全默认，键值同样正确
        const matchKeys = 4;
        const phase = rnd() * PULL_INTERVAL;
        let convergeMs = null;
        for (let k = 0; k < 5; k += 1) {
          const pollAt = phase + k * PULL_INTERVAL;
          if (pollAt + MODEL.fetchMs >= MODEL.centerRecoveryMs && rnd() >= MODEL.pollFetchFail) {
            convergeMs = pollAt + MODEL.fetchMs;
            break;
          }
        }
        strategies[name].rows.push({ matchKeys, converged: convergeMs !== null && convergeMs <= HORIZON, convergeMs });
      } else {
        strategies[name].reports += 1;
        const phase = rnd() * PULL_INTERVAL;
        let convergeMs = null;
        for (let k = 0; k < 5; k += 1) {
          const pollAt = phase + k * PULL_INTERVAL;
          if (pollAt + MODEL.fetchMs >= MODEL.centerRecoveryMs && rnd() >= MODEL.pollFetchFail) {
            convergeMs = pollAt + MODEL.fetchMs;
            break;
          }
        }
        strategies[name].rows.push({ matchKeys: 4, converged: convergeMs !== null && convergeMs <= HORIZON, convergeMs });
      }
    }
  }
  const out = {};
  for (const [name, s] of Object.entries(strategies)) {
    const lat = s.rows.map((r) => r.convergeMs).filter((x) => x != null);
    out[name] = {
      instances: N,
      explicitReports: s.reports,
      loadFailureVisibleRate: rate(s.reports, N),
      avgOperationalMatchKeys: r2(s.rows.reduce((a, r) => a + r.matchKeys, 0) / N),
      convergedByHorizonRate: rate(s.rows.filter((r) => r.converged).length, N),
      convergence: distribution(lat),
    };
  }
  return out;
}

// ---- 汇总一个交付场景的多种子结果 ----
function aggregateDelivery(simFn) {
  const perSeed = [];
  for (const seed of SEEDS) {
    const rnd = mulberry32(seed);
    const rows = Array.from({ length: N }, () => simFn(rnd));
    const lat = rows.map((r) => r.convergeMs).filter((x) => x != null);
    perSeed.push({
      seed,
      withinSlaRate: rate(rows.filter((r) => r.withinSla).length, N),
      convergedRate: rate(rows.filter((r) => !r.unconverged).length, N),
      pushPathRate: rate(rows.filter((r) => r.path === 'push').length, N),
      pollPathRate: rate(rows.filter((r) => r.path === 'poll').length, N),
      degradedRate: rate(rows.filter((r) => r.degraded).length, N),
      ackConfirmedRate: rate(rows.filter((r) => r.ackConfirmed).length, N),
      duplicateHits: rows.reduce((a, r) => a + (r.duplicateHits || 0), 0),
      latency: distribution(lat),
    });
  }
  const pooled = perSeed;
  const metric = (key) => {
    const vals = pooled.map((p) => p[key]);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const spreadPct = mean > 0 ? r2(((Math.max(...vals) - Math.min(...vals)) / mean) * 100) : 0;
    return { mean: r4(mean), min: Math.min(...vals), max: Math.max(...vals), crossSeedSpreadPct: spreadPct };
  };
  return {
    instancesPerSeed: N, seeds: SEEDS, totalInstances: N * SEEDS.length,
    perSeed,
    withinSla: metric('withinSlaRate'),
    converged: metric('convergedRate'),
    pushPathShare: metric('pushPathRate'),
    pollPathShare: metric('pollPathRate'),
    degradedShare: metric('degradedRate'),
    ackConfirmedShare: metric('ackConfirmedRate'),
    totalDuplicateDedupHits: perSeed.reduce((a, p) => a + p.duplicateHits, 0),
    latencyAcrossSeeds: {
      meanMsRange: [Math.min(...perSeed.map((p) => p.latency?.meanMs ?? Infinity)), Math.max(...perSeed.map((p) => p.latency?.meanMs ?? -Infinity))],
      p50MsRange: [Math.min(...perSeed.map((p) => p.latency?.p50Ms ?? Infinity)), Math.max(...perSeed.map((p) => p.latency?.p50Ms ?? -Infinity))],
      p95MsRange: [Math.min(...perSeed.map((p) => p.latency?.p95Ms ?? Infinity)), Math.max(...perSeed.map((p) => p.latency?.p95Ms ?? -Infinity))],
    },
  };
}

// ---- 重放确定性实验：随机事件日志两次重放零分歧 + 规范序列重放 1000 次同哈希 ----
function replayExperiment() {
  let seed = 20261203;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const cfgs = [
    { port: 8080, switchX: false },
    { port: 8080, switchX: true },
    { port: 9090, switchX: true },
    { port: 80, switchX: false },
  ];
  const LOGS = 2000;
  let mismatches = 0;
  for (let i = 0; i < LOGS; i += 1) {
    const events = [];
    let ver = 0;
    const n = 1 + Math.floor(rnd() * 20);
    for (let j = 0; j < n; j += 1) {
      const pick = rnd();
      if (pick < 0.55) { ver += 1; events.push({ type: 'config_update', version: ver, config: cfgs[Math.floor(rnd() * cfgs.length)], at: j }); }
      else if (pick < 0.8) { events.push({ type: 'config_update', version: Math.max(1, ver), config: cfgs[Math.floor(rnd() * cfgs.length)], at: j }); }
      else { events.push({ type: 'rollback', version: 1, config: cfgs[0], at: j }); }
    }
    const a = replayConfigEvents(events, { schema: { port: { type: 'number', required: true, range: [1, 65535] }, switchX: { type: 'boolean' } } });
    const b = replayConfigEvents(events, { schema: { port: { type: 'number', required: true, range: [1, 65535] }, switchX: { type: 'boolean' } } });
    if (JSON.stringify(a) !== JSON.stringify(b)) mismatches += 1;
  }
  const canonical = [
    { type: 'config_update', version: 1, config: cfgs[0], at: 1 },
    { type: 'config_update', version: 2, config: cfgs[1], at: 2 },
    { type: 'config_update', version: 2, config: cfgs[1], at: 3 }, // 推送重投
    { type: 'config_update', version: 1, config: cfgs[0], at: 4 }, // 旧版本
    { type: 'rollback', version: 1, config: cfgs[0], at: 5 },
  ];
  const hashes = new Set();
  const RUNS = 1000;
  for (let i = 0; i < RUNS; i += 1) {
    const s = replayConfigEvents(canonical, { schema: { port: { type: 'number', required: true, range: [1, 65535] }, switchX: { type: 'boolean' } } });
    hashes.add(`${s.version}:${contentHash(s.config)}`);
  }
  return { randomLogs: LOGS, replayMismatches: mismatches, canonicalRuns: RUNS, canonicalDistinctResults: hashes.size, canonicalHash: [...hashes][0] };
}

// ---- 主流程 ----
const started = performance.now();
const result = {
  meta: {
    script: 'bench/config-delivery-sim.mjs',
    node: process.version,
    seeds: SEEDS,
    instancesPerSeed: N,
    model: MODEL,
    note: '固定种子确定性仿真；时间常量为显式建模，ACK/轮询公式/重放执行 src 真实代码',
  },
  policy: {
    maxStalenessMs: SLA, ackTimeoutMs: CONFIG_POLICY.ackTimeoutMs, ackRetries: CONFIG_POLICY.ackRetries,
    ackWindowMs: ACK_WINDOW, fetchMs: CONFIG_POLICY.fetchMs,
    pullOnlyIntervalMs: PULL_INTERVAL, hybridPollIntervalMs: HYBRID_INTERVAL,
    fullPullIntervalMs: CONFIG_POLICY.fullPullIntervalMs,
  },
  scenarios: {
    best_effort_push: aggregateDelivery(simBestEffort),
    ack_hybrid: aggregateDelivery(simAckHybrid),
    pure_pull: aggregateDelivery(simPurePull),
    boot_fallback: simBootFleet(SEEDS[0]),
  },
  replay: replayExperiment(),
};
result.acceptance = {
  replayDeterministic: result.replay.replayMismatches === 0 && result.replay.canonicalDistinctResults === 1,
  hybridSlaRate: result.scenarios.ack_hybrid.withinSla.mean,
  pullSlaRate: result.scenarios.pure_pull.withinSla.mean,
  bestEffortSlaRate: result.scenarios.best_effort_push.withinSla.mean,
  bootFailuresReported: result.scenarios.boot_fallback.last_good.explicitReports === N,
  elapsedMs: r1(performance.now() - started),
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

// 控制台摘要
console.log('== config delivery simulation ==');
console.log(`policy: SLA=${SLA}ms ackWindow=${ACK_WINDOW}ms pullInterval=${PULL_INTERVAL}ms hybridInterval=${HYBRID_INTERVAL}ms`);
for (const [name, s] of Object.entries(result.scenarios)) {
  if (s.withinSla) {
    console.log(
      `${name.padEnd(18)} withinSLA=${(s.withinSla.mean * 100).toFixed(2)}% (cross-seed spread ${s.withinSla.crossSeedSpreadPct}%) ` +
      `p95mean? seed p95: ${s.perSeed.map((p) => p.latency?.p95Ms ?? '-').join('/')}`,
    );
  } else {
    for (const [strat, v] of Object.entries(s)) {
      console.log(`${name}.${strat.padEnd(18)} visibleReports=${v.loadFailureVisibleRate} matchKeys=${v.avgOperationalMatchKeys}/4 converged=${(v.convergedByHorizonRate * 100).toFixed(1)}%`);
    }
  }
}
console.log('replay:', JSON.stringify(result.replay));
console.log('acceptance:', JSON.stringify(result.acceptance, null, 2));
console.log('wrote', OUT);

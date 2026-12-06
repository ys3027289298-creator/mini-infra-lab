// 订单重放双发货事故的确定性端到端场景引擎。
//
// 把题目整条事故链编成固定种子、固定虚拟时间轴的脚本，一次性产出核验数据：
//   1. naive 旧链路（短 TTL=100、无续约、获取后不再检查、裸账本册）：
//      A 处理 260ms 超过 TTL，t=130 重放落到 B 并抢锁，A 在 t=260 仍写、
//      B 在 t=390 写 → 发货 2 单、扣库 2 次（事故复现，重叠窗口 130ms）。
//   2. TTL 标定：200 个确定性样本（197 常规 + 2 健康长尾 + 1 个 9000ms 卡死
//      请求），p99=420，余量 105 → TTL=525 = p99+M；max=9000 不参与定值。
//      只调 TTL 不做续约：注入 600ms 长尾仍重叠双发（说明续约/放弃不可少）。
//   3. 全硬化链路：TTL=525、续约间隔 175=TTL/3、退避 43、1+2 次尝试；
//      A 的续约三轮全部 store_unavailable → 会话在 t≈265 主动 abort 并释放
//      双锁，A 的三个提交写全部被写闸门拒绝（0 写入）；时钟偏差 +200ms 的
//      节点与未对时节点在加锁前被拒；B 正常续约两次后提交，发货 1 单、
//      库存 10→9、WMS 出库 1 条；A 的旧令牌迟到写被 fencing 拒（stale_fence）；
//      C 用新代际令牌重放同一订单，三道写全部命中幂等键 duplicate。
//   4. 时钟比例扫掠（确定性蒙特卡洛）+ AB-BA 加锁顺序对照 + 乱序键扫掠。
//
// 本文件不读墙钟、不读文件、不发网络；bench CLI 负责写 JSON，
// test/shipment-scenario.test.mjs 与 test/bench-conformance.test.mjs 纳入 node --test。

import { createLease } from './lease.mjs';
import { createFencedLeaseStore, createPlainLedger } from './fence.mjs';
import { createShipmentChain, orderLockKey, stockLockKey } from './shipment.mjs';
import { createOrderedLockEntry, simulateLockContention } from './ordering.mjs';
import { createClockGuard } from './clock.mjs';
import {
  CLOCK_OVERLAP_BUDGET,
  CLOCK_SKEW_RATIO,
  RENEW_MAX_ATTEMPTS,
  TTL_MARGIN_RATIO,
  mulberry32,
  planLeaseTtl,
  renewIntervalMs,
  retryBackoffMs,
  skewLimitForBudget,
  measureClockOverlap,
  withinTolerance,
} from './policy.mjs';

export const SCENARIO_SEED = 20261207;

export const STORY = Object.freeze({
  orderId: 'ORD-20261207-0001',
  sku: 'SKU-42',
  initialStock: 10,
  qty: 1,
  naiveTtlMs: 100, // 事故时的短租约
  naiveProcessMs: 260, // 典型发货管道耗时（p99 样本内的常规偏慢值）
  replayAtMs: 130, // 重放事件落到 B 的时刻（> naiveTtl）
  aWriteAtMs: 260, // A 处理完并写入的时刻（此时 B 已持锁）
  bWriteAtMs: 390, // B 从头处理 260ms 后写入
  ttlOnlyTailMs: 600, // 只标定 TTL 仍兜不住的长尾（介于健康长尾与卡死之间）
  clockResidualSigmaMs: 6, // 周期对时后残余时钟误差模型 σ
  tickMs: 5, // 时间轴泵步进
});

// ---------------------------------------------------------------------------
// 确定性处理耗时样本
// ---------------------------------------------------------------------------

export function buildPipelineSamples() {
  const rnd = mulberry32(SCENARIO_SEED);
  const samples = [];
  for (let i = 0; i < 197; i += 1) {
    samples.push(90 + Math.floor(rnd() * 150)); // 90..239ms 常规
  }
  samples.push(420, 460); // p99 邻域的健康长尾
  samples.push(9000); // 一个卡死的请求（最大值；按它定值租约会长到不可用）
  return samples;
}

// 三条盯住参数的标定结果（场景与 conformance 测试共用）。
export function buildLeasePolicy() {
  const samplesMs = buildPipelineSamples();
  const plan = planLeaseTtl({ samplesMs, marginRatio: TTL_MARGIN_RATIO });
  const ttlMs = plan.ttlMs;
  const intervalMs = renewIntervalMs(ttlMs);
  const backoffMs = retryBackoffMs(intervalMs);
  const clock = skewLimitForBudget({
    ttlMs,
    sigmaMs: STORY.clockResidualSigmaMs,
    pOverlap: CLOCK_OVERLAP_BUDGET,
  });
  return { samplesMs, plan, ttlMs, intervalMs, backoffMs, clock };
}

function compactSessionEvents(session) {
  return session.events.map((e) => ({
    at: e.at,
    type: e.type,
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.attempt ? { attempt: e.attempt } : {}),
    ...(e.key ? { key: e.key } : {}),
    ...(e.label ? { label: e.label } : {}),
    ...(e.status ? { status: e.status } : {}),
  }));
}

// ---------------------------------------------------------------------------
// 世界 1：naive 旧链路 —— 复现「同一订单发两次」
// ---------------------------------------------------------------------------

export function runNaiveIncident() {
  const { orderId, sku, initialStock, qty, naiveTtlMs, replayAtMs, aWriteAtMs, bWriteAtMs } = STORY;
  const lease = createLease({ now: () => t, ttlMs: naiveTtlMs });
  const ledger = createPlainLedger();
  const stock = new Map([[sku, initialStock]]);
  let t = 0;
  const trace = [];
  const rec = (e) => trace.push({ world: 'naive', ...e });

  // t=0：节点 A 拿到订单锁（旧实现默认 TTL=100，且处理期间没有续约）。
  t = 0;
  const aAcq = lease.acquire(`order:${orderId}`, 'node-A');
  rec({ t: 0, kind: 'acquire', node: 'node-A', key: `order:${orderId}`, ok: aAcq.ok, expiresAt: aAcq.expiresAt });

  // 时钟走到租约到期点（旧实现没有后台续期/到期事件，只有下一次 acquire 才判定）。
  t = naiveTtlMs;
  rec({ t, kind: 'lease_expires', key: `order:${orderId}`, holderView: lease.holder(`order:${orderId}`) });

  // t=replayAt：MQ 至少一次重投，节点 B 处理同一订单；store 判定 A 的租约已过期。
  t = replayAtMs;
  const bAcq = lease.acquire(`order:${orderId}`, 'node-B');
  rec({ t, kind: 'acquire', node: 'node-B', key: `order:${orderId}`, ok: bAcq.ok, reason: bAcq.reason ?? 'preempted', expiresAt: bAcq.expiresAt });

  // A 不知道自己已失去锁（获取时检查一次，处理过程中不再检查），t=aWriteAt 继续写。
  t = aWriteAtMs;
  const aShip = ledger.append({ at: t, type: 'shipment', orderId, sku, qty, nodeId: 'node-A' });
  const aStock = ledger.append({ at: t, type: 'stock_deduct', orderId, sku, qty, nodeId: 'node-A' });
  const aWms = ledger.append({ at: t, type: 'wms_outbound', orderId, sku, qty, nodeId: 'node-A' });
  stock.set(sku, stock.get(sku) - qty);
  rec({ t, kind: 'write', node: 'node-A', stage: 'shipment', seq: aShip.entry.seq });
  rec({ t, kind: 'write', node: 'node-A', stage: 'stock', seq: aStock.entry.seq });
  rec({ t, kind: 'write', node: 'node-A', stage: 'wms', seq: aWms.entry.seq });

  // B 从头处理一遍，t=bWriteAt 写入；裸账本册不做 fencing/幂等，两边都成功。
  t = bWriteAtMs;
  const bShip = ledger.append({ at: t, type: 'shipment', orderId, sku, qty, nodeId: 'node-B' });
  const bStock = ledger.append({ at: t, type: 'stock_deduct', orderId, sku, qty, nodeId: 'node-B' });
  const bWms = ledger.append({ at: t, type: 'wms_outbound', orderId, sku, qty, nodeId: 'node-B' });
  stock.set(sku, stock.get(sku) - qty);
  rec({ t, kind: 'write', node: 'node-B', stage: 'shipment', seq: bShip.entry.seq });
  rec({ t, kind: 'write', node: 'node-B', stage: 'stock', seq: bStock.entry.seq });
  rec({ t, kind: 'write', node: 'node-B', stage: 'wms', seq: bWms.entry.seq });

  const shipments = ledger.entries.filter((e) => e.type === 'shipment').length;
  const stockDeductions = ledger.entries.filter((e) => e.type === 'stock_deduct').length;
  const wmsOutbound = ledger.entries.filter((e) => e.type === 'wms_outbound').length;
  // A 在 t=replayAt 之后仍在处理的时长 = 它丢失锁后继续干活的重叠窗口。
  const overlapMs = aWriteAtMs - replayAtMs;

  return {
    name: 'naive',
    ttlMs: naiveTtlMs,
    trace,
    shipments,
    stockDeductions,
    wmsOutbound,
    stockAfter: stock.get(sku),
    overlapMs,
    aAcquiredAt: 0,
    bAcquiredAt: replayAtMs,
    aWroteAt: aWriteAtMs,
    bWroteAt: bWriteAtMs,
    doubleShipped: shipments === 2,
  };
}

// ---------------------------------------------------------------------------
// 世界 2：只把 TTL 标定到 p99+M，但没有续约/放弃/闸门 —— 长尾仍会重叠
// ---------------------------------------------------------------------------

export function runTtlOnlyTailWorld(policy) {
  const { orderId, sku, qty, ttlOnlyTailMs } = STORY;
  const ttlMs = policy.ttlMs;
  const store = createFencedLeaseStore({ now: () => 0, ttlMs });
  const ledger = createPlainLedger();
  const trace = [];
  const rec = (e) => trace.push({ world: 'ttl-only', ...e });

  const a = store.acquire(`order:${orderId}`, 'node-A', { at: 0 });
  rec({ t: 0, kind: 'acquire', node: 'node-A', token: a.token, ttlMs });
  // A 处理一个 600ms 的长尾请求，期间没有续约（旧习惯：拿到锁就埋头处理）。
  ledger.append({ at: ttlOnlyTailMs, type: 'shipment', orderId, nodeId: 'node-A' });
  rec({ t: ttlOnlyTailMs, kind: 'write', node: 'node-A' });
  // TTL=525 在 t=525 到期；重放 B 在 t=560 抢锁。
  const bAt = 560;
  const b = store.acquire(`order:${orderId}`, 'node-B', { at: bAt });
  rec({ t: bAt, kind: 'acquire', node: 'node-B', token: b.token, preempted: b.ok });
  ledger.append({ at: bAt + STORY.naiveProcessMs, type: 'shipment', orderId, nodeId: 'node-B' });
  rec({ t: bAt + STORY.naiveProcessMs, kind: 'write', node: 'node-B' });

  const shipments = ledger.entries.filter((e) => e.type === 'shipment').length;
  return {
    name: 'ttl-only-tail',
    ttlMs,
    trace,
    shipments,
    overlapMs: ttlOnlyTailMs - bAt, // 40ms：A 写入时 B 已拿锁
    tokens: { a: a.token, b: b.token },
    stillDouble: shipments === 2,
  };
}

// ---------------------------------------------------------------------------
// 实验：TTL 覆盖扫掠（p99 标定 vs 最大值标定）
// ---------------------------------------------------------------------------

export function runTtlSweep(policy) {
  const rows = [];
  const candidates = [100, 200, 300, policy.plan.p99Ms, policy.ttlMs, policy.plan.maxMs];
  for (const ttl of candidates) {
    const exceeded = policy.samplesMs.filter((d) => d > ttl);
    rows.push({
      ttlMs: ttl,
      covered: policy.samplesMs.length - exceeded.length,
      total: policy.samplesMs.length,
      exceededCount: exceeded.length,
      exceededValues: exceeded.slice(0, 5),
      coverage: (policy.samplesMs.length - exceeded.length) / policy.samplesMs.length,
    });
  }
  const plannedRow = rows.find((r) => r.ttlMs === policy.ttlMs);
  const maxRow = rows.find((r) => r.ttlMs === policy.plan.maxMs);
  return {
    rows,
    plannedCoversAllButStuck: plannedRow.exceededCount === 1
      && plannedRow.exceededValues[0] === policy.plan.maxMs,
    maxBasedTtl: policy.plan.maxMs,
    maxBasedCoversAll: maxRow.exceededCount === 0,
    naiveTtlFailsTypical: STORY.naiveProcessMs > STORY.naiveTtlMs,
  };
}

// ---------------------------------------------------------------------------
// 实验：时钟偏差比例标定 + 蒙特卡洛尾部曲线 + 集群准入
// ---------------------------------------------------------------------------

export function runClockExperiment(policy) {
  const ratios = [0.02, 0.03, policy.clock.ratio, CLOCK_SKEW_RATIO, 0.08, 0.1, 0.15, 0.2];
  const sweep = ratios.map((ratio) => measureClockOverlap({
    ttlMs: policy.ttlMs,
    sigmaMs: STORY.clockResidualSigmaMs,
    ratio,
    trials: 40000,
    seed: SCENARIO_SEED + 7,
  })).map((m) => ({
    ratio: Number(m.ratio.toFixed(5)),
    boundMs: Number(m.boundMs.toFixed(2)),
    overlapProbability: Number(m.overlapProbability.toFixed(6)),
    exceed: m.exceed,
  }));

  // 集群对时结果（确定性脚本化偏差）：健康节点 max|offset| ∈ [2,22]，
  // 三个偏差节点 60/120/200。限值取预算反推值（≈23ms）。
  const fleetSkews = [
    { nodeId: 'node-A', skewMs: 6 },
    { nodeId: 'node-B', skewMs: 9 },
    { nodeId: 'node-C', skewMs: 12 },
    { nodeId: 'node-healthy-d', skewMs: 4 },
    { nodeId: 'clock-edge', skewMs: 18 },
    { nodeId: 'clock-edge2', skewMs: 22 },
    { nodeId: 'clock-warn', skewMs: 60 },
    { nodeId: 'clock-rogue', skewMs: STORY.rogueSkewMs ?? 200 },
    { nodeId: 'clock-bad', skewMs: 300 },
  ];
  const guard = createClockGuard({ now: () => 0, ttlMs: policy.ttlMs, maxSkewMs: policy.clock.limitMs });
  const admissions = fleetSkews.map((n) => {
    guard.recordSync(n.nodeId, { sourceMs: 0, nodeMs: n.skewMs, rttMs: 0 });
    return { nodeId: n.nodeId, ...guard.checkNode(n.nodeId) };
  });
  const refused = admissions.filter((a) => !a.fit).map((a) => ({ nodeId: a.nodeId, reason: a.reason, skewMs: a.skewMs, limitMs: a.limitMs }));
  const admitted = admissions.filter((a) => a.fit).map((a) => a.nodeId);
  return {
    sigmaMs: STORY.clockResidualSigmaMs,
    budget: CLOCK_OVERLAP_BUDGET,
    derived: {
      z: Number(policy.clock.z.toFixed(4)),
      limitMs: Number(policy.clock.limitMs.toFixed(2)),
      ratio: Number(policy.clock.ratio.toFixed(5)),
    },
    defaultRatio: CLOCK_SKEW_RATIO,
    defaultWithin20PctOfDerived: withinTolerance(CLOCK_SKEW_RATIO, policy.clock.ratio, 0.2),
    sweep,
    admissions: admissions.map((a) => ({ nodeId: a.nodeId, fit: a.fit, reason: a.reason, skewMs: a.skewMs })),
    refused,
    admitted,
    allRoguesRefused: refused.length === 3 && refused.every((r) => r.reason === 'clock_skew'),
    allHealthyAdmitted: admitted.length === 6,
  };
}

// ---------------------------------------------------------------------------
// 实验：加锁顺序 —— AB-BA 对照 + 随机乱序键扫掠
// ---------------------------------------------------------------------------

export function runOrderingExperiment() {
  const naive = simulateLockContention({ useOrderedEntry: false });
  const ordered = simulateLockContention({ useOrderedEntry: true });

  // 随机键集合扫掠：调用方以任意顺序传入，统一入口必须永远按码元升序加锁。
  const rnd = mulberry32(SCENARIO_SEED + 13);
  const pool = [];
  for (let i = 0; i < 12; i += 1) {
    pool.push(`order:O-${String(i).padStart(3, '0')}`);
    pool.push(`stock:SKU-${String(i + 1).padStart(2, '0')}`);
  }
  const store = createFencedLeaseStore({ now: () => 0, ttlMs: 100000 });
  const events = [];
  const entry = createOrderedLockEntry(store, { now: () => 0, onEvent: (e) => events.push(e) });
  let violations = 0;
  let sets = 0;
  for (let s = 0; s < 60; s += 1) {
    const n = 2 + Math.floor(rnd() * 5);
    const raw = [];
    for (let i = 0; i < n; i += 1) raw.push(pool[Math.floor(rnd() * pool.length)]);
    if (rnd() < 0.3) raw.push(raw[0]); // 偶尔重复键
    const shuffled = raw.sort(() => rnd() - 0.5); // 模拟调用方随意顺序
    const h = entry.acquire(shuffled, `sweep-${s}`);
    sets += 1;
    const acquireSeq = events.filter((e) => e.type === 'acquire' && e.owner === `sweep-${s}`).map((e) => e.key);
    const expected = [...new Set(shuffled)].map((k) => k.trim()).sort();
    if (JSON.stringify(acquireSeq) !== JSON.stringify(expected)) violations += 1;
    if (h.ok) h.release();
    events.length = 0;
  }
  return {
    abbaNaive: { completed: naive.completed, deadlocked: naive.deadlocked, cycle: naive.cycle, waitEdges: naive.waitEdges },
    abbaOrdered: { completed: ordered.completed, deadlocked: ordered.deadlocked, canonicalOrder: ordered.canonicalOrder },
    sweep: { sets, violations },
  };
}

// ---------------------------------------------------------------------------
// 世界 3：全硬化链路 —— 完整攻击串与最终不变量
// ---------------------------------------------------------------------------

export function runHardenedWorld(policy, clockExperiment) {
  const { orderId, sku, initialStock, qty, tickMs } = STORY;
  const clk = { t: 0 };
  const chain = createShipmentChain({
    now: () => clk.t,
    ttlMs: policy.ttlMs,
    renewInterval: policy.intervalMs,
    retryBackoff: policy.backoffMs,
    skewRatio: clockExperiment.derived.ratio,
    inventory: new Map([[sku, initialStock]]),
  });
  const trace = [];
  const rec = (e) => trace.push({ world: 'hardened', ...e });

  // 0) 全体节点与同一时间源对时并记录（含偏差节点）。
  chain.clockGuard.syncFleet([
    { nodeId: 'node-A', offsetMs: 6 },
    { nodeId: 'node-B', offsetMs: -9 },
    { nodeId: 'node-C', offsetMs: 12 },
    { nodeId: 'clock-rogue', offsetMs: 200 },
  ], { sourceMs: 0 });
  rec({ t: 0, kind: 'clock_sync', nodes: 4, limitMs: chain.clockGuard.limitMs });

  // 1) t=150：偏差超标节点与未对时节点试图参与 → 加锁前被拒。
  clk.t = 150;
  const rogueDeny = chain.beginAttempt({ orderId, nodeId: 'clock-rogue', at: 150 });
  const ghostDeny = chain.beginAttempt({ orderId, nodeId: 'node-ghost', at: 151 });
  rec({ t: 150, kind: 'admit_denied', node: 'clock-rogue', reason: rogueDeny.reason });
  rec({ t: 151, kind: 'admit_denied', node: 'node-ghost', reason: ghostDeny.reason });

  // 2) t=0：A 开始处理（时间轴从 0 开始泵），续约被脚本化为持续不可用：
  //    每轮 1 次正式 + 2 次重试都失败 → 会话主动 abort 并释放双锁。
  clk.t = 0;
  let renewCalls = 0;
  const faultRenew = ({ attempt }) => {
    renewCalls += 1;
    if (attempt <= RENEW_MAX_ATTEMPTS) {
      return { ok: false, reason: 'store_unavailable', attempt };
    }
    return { ok: true };
  };
  const aA = chain.beginAttempt({ orderId, sku, qty, nodeId: 'node-A', at: 0, renewCall: faultRenew });
  rec({ t: 0, kind: 'attempt_begin', node: 'node-A', keys: aA.keys, tokens: aA.tokens });

  const aGated = [];
  for (let t = 0; t <= 330; t += tickMs) {
    clk.t = t;
    aA.session.tick(t);
    // A 的管道在处理末尾才提交（先校验/处理，最后写）；提交时刻晚于 abort。
    if (t === 300) aGated.push(chain.writeStage(aA, 'stock', { at: t }));
    if (t === 305) aGated.push(chain.writeStage(aA, 'shipment', { at: t }));
    if (t === 310) aGated.push(chain.writeStage(aA, 'wms', { at: t }));
  }
  const aAbortEvent = aA.session.events.find((e) => e.type === 'abort');
  rec({
    t: aAbortEvent?.at ?? null, kind: 'session_abort', node: 'node-A',
    reason: aA.session.status === 'aborted' ? 'renew_failed' : null,
    renewCalls,
  });
  for (const w of aGated) rec({ t: 300, kind: 'write_gated', node: 'node-A', stage: w.stage, reason: w.reason });
  chain.finishAttempt(aA, { at: 320 });
  const locksReleasedAfterAbort = chain.store.holder(orderLockKey(orderId), { at: 330 }) === null
    && chain.store.holder(stockLockKey(sku), { at: 330 }) === null;
  rec({ t: 330, kind: 'locks_released', node: 'node-A', ok: locksReleasedAfterAbort });

  // 3) t=300：重放事件落到健康节点 B；A 已放弃并释放，B 经统一入口拿到双锁
  //    （输入顺序故意 stock 在前，入口排序为 order→stock）。
  const bB = chain.beginAttempt({
    orderId, sku, qty, nodeId: 'node-B', at: 300,
    rawKeys: [stockLockKey(sku), orderLockKey(orderId)],
  });
  rec({ t: 300, kind: 'attempt_begin', node: 'node-B', inputOrder: [stockLockKey(sku), orderLockKey(orderId)], keys: bB.keys, tokens: bB.tokens });
  const bWrites = [];
  const bRenewActions = [];
  for (let t = 300; t <= 700; t += tickMs) {
    clk.t = t;
    const r = bB.session.tick(t);
    bRenewActions.push(...r.actions.filter((a) => a.type === 'renew_ok'));
    if (t === 340) bWrites.push(chain.writeStage(bB, 'stock', { at: t }));
    if (t === 350) bWrites.push(chain.writeStage(bB, 'shipment', { at: t }));
    if (t === 360) bWrites.push(chain.writeStage(bB, 'wms', { at: t }));
  }
  chain.finishAttempt(bB, { at: 700 });
  for (const w of bWrites) rec({ t: 350, kind: 'write_committed', node: 'node-B', stage: w.stage, outcome: w.outcome });
  rec({ t: 700, kind: 'attempt_finish', node: 'node-B', renewOk: bRenewActions.length });

  // 4) t=500：旧节点 A 的「无视放弃的遗留写」直接打账本册，携带旧代际令牌 1/2
  //    （A 的令牌在 B 之前；B 的发货已用令牌 3 把 order 资源高水位推到 3）。
  const fenceRejects = [];
  const rogueOrder = chain.ledger.append({
    resourceKey: orderLockKey(orderId), token: aA.tokens[orderLockKey(orderId)],
    idemKey: 'legacy-ship-A', type: 'shipment', at: 500, nodeId: 'node-A-rogue',
  });
  if (!rogueOrder.ok) fenceRejects.push({ stage: 'shipment', reason: rogueOrder.reason, token: rogueOrder.token, highWater: rogueOrder.highWater });
  const rogueStock = chain.ledger.append({
    resourceKey: stockLockKey(sku), token: aA.tokens[stockLockKey(sku)],
    idemKey: 'legacy-deduct-A', type: 'stock_deduct', at: 501, nodeId: 'node-A-rogue',
  });
  if (!rogueStock.ok) fenceRejects.push({ stage: 'stock', reason: rogueStock.reason, token: rogueStock.token, highWater: rogueStock.highWater });
  rec({ t: 500, kind: 'fence_reject', count: fenceRejects.length, reasons: fenceRejects.map((r) => r.reason) });

  // 5) t=750：同一订单事件再次重放到 C（新锁代际）；fencing 放行新令牌，
  //    但业务幂等键已存在 → 三道写全部 duplicate，不产生第二单。
  const cC = chain.beginAttempt({ orderId, sku, qty, nodeId: 'node-C', at: 750 });
  rec({ t: 750, kind: 'attempt_begin', node: 'node-C', keys: cC.keys, tokens: cC.tokens });
  const cWrites = [
    chain.writeStage(cC, 'stock', { at: 780 }),
    chain.writeStage(cC, 'shipment', { at: 790 }),
    chain.writeStage(cC, 'wms', { at: 800 }),
  ];
  chain.finishAttempt(cC, { at: 850 });
  for (const w of cWrites) rec({ t: 790, kind: 'replay_write', node: 'node-C', stage: w.stage, outcome: w.outcome, reason: w.reason ?? null });

  return {
    trace,
    chain,
    shipments: chain.shipments.length,
    wmsOutbound: chain.wmsOutbound.length,
    stockAfter: chain.stockOf(sku),
    ledgerEntries: chain.ledger.entries.length,
    ledgerRejects: chain.ledger.rejects.map((r) => ({ reason: r.reason, resourceKey: r.resourceKey, idemKey: r.idemKey })),
    aStatus: aA.session.status,
    aGatedWrites: aGated.length,
    aGatedReasons: aGated.map((w) => w.reason),
    aCommittedWrites: aGated.filter((w) => w.ok).length,
    aAbortAt: aAbortEvent?.at ?? null,
    renewCalls,
    locksReleasedAfterAbort,
    clockDenied: [
      { nodeId: 'clock-rogue', reason: rogueDeny.reason },
      { nodeId: 'node-ghost', reason: ghostDeny.reason },
    ],
    bCommittedWrites: bWrites.filter((w) => w.ok).length,
    bRenewOkCount: bRenewActions.length,
    bWriteOutcomes: bWrites.map((w) => w.outcome),
    fenceRejects,
    cOutcomes: cWrites.map((w) => ({ stage: w.stage, outcome: w.outcome, reason: w.reason ?? null })),
    replayDuplicates: cWrites.filter((w) => w.reason === 'duplicate').length,
    sessionEventsA: compactSessionEvents(aA.session),
    sessionEventsB: compactSessionEvents(bB.session),
    sessionEventsC: compactSessionEvents(cC.session),
  };
}

// ---------------------------------------------------------------------------
// 总装：一次确定性运行的全部结论与 conformance 检查
// ---------------------------------------------------------------------------

export function buildLeaseScenario() {
  const policy = buildLeasePolicy();
  const naive = runNaiveIncident();
  const ttlSweep = runTtlSweep(policy);
  const ttlOnlyTail = runTtlOnlyTailWorld(policy);
  const clock = runClockExperiment(policy);
  const ordering = runOrderingExperiment();
  const hardened = runHardenedWorld(policy, clock);

  const checks = [
    {
      name: 'naive 旧链路确定性复现双发货（2 单 / 扣库 2 / 重叠 130ms）',
      ok: naive.shipments === 2 && naive.wmsOutbound === 2
        && naive.stockDeductions === 2 && naive.stockAfter === STORY.initialStock - 2 * STORY.qty
        && naive.overlapMs === STORY.aWriteAtMs - STORY.replayAtMs,
      detail: `shipments=${naive.shipments}, wms=${naive.wmsOutbound}, stockAfter=${naive.stockAfter}, overlapMs=${naive.overlapMs}`,
    },
    {
      name: 'TTL 按 p99+余量标定而非 max（p99=420, max=9000, TTL=525）',
      ok: policy.plan.p99Ms === 420 && policy.plan.maxMs === 9000
        && policy.ttlMs === 525 && policy.plan.marginMs === 105
        && policy.plan.coversBound && policy.plan.strictlyAboveP99,
      detail: `p99=${policy.plan.p99Ms}, margin=${policy.plan.marginMs}, ttl=${policy.ttlMs}, max=${policy.plan.maxMs}`,
    },
    {
      name: '标定 TTL 覆盖全部健康样本，唯独不覆盖 9000ms 卡死请求',
      ok: ttlSweep.plannedCoversAllButStuck && ttlSweep.maxBasedCoversAll,
      detail: `planned 超标=${JSON.stringify(ttlSweep.rows.find((r) => r.ttlMs === policy.ttlMs)?.exceededValues)}；max 定值 TTL=${ttlSweep.maxBasedTtl}`,
    },
    {
      name: '只调长 TTL 不做续约：600ms 长尾仍重叠双发',
      ok: ttlOnlyTail.stillDouble && ttlOnlyTail.overlapMs === STORY.ttlOnlyTailMs - 560,
      detail: `shipments=${ttlOnlyTail.shipments}, overlapMs=${ttlOnlyTail.overlapMs}`,
    },
    {
      name: '续约 1+2 次失败后持锁方主动放弃：A 零提交写、3 写全闸门拒绝、双锁释放',
      ok: hardened.aStatus === 'aborted'
        && hardened.aCommittedWrites === 0
        && hardened.aGatedWrites === 3
        && hardened.aGatedReasons.every((r) => r === 'lease_aborted')
        && hardened.locksReleasedAfterAbort === true
        && hardened.aAbortAt !== null,
      detail: `status=${hardened.aStatus}, abortAt=${hardened.aAbortAt}, gated=${hardened.aGatedWrites}/${hardened.aGatedReasons.join('|')}, renewCalls=${hardened.renewCalls}`,
    },
    {
      name: '时钟偏差超标/未对时节点在加锁前被拒绝参与',
      ok: hardened.clockDenied.length === 2
        && hardened.clockDenied.some((d) => d.nodeId === 'clock-rogue' && d.reason === 'clock_skew')
        && hardened.clockDenied.some((d) => d.nodeId === 'node-ghost' && d.reason === 'unsynced')
        && clock.allRoguesRefused && clock.allHealthyAdmitted,
      detail: `hardenedDenied=${JSON.stringify(hardened.clockDenied)}；实验 refused=${clock.refused.map((r) => r.nodeId).join(',')}`,
    },
    {
      name: '时钟比例由重叠概率预算反推，且与 5% 工程默认在两成带内',
      ok: clock.defaultWithin20PctOfDerived
        && clock.derived.ratio > 0 && clock.derived.ratio <= CLOCK_SKEW_RATIO * 1.2,
      detail: `derived r=${clock.derived.ratio} (limit=${clock.derived.limitMs}ms, z=${clock.derived.z})，default=${CLOCK_SKEW_RATIO}`,
    },
    {
      name: '加锁顺序全局统一：AB-BA 旧顺序死锁，统一排序后两事务完成；60 组乱序键 0 违规',
      ok: ordering.abbaNaive.deadlocked === true && ordering.abbaNaive.completed === false
        && ordering.abbaOrdered.deadlocked === false && ordering.abbaOrdered.completed === true
        && ordering.sweep.violations === 0 && ordering.sweep.sets === 60,
      detail: `naive cycle=${JSON.stringify(ordering.abbaNaive.cycle)}；ordered=${ordering.abbaOrdered.canonicalOrder.join(' < ')}；sweep violations=${ordering.sweep.violations}/${ordering.sweep.sets}`,
    },
    {
      name: 'fencing 令牌拒绝旧代际迟到写（2 条 stale_fence）',
      ok: hardened.fenceRejects.length === 2 && hardened.fenceRejects.every((r) => r.reason === 'stale_fence'),
      detail: JSON.stringify(hardened.fenceRejects),
    },
    {
      name: '同一订单重放（新代际 C）三道写全部幂等 duplicate；最终仅 1 单 / 1 条 WMS 账 / 库存 9',
      ok: hardened.shipments === 1 && hardened.wmsOutbound === 1
        && hardened.stockAfter === STORY.initialStock - STORY.qty
        && hardened.replayDuplicates === 3
        && hardened.bCommittedWrites === 3
        && hardened.bRenewOkCount >= 2,
      detail: `shipments=${hardened.shipments}, wms=${hardened.wmsOutbound}, stockAfter=${hardened.stockAfter}, replayDup=${hardened.replayDuplicates}, B renewOk=${hardened.bRenewOkCount}`,
    },
  ];

  const decisionTrace = [
    ...naive.trace,
    ...ttlOnlyTail.trace,
    ...hardened.trace,
    ...hardened.sessionEventsA.map((e) => ({ world: 'session-A', ...e })),
    ...hardened.sessionEventsB.map((e) => ({ world: 'session-B', ...e })),
    ...hardened.sessionEventsC.map((e) => ({ world: 'session-C', ...e })),
  ];

  const headline = {
    orderId: STORY.orderId,
    naive: {
      shipments: naive.shipments,
      wmsOutbound: naive.wmsOutbound,
      stockAfter: naive.stockAfter,
      overlapMs: naive.overlapMs,
    },
    fixed: {
      shipments: hardened.shipments,
      wmsOutbound: hardened.wmsOutbound,
      stockAfter: hardened.stockAfter,
      ledgerEntries: hardened.ledgerEntries,
      aAborted: hardened.aStatus === 'aborted',
      aGatedWrites: hardened.aGatedWrites,
      clockDenied: hardened.clockDenied.length,
      fenceRejected: hardened.fenceRejects.length,
      replayDuplicates: hardened.replayDuplicates,
    },
    knobs: {
      ttlMs: policy.ttlMs,
      p99Ms: policy.plan.p99Ms,
      marginMs: policy.plan.marginMs,
      renewIntervalMs: policy.intervalMs,
      renewRatioActual: Number((policy.intervalMs / policy.ttlMs).toFixed(4)),
      retryBackoffMs: policy.backoffMs,
      clockRatioDerived: clock.derived.ratio,
      clockLimitMs: clock.derived.limitMs,
      lockConvention: 'code-unit-ascending-v1',
      orderingSweepViolations: ordering.sweep.violations,
    },
  };

  return {
    name: 'lease-shipment-incident',
    seed: SCENARIO_SEED,
    story: STORY,
    policy: {
      ...policy,
      samplesMs: policy.samplesMs.length,
      // 样本数组不进 JSON 主产物（保持精简）；需要时用 buildPipelineSamples() 重建。
      samples: undefined,
    },
    clockExperiment: clock,
    ttlSweep: {
      rows: ttlSweep.rows,
      plannedCoversAllButStuck: ttlSweep.plannedCoversAllButStuck,
      maxBasedTtl: ttlSweep.maxBasedTtl,
    },
    orderingExperiment: ordering,
    naive: { ...naive, trace: undefined },
    ttlOnlyTail: { ...ttlOnlyTail, trace: undefined },
    hardened: {
      ...hardened,
      chain: undefined, // 含 Map/函数，不序列化
      trace: undefined,
    },
    checks,
    decisionTrace,
    headline,
    pass: checks.every((c) => c.ok),
  };
}

// 跑两遍完整场景并比对决策序列（重放确定性），返回带 replay 字段的结果。
export function runLeaseScenario() {
  const first = buildLeaseScenario();
  const second = buildLeaseScenario();
  const identicalTrace = JSON.stringify(first.decisionTrace) === JSON.stringify(second.decisionTrace);
  const identicalHeadline = JSON.stringify(first.headline) === JSON.stringify(second.headline);
  first.replay = {
    run1TraceRecords: first.decisionTrace.length,
    run2TraceRecords: second.decisionTrace.length,
    identicalTrace,
    identicalHeadline,
  };
  first.checks.push({
    name: '确定性：同脚本两个独立世界的决策序列与 headline 逐字段相同',
    ok: identicalTrace && identicalHeadline,
    detail: `traceRecords=${first.decisionTrace.length}, identicalTrace=${identicalTrace}, identicalHeadline=${identicalHeadline}`,
  });
  first.pass = first.checks.every((c) => c.ok);
  return first;
}

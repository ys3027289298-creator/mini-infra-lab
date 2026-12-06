
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pick,
  stablePick,
  fallback,
  sticky,
  fnv1a32,
  mulberry32,
  createCartRing,
  ringRoute,
  cartRoute,
  modRouteKey,
  createTopologySchedule,
  measureRingImpact,
  measureModImpact,
  generateWorkload,
  estimateRates,
  ttlFromModRate,
  expectedTtlHitRatio,
  probeTtlCache,
  probeReadWriteRouting,
  routeWorkload,
  landingHash,
  decideWinner,
  runComparison,
  DEFAULT_REPLICAS,
  INCIDENT_RECOVERY_MS,
  STALENESS_BUDGET,
} from '../src/affinity.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const benchPath = join(testDir, '..', 'bench', 'cart-compare.mjs');
const artifactPath = join(testDir, '..', '..', 'artifacts', 'cart-comparison.json');

// ---- 既有自检（原始用例保持不变） ---------------------------------------

test('空节点返回 null', () => {
  assert.equal(pick('k', []), null);
});
test('同一键稳定落点', () => {
  assert.equal(pick('k', ['a', 'b']), pick('k', ['a', 'b']));
});
test('落点在节点集合内', () => {
  assert.ok(['a', 'b'].includes(pick('k', ['a', 'b'])));
});
test('稳定算法同一键一致', () => {
  assert.equal(stablePick('k', ['a', 'b']), stablePick('k', ['a', 'b']));
});
test('增加节点后大部分键不变', () => {
  const before = Array.from({ length: 50 }, (_, i) => stablePick('k' + i, ['a', 'b', 'c']));
  const after = Array.from({ length: 50 }, (_, i) => stablePick('k' + i, ['a', 'b', 'c', 'd']));
  const changed = before.filter((x, i) => x !== after[i]).length;
  assert.ok(changed < 50);
});
test('全挂时返回 null', () => {
  assert.equal(fallback('k', ['a'], ['a']).node, null);
});
test('部分挂时降级', () => {
  assert.equal(fallback('k', ['a', 'b'], ['a']).degraded, true);
});
test('备用节点在健康集合内', () => {
  assert.equal(fallback('k', ['a', 'b'], ['a']).node, 'b');
});
test('同一会话粘到同一节点', () => {
  assert.equal(sticky('s1', ['a', 'b']), sticky('s1', ['a', 'b']));
});

// ---- 哈希与环 -----------------------------------------------------------

test('FNV-1a 是确定的 32 位哈希且空串取偏移基', () => {
  assert.equal(fnv1a32(''), 0x811c9dc5);
  assert.equal(fnv1a32('a'), 0xe40c292c); // FNV-1a 32 标准向量
  assert.equal(fnv1a32('cart:u42'), fnv1a32('cart:u42'));
  assert.notEqual(fnv1a32('u0'), fnv1a32('u1'));
});

test('mulberry32 同种子产生同一序列', () => {
  const a = mulberry32(20261207);
  const b = mulberry32(20261207);
  const sa = Array.from({ length: 10 }, () => a());
  const sb = Array.from({ length: 10 }, () => b());
  assert.deepEqual(sa, sb);
});

test('环长度 = 节点数 × 副本数且有序', () => {
  const ring = createCartRing(['a', 'b', 'c'], { replicas: 12 });
  assert.equal(ring.length, 36);
  assert.ok(ring.every((x, i) => i === 0 || ring[i - 1].h <= x.h));
});

test('环路由返回环上节点且同一键稳定', () => {
  const ring = createCartRing(['n0', 'n1', 'n2'], { replicas: 64 });
  for (let i = 0; i < 200; i++) {
    const k = `user-${i}`;
    const n1 = cartRoute(k, ring);
    assert.ok(['n0', 'n1', 'n2'].includes(n1));
    assert.equal(cartRoute(k, ring), n1);
  }
  assert.equal(ringRoute([], 1), null);
});

test('取模路由就是 hash % N', () => {
  const nodes = ['a', 'b', 'c'];
  assert.equal(modRouteKey('k', nodes, { hash: () => 5 }), nodes[5 % 3]);
  assert.equal(modRouteKey('k', []), null);
});

// ---- 线 1：路由算法误差 ≤ 两成 ------------------------------------------

test('事故基线：取模 20->22 实测换落点约九成，复现「几乎所有用户」', () => {
  const schedule = createTopologySchedule({ replicas: DEFAULT_REPLICAS });
  const keys = Array.from({ length: 50000 }, (_, i) => `u${i}`);
  const impact = measureModImpact(keys, schedule[0].nodes, schedule[1].nodes);
  assert.ok(impact.measuredRatio > 0.85, `measured=${impact.measuredRatio}`);
  assert.ok(Math.abs(impact.measuredRatio - 19 / 21) < 0.05 || impact.measuredRatio > 0.85);
  assert.equal(impact.modLowerBound, 1 - 20 / 22);
});

test('一致性哈希 20->22 影响面 ≈ 新增/总数=2/22，相对误差≤20%', () => {
  const schedule = createTopologySchedule({ replicas: DEFAULT_REPLICAS });
  const keys = Array.from({ length: 50000 }, (_, i) => `u${i}`);
  const e = measureRingImpact(keys, schedule[0], schedule[1]);
  assert.equal(e.added.length, 2);
  assert.ok(e.relError <= STALENESS_BUDGET, `relError=${e.relError}`);
  assert.ok(Math.abs(e.measuredRatio - 2 / 22) / (2 / 22) <= 0.2);
  // 足够多虚拟节点后，最大节点占比接近 1/N（均匀度）
  assert.ok(e.maxNodeShare < 0.09, `maxShare=${e.maxNodeShare}`);
});

test('一天五次伸缩事件，CH 影响面与理论式的误差全部≤20%', () => {
  const r = runComparison();
  assert.equal(r.gates.routing.pass, true);
  assert.ok(r.gates.routing.maxRelError <= STALENESS_BUDGET);
  for (const e of r.gates.routing.events) {
    assert.ok(e.relError <= STALENESS_BUDGET, `${e.eventId} relError=${e.relError}`);
    assert.ok(e.measuredRatio < 0.3); // 一致性哈希下没有任何事件接近全量重映射
  }
});

// ---- 重放确定性：同一串请求两次给同样落点 -------------------------------

test('同一请求串重放两次，落点序列逐条相同', () => {
  const wl = generateWorkload();
  const schedule = createTopologySchedule();
  const a = routeWorkload(wl, schedule);
  const b = routeWorkload(wl, schedule);
  assert.deepEqual(a, b);
  assert.equal(landingHash(a), landingHash(b));
  assert.ok(landingHash(a) > 0);
});

test('runComparison 整份报告跨调用逐字节一致（无随机/时钟泄漏）', () => {
  assert.equal(JSON.stringify(runComparison()), JSON.stringify(runComparison()));
});

test('runComparison 内建重放校验通过', () => {
  const r = runComparison();
  assert.equal(r.gates.replay.identical, true);
  assert.equal(r.gates.replay.mismatches, 0);
  assert.equal(r.gates.replay.pass, true);
});

// ---- 线 2：缓存层级（TTL 由修改频率定出，命中率误差≤两成） ---------------

test('TTL 公式 T=-ln(1-eps)/m，eps=0.2 时系数约 0.223', () => {
  assert.ok(Math.abs(ttlFromModRate(1, 0.2) + Math.log(0.8)) < 1e-12);
  assert.equal(ttlFromModRate(0), null);
  assert.equal(ttlFromModRate(Number.NaN), null);
  // 预算越松，允许的 TTL 越长
  assert.ok(ttlFromModRate(1, 0.3) > ttlFromModRate(1, 0.1));
});

test('TTL 命中率理论式 λT/(1+λT)', () => {
  assert.equal(expectedTtlHitRatio(1, 1), 0.5);
  assert.equal(expectedTtlHitRatio(0, 100), 0);
  assert.equal(expectedTtlHitRatio(1, null), 1);
});

test('缓存探针：实测命中率与 TTL 更新模型理论值误差≤20%', () => {
  const wl = generateWorkload();
  const rates = estimateRates(wl);
  const ttl = ttlFromModRate(rates.modRatePerMs);
  const probe = probeTtlCache(wl, ttl);
  const theory = expectedTtlHitRatio(rates.readRatePerMs, ttl);
  const rel = Math.abs(probe.hitRatio - theory) / theory;
  assert.ok(rel <= STALENESS_BUDGET, `relError=${rel}`);
  assert.ok(probe.hitRatio > 0.5);
  assert.ok(probe.hits > 0 && probe.misses > 0);
});

test('端到端报告的缓存层级门槛通过', () => {
  const r = runComparison();
  assert.equal(r.gates.cacheTier.pass, true);
  assert.ok(r.gates.cacheTier.relError <= STALENESS_BUDGET);
  assert.ok(r.gates.cacheTier.ttlHours > 0.5 && r.gates.cacheTier.ttlHours < 4);
});

// ---- 线 3：读写一致（同一套路由） ---------------------------------------

test('稳定拓扑下统一路由的写后读配对零不一致；两套路由基线严重不一致', () => {
  const wl = generateWorkload();
  const schedule = createTopologySchedule();
  const c = probeReadWriteRouting(wl, schedule[0].nodes);
  assert.ok(c.pairs > 1000);
  assert.equal(c.unifiedInconsistencyRate, 0);
  assert.ok(c.dualBaselineInconsistencyRate > 0.5, `dual=${c.dualBaselineInconsistencyRate}`);
});

test('端到端报告的读写一致门槛通过且对照鲜明', () => {
  const r = runComparison();
  assert.equal(r.gates.readWriteConsistency.pass, true);
  assert.equal(r.gates.readWriteConsistency.unifiedInconsistencyRate, 0);
  assert.ok(r.gates.readWriteConsistency.dualBaselineInconsistencyRate > 0.8);
});

// ---- 两条路线的延迟与扩容平滑度 ----------------------------------------

test('共享存储+只读缓存：全天零空车，读 P95 在 SLA 内，缓存确实命中', () => {
  const r = runComparison();
  const b = r.architectures['shared-ttl-cache'];
  assert.equal(b.smoothness.emptyReads, 0);
  assert.equal(b.smoothness.peakEarlyEmptyRatio, 0);
  assert.ok(b.latencyRead.p95 <= r.model.sla.p95LatencyMs);
  assert.ok(b.cache.hitRatio > 0.5);
  assert.ok(b.cache.hits > 0 && b.cache.misses > 0);
  // 写后失效：每个写都对应一次失效记账
  assert.equal(b.layerCounts.cacheInvalidate, r.model.workload.writes);
  assert.equal(b.layerCounts.dbWrite, r.model.workload.writes);
});

test('一致性哈希+本地缓存：快但在弹性日程下反复出现空车，峰值破 1% 门槛', () => {
  const r = runComparison();
  const a = r.architectures['ch-local'];
  assert.ok(a.latencyRead.p95 < 1); // 本地读亚毫秒：快
  assert.ok(a.smoothness.emptyReads > 0); // 但拓扑变动后本地没有副本
  assert.ok(a.smoothness.peakEarlyEmptyRatio > r.model.sla.emptyCartRatio);
  assert.ok(a.smoothness.recoveryMaxMs <= INCIDENT_RECOVERY_MS * 1.05); // 预热窗口内恢复
  // 每个伸缩事件都有可观测的早期空车，不是一次性偶然
  const eventsWithEmpty = a.smoothness.perEvent.filter((e) => e.earlyEmpty > 0).length;
  assert.equal(eventsWithEmpty, 5);
});

test('事故基线（取模+本地）复现近八成早期空车和约两小时恢复', () => {
  const r = runComparison();
  const ib = r.incidentBaseline;
  assert.ok(ib.modMeasuredImpactRatio > 0.85);
  assert.ok(ib.legacyChLocal.peakEarlyEmptyRatio > 0.5);
  assert.ok(ib.legacyChLocal.recoveryMaxMs > 1.5 * 3600000);
  assert.ok(ib.legacyChLocal.recoveryMaxMs <= INCIDENT_RECOVERY_MS * 1.05);
});

test('决策规则按门槛选出共享存储，且规则不是写死的', () => {
  const r = runComparison();
  assert.equal(r.decision.winner, 'shared-ttl-cache');
  const ch = r.decision.assessed.find((a) => a.id === 'ch-local');
  const sh = r.decision.assessed.find((a) => a.id === 'shared-ttl-cache');
  assert.equal(ch.eligible, false);
  assert.ok(ch.rejectReasons.some((x) => x.includes('空车')));
  assert.equal(sh.eligible, true);

  // 合成场景：两条都过门时，延迟低的本地路线会胜出（证明比较真实存在）
  const bothOk = {
    'ch-local': { latency: { p95: 0.4 }, smoothness: { emptyReads: 0, peakEarlyEmptyRatio: 0 } },
    'shared-ttl-cache': { latency: { p95: 7 }, smoothness: { emptyReads: 0, peakEarlyEmptyRatio: 0 } },
  };
  assert.equal(decideWinner(bothOk).winner, 'ch-local');

  // 本地路线更快但有空车 => 可用性门槛否决它，选共享
  const fastButEmpty = {
    'ch-local': { latency: { p95: 0.4 }, smoothness: { emptyReads: 100, peakEarlyEmptyRatio: 0.2 } },
    'shared-ttl-cache': { latency: { p95: 7 }, smoothness: { emptyReads: 0, peakEarlyEmptyRatio: 0 } },
  };
  assert.equal(decideWinner(fastButEmpty).winner, 'shared-ttl-cache');

  // 两条都不过门 => 没有合格方案
  const allBad = {
    'ch-local': { latency: { p95: 0.4 }, smoothness: { emptyReads: 100, peakEarlyEmptyRatio: 0.2 } },
    'shared-ttl-cache': { latency: { p95: 30 }, smoothness: { emptyReads: 0, peakEarlyEmptyRatio: 0 } },
  };
  assert.equal(decideWinner(allBad).winner, null);
});

test('runComparison 总验收 allPass 为真', () => {
  assert.equal(runComparison().allPass, true);
});

// ---- 可执行入口：bench 脚本自验收并落盘报告 -------------------------------

test('bench/cart-compare.mjs 退出码 0，stdout 含验收通过，JSON 产物 allPass', () => {
  const stdout = execFileSync(process.execPath, [benchPath], { encoding: 'utf8' });
  assert.match(stdout, /验收门槛全部通过/);
  const report = JSON.parse(readFileSync(artifactPath, 'utf8'));
  assert.equal(report.allPass, true);
  assert.equal(report.deterministic, true);
  assert.equal(report.decision.winner, 'shared-ttl-cache');
  assert.ok(report.gates.routing.pass);
  assert.ok(report.gates.cacheTier.pass);
  assert.ok(report.gates.readWriteConsistency.pass);
  assert.ok(report.gates.replay.pass);
});

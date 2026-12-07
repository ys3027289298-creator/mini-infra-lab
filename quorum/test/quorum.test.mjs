
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  majority, quorum, available, elect,
  loadClusterConfig, bootCluster, thresholdPlan, electUnder,
  arbiterPlacement, partitionElection, createConfigCache,
} from '../src/quorum.mjs';

test('三节点多数派是二', () => {
  assert.equal(majority(3), 2);
});
test('五节点多数派是三', () => {
  assert.equal(majority(5), 3);
});
test('七节点多数派是四', () => {
  assert.equal(majority(7), 4);
});
test('偶数规模也成立', () => {
  assert.equal(majority(4), 3);
  assert.equal(majority(6), 4);
});
test('单节点多数派是一', () => {
  assert.equal(majority(1), 1);
});
test('默认读写都用多数派', () => {
  const q = quorum(3);
  assert.deepEqual([q.read, q.write], [2, 2]);
});
test('读写加起来超过总数才安全', () => {
  assert.equal(quorum(3).safe, true);
});
test('读写过小不安全', () => {
  assert.equal(quorum(3, { read: 1, write: 1 }).safe, false);
});
test('多数存活可用', () => {
  assert.equal(available(2, 3).available, true);
});
test('少数存活不可用', () => {
  assert.equal(available(1, 3).available, false);
});
test('选票最多者当选', () => {
  assert.equal(elect({ a: 1, b: 2 }).leader, 'b');
});
test('票数达标才算当选', () => {
  assert.equal(elect({ a: 3, b: 1 }).quorum, true);
});
test('票数不达标', () => {
  assert.equal(elect({ a: 1, b: 1 }).quorum, false);
});
test('无票返回 null', () => {
  assert.equal(elect({}), null);
});

// ---- 阈值由规模派生 ----
// 7 节点的多数派是 4。收到 3 票不能当选——写死阈值的旧行为在这里会误判。
test('七节点收到三票不够', () => {
  const r = elect({ a: 3 }, { total: 7 });
  assert.equal(r.quorum, false);
  assert.equal(r.need, 4);
});
test('七节点收到四票才够', () => {
  const r = elect({ a: 4 }, { total: 7 });
  assert.equal(r.quorum, true);
  assert.equal(r.need, 4);
});
test('五节点三票仍然够，规模变了语义跟着变', () => {
  assert.equal(elect({ a: 3 }, { total: 5 }).quorum, true);
});
test('已派生好的阈值可直接传入', () => {
  assert.equal(elect({ a: 3 }, { threshold: 4 }).quorum, false);
});

// ---- 配置一致性：两张表要合 ----
const nodes7 = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
const table = (size, threshold) => ({ cluster: { size }, quorum: { threshold } });

test('规模与阈值一致时通过，阈值按规模派生', () => {
  const r = loadClusterConfig({ ...table(7, 4), registryNodes: nodes7 });
  assert.equal(r.ok, true);
  assert.equal(r.config.threshold, 4);
  assert.equal(r.config.size, 7);
});
test('阈值缺省时按规模派生，不要求两处都写', () => {
  const r = loadClusterConfig({ cluster: { size: 7 }, registryNodes: nodes7 });
  assert.equal(r.ok, true);
  assert.equal(r.config.threshold, 4);
});
test('只改规模不改阈值：7 配 3 拒绝启动', () => {
  const r = loadClusterConfig({ ...table(7, 3), registryNodes: nodes7 });
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes('threshold_mismatch'));
  assert.equal(r.derived, 4);
  assert.equal(r.declared, 3);
});
test('申请数不等于节点列表长度：拒绝', () => {
  const r = loadClusterConfig({ cluster: { size: 7 }, registryNodes: ['n1', 'n2', 'n3'] });
  assert.ok(r.issues.includes('size_nodes_mismatch'));
  assert.equal(r.derived, 4); // 派生仍按申报规模
});
test('节点重复：拒绝', () => {
  const r = loadClusterConfig({ cluster: { size: 7 }, registryNodes: ['a', 'b', 'c', 'd', 'e', 'f', 'a'] });
  assert.ok(r.issues.includes('duplicate_node'));
});
test('配置表与注册中心节点不一致：拒绝', () => {
  const r = loadClusterConfig({
    cluster: { size: 7, nodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n8'] },
    registryNodes: nodes7,
  });
  assert.ok(r.issues.includes('nodes_source_mismatch'));
  assert.equal(r.ok, false);
});
test('启动时守卫：不通过就不启动', () => {
  assert.equal(bootCluster({ ...table(7, 3), registryNodes: nodes7 }).booted, false);
  assert.equal(bootCluster({ ...table(5, 3), registryNodes: ['a', 'b', 'c', 'd', 'e'] }).booted, true);
});
test('非法规模拒绝', () => {
  assert.ok(loadClusterConfig({ cluster: { size: 0 } }).issues.includes('size_invalid'));
  assert.ok(loadClusterConfig({ cluster: { size: 2.5 } }).issues.includes('size_invalid'));
});

// ---- 两种做法各算一次 ----
test('写死 3 在 5 节点成立、在 7 节点不成立', () => {
  const p = thresholdPlan({ sizes: [5, 7], pinned: 3 });
  assert.equal(p.pinnedFits, false);
  assert.deepEqual(p.failingSizes, [7]);
  assert.deepEqual(p.rows.map((r) => [r.size, r.pinned, r.needed]), [[5, 3, 3], [7, 3, 4]]);
});
test('派生阈值对所有规模成立', () => {
  const p = thresholdPlan({ sizes: [1, 2, 3, 4, 5, 6, 7, 8, 9], pinned: 3 });
  assert.equal(p.derivedFits, true);
  assert.ok(p.rows.every((r) => r.pinnedValid === (r.pinned === r.needed)));
});
test('只有 5 节点时写死也是对的', () => {
  assert.equal(thresholdPlan({ sizes: [5], pinned: 3 }).pinnedFits, true);
});
test('运行时选主用配置里的阈值，不再各写一个数', () => {
  const cfg = loadClusterConfig({ ...table(7, 4), registryNodes: nodes7 }).config;
  assert.equal(electUnder(cfg, { n1: 4 }).quorum, true);
  assert.equal(electUnder(cfg, { n1: 3 }).quorum, false);
});
test('票来自配置外的节点：拒绝本轮', () => {
  const cfg = loadClusterConfig({ ...table(7, 4), registryNodes: nodes7 }).config;
  assert.equal(electUnder(cfg, { n1: 3, ghost: 1 }).reason, 'unknown_voter');
});
test('没有配置不许选主', () => {
  assert.equal(electUnder(null, { a: 4 }).reason, 'no_config');
  assert.equal(electUnder({ threshold: 4, nodes: nodes7 }, {}).reason, 'no_votes');
});

// ---- 仲裁节点位置：往返延迟小于心跳三分之一 ----
test('往返超过三分之一心跳就打回', () => {
  // 心跳 50ms → 预算 50/3 ≈ 16.67ms。题面第三机房往返超 20ms。
  const r = arbiterPlacement({ links: [{ id: 'dc1', rttMs: 24 }, { id: 'dc2', rttMs: 22 }], heartbeatMs: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'rtt_exceeds_limit');
  assert.ok(Math.abs(r.limitMs - 50 / 3) < 1e-9);
  assert.equal(r.over.length, 2);
});
test('往返在预算内可行', () => {
  const r = arbiterPlacement({ links: [{ id: 'dc1', rttMs: 5 }, { id: 'dc2', rttMs: 6 }], heartbeatMs: 50 });
  assert.equal(r.ok, true);
  assert.ok(r.slackMs > 0);
});
test('刚好等于预算不算通过（要严格小于）', () => {
  const r = arbiterPlacement({ links: [{ id: 'dc1', rttMs: 50 / 3 }], heartbeatMs: 50 });
  assert.equal(r.ok, false);
});
test('预算随心跳缩放', () => {
  const r = arbiterPlacement({ links: [{ id: 'dc1', rttMs: 20 }], heartbeatMs: 100 });
  assert.equal(r.ok, true); // 预算 33.3ms
  assert.equal(arbiterPlacement({ links: [{ id: 'dc1', rttMs: 20 }], heartbeatMs: 50 }).ok, false);
});
test('无测量数据不可判', () => {
  assert.equal(arbiterPlacement({ links: [] }).reason, 'no_links');
});
test('测量值缺失或非法不可判', () => {
  assert.equal(arbiterPlacement({ links: [{ id: 'dc1' }] }).reason, 'bad_measurement');
  assert.equal(arbiterPlacement({ links: [{ id: 'dc1', rttMs: -1 }] }).reason, 'bad_measurement');
});

// ---- 分区选主：双主 vs 仲裁拖慢 ----
test('7 节点仍写阈值 3：两个机房各选各的，双主', () => {
  const r = partitionElection({ size: 7, threshold: 3, hostNodes: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.dualLeader, true);
  assert.deepEqual(r.leaders, ['a', 'b']);
  assert.equal(r.reason, 'dual_leader');
});
test('7 节点按规模算阈值 4：本地 3 票不够，必须拿仲裁票', () => {
  const r = partitionElection({ size: 7, threshold: 4, hostNodes: 3, arbiterRttMs: 10 });
  assert.equal(r.dualLeader, false);
  assert.equal(r.leaders.length, 1);
  assert.equal(r.reason, 'elected');
});
test('仲裁往返超过选举窗口：反复重选，长时间无主', () => {
  // 心跳 50 → 窗口 50/3 ≈ 16.67ms；仲裁往返 24ms，赶不上。
  const r = partitionElection({ size: 7, threshold: 4, hostNodes: 3, arbiterRttMs: 24, maxRounds: 5 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.leaders, []);
  assert.equal(r.reason, 'no_leader');
  assert.equal(r.rounds, 5);
  assert.ok(Math.abs(r.noLeaderMs - 5 * (50 / 3)) < 1e-9);
});
test('仲裁往返在窗口内只选一轮', () => {
  const r = partitionElection({ size: 7, threshold: 4, hostNodes: 3, arbiterRttMs: 10 });
  assert.equal(r.rounds, 1);
});
test('仲裁节点同刻应答时两侧同票也不会双主', () => {
  const r = partitionElection({ size: 7, threshold: 4, hostNodes: 3, arbiterRttMs: 10 });
  assert.equal(r.leaders.length, 1);
});
test('非法参数打回', () => {
  assert.equal(partitionElection({ threshold: 0 }).reason, 'threshold_invalid');
  assert.equal(partitionElection({ arbiterRttMs: -1 }).reason, 'rtt_invalid');
});

// ---- 运行时缓存：两条刷新路径不同步 ----
test('初始化必须先通过校验', () => {
  assert.throws(() => createConfigCache({ initial: { ok: false } }));
});
test('只到达配置表时等待，不单独生效', () => {
  const init = bootCluster({ ...table(5, 3), registryNodes: ['a', 'b', 'c', 'd', 'e'] });
  const cache = createConfigCache({ initial: init, heartbeatMs: 50 });
  const r = cache.submit('config', { cluster: { size: 7 }, quorum: { threshold: 4 } });
  assert.equal(r.applied, false);
  assert.equal(r.waiting, true);
  assert.equal(cache.get().size, 5); // 旧快照仍生效
});
test('两条都到齐后才原子切换', () => {
  const init = bootCluster({ ...table(5, 3), registryNodes: ['a', 'b', 'c', 'd', 'e'] });
  const cache = createConfigCache({ initial: init, heartbeatMs: 50 });
  cache.submit('config', { cluster: { size: 7 }, quorum: { threshold: 4 } });
  const r = cache.submit('registry', { nodes: nodes7 });
  assert.equal(r.applied, true);
  assert.equal(cache.get().size, 7);
  assert.equal(cache.get().threshold, 4);
});
test('到齐后发现不一致：保留旧快照，不切换', () => {
  const init = bootCluster({ ...table(5, 3), registryNodes: ['a', 'b', 'c', 'd', 'e'] });
  const cache = createConfigCache({ initial: init, heartbeatMs: 50 });
  cache.submit('config', { cluster: { size: 7 }, quorum: { threshold: 3 } });
  const r = cache.submit('registry', { nodes: nodes7 });
  assert.equal(r.applied, false);
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes('threshold_mismatch'));
  assert.equal(cache.get().size, 5);
});
test('未知来源被拒', () => {
  const init = bootCluster({ ...table(5, 3), registryNodes: ['a', 'b', 'c', 'd', 'e'] });
  const cache = createConfigCache({ initial: init });
  assert.equal(cache.submit('env', { size: 7 }).issues[0], 'unknown_source');
});

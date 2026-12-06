
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  overlapWindowMs, pushNotification, isNewerVersion, createMapping,
  createClientCache, applyMapping, expireOverlap, resolveMapping, smoothRead, moduloMapping,
} from '../src/topomap.mjs';

// 两个确定性映射：旧版按 8 桶、新版按 12 桶（用数值键直接取模）
const oldMap = createMapping(1, (k) => `n${k % 8}`);
const newMap = createMapping(2, (k) => `n${k % 12}`);

test('并存窗口随客户端数量单调变长并有上下界', () => {
  assert.equal(overlapWindowMs(0), 2000);
  assert.equal(overlapWindowMs(100), 7000);
  assert.ok(overlapWindowMs(1) < overlapWindowMs(100));
  assert.ok(overlapWindowMs(100) < overlapWindowMs(1000));
  assert.equal(overlapWindowMs(100000), 120000); // 封顶，不能无限等慢客户端
  assert.equal(overlapWindowMs(50, { baseMs: 1000, perClientMs: 10, maxMs: 5000 }), 1500);
});

test('推送载荷带版本号，版本比较只认单调前进', () => {
  const p = pushNotification(3, { issuedAt: 100 });
  assert.equal(p.type, 'topology_mapping');
  assert.equal(p.version, 3);
  assert.equal(isNewerVersion(2, 1), true);
  assert.equal(isNewerVersion(1, 1), false);
  assert.equal(isNewerVersion(0, 1), false);
});

test('映射快照必须带 route 函数', () => {
  assert.throws(() => createMapping(1, null), TypeError);
});

test('首次应用没有旧映射可并存；第二次应用把旧映射放进 previous', () => {
  const cache = createClientCache();
  const first = applyMapping(cache, oldMap, 0, 5000);
  assert.equal(first.applied, true);
  assert.equal(first.overlapUntil, null);
  assert.equal(cache.previous, null);

  const second = applyMapping(cache, newMap, 1000, 5000);
  assert.equal(second.applied, true);
  assert.equal(second.version, 2);
  assert.equal(second.windowMs, 5000);
  assert.equal(second.overlapUntil, 6000);
  assert.equal(cache.current, newMap);
  assert.equal(cache.previous.mapping, oldMap);
});

test('旧版本和重复推送被拒绝，当前映射不被回退', () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 5000);
  applyMapping(cache, newMap, 1000, 5000);
  const dup = applyMapping(cache, newMap, 2000, 5000);
  assert.equal(dup.applied, false);
  assert.equal(dup.reason, 'stale_version');
  const older = applyMapping(cache, oldMap, 2000, 5000);
  assert.equal(older.applied, false);
  assert.equal(cache.current.version, 2);
  assert.deepEqual(cache.appliedVersions, [1, 2]);
});

test('并存窗口内解析同时给出新主选与旧备选，到期后只剩新映射', () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 5000);
  applyMapping(cache, newMap, 1000, 5000); // until 6000
  // 键 8：8%8=0 → n0；8%12=8 → n8，两个版本落点不同
  const inside = resolveMapping(cache, 8, 2000);
  assert.equal(inside.node, 'n8');
  assert.equal(inside.legacyNode, 'n0');
  assert.equal(inside.overlapping, true);

  assert.equal(expireOverlap(cache, 5999).expired, false);
  assert.ok(cache.previous);
  // 边界时刻 now >= until 即过期
  assert.equal(expireOverlap(cache, 6000).expired, true);
  assert.equal(cache.previous, null);
  const after = resolveMapping(cache, 8, 7000);
  assert.equal(after.node, 'n8');
  assert.equal(after.legacyNode, null);
  assert.equal(after.overlapping, false);
  assert.equal(expireOverlap(cache, 9000).expired, false); // 幂等
});

test('默认窗口按缓存记录的客户端数量计算', () => {
  const cache = createClientCache();
  cache.clientCount = 100;
  applyMapping(cache, oldMap, 0);
  const r = applyMapping(cache, newMap, 0); // 未传窗口 → overlapWindowMs(100)=7000
  assert.equal(r.windowMs, 7000);
  assert.equal(r.overlapUntil, 7000);
});

test('平滑读：新节点未命中时回退旧映射节点，切换瞬间不再必然未命中', async () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 10000);
  applyMapping(cache, newMap, 1000, 10000);
  const data = { n0: { 8: '还在旧节点的数据' }, n8: {} };
  const fetch = async (node) => data[node]?.[8];

  const r = await smoothRead(cache, 8, 2000, fetch);
  assert.equal(r.hit, true);
  assert.equal(r.value, '还在旧节点的数据');
  assert.equal(r.node, 'n0');
  assert.equal(r.role, 'legacy');
  assert.equal(r.fellBack, true);
  assert.deepEqual(r.tried.map((t) => t.node), ['n8', 'n0']);
});

test('平滑读：新映射命中就不碰旧节点', async () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 10000);
  applyMapping(cache, newMap, 1000, 10000);
  const data = { n0: { 8: 'old' }, n8: { 8: 'new-warm' } };
  const fetch = async (node) => data[node]?.[8];
  const r = await smoothRead(cache, 8, 2000, fetch);
  assert.equal(r.hit, true);
  assert.equal(r.value, 'new-warm');
  assert.equal(r.role, 'current');
  assert.equal(r.tried.length, 1);
});

test('平滑读：新旧都没有则返回未命中；fetch 抛错也走回退', async () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 10000);
  applyMapping(cache, newMap, 1000, 10000);
  const miss = await smoothRead(cache, 8, 2000, async () => undefined);
  assert.equal(miss.hit, false);
  assert.deepEqual(miss.tried.map((t) => t.node), ['n8', 'n0']);

  const throwing = await smoothRead(cache, 8, 2000, async (node) => {
    if (node === 'n8') throw new Error('connection reset');
    return 'legacy-after-error';
  });
  assert.equal(throwing.hit, true);
  assert.equal(throwing.value, 'legacy-after-error');
});

test('并存窗口结束后不再回退旧映射', async () => {
  const cache = createClientCache();
  applyMapping(cache, oldMap, 0, 1000);
  applyMapping(cache, newMap, 1000, 1000); // until 2000
  const data = { n0: { 8: 'old' }, n8: {} };
  const r = await smoothRead(cache, 8, 5000, async (node) => data[node]?.[8]);
  assert.equal(r.hit, false);
  assert.deepEqual(r.tried.map((t) => t.node), ['n8']);
});

test('端到端：moduloMapping 复现 8→12 版本切换并平滑兜底', async () => {
  const v1 = moduloMapping(1, 8);
  const v2 = moduloMapping(2, 12);
  const cache = createClientCache();
  applyMapping(cache, v1, 0, 20000);
  applyMapping(cache, v2, 1000, 20000);
  // 找一个两个版本落点不同的键
  let key = null;
  for (let i = 0; i < 100; i++) {
    const k = 'k' + i;
    if (v1.route(k) !== v2.route(k)) { key = k; break; }
  }
  assert.ok(key, '应存在落点变化的键');
  const oldNode = v1.route(key);
  const data = { [oldNode]: { [key]: 'migrated-later' } };
  const r = await smoothRead(cache, key, 2000, async (node) => data[node]?.[key]);
  assert.equal(r.hit, true);
  assert.equal(r.value, 'migrated-later');
  assert.equal(r.fellBack, true);
});

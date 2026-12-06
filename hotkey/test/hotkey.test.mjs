
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findHotKeys, scatterSuffixes, pickSuffixIndex, suffixDistribution,
  mergeReads, createHotKeyReader, simulateHotLoad, moduloRoute,
} from '../src/hotkey.mjs';

// 确定性伪随机，让负载模拟可复现
function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function memStore(init = {}) {
  const data = new Map(Object.entries(init));
  return { data, get: async (k) => (data.has(k) ? data.get(k) : undefined), set: async (k, v) => { data.set(k, v); } };
}

test('按访问占比发现热点键并按热度排序', () => {
  const hot = findHotKeys({ flash_sale: 900, home: 50, cart: 50 });
  assert.equal(hot.length, 1);
  assert.equal(hot[0].key, 'flash_sale');
  assert.ok(Math.abs(hot[0].share - 0.9) < 1e-12);
});

test('没有流量或全是冷键时不产热点', () => {
  assert.deepEqual(findHotKeys({}), []);
  assert.deepEqual(findHotKeys({ a: 1, b: 1 }, { minShare: 0.9 }), []);
});

test('Map 入参同样可用', () => {
  const hot = findHotKeys(new Map([['k', 95], ['j', 5]]), { minShare: 0.5 });
  assert.equal(hot[0].key, 'k');
});

test('打散后缀数量正确且互不相同', () => {
  const s = scatterSuffixes('hot', 4);
  assert.deepEqual(s, ['hot#0', 'hot#1', 'hot#2', 'hot#3']);
  assert.equal(new Set(s).size, 4);
  assert.throws(() => scatterSuffixes('hot', 0), RangeError);
});

test('随机后缀下标始终在范围内，注入 rng 可确定', () => {
  assert.equal(pickSuffixIndex(8, () => 0), 0);
  assert.equal(pickSuffixIndex(8, () => 0.999999), 7);
  for (let i = 0; i < 100; i++) assert.ok(pickSuffixIndex(8, mulberry32(i)) >= 0);
});

test('后缀分布到多台，峰值后缀占比远低于单键的 100%', () => {
  const dist = suffixDistribution('hot', 16, moduloRoute(['n0', 'n1', 'n2']));
  assert.ok(dist.nodeCount >= 2);
  assert.ok(dist.maxSuffixShare < 0.5, `max=${dist.maxSuffixShare}`);
});

test('mergeReads：无命中返回未命中', () => {
  const r = mergeReads([{ suffix: 'hot#0', hit: false }, { suffix: 'hot#1', hit: false }]);
  assert.equal(r.hit, false);
  assert.deepEqual(r.missing, ['hot#0', 'hot#1']);
});

test('mergeReads replica 策略取版本最新的副本', () => {
  const r = mergeReads([
    { suffix: 'hot#0', hit: true, value: { v: 1 }, version: 1 },
    { suffix: 'hot#1', hit: true, value: { v: 2 }, version: 2 },
  ]);
  assert.equal(r.hit, true);
  assert.deepEqual(r.value, { v: 2 });
  assert.equal(r.chosen, 'hot#1');
});

test('mergeReads first 策略取第一个命中', () => {
  const r = mergeReads([
    { suffix: 'hot#0', hit: false },
    { suffix: 'hot#1', hit: true, value: 'a' },
    { suffix: 'hot#2', hit: true, value: 'b' },
  ], { strategy: 'first' });
  assert.equal(r.value, 'a');
  assert.equal(r.chosen, 'hot#1');
});

test('mergeReads slices 策略按后缀顺序拼接切片并报告缺失', () => {
  const r = mergeReads([
    { suffix: 'hot#0', hit: true, value: [1, 2] },
    { suffix: 'hot#1', hit: false },
    { suffix: 'hot#2', hit: true, value: [3] },
  ], { strategy: 'slices' });
  assert.deepEqual(r.value, [1, 2, 3]);
  assert.deepEqual(r.missing, ['hot#1']);
});

test('读取器写入所有后缀，扇出合并后读到完整值', async () => {
  const store = memStore();
  const reader = createHotKeyReader({ route: moduloRoute(['a', 'b', 'c']), get: store.get, set: store.set, width: 6 });
  await reader.writeHot('flash', { price: 99 });
  assert.equal(store.data.size, 6);
  const r = await reader.readHot('flash');
  assert.equal(r.hit, true);
  assert.deepEqual(r.value, { price: 99 });
  assert.equal(r.sources.length, 6);
});

test('一个后缀副本缺失时其余副本仍能合并出结果', async () => {
  const store = memStore();
  const reader = createHotKeyReader({ route: moduloRoute(['a', 'b', 'c']), get: store.get, set: store.set, width: 4 });
  await reader.writeHot('hot', 'data');
  store.data.delete('hot#2');
  const r = await reader.readHot('hot');
  assert.equal(r.hit, true);
  assert.equal(r.value, 'data');
  assert.equal(r.sources.length, 3);
});

test('所有后缀都缺失时返回未命中，不抛异常', async () => {
  const store = memStore();
  const reader = createHotKeyReader({ route: moduloRoute(['a', 'b']), get: store.get, set: store.set, width: 4 });
  const r = await reader.readHot('missing');
  assert.equal(r.hit, false);
});

test('单个分片读取抛错被按未命中处理，不拖垮整体', async () => {
  const reader = createHotKeyReader({
    route: moduloRoute(['a', 'b']),
    width: 2,
    get: async (k) => { if (k === 'hot#0') throw new Error('node down'); return 'ok'; },
  });
  const r = await reader.readHot('hot');
  assert.equal(r.hit, true);
  assert.equal(r.value, 'ok');
});

test('mode=one 只打一个随机后缀，注入 rng 可确定落点', async () => {
  const store = memStore({ 'hot#3': 'only-one' });
  const reader = createHotKeyReader({ route: moduloRoute(['a', 'b', 'c']), get: store.get, width: 4 });
  const r = await reader.readHot('hot', { mode: 'one', rng: () => 0.9999 });
  assert.equal(r.suffix, 'hot#3');
  assert.equal(r.value, 'only-one');
});

test('模拟随机读负载：打散后最高节点占比显著低于单点', () => {
  const route = moduloRoute(['n0', 'n1', 'n2']);
  const spread = simulateHotLoad('hot', 8, route, 2000, { rng: mulberry32(42) });
  assert.ok(spread.maxShare < 0.5, `max=${spread.maxShare}`);
  // 对照组：不打散时热点键固定落一台，占比 100%
  const single = route('hot');
  assert.equal(single, route('hot'));
});

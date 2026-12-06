
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a, hashUnit, recoveryOffset, recoverySchedule, bucketLoad, windowBalance,
} from '../src/stagger.mjs';

test('偏移落在恢复窗口内且同一标识映射稳定', () => {
  const o1 = recoveryOffset('client-0001', { windowMs: 600000 });
  assert.ok(Number.isInteger(o1) && o1 >= 0 && o1 < 600000);
  assert.equal(o1, recoveryOffset('client-0001', { windowMs: 600000 }));
  assert.equal(o1, recoveryOffset('client-0001', { windowMs: 600000, hash: fnv1a }));
});

test('自定义哈希可以替换默认映射', () => {
  assert.equal(recoveryOffset('x', { windowMs: 1000, hash: () => 0 }), 0);
  assert.equal(recoveryOffset('x', { windowMs: 1000, hash: () => 0xffffffff }), 999);
  assert.equal(hashUnit('x', () => 0x80000000), 0.5);
});

test('窗口非法时抛错', () => {
  assert.throws(() => recoveryOffset('a', { windowMs: 0 }), RangeError);
  assert.throws(() => windowBalance(['a'], { bucketCount: 0 }), RangeError);
  assert.throws(() => bucketLoad([1], 0), RangeError);
});

test('顺序标识被哈希打散：十个分钟桶全部有人且无巨桶', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `client-${i}`);
  const b = windowBalance(ids, { windowMs: 600000, bucketCount: 10 });
  assert.equal(b.occupied, 10);
  assert.ok(b.peak < 250, `最大桶 ${b.peak}，全量同时恢复时应为 1000`);
  assert.ok(b.maxRatio < 2.5);
});

test('映射到十分钟、每分钟一桶：3 万客户端的峰值远小于全量', () => {
  const ids = Array.from({ length: 30000 }, (_, i) => `dev-${i}`);
  const b = windowBalance(ids, { windowMs: 600000, bucketCount: 60 });
  assert.equal(b.occupied, 60);
  assert.ok(b.peak < ids.length / 20, `峰值 ${b.peak} 未降到全量的 1/20 以下`);
  assert.ok(b.peak < 1500);
});

test('哈希归一化值铺满 [0,1)', () => {
  const units = Array.from({ length: 500 }, (_, i) => hashUnit(`id-${i}`));
  assert.ok(Math.min(...units) < 0.05);
  assert.ok(Math.max(...units) > 0.95);
});

test('恢复计划保留全部客户端并按偏移排序', () => {
  const s = recoverySchedule(['a', 'b', 'c'], { windowMs: 1000 });
  assert.equal(s.length, 3);
  assert.deepEqual(s.map((x) => x.client).sort(), ['a', 'b', 'c']);
  assert.ok(s.every((x, i) => i === 0 || s[i - 1].offsetMs <= x.offsetMs));
  assert.ok(s[0].at === s[0].offsetMs); // baseAt 默认 0
});

test('baseAt 把整个恢复计划平移', () => {
  const s = recoverySchedule(['x'], { baseAt: 5000, windowMs: 600000 });
  assert.equal(s[0].at, 5000 + s[0].offsetMs);
  assert.ok(s[0].at >= 5000 && s[0].at < 5000 + 600000);
});

test('bucketLoad 正确计数并给出峰值桶', () => {
  const load = bucketLoad([0, 100, 250, 60000, 60100], 60000);
  // 桶 0：0/100/250 三个；桶 1：60000/60100 两个
  assert.equal(load.peak, 3);
  assert.equal(load.peakIndex, 0);
  assert.equal(load.occupied, 2);
});

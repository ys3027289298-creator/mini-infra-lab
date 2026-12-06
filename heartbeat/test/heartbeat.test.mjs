
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  jitteredInterval, beatSequence, cohortBeats, peakPerBucket,
} from '../src/heartbeat.mjs';

// 确定性 PRNG，避免概率断言抖动
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('rand=0/1 给出抖动间隔的上下界', () => {
  assert.equal(jitteredInterval(60000, { ratio: 0.1, rand: () => 0 }), 54000);
  assert.equal(jitteredInterval(60000, { ratio: 0.1, rand: () => 1 }), 66000);
});

test('rand=0.5 回到基准间隔', () => {
  assert.equal(jitteredInterval(60000, { ratio: 0.1, rand: () => 0.5 }), 60000);
});

test('ratio=0 时间隔恒定，与随机源无关', () => {
  for (let i = 0; i < 20; i++) {
    assert.equal(jitteredInterval(300000, { ratio: 0, rand: rng(i) }), 300000);
  }
});

test('参数非法时抛错', () => {
  assert.throws(() => jitteredInterval(0), RangeError);
  assert.throws(() => jitteredInterval(-100), RangeError);
  assert.throws(() => jitteredInterval(60000, { ratio: 1 }), RangeError);
  assert.throws(() => jitteredInterval(60000, { rand: () => 2 }), RangeError);
  assert.throws(() => peakPerBucket([1], 0), RangeError);
});

test('固定心跳在同一分钟桶形成整波高峰', () => {
  const times = Array.from({ length: 240 }, () => 3600000); // 全部落在整点
  const load = peakPerBucket(times, 60000);
  assert.equal(load.peak, 240);
  assert.equal(load.occupied, 1);
});

test('加小幅抖动后整点高峰被打散到多个分钟桶', () => {
  const ids = Array.from({ length: 240 }, (_, i) => `client-${i}`);
  const beats = cohortBeats(ids, { baseMs: 3600000, ratio: 0.1, rand: rng(20261207) });
  const load = peakPerBucket(beats.map((b) => b.at), 60000);
  assert.ok(load.peak < 60, `最大分钟桶 ${load.peak}，固定节奏时是 240`);
  assert.ok(load.occupied >= 8, `只占了 ${load.occupied} 个桶`);
  // 抖动幅度 ±10%：间隔不会大到让探活误判，也不会短到形成新高峰
  assert.ok(beats.every((b) => b.intervalMs >= 3240000 && b.intervalMs <= 3960000));
  assert.ok(beats.every((b) => b.at === b.intervalMs)); // startAt=0，时刻与间隔一致
});

test('同一随机种子产生完全相同的心跳计划', () => {
  const a = cohortBeats(['x', 'y', 'z'], { rand: rng(11) });
  const b = cohortBeats(['x', 'y', 'z'], { rand: rng(11) });
  assert.deepEqual(a, b);
});

test('单连接心跳序列严格递增，每跳间隔都在边界内', () => {
  const ts = beatSequence({ baseMs: 300000, ratio: 0.2, count: 20, rand: rng(7) });
  assert.equal(ts.length, 20);
  assert.ok(ts.every((t, i) => i === 0 || t > ts[i - 1]));
  const gaps = ts.map((t, i) => t - (i === 0 ? 0 : ts[i - 1]));
  assert.ok(gaps.every((g) => g >= 240000 && g <= 360000), `间隔越界: ${gaps.join(',')}`);
});

test('count=0 时没有心跳时刻', () => {
  assert.deepEqual(beatSequence({ count: 0 }), []);
  assert.throws(() => beatSequence({ count: -1 }), RangeError);
});

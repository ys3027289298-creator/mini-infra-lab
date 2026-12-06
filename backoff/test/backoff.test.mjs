
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  baseDelay, floorJitter, windowJitter, capHold,
  waitForAttempt, createBackoff, bareJitter,
} from '../src/backoff.mjs';

test('基准退避逐次翻倍', () => {
  assert.equal(baseDelay(0, { baseMs: 1000 }), 1000);
  assert.equal(baseDelay(1, { baseMs: 1000 }), 2000);
  assert.equal(baseDelay(3, { baseMs: 1000 }), 8000);
});

test('基准退避受上限约束', () => {
  assert.equal(baseDelay(20, { baseMs: 1000, maxMs: 60000 }), 60000);
});

test('baseMs 非法时抛错', () => {
  assert.throws(() => baseDelay(0, { baseMs: 0 }), RangeError);
});

test('带下限公式：rand 取 0 时等待落到下限', () => {
  assert.equal(floorJitter(0, { baseMs: 1000, floorMs: 1000, rand: () => 0 }), 1000);
});

test('带下限公式：rand 取 1 时到下限加完整基准', () => {
  assert.equal(floorJitter(0, { baseMs: 1000, floorMs: 1000, rand: () => 1 }), 2000);
});

test('带下限公式：中间随机值按公式取值', () => {
  assert.equal(
    floorJitter(2, { baseMs: 1000, floorMs: 500, rand: () => 0.5 }),
    Math.floor(500 + 4000 * 0.5),
  );
});

test('下限是硬保证：任意随机序列下等待都不低于下限', () => {
  let seed = 1;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 500; i++) {
    const d = floorJitter(i % 5, { baseMs: 1000, floorMs: 2000, rand: rnd });
    assert.ok(d >= 2000, `第 ${i} 次等待 ${d} 跌破下限`);
  }
});

test('反例：只加随机不加下限，rand=0 时等待为 0', () => {
  assert.equal(bareJitter(1000, () => 0), 0);
  assert.equal(bareJitter(1000, () => 0.5), 500);
});

test('窗口抖动把同一波客户端摊到指定窗口', () => {
  assert.equal(windowJitter({ floorMs: 1000, spanMs: 60000, rand: () => 0 }), 1000);
  assert.equal(windowJitter({ floorMs: 1000, spanMs: 60000, rand: () => 1 }), 61000);
  assert.throws(() => windowJitter({ spanMs: 0 }), RangeError);
});

test('触顶后保持在上限并叠加小随机量', () => {
  assert.equal(capHold({ maxMs: 300000, spreadMs: 5000, rand: () => 0 }), 300000);
  assert.equal(capHold({ maxMs: 300000, spreadMs: 5000, rand: () => 1 }), 305000);
});

test('未触顶走抖动翻倍，触顶走上限保持', () => {
  assert.equal(
    waitForAttempt(0, { baseMs: 1000, maxMs: 300000, floorMs: 1000, rand: () => 0 }),
    1000,
  );
  assert.equal(
    waitForAttempt(30, { baseMs: 1000, maxMs: 300000, spreadMs: 0, rand: () => 0 }),
    300000,
  );
});

test('触顶后的小随机随每次调用变化，请求持续分散', () => {
  let seed = 99;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const waits = Array.from({ length: 20 }, () => capHold({ maxMs: 60000, spreadMs: 5000, rand: rnd }));
  assert.ok(waits.every((w) => w >= 60000 && w <= 65000));
  assert.ok(new Set(waits).size > 1);
});

test('退避器按失败次数推进，连接成功后复位', () => {
  const b = createBackoff({ baseMs: 1000, floorMs: 0, rand: () => 1 });
  assert.equal(b.attempt, 0);
  assert.equal(b.next(), 1000);
  assert.equal(b.attempt, 1);
  assert.equal(b.next(), 2000);
  assert.equal(b.next(), 4000);
  b.reset();
  assert.equal(b.attempt, 0);
  assert.equal(b.next(), 1000);
});

test('rand 返回越界值时抛错而不是算出奇怪等待', () => {
  assert.throws(() => floorJitter(0, { rand: () => 2 }), RangeError);
  assert.throws(() => floorJitter(0, { rand: () => -0.1 }), RangeError);
  assert.throws(() => capHold({ rand: () => Number.NaN }), RangeError);
});

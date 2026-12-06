
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a, mulberry32, deriveSeed, rngFor, randomFor, clientOnlySeed,
} from '../src/seed.mjs';

test('FNV-1a 空串等于偏移基值', () => {
  assert.equal(fnv1a(''), 2166136261);
});

test('FNV-1a 稳定且输出 32 位无符号整数', () => {
  assert.equal(fnv1a('device-7'), fnv1a('device-7'));
  for (const s of ['a', 'b', 'device-7', '中文设备标识', 'c0#round3']) {
    const h = fnv1a(s);
    assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff, `${s} -> ${h}`);
  }
});

test('deriveSeed 由客户端标识和当前时间共同决定', () => {
  const t = 1700000000000;
  assert.equal(deriveSeed('d1', t), deriveSeed('d1', t));
  assert.notEqual(deriveSeed('d1', t), deriveSeed('d1', t + 1000));
  assert.notEqual(deriveSeed('d1', t), deriveSeed('d2', t));
});

test('策略版本进入种子域：升级后随机流整体切换', () => {
  assert.notEqual(
    deriveSeed('d1', 1000, { version: 'v1' }),
    deriveSeed('d1', 1000, { version: 'v2' }),
  );
});

test('同一种子的 PRNG 序列完全一致，取值在 [0,1)', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const r = mulberry32(1);
  for (let i = 0; i < 100; i++) {
    const v = r();
    assert.ok(v >= 0 && v < 1);
  }
});

test('同一客户端在不同时刻得到不同随机值', () => {
  const t0 = 1700000000000;
  const vals = new Set([0, 1, 2, 3, 4].map((k) => randomFor('device-xyz', t0 + k * 1000)));
  assert.ok(vals.size > 1, '加了时间分量后跨轮随机值应当变化');
});

test('不同客户端在同一时刻的随机值充分分散', () => {
  const t = 1700000000000;
  const draws = Array.from({ length: 400 }, (_, i) => randomFor(`device-${i}`, t));
  const mean = draws.reduce((a, b) => a + b, 0) / draws.length;
  assert.ok(mean > 0.35 && mean < 0.65, `均值 ${mean} 偏离 0.5 太远`);
  assert.ok(Math.min(...draws) < 0.1);
  assert.ok(Math.max(...draws) > 0.9);
});

test('反例：所有客户端共用同一个种子时首个随机值完全相同', () => {
  const sharedSeed = 20261207;
  const firsts = Array.from({ length: 50 }, () => mulberry32(sharedSeed)());
  assert.equal(new Set(firsts).size, 1);
});

test('反例：种子只用标识时同一设备跨轮等待固定，加上时间后才散开', () => {
  // 复刻 backoff 的公式 wait = floorMs + base * U
  const waitIdOnly = () => {
    const u = mulberry32(clientOnlySeed('device-7'))();
    return Math.floor(1000 + 1000 * u);
  };
  // 时间被完全忽略：无论第几轮，等待都一样，多轮之间仍会同步
  assert.equal(new Set([0, 1, 2, 3].map(() => waitIdOnly())).size, 1);

  const t0 = 1700000000000;
  const waitsWithTime = [0, 1, 2, 3].map(
    (k) => Math.floor(1000 + 1000 * randomFor('device-7', t0 + k * 1000)),
  );
  assert.ok(new Set(waitsWithTime).size > 1, '种子含当前时间后跨轮等待应当不同');
});

test('rngFor 返回的流与 randomFor 的首抽一致', () => {
  const r = rngFor('d', 123456);
  assert.equal(r(), randomFor('d', 123456));
});

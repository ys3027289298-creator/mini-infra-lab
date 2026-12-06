
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a, suggestDelay, assignSlots, resolveWait,
  parseRetryAfter, formatRetryAfter, STRATEGY_TRADEOFFS, chooseStrategy,
} from '../src/reconnect.mjs';

test('fnv1a 稳定且为 32 位无符号', () => {
  assert.equal(fnv1a('gateway-1'), fnv1a('gateway-1'));
  const h = fnv1a('gateway-1');
  assert.ok(h >= 0 && h <= 0xffffffff);
});

test('负载越高建议等待越长，且不超过上限', () => {
  const low = suggestDelay(0.1, { baseMs: 1000, rand: () => 0.5 });
  const mid = suggestDelay(0.6, { baseMs: 1000, rand: () => 0.5 });
  const high = suggestDelay(2.0, { baseMs: 1000, maxMs: 300000, rand: () => 0.5 });
  assert.ok(low < mid, `low=${low} mid=${mid}`);
  assert.ok(mid < high, `mid=${mid} high=${high}`);
  assert.ok(high <= 300000);
});

test('建议延迟叠加 ±10% 抖动：同档客户端收到不同值', () => {
  // load=0.1 落在 band 0，翻倍基准就是 baseMs，抖动因子给出 [0.9, 1.1] 倍
  const a = suggestDelay(0.1, { baseMs: 10000, rand: () => 0 });
  const b = suggestDelay(0.1, { baseMs: 10000, rand: () => 1 });
  assert.equal(a, 9000);
  assert.equal(b, 11000);
});

test('负载非法时抛错', () => {
  assert.throws(() => suggestDelay(Number.NaN), RangeError);
  assert.throws(() => suggestDelay(-0.1), RangeError);
  assert.throws(() => suggestDelay(1, { rand: () => 2 }), RangeError);
});

test('槽位分配：所有客户端都有归属，每个槽不超过容量', () => {
  const ids = Array.from({ length: 200 }, (_, i) => `client-${i}`);
  const r = assignSlots(ids, { slotMs: 10000, slotCapacity: 20, horizonMs: 600000 });
  assert.equal(r.assignments.length, 200);
  assert.equal(r.overflowCount, 0);
  assert.ok(r.used.every((u) => u <= 20));
  assert.equal(r.used.reduce((a, b) => a + b, 0), 200);
  // 每个已分配时刻都落在槽边界上
  assert.ok(r.assignments.every((a) => a.overflow || a.delayMs === a.slot * 10000));
});

test('槽位总量不足时溢出客户端被标记 overflow', () => {
  const r = assignSlots(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], {
    slotMs: 10000, slotCapacity: 2, horizonMs: 30000, // 3 槽 * 2 = 6 个位置
  });
  assert.equal(r.slotCount, 3);
  assert.equal(r.overflowCount, 4);
  assert.ok(r.assignments.some((a) => a.overflow && a.delayMs === 30000));
});

test('槽位分配对同一批输入确定性可复现', () => {
  const ids = ['x', 'y', 'z', 'a', 'b'];
  const a = assignSlots(ids);
  const b = assignSlots(ids);
  assert.deepEqual(a.assignments.map((x) => x.slot), b.assignments.map((x) => x.slot));
  assert.deepEqual(a.assignments, b.assignments);
});

test('非法调度参数抛错', () => {
  assert.throws(() => assignSlots(['a'], { slotMs: 0 }), RangeError);
  assert.throws(() => assignSlots(['a'], { horizonMs: 0 }), RangeError);
  assert.throws(() => assignSlots(['a'], { slotCapacity: 0 }), RangeError);
});

test('客户端仲裁：有服务端指令时服务端优先', () => {
  assert.equal(resolveWait({ localMs: 2000, serverMs: 30000 }), 30000);
});

test('客户端仲裁：没有指令时用本地退避', () => {
  assert.equal(resolveWait({ localMs: 2000, serverMs: null }), 2000);
  assert.equal(resolveWait({ localMs: 2000 }), 2000);
});

test('客户端上限对两条路线都生效，防止调度时刻远超可接受恢复时间', () => {
  assert.equal(resolveWait({ localMs: 999999, maxMs: 300000 }), 300000);
  assert.equal(resolveWait({ serverMs: 999999, maxMs: 300000 }), 300000);
  assert.equal(resolveWait({ localMs: -5, maxMs: 300000 }), 0);
  assert.throws(() => resolveWait({ maxMs: -1 }), RangeError);
});

test('Retry-After 秒数形式解析为毫秒', () => {
  assert.equal(parseRetryAfter('30'), 30000);
  assert.equal(parseRetryAfter('1.5'), 1500);
  assert.equal(parseRetryAfter('0'), 0);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(undefined), null);
});

test('Retry-After HTTP 日期形式按当前时间算延迟', () => {
  const now = Date.parse('2026-12-07T00:00:00Z');
  const v = parseRetryAfter('Mon, 07 Dec 2026 00:01:00 GMT', { nowMs: now });
  assert.equal(v, 60000);
  assert.equal(parseRetryAfter('not-a-date'), null);
});

test('格式化与解析往返：毫秒向上取整成秒', () => {
  assert.equal(formatRetryAfter(1500), '2');
  assert.equal(formatRetryAfter(30000), '30');
  assert.equal(formatRetryAfter(0), '0');
  assert.equal(parseRetryAfter(formatRetryAfter(1500)), 2000);
  assert.throws(() => formatRetryAfter(-1), RangeError);
});

test('取舍矩阵包含两条路线及三个关注维度', () => {
  assert.equal(STRATEGY_TRADEOFFS.length, 2);
  for (const row of STRATEGY_TRADEOFFS) {
    assert.ok(row.strategy && row.coordination && row.control && row.complexity && row.autonomy);
  }
});

test('路线选择：服务端能调度且客户端受管时走服务端，否则本地抖动兜底', () => {
  assert.equal(chooseStrategy({ serverDirectiveSupported: true, managedClients: true }), 'server-directed');
  assert.equal(chooseStrategy({ serverDirectiveSupported: true, managedClients: false }), 'local-jitter');
  assert.equal(chooseStrategy({ serverDirectiveSupported: false, managedClients: true }), 'local-jitter');
  assert.equal(chooseStrategy(), 'local-jitter');
});

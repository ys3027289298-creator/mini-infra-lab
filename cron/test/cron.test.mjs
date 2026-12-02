
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextRun, catchUp, canStart, shiftForZone,
  lockExpiry, renewAfter, createLockStore, rankAcquire, createLedger, batchRun,
} from '../src/cron.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('未到点返回下次时间', () => {
  assert.equal(nextRun(1000, 0, 500), 1000);
});
test('已过点返回下一个整点', () => {
  assert.equal(nextRun(1000, 0, 1500), 2000);
});
test('非法间隔返回 null', () => {
  assert.equal(nextRun(0, 0, 100), null);
});

test('错过一次补一次', () => {
  assert.deepEqual(catchUp(1000, 0, 1500), [1000]);
});
test('错过多次默认只补一次', () => {
  assert.equal(catchUp(1000, 0, 5500).length, 1);
});
test('可配置补偿次数', () => {
  assert.equal(catchUp(1000, 0, 5500, { maxCatchUp: 3 }).length, 3);
});
test('没到点不补', () => {
  assert.deepEqual(catchUp(1000, 1000, 500), []);
});

test('无运行可启动', () => {
  assert.equal(canStart(null, 100).ok, true);
});
test('正在运行不能启动', () => {
  assert.equal(canStart(100, 150).reason, 'still_running');
});
test('锁过期可启动', () => {
  assert.equal(canStart(100, 5000, { lockMs: 1000 }).reason, 'lock_expired');
});

test('时区偏移', () => {
  assert.equal(shiftForZone(3600000, 60), 0);
});
test('零偏移不变', () => {
  assert.equal(shiftForZone(1000, 0), 1000);
});

// —— 抢占与锁过期 ——
test('锁过期等于九十九分位乘系数，向上取整', () => {
  assert.equal(lockExpiry(1000, { factor: 1.5 }), 1500);
  assert.equal(lockExpiry(1001, { factor: 1.5 }), 1502);
});
test('分位为负或样本为空时回退到下限', () => {
  assert.equal(lockExpiry(-1, { factor: 1.5 }), 0);
  assert.equal(lockExpiry(0), 0);
  assert.equal(lockExpiry(1000, { factor: 1.5, floorMs: 2000 }), 2000);
});
test('非法系数被拒', () => {
  assert.equal(lockExpiry(1000, { factor: 0 }), null);
});
test('续租间隔取过期时间的三分之一', () => {
  assert.equal(renewAfter(1500), 500);
  assert.equal(renewAfter(1500, { fraction: 0.5 }), 750);
});

// —— 原子抢占：写入成功才跑 ——
test('空锁可抢占，抢占成功返回 ok', () => {
  const s = createLockStore({ mode: 'row' });
  const r = s.acquire({ owner: 'a', now: 0, ttlMs: 1000 });
  assert.equal(r.ok, true);
  assert.equal(r.lock.owner, 'a');
});
test('两个节点同一时刻抢占，只有一个成功', () => {
  const s = createLockStore();
  const a = s.acquire({ owner: 'a', now: 0, ttlMs: 1000 });
  const b = s.acquire({ owner: 'b', now: 0, ttlMs: 1000 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'held');
  assert.equal(s.peek().owner, 'a');
});
test('持锁者续租推后过期时间', () => {
  const s = createLockStore();
  s.acquire({ owner: 'a', now: 0, ttlMs: 1000 });
  const r = s.acquire({ owner: 'a', now: 200, ttlMs: 1000, renew: true });
  assert.equal(r.ok, true);
  assert.equal(s.peek().expiresAt, 1200);
  assert.equal(s.peek().renewals, 1);
});
test('已过期锁可被抢占，旧持有者续租失败', () => {
  const s = createLockStore();
  s.acquire({ owner: 'a', now: 0, ttlMs: 1000 });
  const taker = s.acquire({ owner: 'b', now: 1000, ttlMs: 1000 });
  assert.equal(taker.ok, true);
  assert.equal(s.peek().owner, 'b');
  const stale = s.acquire({ owner: 'a', now: 1000, ttlMs: 1000, renew: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'not_owner');
  assert.equal(s.peek().owner, 'b');
});
test('续租可由持有者完成，非持有者不能', () => {
  const s = createLockStore();
  s.acquire({ owner: 'a', now: 0, ttlMs: 1000 });
  assert.equal(s.acquire({ owner: 'b', now: 0, ttlMs: 1000, renew: true }).reason, 'not_owner');
});
test('外部协调服务按版本号 CAS，拿旧版本写失败', () => {
  const s = createLockStore({ mode: 'zk' });
  const a = s.acquire({ owner: 'a', now: 0, ttlMs: 1000, readVersion: 0 });
  assert.equal(a.ok, true);
  assert.equal(s.peek().version, 1);
  // c 读到版本 0 又晚了一步，提交时版本已变，写失败
  const c = s.acquire({ owner: 'c', now: 0, ttlMs: 1000, readVersion: 0 });
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'stale_version');
});
test('抢占方式按抢占延迟与恢复时间之和排序', () => {
  const rank = rankAcquire([
    { mode: 'row', acquireMs: 2, recoverMs: 30 }, // 32
    { mode: 'zk', acquireMs: 8, recoverMs: 1 },   // 9
  ]);
  assert.equal(rank.length, 2);
  assert.equal(rank[0].mode, 'zk');
  assert.equal(rank[0].score, 9);
});

// —— 幂等批次 ——
test('同一批次重放只执行一次', () => {
  const ledger = createLedger();
  assert.equal(batchRun(ledger, 'B-1'), 'applied');
  assert.equal(batchRun(ledger, 'B-1'), 'skipped');
  assert.equal(ledger.entries('B-1').length, 1);
});
test('同一份调度事件重放两次得到同样的执行次数', () => {
  const events = ['B-1', 'B-2', 'B-1', 'B-3', 'B-1'];
  const run = () => {
    const ledger = createLedger();
    return events.map((id) => batchRun(ledger, id));
  };
  assert.deepEqual(run(), run());
  assert.equal(run().filter((x) => x === 'applied').length, 3);
});
test('缺批次号拒绝执行，避免无标记的副作用', () => {
  const ledger = createLedger();
  assert.equal(batchRun(ledger, ''), 'rejected');
  assert.equal(batchRun(ledger, null), 'rejected');
});

// —— 续租失败即中止 ——
test('续租失败主动中止，台账不留记录', () => {
  const ledger = createLedger();
  const r = batchRun(ledger, 'B-9', { steps: 3, renew: () => ({ ok: false, reason: 'not_owner' }) });
  assert.equal(r, 'aborted');
  assert.equal(ledger.has('B-9'), false);
});
test('续租一直成功则执行完成', () => {
  const ledger = createLedger();
  const r = batchRun(ledger, 'B-10', { steps: 3, renew: () => ({ ok: true }) });
  assert.equal(r, 'applied');
});

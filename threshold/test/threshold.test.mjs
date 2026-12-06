
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  relativeError,
  dbConcurrency,
  qpsFromConnections,
  thresholdQps,
  tightestLayer,
  deriveChainThreshold,
  calibrateThreshold,
  admitByThreshold,
} from '../src/threshold.mjs';

test('相对误差', () => {
  assert.equal(relativeError(180, 168), 12 / 168);
  assert.equal(relativeError(1, 0), Infinity);
});

test('数据库连接扣除预留后作为并发上限', () => {
  assert.equal(dbConcurrency({ connections: 200, reserve: 0.1 }), 180);
  assert.equal(dbConcurrency({ connections: 100 }), 90);
  assert.throws(() => dbConcurrency({ connections: 0 }), /positive/);
  assert.throws(() => dbConcurrency({ connections: 10, reserve: 1 }), /reserve/);
});

test('连接数按占用时长换算 QPS', () => {
  // 180 条连接、每次查询占 200ms → 180 / 0.2 = 900 qps
  assert.equal(qpsFromConnections(180, 200), 900);
  assert.throws(() => qpsFromConnections(10, 0), /holdMs/);
});

test('并发阈值按请求耗时换算限流 QPS', () => {
  assert.equal(thresholdQps(180, 200), 900);
});

test('取最紧的一层', () => {
  const w = tightestLayer([
    { name: 'app', concurrency: 480 },
    { name: 'db', concurrency: 180 },
    { name: 'gw', concurrency: 2000 },
  ]);
  assert.equal(w.name, 'db');
  assert.equal(tightestLayer([]), null);
});

test('冷启动（命中率 0）：链路阈值卡在数据库 180', () => {
  const r = deriveChainThreshold({
    dbConnections: 200,
    dbReserve: 0.1,
    appWorkers: 480,
    gatewayConcurrency: 2000,
    cacheHitRate: 0,
  });
  assert.equal(r.threshold, 180);
  assert.equal(r.bottleneck, 'database_equiv');
  assert.equal(r.dbCeiling, 180);
});

test('预热后命中率 0.9：DB 折算到总入口放宽 10 倍，阈值改由应用层 480 决定', () => {
  const r = deriveChainThreshold({
    dbConnections: 200,
    dbReserve: 0.1,
    appWorkers: 480,
    gatewayConcurrency: 2000,
    cacheHitRate: 0.9,
  });
  assert.equal(r.dbEquivalentTotal, 1800);
  assert.equal(r.threshold, 480);
  assert.equal(r.bottleneck, 'app');
});

test('网关比应用更紧时取网关', () => {
  const r = deriveChainThreshold({
    dbConnections: 5000,
    appWorkers: 480,
    gatewayConcurrency: 300,
    cacheHitRate: 0.95,
  });
  assert.equal(r.threshold, 300);
  assert.equal(r.bottleneck, 'gateway');
});

test('高命中率把 DB 约束抬过所有层时，最小值仍是其他层', () => {
  const r = deriveChainThreshold({
    dbConnections: 100,
    dbReserve: 0,
    appWorkers: 1000,
    gatewayConcurrency: 1000,
    cacheHitRate: 0.99,
  });
  // db 折算 = 100 / 0.01 = 10000
  assert.equal(r.dbEquivalentTotal, 10000);
  assert.equal(r.threshold, 1000);
});

test('非法命中率抛错', () => {
  assert.throws(() => deriveChainThreshold({
    dbConnections: 10, appWorkers: 10, gatewayConcurrency: 10, cacheHitRate: 1,
  }), /cacheHitRate/);
});

test('来源校准：倒推 180 对压测实测 168，误差 7.1% 在两成内', () => {
  const c = calibrateThreshold(180, 168);
  assert.ok(Math.abs(c.error - 0.07142857) < 1e-6);
  assert.equal(c.withinTolerance, true);
});

test('来源校准：预热后倒推 480 对实测 445，误差 7.9%', () => {
  const c = calibrateThreshold(480, 445);
  assert.ok(c.error < 0.2);
  assert.equal(c.withinTolerance, true);
});

test('来源校准：拍脑袋阈值偏离实测超过两成则不可用', () => {
  const c = calibrateThreshold(1000, 168);
  assert.equal(c.withinTolerance, false);
});

test('准入判定：阈值内放行，到阈值即拦', () => {
  assert.deepEqual(admitByThreshold({ inFlight: 100, threshold: 180 }).admit, true);
  const over = admitByThreshold({ inFlight: 180, threshold: 180 });
  assert.equal(over.admit, false);
  assert.equal(over.reason, 'over_threshold');
  assert.throws(() => admitByThreshold({ inFlight: 1, threshold: 0 }), /threshold/);
});

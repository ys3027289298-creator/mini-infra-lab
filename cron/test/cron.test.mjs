
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRun, catchUp, canStart, shiftForZone } from '../src/cron.mjs';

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

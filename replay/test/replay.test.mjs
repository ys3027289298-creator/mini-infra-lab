
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { record, next, compare, scale } from '../src/replay.mjs';

test('录制带序号', () => {
  assert.equal(record([{ a: 1 }])[0].seq, 1);
});
test('回放按序取', () => {
  assert.equal(next([{ a: 1 }], 0).call.a, 1);
});
test('游标后移', () => {
  assert.equal(next([{ a: 1 }], 0).cursor, 1);
});
test('取完标记完成', () => {
  assert.equal(next([], 0).done, true);
});
test('一致判定相同', () => {
  assert.equal(compare([{ a: 1 }], [{ a: 1 }]).same, true);
});
test('不一致定位到调用序号', () => {
  assert.equal(compare([{ a: 1 }, { b: 2 }], [{ a: 1 }, { b: 3 }]).at, 2);
});
test('长度不同判不一致', () => {
  assert.equal(compare([{ a: 1 }], []).same, false);
});
test('时间缩放', () => {
  assert.equal(scale(1000, 2), 2000);
});
test('缩放不为负', () => {
  assert.equal(scale(1000, -1), 0);
});

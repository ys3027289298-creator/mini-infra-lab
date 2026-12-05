
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { majority, quorum, available, elect } from '../src/quorum.mjs';

test('三节点多数派是二', () => {
  assert.equal(majority(3), 2);
});
test('五节点多数派是三', () => {
  assert.equal(majority(5), 3);
});
test('单节点多数派是一', () => {
  assert.equal(majority(1), 1);
});
test('默认读写都用多数派', () => {
  const q = quorum(3);
  assert.deepEqual([q.read, q.write], [2, 2]);
});
test('读写加起来超过总数才安全', () => {
  assert.equal(quorum(3).safe, true);
});
test('读写过小不安全', () => {
  assert.equal(quorum(3, { read: 1, write: 1 }).safe, false);
});
test('多数存活可用', () => {
  assert.equal(available(2, 3).available, true);
});
test('少数存活不可用', () => {
  assert.equal(available(1, 3).available, false);
});
test('选票最多者当选', () => {
  assert.equal(elect({ a: 1, b: 2 }).leader, 'b');
});
test('票数达标才算当选', () => {
  assert.equal(elect({ a: 3, b: 1 }).quorum, true);
});
test('票数不达标', () => {
  assert.equal(elect({ a: 1, b: 1 }).quorum, false);
});
test('无票返回 null', () => {
  assert.equal(elect({}), null);
});

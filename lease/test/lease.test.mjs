
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLease, renewAt } from '../src/lease.mjs';

test('首次获取成功', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  assert.equal(l.acquire('k', 'a').ok, true);
});
test('被占时别人拿不到', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'b').reason, 'held');
});
test('自己可以重入', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.acquire('k', 'a').ok, true);
});
test('过期后可被抢占', () => {
  let t = 0;
  const l = createLease({ now: () => t, ttlMs: 100 });
  l.acquire('k', 'a');
  t = 200;
  assert.equal(l.acquire('k', 'b').ok, true);
});
test('续期成功', () => {
  let t = 0;
  const l = createLease({ now: () => t, ttlMs: 100 });
  l.acquire('k', 'a');
  t = 50;
  assert.equal(l.renew('k', 'a').ok, true);
});
test('非持有者不能续期', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.renew('k', 'b').reason, 'not_owner');
});
test('过期后不能续期', () => {
  let t = 0;
  const l = createLease({ now: () => t, ttlMs: 100 });
  l.acquire('k', 'a');
  t = 200;
  assert.equal(l.renew('k', 'a').reason, 'expired');
});
test('释放成功', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.release('k', 'a').ok, true);
});
test('非持有者不能释放', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.release('k', 'b').reason, 'not_owner');
});
test('查询持有者', () => {
  let t = 0;
  const l = createLease({ now: () => t });
  l.acquire('k', 'a');
  assert.equal(l.holder('k'), 'a');
});
test('过期后无持有者', () => {
  let t = 0;
  const l = createLease({ now: () => t, ttlMs: 100 });
  l.acquire('k', 'a');
  t = 200;
  assert.equal(l.holder('k'), null);
});
test('清理过期租约', () => {
  let t = 0;
  const l = createLease({ now: () => t, ttlMs: 100 });
  l.acquire('k', 'a');
  t = 200;
  assert.deepEqual(l.sweep(), ['k']);
});
test('续期窗口在过期前一半', () => {
  assert.equal(renewAt(1000), 500);
});

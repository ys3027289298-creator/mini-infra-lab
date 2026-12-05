
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysLeft, needsRenewal, matchesHost, validateChain, renewalAheadDays } from '../src/cert.mjs';

const DAY = 86400000;
const now = Date.UTC(2026, 0, 1);

test('剩余天数', () => {
  assert.equal(daysLeft(now + 10 * DAY, now), 10);
});
test('过期是负数', () => {
  assert.ok(daysLeft(now - DAY, now) < 0);
});

test('快到期要轮换', () => {
  assert.equal(needsRenewal(now + 10 * DAY, now).renew, true);
});
test('还早就不要', () => {
  assert.equal(needsRenewal(now + 100 * DAY, now).renew, false);
});
test('已过期也标记', () => {
  assert.equal(needsRenewal(now - DAY, now).expired, true);
});
test('提前量可调', () => {
  assert.equal(needsRenewal(now + 10 * DAY, now, { aheadDays: 5 }).renew, false);
});

test('精确匹配', () => {
  assert.equal(matchesHost('a.com', 'a.com'), true);
});
test('通配符匹配一级', () => {
  assert.equal(matchesHost('x.a.com', '*.a.com'), true);
});
test('通配符不匹配裸域', () => {
  assert.equal(matchesHost('a.com', '*.a.com'), false);
});
test('通配符不匹配多级', () => {
  assert.equal(matchesHost('x.y.a.com', '*.a.com'), false);
});
test('不同域名不匹配', () => {
  assert.equal(matchesHost('b.com', '*.a.com'), false);
});

test('完整链通过', () => {
  const r = validateChain([{ subject: 'leaf', issuer: 'mid' }, { subject: 'mid', issuer: 'root' }, { subject: 'root', issuer: 'root' }]);
  assert.equal(r.ok, true);
});
test('断链被指出', () => {
  const r = validateChain([{ subject: 'leaf', issuer: 'x' }, { subject: 'mid', issuer: 'root' }]);
  assert.equal(r.reason, 'broken');
});
test('空链报错', () => {
  assert.equal(validateChain([]).reason, 'empty');
});

test('提前量含缓冲', () => {
  assert.equal(renewalAheadDays(3, 2), 12);
});
test('非法参数返回 -1', () => {
  assert.equal(renewalAheadDays(-1, 1), -1);
});

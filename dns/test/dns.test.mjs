
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRecord, ttlLeft, isStale, failover, normalizeName } from '../src/dns.mjs';

test('选优先级最高的可用记录', () => {
  const r = pickRecord([{ ip: 'a', priority: 1 }, { ip: 'b', priority: 5 }]);
  assert.equal(r.ip, 'b');
});
test('挂掉的不参与', () => {
  const r = pickRecord([{ ip: 'a', priority: 5, up: false }, { ip: 'b', priority: 1 }]);
  assert.equal(r.ip, 'b');
});
test('全挂返回 null', () => {
  assert.equal(pickRecord([{ ip: 'a', up: false }]), null);
});

test('TTL 剩余', () => {
  assert.equal(ttlLeft({ ttl: 60, at: 0 }, 10000), 50000);
});
test('过期后剩余为 0', () => {
  assert.equal(ttlLeft({ ttl: 1, at: 0 }, 5000), 0);
});
test('过期判定', () => {
  assert.equal(isStale({ ttl: 1, at: 0 }, 5000), true);
});

test('主记录可用时用主', () => {
  const r = failover([{ priority: 10 }, { priority: 5 }]);
  assert.equal(r.active, 'primary');
});
test('主挂切备', () => {
  const r = failover([{ priority: 10, up: false }, { priority: 5 }]);
  assert.equal(r.active, 'backup');
  assert.equal(r.index, 1);
});
test('全挂返回 none', () => {
  assert.equal(failover([{ priority: 10, up: false }]).active, 'none');
});

test('小写归一', () => {
  assert.equal(normalizeName('A.COM'), 'a.com');
});
test('去掉末尾点', () => {
  assert.equal(normalizeName('a.com.'), 'a.com');
});
test('空值返回空串', () => {
  assert.equal(normalizeName(null), '');
});

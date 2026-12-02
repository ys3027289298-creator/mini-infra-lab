
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchRoute, rewriteHeaders, proxyTimeout, retryable } from '../src/proxy.mjs';

const routes = [{ prefix: '/api/a', target: 'a' }, { prefix: '/api', target: 'b' }, { exact: '/', target: 'root' }];
test('最长前缀优先', () => {
  assert.equal(matchRoute('/api/a/x', routes).target, 'a');
});
test('短前缀兜底', () => {
  assert.equal(matchRoute('/api/b', routes).target, 'b');
});
test('精确匹配优先', () => {
  assert.equal(matchRoute('/', routes).target, 'root');
});
test('无匹配返回 null', () => {
  assert.equal(matchRoute('/x', routes), null);
});

test('剥离内部头', () => {
  assert.equal(rewriteHeaders({ 'x-internal-token': 's' })['x-internal-token'], undefined);
});
test('追加转发 IP', () => {
  assert.equal(rewriteHeaders({}, { clientIp: '1.1.1.1' })['x-forwarded-for'], '1.1.1.1');
});
test('已有转发头则追加', () => {
  const h = rewriteHeaders({ 'x-forwarded-for': '2.2.2.2' }, { clientIp: '1.1.1.1' });
  assert.equal(h['x-forwarded-for'], '2.2.2.2, 1.1.1.1');
});

test('代理超时大于上游', () => {
  assert.equal(proxyTimeout(1000, { slackMs: 500 }), 1500);
});
test('默认留出余量', () => {
  assert.ok(proxyTimeout(1000) > 1000);
});

test('GET 网关错误可重试', () => {
  assert.equal(retryable('GET', 502), true);
});
test('POST 不重试', () => {
  assert.equal(retryable('POST', 502), false);
});
test('4xx 不重试', () => {
  assert.equal(retryable('GET', 404), false);
});

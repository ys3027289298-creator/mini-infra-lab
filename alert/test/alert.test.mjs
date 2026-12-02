
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAlerter, evaluateCertExpiry } from '../src/alert.mjs';

const DAY = 86400000;

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('首次告警发出', () => {
  assert.equal(createAlerter().fire({ name: 'cpu' }).ok, true);
});
test('窗口内去重', () => {
  const c = clock();
  const a = createAlerter({ dedupeMs: 100, now: c.now });
  a.fire({ name: 'cpu' });
  c.tick(50);
  assert.equal(a.fire({ name: 'cpu' }).reason, 'deduped');
});
test('窗口外可再发', () => {
  const c = clock();
  const a = createAlerter({ dedupeMs: 100, now: c.now });
  a.fire({ name: 'cpu' });
  c.tick(200);
  assert.equal(a.fire({ name: 'cpu' }).ok, true);
});
test('不同告警互不影响', () => {
  const a = createAlerter();
  a.fire({ name: 'cpu' });
  assert.equal(a.fire({ name: 'mem' }).ok, true);
});
test('静默期内不发', () => {
  const a = createAlerter();
  a.silence('cpu');
  assert.equal(a.fire({ name: 'cpu' }).reason, 'silenced');
});
test('解除静默后可发', () => {
  const a = createAlerter();
  a.silence('cpu');
  a.unsilence('cpu');
  assert.equal(a.fire({ name: 'cpu' }).ok, true);
});
test('上游挂了抑制下游', () => {
  assert.deepEqual(createAlerter().suppress(true, ['db', 'cache']), ['db', 'cache']);
});
test('上游正常不抑制', () => {
  assert.deepEqual(createAlerter().suppress(false, ['db']), []);
});
test('持续过久升级', () => {
  const c = clock();
  const a = createAlerter({ now: c.now });
  a.fire({ name: 'cpu' });
  c.tick(400000);
  assert.equal(a.escalate({ name: 'cpu' }), 'escalated');
});
test('未超时保持原级', () => {
  const c = clock();
  const a = createAlerter({ now: c.now });
  a.fire({ name: 'cpu' });
  assert.equal(a.escalate({ name: 'cpu' }), 'normal');
});

// —— 证书到期告警：只看剩余天数，解析失败按最保守假设 ——
test('剩余天数小于阈值才告警', () => {
  const r = evaluateCertExpiry({ days: 10, aheadDays: 30 });
  assert.equal(r.alert, true);
});
test('剩余天数大于阈值不告警', () => {
  const r = evaluateCertExpiry({ days: 100, aheadDays: 30 });
  assert.equal(r.alert, false);
});
test('已经过期也算告警', () => {
  const r = evaluateCertExpiry({ days: -1, aheadDays: 30 });
  assert.equal(r.alert, true);
  assert.equal(r.expired, true);
});
test('拿不到剩余天数按最保守假设告警', () => {
  const r = evaluateCertExpiry({});
  assert.equal(r.parsed, false);
  assert.equal(r.failSafe, true);
  assert.equal(r.alert, true);
});
test('解析失败按最保守假设告警', () => {
  const r = evaluateCertExpiry({ days: 0, parsed: false });
  assert.equal(r.alert, true);
});

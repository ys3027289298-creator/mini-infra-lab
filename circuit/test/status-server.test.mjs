
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startStatusServer } from '../src/status-server.mjs';
import { createBreaker, BreakerRegistry } from '../src/circuit.mjs';

test('只读状态服务：健康检查 / 快照 JSON / 404 / 对照实验 / 面板 HTML', async () => {
  const registry = new BreakerRegistry();
  const breaker = createBreaker({ name: 'order-svc', failureThreshold: 2, autoTimer: false });
  breaker.record(false);
  breaker.record(false);
  registry.add('order-svc', breaker);

  const started = await startStatusServer({ registry, port: 0, host: '127.0.0.1' });
  try {
    const health = await fetch(started.api.health).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.readOnly, true);

    const listRes = await fetch(started.api.circuits);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.readOnly, true);
    assert.equal(list.circuits.length, 1);
    assert.equal(list.circuits[0].name, 'order-svc');
    assert.equal(list.circuits[0].state, 'open');
    assert.equal(list.circuits[0].failures, 2);
    assert.ok('cooldownLeftMs' in list.circuits[0]);

    const one = await fetch(`${started.url}api/circuits/order-svc`).then((r) => r.json());
    assert.equal(one.state, 'open');
    assert.equal(one.failures, 2);
    assert.equal(one.failureThreshold, 2);

    const missing = await fetch(`${started.url}api/circuits/does-not-exist`);
    assert.equal(missing.status, 404);

    const lab = await fetch(started.api.lab).then((r) => r.json());
    assert.equal(lab.ok, true);
    assert.ok(lab.classes.length >= 3);
    for (const c of lab.classes) {
      assert.ok(c.timed.recoveryMs > 0);
      assert.ok(c.continuous.probeRequests > 0);
      assert.ok(['timed', 'continuous'].includes(c.recommendation));
    }

    const htmlRes = await fetch(started.url);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const html = await htmlRes.text();
    assert.ok(html.includes('只读'), '面板包含只读声明');
    assert.ok(html.includes('/api/circuits'), '面板轮询状态接口');
    assert.ok(html.includes('定时试探') && html.includes('持续探测'), '面板包含两条路线对照');
    // 反例约束：界面不得有任何变更熔断状态的控件/写请求（唯一按钮是主题切换）
    const buttons = [...html.matchAll(/<button\b[^>]*>/gi)].map((m) => m[0]);
    assert.equal(buttons.length, 1, '页面只有主题切换一个按钮');
    assert.match(buttons[0], /themeToggle/, '唯一按钮是主题切换');
    assert.ok(!/\/api\/[^"' ]*(close|reset|manual|open)/i.test(html), '没有关闭/手动操作类接口');
    assert.ok(!/method:\s*['"]POST/.test(html), '前端不发起写请求');
    assert.ok(!/<form\b/i.test(html), '页面没有提交表单（无写操作）');

    const post = await fetch(`${started.url}api/circuits/order-svc`, { method: 'POST' });
    assert.equal(post.status, 405);
    const put = await fetch(`${started.url}api/circuits/order-svc`, { method: 'PUT' });
    assert.equal(put.status, 405);

    const unknown = await fetch(`${started.url}nope`);
    assert.equal(unknown.status, 404);
  } finally {
    await started.close();
    breaker.dispose();
  }
});

test('无注册表时接口仍可用，电路列表为空', async () => {
  const started = await startStatusServer({ port: 0, host: '127.0.0.1' });
  try {
    const list = await fetch(started.api.circuits).then((r) => r.json());
    assert.deepEqual(list.circuits, []);
    const html = await fetch(started.url).then((r) => r.text());
    assert.ok(html.includes('只读监控'));
  } finally {
    await started.close();
  }
});

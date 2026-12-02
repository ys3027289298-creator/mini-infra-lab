// 配置下发可靠性链路自检：ACK/轮询间隔、启动回退与显式上报、幂等重放、
// 配置-代码版本绑定与一起回滚、本地基础配置兜底、推/拉对照打分。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  pollIntervalFor, ackDeadlineMs, worstCaseConvergenceMs, contentHash, deepEqual,
  createAckTracker, resolveBootConfig, createMemorySnapshot, createFileSnapshot,
  replayConfigEvents, createConfigClient, splitBaseAndDynamic, composeConfigLayers,
  validateBaseConfig, loadLocalBaseConfig, createReleaseRegistry,
  checkCodeConfigCompatibility, applyReleaseRollback, compareDeliveryModes,
} from '../src/config.mjs';

const SCHEMA = {
  port: { type: 'number', required: true, range: [1, 65535] },
  switchX: { type: 'boolean' },
};
const V1 = { port: 8080, switchX: false };
const V2 = { port: 8080, switchX: true };
const V3 = { port: 9090, switchX: true };

// 手动定时器：记录回调，测试里显式驱动，避免真实 sleep 造成 flake
function manualTimers() {
  const timers = new Map();
  let seq = 1;
  return {
    setTimer(fn, ms) { const id = seq++; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    ids() { return [...timers.keys()]; },
    msOf(id) { return timers.get(id)?.ms; },
    async run(id) {
      const t = timers.get(id);
      timers.delete(id);
      await t.fn();
    },
  };
}

// ---------- 时效策略 ----------

test('轮询间隔由可容忍过期时长导出（默认 SLA=60s）', () => {
  assert.equal(pollIntervalFor(60000), 29900); // (60000-200)/2，留一次失败轮询余量
  assert.equal(ackDeadlineMs(), 6000);        // (2+1)*2000：三投确认窗口
  assert.equal(pollIntervalFor(60000, { degradeMs: ackDeadlineMs() }), 26900);
  assert.equal(worstCaseConvergenceMs(29900), 60000);
  assert.equal(worstCaseConvergenceMs(26900, { degradeMs: 6000 }), 60000);
});

test('间隔随容忍时长单调；非法参数返回 -1；紧 SLA 夹到下限', () => {
  assert.ok(pollIntervalFor(120000) > pollIntervalFor(60000));
  assert.equal(pollIntervalFor(-1), -1);
  assert.equal(pollIntervalFor(0), -1);
  assert.equal(pollIntervalFor(100, { minIntervalMs: 10 }), 10);
});

test('推/拉对照的间隔与最坏上界自洽', () => {
  const cmp = compareDeliveryModes();
  assert.equal(cmp.intervals.pullOnlyIntervalMs, 29900);
  assert.equal(cmp.intervals.hybridPollIntervalMs, 26900);
  const push = cmp.modes.find((m) => m.id === 'push');
  const pull = cmp.modes.find((m) => m.id === 'pull');
  assert.ok(push.meetsStalenessSla);
  assert.ok(pull.meetsStalenessSla);
  assert.equal(push.worstCaseLatencyMs, 60000);
  assert.equal(pull.worstCaseLatencyMs, 60000);
  assert.equal(cmp.binaryChoice, 'push'); // 等权下典型延迟差距主导
  assert.deepEqual(cmp.ranking.map((r) => r.id), ['push', 'pull']);
  assert.doesNotThrow(() => JSON.stringify(cmp)); // 无 Infinity 泄漏
  assert.deepEqual(compareDeliveryModes(), compareDeliveryModes()); // 纯函数确定性
});

// ---------- 指纹与深比较 ----------

test('内容指纹与键顺序无关、与值相关', () => {
  assert.equal(contentHash({ a: 1, b: 2 }), contentHash({ b: 2, a: 1 }));
  assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }));
  assert.equal(deepEqual({ a: [1, 2], b: { c: true } }, { b: { c: true }, a: [1, 2] }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false);
});

// ---------- ACK 状态机 ----------

test('ACK 正常确认 / 未知 ack / 超时重传耗尽降级', () => {
  const ack = createAckTracker({ timeoutMs: 1000, maxRetries: 2 });
  ack.send({ id: 'ok', version: 1, at: 0 });
  assert.equal(ack.acknowledge('ok', { at: 500 }).rttMs, 500);
  assert.equal(ack.acknowledge('ghost').action, 'ignored_unknown_ack');

  ack.send({ id: 'lost', version: 2, at: 0 });
  assert.equal(ack.tick({ at: 999 }).length, 0);
  let acts = ack.tick({ at: 1000 });
  assert.equal(acts[0].action, 'retry_push');
  assert.equal(acts[0].attempt, 2);
  acts = ack.tick({ at: 2000 });
  assert.equal(acts[0].action, 'retry_push');
  assert.equal(acts[0].attempt, 3);
  acts = ack.tick({ at: 3000 });
  assert.equal(acts[0].action, 'degrade_to_poll');
  assert.equal(ack.pendingCount(), 0);
});

// ---------- 启动回退链与显式上报 ----------

test('远端加载成功：用远端值并合并本地基础配置', () => {
  const d = resolveBootConfig({
    loaded: { ok: true, version: 7, config: V2 },
    schema: SCHEMA, baseConfig: { configCenterEndpoint: 'http://cfg:8080' }, at: 1,
  });
  assert.equal(d.source, 'remote');
  assert.equal(d.degraded, false);
  assert.equal(d.version, 7);
  assert.equal(d.config.switchX, true);
  assert.equal(d.config.port, 8080);
  assert.equal(d.config.configCenterEndpoint, 'http://cfg:8080');
  assert.equal(d.reports.length, 0);
});

test('启动加载失败：优先 last-good，且显式产出上报事件', () => {
  const sink = [];
  const d = resolveBootConfig({
    loaded: { ok: false, error: new Error('connect ECONNREFUSED') },
    schema: SCHEMA,
    lastGood: { version: 9, config: V1 },
    at: 100, report: (e) => sink.push(e),
  });
  assert.equal(d.source, 'last_good');
  assert.equal(d.degraded, true);
  assert.deepEqual(d.config, V1);
  assert.ok(d.reports.some((e) => e.kind === 'config_load_failed' && /ECONNREFUSED/.test(e.error)));
  assert.ok(d.reports.some((e) => e.kind === 'config_fallback' && e.source === 'last_good'));
  assert.equal(sink.length, d.reports.length); // 上报通道确实收到
});

test('加载失败且无 last-good：回退本地基础配置；再无则硬编码默认', () => {
  const d1 = resolveBootConfig({
    loaded: { ok: false, error: 'timeout' }, schema: SCHEMA,
    baseConfig: { configCenterEndpoint: 'http://local:8080', dbAddr: '10.0.0.1:3306' },
    defaults: { port: 3306, switchX: false }, at: 0,
  });
  assert.equal(d1.source, 'local_base');
  assert.equal(d1.config.configCenterEndpoint, 'http://local:8080');
  assert.equal(d1.config.dbAddr, '10.0.0.1:3306');
  assert.equal(d1.config.port, 3306);

  const d2 = resolveBootConfig({ loaded: { ok: false, error: 'x' }, schema: SCHEMA, defaults: V1 });
  assert.equal(d2.source, 'default');
  assert.deepEqual(d2.config, V1);
  assert.ok(d2.reports.some((e) => e.kind === 'config_default_used'));
});

test('远端配置校验不过视同加载失败并走回退', () => {
  const d = resolveBootConfig({
    loaded: { ok: true, version: 3, config: { port: 99999 } }, schema: SCHEMA,
    lastGood: { version: 2, config: V2 },
  });
  assert.equal(d.source, 'last_good');
  assert.deepEqual(d.config, V2);
  assert.ok(d.reports.some((e) => e.kind === 'config_load_failed' && e.issues.includes('port:range')));
});

test('内存快照与文件快照往返', () => {
  const mem = createMemorySnapshot({ version: 1, config: V1 });
  assert.deepEqual(mem.read().config, V1);
  mem.write({ version: 2, config: V2 });
  assert.deepEqual(mem.read().config, V2);
  mem.read().config.port = 1; // 读出的是副本，不改内部
  assert.equal(mem.read().config.port, 8080);

  const dir = mkdtempSync(join(tmpdir(), 'cfg-snap-'));
  const file = join(dir, 'nested', 'last-good.json');
  const fsnap = createFileSnapshot(file);
  assert.equal(fsnap.read(), null);
  fsnap.write({ version: 4, config: V3 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).config, V3);
  assert.deepEqual(fsnap.read().config, V3);
});

// ---------- 事件溯源与确定性重放 ----------

test('同一事件序列重放两次结果深相等；重复/旧版本事件被幂等裁决', () => {
  const events = [
    { type: 'config_update', version: 1, config: V1, at: 1 },
    { type: 'config_update', version: 2, config: V2, at: 2 },
    { type: 'config_update', version: 2, config: V2, at: 3 }, // 推送重投
    { type: 'config_update', version: 1, config: V1, at: 4 }, // 旧版本
    { type: 'rollback', version: 1, config: V1, at: 5 },
  ];
  const s1 = replayConfigEvents(events, { schema: SCHEMA });
  const s2 = replayConfigEvents(events, { schema: SCHEMA });
  assert.deepEqual(s1, s2);
  assert.equal(s1.version, 1);
  assert.deepEqual(s1.config, V1);
  assert.equal(s1.decisions.filter((d) => d.applied).length, 3); // v1、v2、回滚
  assert.ok(s1.decisions.some((d) => d.reason === 'duplicate_version'));
  assert.ok(s1.decisions.some((d) => d.reason === 'stale_version'));

  // 整串再重放一遍（日志翻倍）：最终生效结果不变
  const doubled = replayConfigEvents([...events, ...events], { schema: SCHEMA });
  assert.deepEqual(doubled.config, s1.config);
  assert.equal(doubled.version, s1.version);
});

test('随机事件日志重放 500 组：两次重放零分歧', () => {
  let seed = 20261203;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const cfgs = [V1, V2, V3, { port: 80, switchX: false }];
  for (let i = 0; i < 500; i++) {
    const events = [];
    let ver = 0;
    const n = 1 + Math.floor(rnd() * 20);
    for (let j = 0; j < n; j++) {
      const pick = rnd();
      if (pick < 0.55) { ver += 1; events.push({ type: 'config_update', version: ver, config: cfgs[Math.floor(rnd() * cfgs.length)], at: j }); }
      else if (pick < 0.8) { events.push({ type: 'config_update', version: Math.max(1, ver), config: cfgs[Math.floor(rnd() * cfgs.length)], at: j }); }
      else { events.push({ type: 'rollback', version: 1, config: V1, at: j }); }
    }
    const a = replayConfigEvents(events, { schema: SCHEMA });
    const b = replayConfigEvents(events, { schema: SCHEMA });
    assert.deepEqual(b.config, a.config, `seed-run ${i} 重放分歧`);
    assert.equal(b.version, a.version);
  }
});

// ---------- 客户端端到端：推送确认 -> 丢失 -> 降级短轮询 -> 收敛 -> 重放一致 ----------

test('客户端全链路：ACK 推送、丢消息超时降级、短轮询收敛、日志可重放', async () => {
  let now = 1000;
  const timers = manualTimers();
  let center = { version: 1, config: V1 };
  const acks = [];
  const sink = [];
  const client = createConfigClient({
    schema: SCHEMA,
    clock: () => now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    report: (e) => sink.push(e),
    transport: {
      fetchFull: async () => ({ ok: true, version: center.version, config: center.config }),
      ack: (m) => acks.push(m),
    },
  });

  const boot = await client.start();
  assert.equal(boot.source, 'remote');
  assert.equal(client.version, 1);
  assert.deepEqual(client.get(), V1);

  // 正常推送 v2：生效 + 回 ACK + 发送方确认
  client.trackPush({ id: 'm1', version: 2 });
  const push = client.handlePush({ id: 'm1', version: 2, config: V2 });
  assert.equal(push.applied, true);
  assert.equal(acks[0].id, 'm1');
  assert.equal(acks[0].ok, true);
  assert.equal(client.trackAck('m1', 1050).action, 'acked');
  assert.deepEqual(client.get(), V2);

  // m2 推送丢失（handlePush 永不被调用）：三次超时 -> 降级
  center = { version: 3, config: V3 };
  client.trackPush({ id: 'm2', version: 3 });
  assert.deepEqual(client.tickAck(3000).map((a) => a.action), ['retry_push']);
  assert.equal(client.mode, 'push');
  assert.deepEqual(client.tickAck(5000).map((a) => a.action), ['retry_push']);
  const degrade = client.tickAck(7000);
  assert.deepEqual(degrade.map((a) => a.action), ['degrade_to_poll']);
  assert.equal(client.mode, 'poll');
  assert.equal(client.pollIntervalMs, 26900);
  assert.equal(timers.ids().length, 1); // 全量定时器已清，只剩短轮询
  assert.equal(timers.msOf(timers.ids()[0]), 26900);

  // 驱动一次短轮询：从中心拉到 v3 并幂等落地
  await timers.run(timers.ids()[0]);
  assert.equal(client.version, 3);
  assert.deepEqual(client.get(), V3);
  assert.ok(client.eventLog.some((e) => e.type === 'config_update' && e.origin === 'poll' && e.version === 3));

  // 事件日志重放结果与活体状态一致，且两次重放相同
  const replayed = replayConfigEvents(client.eventLog, { schema: SCHEMA });
  assert.deepEqual(replayed.config, client.get());
  assert.equal(replayed.version, 3);
  assert.deepEqual(replayConfigEvents(client.eventLog, { schema: SCHEMA }).config, replayed.config);

  // 上报链路上有降级事件（不再是「只打日志没人看」）
  assert.ok(client.reports.some((e) => e.kind === 'push_degrade_to_poll'));
  assert.ok(client.reports.some((e) => e.kind === 'delivery_mode_change' && e.to === 'poll'));
  assert.ok(sink.some((e) => e.kind === 'delivery_mode_change'));

  // 重复推送同一版本：幂等不重复落地，但仍回 ACK
  const dup = client.handlePush({ id: 'm2-retry', version: 3, config: V3 });
  assert.equal(dup.applied, false);
  assert.equal(dup.reason, 'duplicate_version');
  assert.equal(dup.ack.ok, true);
  client.stop();
});

test('客户端启动加载失败 -> last-good 服役并显式上报；恢复后轮询追上', async () => {
  const timers = manualTimers();
  const sink = [];
  let centerUp = false;
  const snap = createMemorySnapshot({ version: 1, config: V1 });
  const client = createConfigClient({
    schema: SCHEMA, snapshot: snap, clock: () => 5000,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    report: (e) => sink.push(e),
    transport: { fetchFull: async () => { if (!centerUp) throw new Error('center unreachable'); return { ok: true, version: 2, config: V2 }; } },
  });
  const dec = await client.start();
  assert.equal(dec.source, 'last_good');
  assert.deepEqual(client.get(), V1);
  assert.ok(sink.some((e) => e.kind === 'config_load_failed'));

  centerUp = true;
  const res = await client.pollOnce();
  assert.equal(res.applied, true);
  assert.deepEqual(client.get(), V2);
  assert.equal(snap.read().version, 2); // 成功值已持久化为新的 last-good
  client.stop();
});

test('真实定时器接线：短轮询按注入间隔周期发起拉取', async () => {
  let fetches = 0;
  const client = createConfigClient({
    schema: SCHEMA,
    pollIntervalMs: 40,
    transport: { fetchFull: async () => { fetches += 1; return { ok: true, version: 1, config: V1 }; } },
  });
  await client.start(); // 启动首次拉取 = 1 次
  client.enterPollMode('test');
  await new Promise((r) => setTimeout(r, 220));
  client.stop();
  assert.ok(fetches >= 3, `短轮询应周期调用 fetchFull，实际 ${fetches} 次`);
});

// ---------- 基础配置本地兜底 / 集中分散 ----------

test('基础键拆分、本地权威合成、地址校验', () => {
  const { base, dynamic } = splitBaseAndDynamic({
    configCenterEndpoint: 'http://cfg:8080', dbAddr: '10.0.0.1:3306', switchX: true,
  });
  assert.deepEqual(base, { configCenterEndpoint: 'http://cfg:8080', dbAddr: '10.0.0.1:3306' });
  assert.deepEqual(dynamic, { switchX: true });

  assert.deepEqual(validateBaseConfig({ configCenterEndpoint: 'http://cfg.local:8080' }), []);
  assert.ok(validateBaseConfig({ configCenterEndpoint: 'not-an-address' }).some((i) => i.includes('bad_address')));
  assert.ok(validateBaseConfig({}).some((i) => i.includes('missing:configCenterEndpoint')));

  const composed = composeConfigLayers({
    defaults: { port: 1, switchX: false },
    localBase: { configCenterEndpoint: 'http://local:8080' },
    dynamic: { switchX: true },
  });
  assert.equal(composed.switchX, true);
  assert.equal(composed.port, 1);
  assert.equal(composed.configCenterEndpoint, 'http://local:8080');

  assert.equal(loadLocalBaseConfig(() => JSON.parse('{"configCenterEndpoint":"http://x:9"}')).ok, true);
  assert.equal(loadLocalBaseConfig(() => { throw new Error('ENOENT'); }).ok, false);
});

// ---------- 配置-代码版本绑定与一起回滚 ----------

test('发布绑定记录配置版本；回滚计划同时给出代码与配置目标', () => {
  const reg = createReleaseRegistry();
  reg.recordRelease({ codeVersion: 'v1', configVersion: 'c1', config: V1, releasedAt: 1 });
  reg.recordRelease({ codeVersion: 'v2', configVersion: 'c2', config: V2, releasedAt: 2 });

  const plan = reg.rollbackPlan('v1');
  assert.equal(plan.ok, true);
  assert.equal(plan.code.targetVersion, 'v1');
  assert.equal(plan.config.targetVersion, 'c1');
  assert.deepEqual(plan.config.config, V1);
  assert.ok(plan.steps.some((s) => s.action === 'restore_config'));

  const missing = reg.rollbackPlan('v9');
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'no_config_binding');
  assert.equal(reg.list().length, 2);
});

test('兼容性闸门拦住旧代码读新字段；绑定回滚后旧代码只见旧配置', async () => {
  const oldFields = ['port', 'switchX']; // v1 代码认识的字段
  const bad = checkCodeConfigCompatibility({ codeVersion: 'v1', config: { ...V2, aiToggle: true }, knownFields: oldFields });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.includes('unknown_field:aiToggle'));
  assert.ok(checkCodeConfigCompatibility({ codeVersion: 'v1', config: V1, knownFields: oldFields }).ok);

  const reg = createReleaseRegistry();
  reg.recordRelease({ codeVersion: 'v1', configVersion: 'c1', config: V1 });
  reg.recordRelease({ codeVersion: 'v2', configVersion: 'c2', config: { ...V2, aiToggle: true } });

  // 该用例不驱动定时器：注入空转定时器，避免 start() 注册的全量定时器在断言失败时挂住进程
  const client = createConfigClient({
    schema: SCHEMA, transport: {},
    setTimer: () => 0, clearTimer: () => {},
  });
  await client.start(); // 无 transport：启动加载失败走默认回退，不影响后续推送/回滚
  client.handlePush({ id: 'x', version: 'c2', config: { ...V2, aiToggle: true } }); // 新配置已在实例上
  assert.equal(client.get().aiToggle, true); // 存储层不拦未知字段——崩溃发生在代码读取层

  const result = applyReleaseRollback(reg, 'v1', client); // 回代码 v1 同时回配置 c1
  assert.equal(result.ok, true);
  assert.equal(result.config.targetVersion, 'c1');
  assert.deepEqual(client.get(), V1);
  assert.ok(checkCodeConfigCompatibility({ codeVersion: 'v1', config: client.get(), knownFields: oldFields }).ok);
  client.stop();
});

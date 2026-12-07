#!/usr/bin/env node
// circuit 模块的端到端演示与自检入口：
//   node circuit/demo.mjs          确定性重演事故 + 两条恢复路线对照报告（退出码反映验收）
//   node circuit/demo.mjs --serve  启动只读状态面板（真实定时器驱动循环故障场景）
import {
  createBreaker,
  createCachedBreaker,
  MemoryCache,
  createManualTimers,
} from './src/circuit.mjs';
import { runAcceptance, formatReport } from './src/recovery-lab.mjs';

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败: ${message}`);
  console.log(`  ✓ ${message}`);
}

// 脚本化事故：同一条失败串，用手工定时器精确驱动，返回完整迁移日志
function scriptIncident() {
  const mt = createManualTimers(0);
  const log = [];
  const b = createBreaker({
    name: 'scripted-order',
    failureThreshold: 3,
    successThreshold: 3,
    openMs: 2000,
    halfOpenProbes: 3,
    now: mt.now,
    timers: mt,
    autoTimer: true,
    ramp: { stages: [0.2, 0.5, 1], stageMs: 1000, stageSuccesses: 1 },
    onSnapshot: (s) => log.push(`snapshot@${s.now}:${s.state}`),
  });

  // 连续失败到阈值 -> 自动打开（t=0），独立恢复定时器同时挂上（2000ms 后响）
  for (let i = 0; i < 3; i++) b.record(false);
  const afterTrip = b.state;

  // 关键：期间没有任何业务调用（不调 canPass），只推进虚拟时间并让独立定时器到期
  mt.advance(2000);
  const afterIndependentTimer = b.state;
  const halfEvent = b.history.find((e) => e.to === 'half_open');

  // 半开：3 次连续成功试探（每次都走 canPass 配额 + record）
  for (let i = 0; i < 3; i++) {
    const gate = b.canPass();
    if (!gate.ok) throw new Error('半开探测应被放行');
    b.record(true);
  }
  const afterProbes = b.state;

  // 比例放量：每档喂若干成功调用让比例门按比例放行，推进时间越过档停留
  const feedCalls = (n) => { for (let i = 0; i < n; i++) { const g = b.canPass(); if (g.ok) b.record(true); } };
  feedCalls(5);                 // 20% 档：5 次里确定性放行 1 次
  mt.advance(1000); b.tick();     // 进入 50% 档
  feedCalls(4);                 // 50% 档：4 次放行 2 次
  mt.advance(1000); b.tick();   // 进入 100% 档
  feedCalls(1);
  mt.advance(1000); b.tick();    // 末档观察满 -> 闭合
  const finalState = b.state;

  return { afterTrip, afterIndependentTimer, halfTrigger: halfEvent?.reason, afterProbes, finalState,
    transitions: b.history.map((e) => ({ at: e.at, from: e.from, to: e.to, reason: e.reason })) };
}

function demoScriptedIncident() {
  console.log('\n[1] 事故重演：独立触发让恢复路径自己走通（零业务调用）');
  const run1 = scriptIncident();
  assert(run1.afterTrip === 'open', '连续失败到阈值后自动 open');
  assert(run1.afterIndependentTimer === 'half_open', '独立定时器到期后，无任何调用也自动进入 half_open');
  assert(run1.halfTrigger === 'independent_timer', '半开入口的触发来源是 independent_timer，而非调用路');
  assert(run1.afterProbes === 'ramping', '3 次连续试探成功后进入比例放量（不是一次偶然成功就闭合）');
  assert(run1.finalState === 'closed', '三档比例放量完成后回到 closed');
  console.log('  迁移序列:');
  for (const e of run1.transitions) console.log(`    t=${String(e.at).padStart(5)}ms  ${e.from} -> ${e.to}  (${e.reason})`);

  console.log('\n[2] 反例对照：没有独立触发时，零流量下时间再久也卡在 open（正是 40 分钟事故）');
  let t = 0;
  const stuck = createBreaker({ failureThreshold: 1, openMs: 100, now: () => t, autoTimer: false });
  stuck.record(false);
  t += 40 * 60 * 1000; // 40 分钟
  assert(stuck.state === 'open', '只有懒触发、没有独立定时器时，40 分钟后仍是 open（靠人手动关）');

  console.log('\n[3] 缓存共享：计数与状态写缓存，新实例从缓存水合');
  const store = new MemoryCache();
  const c1 = createCachedBreaker({ store, key: 'order:breaker', failureThreshold: 2, autoTimer: false });
  c1.record(false); c1.record(false);
  const persisted = JSON.parse(store.get('order:breaker'));
  assert(persisted.state === 'open' && persisted.failures === 2, '缓存里存了 state=open 与 failures=2');
  const c2 = createCachedBreaker({ store, key: 'order:breaker', failureThreshold: 2, autoTimer: false });
  assert(c2.state === 'open' && c2.failures === 2 && c2.trips === 1, '另一个实例从缓存读到相同熔断状态与计数');

  console.log('\n[4] 确定性：同一失败串重放两次，状态迁移逐字段相同');
  const a = scriptIncident();
  const b = scriptIncident();
  assert(JSON.stringify(a.transitions) === JSON.stringify(b.transitions), '两次重放的迁移日志完全一致');
  assert(a.finalState === b.finalState, '两次重放终态相同');
}

function demoLab() {
  console.log('\n[5] 两条恢复路线对照实验（定时试探 vs 持续探测）');
  const acceptance = runAcceptance();
  console.log(formatReport(acceptance));
  if (!acceptance.ok) throw new Error('对照实验验收未通过');
  return acceptance;
}

async function serve() {
  const [{ startStatusServer }, { createDemoRegistry }] = await Promise.all([
    import('./src/status-server.mjs'),
    import('./demo-scenario.mjs'),
  ]);
  const scenario = createDemoRegistry();
  const port = Number(process.env.PORT || 4178);
  const started = await startStatusServer({ registry: scenario.registry, port, host: '127.0.0.1' });
  console.log('只读状态面板已启动：');
  console.log(`  界面      ${started.url}`);
  console.log(`  熔断器API ${started.api.circuits}`);
  console.log(`  对照实验  ${started.api.lab}`);
  console.log('演示场景每 60s 重演一次故障-恢复循环；Ctrl+C 退出。');
  const shutdown = async () => { scenario.stop(); await started.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv.includes('--serve')) {
  await serve();
} else {
  try {
    demoScriptedIncident();
    demoLab();
    console.log('\nDEMO OK：独立触发 / 连续试探 / 比例放量 / 缓存共享 / 双路线对照 / 双次重放确定性 全部验证通过。');
  } catch (error) {
    console.error('\nDEMO FAIL:', error.message);
    process.exit(1);
  }
}

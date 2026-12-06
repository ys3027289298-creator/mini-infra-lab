#!/usr/bin/env node
// 租约/分布式锁事故链的确定性核验脚本：
//   node lease/bench/run-lease-bench.mjs
// 运行场景引擎，把完整结果写到 lease/bench/lease-results.json，
// 控制台打印全部 conformance 检查与三条盯住参数的实测数字；
// 退出码反映检查是否全过（可接 CI）。
// 无随机种子之外的不确定性、无网络、无墙钟依赖，重复运行得到同一份数字。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLeaseScenario } from '../src/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, 'lease-results.json');

const result = runLeaseScenario();

mkdirSync(here, { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

console.log('=== lease scenario bench（订单重放双发货事故链）===');
for (const check of result.checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.detail ? `  — ${check.detail}` : ''}`);
}
console.log('');
const k = result.headline.knobs;
console.log('盯住参数 1 · 租约时长: p99 =', k.p99Ms, 'ms + 余量', k.marginMs,
  '→ TTL =', k.ttlMs, 'ms（max 卡死值 9000 不参与定值）');
console.log('盯住参数 2 · 续约检查: 间隔 =', k.renewIntervalMs, 'ms = TTL ×',
  k.renewRatioActual, '（规范 1/3，两成带内）；失败即放弃，A 零提交');
console.log('盯住参数 3 · 加锁顺序:', k.lockConvention,
  '；60 组乱序键违规 =', k.orderingSweepViolations, '；AB-BA 旧序死锁 / 统一序完成');
console.log('时钟比例: 预算', result.clockExperiment.budget,
  '→ r =', k.clockRatioDerived, '（限值', k.clockLimitMs, 'ms），5% 默认在两成带内');
console.log('');
console.log('headline:', JSON.stringify(result.headline));
console.log('重放确定性:', result.replay.identicalTrace ? '决策序列两次深相等' : '不一致!',
  `（${result.replay.run1TraceRecords} 条 trace）`);
console.log('结果已写入:', outPath);
console.log(result.pass ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

process.exitCode = result.pass ? 0 : 1;

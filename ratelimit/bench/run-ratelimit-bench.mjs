#!/usr/bin/env node
// 限流三结论 + 确定性重放的可复现核验脚本：
//   node ratelimit/bench/run-ratelimit-bench.mjs
// 运行确定性场景引擎，把完整结果写到 ratelimit/bench/ratelimit-results.json，
// 控制台打印三个结论与全部 conformance 检查；退出码反映检查是否全过（可接 CI）。
// 无随机种子之外的不确定性、无网络、无墙钟依赖，可重复运行得到同一份数字。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRateLimitScenario } from '../src/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, 'ratelimit-results.json');

const result = runRateLimitScenario();

mkdirSync(here, { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

const c = result.conclusions;
console.log('=== ratelimit scenario bench（限流事故链三结论）===');
for (const check of result.checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.detail ? `  — ${check.detail}` : ''}`);
}
console.log('');
console.log('结论 1 · 计数维度:', JSON.stringify(c.dimensions.count), c.dimensions.names.join('/'));
console.log('  旧纯IP误伤/刷子漏放:', c.dimensions.measured.legacyIpOnlyNormalRejects, '/', c.dimensions.measured.legacyIpOnlyBrushRejects);
console.log('  纯用户换账号漏放:', c.dimensions.measured.userOnlyBrushRejects,
  '| 三维AND 正常误伤:', c.dimensions.measured.multiNormalFalseRejects,
  '刷子拒绝:', c.dimensions.measured.multiBrushRejects,
  `(${(c.dimensions.measured.multiBrushRejectRate * 100).toFixed(1)}%)`);
console.log('结论 2 · 全局额度分配: 配置 G =', c.globalQuota.configuredGlobalLimit,
  '× 实例', c.globalQuota.instances);
console.log('  本地各自计数实放:', c.globalQuota.naiveLocalEffectiveAllowance,
  `(因子 ${c.globalQuota.naiveOverprovisionFactor}×)`);
console.log('  叠加固定窗口边界最坏:', c.globalQuota.fixedBoundaryWorstCaseAllowance);
console.log('  推荐:', c.globalQuota.recommended,
  '| 动态均分 N=8 合计', c.globalQuota.dynamicSplitAt8.sum,
  '| N=16 合计', c.globalQuota.dynamicSplitAt16.sum,
  '| 共享实测', c.globalQuota.sharedMeasuredAllowance,
  '| 冻结旧份额扩容实放', c.globalQuota.staleFrozenAfterScaleAllowance);
console.log('  均分扫掠最大相对误差:', `${(c.globalQuota.toleranceSweepMaxRelError * 100).toFixed(3)}%（容差 20%）`);
console.log('结论 3 · 窗口类型:', c.window.chosen,
  `| 固定边界因子 ${c.window.fixedBoundaryBurstFactor}×（放 ${c.window.fixedBoundaryAdmissions}）`,
  `| 滑动边界因子 ${c.window.slidingBoundaryBurstFactor}×（放 ${c.window.slidingBoundaryAdmissions}）`);
console.log('重放确定性: 两次拒绝次数', result.replay.run1Rejections, '/', result.replay.run2Rejections,
  '| 决策序列相同:', result.replay.identicalDecisions);
console.log('');
console.log('三个数（headline）:', JSON.stringify({
  dimensionCount: result.headline.dimensionCount,
  global: {
    configured: result.headline.globalConfiguredLimit,
    instances: result.headline.instanceCount,
    naiveLocalPerWindow: result.headline.naiveLocalPerWindowAllowance,
    incidentWorstCase: result.headline.incidentWorstCaseAllowance,
    fixedBoundaryFactor: result.headline.fixedWindowBoundaryBurstFactor,
    slidingBoundaryFactor: result.headline.slidingWindowBoundaryBurstFactor,
    chosenWindow: result.headline.chosenWindowType,
  },
  replay: [result.headline.replayRejectionsRun1, result.headline.replayRejectionsRun2],
}));
console.log('结果已写入:', outPath);
console.log(result.pass ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

process.exitCode = result.pass ? 0 : 1;

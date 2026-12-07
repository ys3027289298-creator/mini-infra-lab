// 结算锁事故场景的核验 CLI：跑两条时间线，写 bench/settlelock-results.json。
// 退出码反映「修复链路」的全部不变量是否通过；事故链路单独给出翻倍数字。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runNaiveIncident, runHardenedWorld, checkHardened, SETTLEMENT_SAMPLES_MS,
} from '../src/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here);
mkdirSync(outDir, { recursive: true });

const naive = runNaiveIncident();
const hardened = runHardenedWorld();
const checks = checkHardened(hardened);

const report = {
  generatedBy: 'settlelock/bench/run-settlelock-bench.mjs',
  samples: { count: SETTLEMENT_SAMPLES_MS.length },
  incident: {
    story: naive.story,
    cause: naive.cause,
    events: naive.events,
    duplicateWrites: naive.duplicateWrites,
    settledCount: naive.count,
    totalAmount: naive.totalAmount,
    doubling: naive.doubling,
  },
  ttl: {
    p99Ms: hardened.ttlPlan.longestMs,
    meanMs: hardened.ttlPlan.meanMs,
    maxMs: hardened.ttlPlan.maxMs,
    plannedTtlMs: hardened.ttlUsed,
    ratio: hardened.ttlPlan.ratio,
    oldTtlVerdict: hardened.verdict,
  },
  renew: {
    atMs: hardened.renewAt,
    ratioToTtl: hardened.renewAt / hardened.ttlUsed,
    renewals: hardened.renewals,
  },
  reentrant: hardened.reentrant,
  replay: hardened.replay,
  cleanup: hardened.cleanup,
  degrade: hardened.degrade,
  strategies: hardened.strategies.comparison,
  strategyDetails: {
    grabFixed: stripEvents(hardened.strategies.grabFixed),
    queueFixed: stripEvents(hardened.strategies.queueFixed),
    grabBroken: stripEvents(hardened.strategies.grabBroken),
    queueBroken: stripEvents(hardened.strategies.queueBroken),
  },
  checks: checks.checks,
  allPassed: checks.allPassed,
};

function stripEvents(s) {
  const { perBatch, ...rest } = s;
  return { ...rest, batchCount: perBatch.length, overlapBatches: perBatch.filter((b) => b.extraExecutions > 0).length };
}

writeFileSync(join(outDir, 'settlelock-results.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({
  allPassed: checks.allPassed,
  failed: checks.checks.filter((c) => !c.ok).map((c) => c.name),
  incidentDoubled: naive.doubling,
  ttlUsed: hardened.ttlUsed,
  replayIdentical: hardened.replay.identical,
}, null, 2));

if (!checks.allPassed) process.exitCode = 1;

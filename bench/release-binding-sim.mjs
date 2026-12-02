// 配置-代码版本绑定仿真：量化「回滚只回代码、不回配置」的不兼容事故，
// 以及「发布记录绑定、回滚一起回」如何把旧代码读新字段的崩溃降为 0。
// 运行：node bench/release-binding-sim.mjs -> artifacts/release-binding-sim.json
// 全部裁决执行 src 的 createReleaseRegistry / checkCodeConfigCompatibility / applyReleaseRollback。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createReleaseRegistry, checkCodeConfigCompatibility, applyReleaseRollback, createConfigClient,
} from '../config/src/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'artifacts', 'release-binding-sim.json');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RELEASES = 200;          // 线性发布序列：code-r <-> cfg-r
const ROLLBACK_OPS = 2000;     // 回滚操作次数（每次回退到某个更早的代码版本）
const BASE_FIELDS = ['port', 'name'];
const fieldOf = (j) => `feat_${j}`; // 第 j 次发布引入的新配置字段

// 第 r 版配置：基础字段 + 前 r 个特性字段
function configAt(r) {
  const cfg = { port: 8080, name: 'svc' };
  for (let j = 1; j <= r; j += 1) cfg[fieldOf(j)] = true;
  return cfg;
}
// 第 k 版代码认识的字段：基础字段 + 前 k 个特性字段
function knownFieldsForCode(k) {
  return [...BASE_FIELDS, ...Array.from({ length: k }, (_, i) => fieldOf(i + 1))];
}

function runPass(seed) {
  const rnd = mulberry32(seed);
  const registry = createReleaseRegistry();
  for (let r = 1; r <= RELEASES; r += 1) {
    registry.recordRelease({ codeVersion: `code-${r}`, configVersion: `cfg-${r}`, config: configAt(r), releasedAt: r });
  }
  // 当前线上是最新代码 code-R + 最新配置 cfg-R
  const currentConfig = configAt(RELEASES);

  let codeOnlyIncompatible = 0;
  let codeOnlyCrash = 0;
  let codeOnlyUnknownFields = 0;
  let boundIncompatible = 0;
  let boundRestored = 0;
  const examples = [];

  for (let op = 0; op < ROLLBACK_OPS; op += 1) {
    const k = 1 + Math.floor(rnd() * (RELEASES - 1)); // 回滚目标：更早的 code-k
    // 策略一（事故原状）：代码回 code-k，配置仍是最新 cfg-R
    const naive = checkCodeConfigCompatibility({ codeVersion: `code-${k}`, config: currentConfig, knownFields: knownFieldsForCode(k) });
    if (!naive.ok) {
      codeOnlyIncompatible += 1;
      codeOnlyUnknownFields += naive.issues.length;
      codeOnlyCrash += 1; // 旧代码读取未知字段直接报错 = 一次事故
    }
    // 策略二（修复）：按绑定计划把配置一起回 cfg-k
    const plan = registry.rollbackPlan(`code-${k}`);
    const bound = checkCodeConfigCompatibility({ codeVersion: `code-${k}`, config: plan.config.config, knownFields: knownFieldsForCode(k) });
    if (!bound.ok) boundIncompatible += 1;
    else boundRestored += 1;
    if (op < 3 && k <= 5) {
      examples.push({
        op, targetCode: `code-${k}`,
        codeOnly: { ok: naive.ok, issues: naive.issues.slice(0, 6), unknownCount: naive.issues.length },
        bound: { configVersion: plan.config.targetVersion, ok: bound.ok, issues: bound.issues },
      });
    }
  }
  return { codeOnlyIncompatible, codeOnlyCrash, codeOnlyUnknownFields, boundIncompatible, boundRestored, examples };
}

const pass1 = runPass(20261203);
const pass2 = runPass(20261203); // 同种子重跑：计数必须逐字节一致（确定性）

// 端到端：用真实客户端执行 applyReleaseRollback 若干轮，断言实例配置真的被切回
async function endToEnd() {
  const registry = createReleaseRegistry();
  for (let r = 1; r <= 24; r += 1) { // 与实验室 24 模块/24 版节奏呼应
    registry.recordRelease({ codeVersion: `v${r}`, configVersion: `c${r}`, config: configAt(r) });
  }
  const client = createConfigClient({
    schema: { port: { type: 'number', required: true, range: [1, 65535] }, name: { type: 'string' } },
    setTimer: () => 0, clearTimer: () => {},
  });
  await client.start();
  client.handlePush({ id: 'latest', version: 'c24', config: configAt(24) });
  const beforeKeys = Object.keys(client.get()).length;
  const result = applyReleaseRollback(registry, 'v1', client);
  const after = client.get();
  const compat = checkCodeConfigCompatibility({ codeVersion: 'v1', config: after, knownFields: knownFieldsForCode(1) });
  client.stop();
  return {
    atLatestKeyCount: beforeKeys,
    rollbackOk: result.ok,
    restoredConfigVersion: result.config.targetVersion,
    applied: result.applied,
    afterKeyCount: Object.keys(after).length,
    afterHasNewField: 'feat_24' in after,
    compatOkWithV1: compat.ok,
  };
}

const e2e = await endToEnd();

// 固定的教学级反例（不依赖随机）：代码回 v1（只认识 port/name/feat_1），配置仍是 c5（含 feat_2..feat_5）
const traceRegistry = createReleaseRegistry();
for (let r = 1; r <= 5; r += 1) traceRegistry.recordRelease({ codeVersion: `v${r}`, configVersion: `c${r}`, config: configAt(r) });
const tracePlan = traceRegistry.rollbackPlan('v1');
const concreteTrace = {
  scenario: '代码回滚到 v1、配置仍为 c5（事故原状）vs 绑定一起回 c1（修复）',
  codeOnly: checkCodeConfigCompatibility({ codeVersion: 'v1', config: configAt(5), knownFields: knownFieldsForCode(1) }),
  boundRollback: { targetConfigVersion: tracePlan.config.targetVersion, config: tracePlan.config.config,
    compatibility: checkCodeConfigCompatibility({ codeVersion: 'v1', config: tracePlan.config.config, knownFields: knownFieldsForCode(1) }) },
};

const result = {
  meta: { script: 'bench/release-binding-sim.mjs', node: process.version, releases: RELEASES, rollbackOps: ROLLBACK_OPS, elapsedMs: Math.round(performance.now()) / 10 },
  model: '线性发布序列；code-r 认识 feat_1..feat_r；线上当前为 code-R+cfg-R；回滚目标均匀取自 code-1..code-(R-1)',
  passes: {
    seededRunA: pass1,
    seededRunB: pass2,
    deterministicCountsEqual: JSON.stringify({ ...pass1, examples: [] }) === JSON.stringify({ ...pass2, examples: [] }),
  },
  concreteTrace,
  endToEnd: e2e,
  acceptance: {
    codeOnlyCrashRate: Math.round((pass1.codeOnlyCrash / ROLLBACK_OPS) * 10000) / 10000,
    boundCrashCount: pass1.boundIncompatible,
    deterministic: JSON.stringify(pass1) === JSON.stringify(pass2),
    e2eRollbackSafe: e2e.rollbackOk && e2e.compatOkWithV1 && e2e.afterHasNewField === false,
  },
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

console.log('== release config-code binding ==');
console.log(`code-only rollback: ${pass1.codeOnlyCrash}/${ROLLBACK_OPS} ops hit unknown-field incompatibility (${(result.acceptance.codeOnlyCrashRate * 100).toFixed(1)}%), total unknown fields ${pass1.codeOnlyUnknownFields}`);
console.log(`bound co-rollback: incompatible ${pass1.boundIncompatible}/${ROLLBACK_OPS}, restored-compatible ${pass1.boundRestored}`);
console.log('deterministic rerun equal:', result.acceptance.deterministic);
console.log('e2e:', JSON.stringify(e2e));
console.log('concrete trace codeOnly issues:', concreteTrace.codeOnly.issues, '| bound ok:', concreteTrace.boundRollback.compatibility.ok);
console.log('wrote', OUT);

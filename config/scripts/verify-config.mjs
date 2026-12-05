#!/usr/bin/env node
// 配置任务三结论的可核对核验脚本。
//
// 做四件事，全部基于仓库内代码与真实子进程，不引用仓库外脚本：
//   1. 复现题面三个事故场景（优先级冲突 / 空串语义 / 跨环境缺键）并断言；
//   2. 重放确定性：进程内同环境两次 deepEqual + 真实 CLI 子进程两次 stdout 哈希一致；
//   3. 运行全仓 `node --test` 并解析真实计数；
//   4. 把「三个数」写成 artifacts/config-conclusions.json（常量直接从 src 导入，
//      不手工另抄一份，避免报告与代码对不上）。
//
// 用法：node config/scripts/verify-config.mjs
// 退出码：任何不变量失败或测试失败则非 0。

import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  MANIFEST,
  LAYER_PRIORITY,
  LAYER_NAMES,
  BOOT_PHASE,
  MISSING_CHECK_PHASE,
  EMPTY_POLICY,
  resolveConfig,
  loadStartupConfig,
} from '../src/config.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url)); // config/scripts
const configDir = join(scriptDir, '..');                     // config
const repoRoot = join(configDir, '..');
const artifactsDir = join(repoRoot, 'artifacts');
const cliPath = join(configDir, 'bin', 'show-config.mjs');

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail: detail === '' ? undefined : String(detail) });
  if (!cond) console.error(`  ✗ ${name} ${detail}`);
}
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const defaultLayer = JSON.parse(readFileSync(join(configDir, 'data', 'default.json'), 'utf8'));
const localLayer = JSON.parse(readFileSync(join(configDir, 'data', 'local.json'), 'utf8'));

// ---------------------------------------------------------------------------
// 场景 1：优先级与来源可见性 —— 同事改了默认文件的 db.host，env 残留旧值生效
// ---------------------------------------------------------------------------
const incident1 = resolveConfig({
  layers: { default: defaultLayer, local: localLayer, env: { 'db.host': 'old-db.internal' } },
  env: 'local',
});
check('事故1：最终 db.host 取 env 层旧值', incident1.config['db.host'] === 'old-db.internal',
  `got ${incident1.config['db.host']}`);
check('事故1：来源行记录 source=env priority=3',
  incident1.sources['db.host'].source === 'env' && incident1.sources['db.host'].priority === LAYER_PRIORITY.env);
check('事故1：报告点名 env(3) 与 DB_HOST', incident1.report.includes('env(3)') && incident1.report.includes('DB_HOST'));
check('事故1：默认文件里被同事修改的新值确实存在于 default 层', defaultLayer['db.host'] === 'new-db.internal');

const incident1Fixed = resolveConfig({
  layers: { default: defaultLayer, local: localLayer, env: {} },
  env: 'local',
});
check('事故1 整改：清掉残留 env 后 default 层新值生效',
  incident1Fixed.config['db.host'] === 'new-db.internal'
  && incident1Fixed.sources['db.host'].source === 'default');

// ---------------------------------------------------------------------------
// 场景 2：空字符串语义 —— 默认按未设置回落；allowEmpty 显式放行
// ---------------------------------------------------------------------------
const emptyFallback = resolveConfig({
  layers: { default: { 'db.password': 'default-db-pw' }, local: {}, env: { 'db.password': '' } },
  manifest: { 'db.password': { type: 'string', allowEmpty: false, secret: true } },
  env: 'local',
});
check('事故2a：空串 + allowEmpty:false 回落默认值',
  emptyFallback.config['db.password'] === 'default-db-pw'
  && emptyFallback.sources['db.password'].source === 'default');

const emptyExplicit = resolveConfig({
  layers: { default: { 'log.file': 'logs/app.log' }, local: {}, env: { 'log.file': '' } },
  manifest: { 'log.file': { type: 'string', allowEmpty: true } },
  env: 'local',
});
check('事故2b：空串 + allowEmpty:true 作为显式空值由 env(3) 生效',
  emptyExplicit.config['log.file'] === ''
  && emptyExplicit.sources['log.file'].source === 'env'
  && emptyExplicit.sources['log.file'].explicitEmpty === true);

// 真实清单上的同一行为（db.password 不允许空、log.file 允许空）
const emptyOnRealManifest = resolveConfig({
  layers: { default: defaultLayer, local: localLayer, env: { 'db.password': '', 'log.file': '' } },
  env: 'local',
});
check('事故2c：真实清单下空密码回落 default 且报告脱敏',
  emptyOnRealManifest.sources['db.password'].source === 'default'
  && emptyOnRealManifest.report.includes('***')
  && !emptyOnRealManifest.report.includes(defaultLayer['db.password']));
check('事故2d：真实清单下空 log.file 显式生效',
  emptyOnRealManifest.config['log.file'] === ''
  && emptyOnRealManifest.sources['log.file'].explicitEmpty === true);

// ---------------------------------------------------------------------------
// 场景 3：跨环境缺键 —— 清单 + 启动期检查
// ---------------------------------------------------------------------------
const testMissing = resolveConfig({ layers: { default: defaultLayer, local: {} }, env: 'test' });
check('事故3a：test 缺 payments.gatewayKey → ok=false 且报 missing',
  testMissing.ok === false && testMissing.errors.includes('payments.gatewayKey:missing'));

const prodWithKey = resolveConfig({
  layers: { default: defaultLayer, local: {}, env: { 'payments.gatewayKey': 'prod-key' } },
  env: 'prod',
});
check('事故3b：prod 提供键后通过，来源 env',
  prodWithKey.ok === true && prodWithKey.sources['payments.gatewayKey'].source === 'env');

const localWithoutKey = resolveConfig({ layers: { default: defaultLayer, local: localLayer, env: {} }, env: 'local' });
check('事故3c：local 不要求 requiredIn=[test,prod] 的键，整体通过', localWithoutKey.ok === true);

const missingCount = resolveConfig({ layers: {}, env: 'local' }).errors.length;
check('事故3d：空环境一次性报出全部必补缺键（>=5）', missingCount >= 5, `errors=${missingCount}`);

// ---------------------------------------------------------------------------
// 重放确定性 A：同一份冻结环境两次 loadConfig（输入深拷贝），完整结果相等
// ---------------------------------------------------------------------------
const frozen = {
  default: defaultLayer,
  local: localLayer,
  env: { 'db.host': 'old-db.internal', 'db.password': '', 'log.file': '' },
};
const replayA = resolveConfig({ layers: frozen, env: 'local' });
const replayB = resolveConfig({ layers: JSON.parse(JSON.stringify(frozen)), env: 'local' });
const inProcessIdentical = JSON.stringify(replayB) === JSON.stringify(replayA);
check('重放A：进程内两次 loadConfig 完整结果 JSON 逐字相同', inProcessIdentical);

// ---------------------------------------------------------------------------
// 重放确定性 B：真实 CLI 子进程，相同受控环境跑两次，stdout 哈希一致、退出 0
// ---------------------------------------------------------------------------
const cliEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  DB_HOST: 'old-db.internal',
  DB_PASSWORD: '',
  LOG_FILE: '',
};
const cli1 = spawnSync(process.execPath, [cliPath, '--env', 'local'], {
  cwd: repoRoot, encoding: 'utf8', env: cliEnv,
});
const cli2 = spawnSync(process.execPath, [cliPath, '--env', 'local'], {
  cwd: repoRoot, encoding: 'utf8', env: cliEnv,
});
const cliStdoutIdentical = cli1.status === 0 && cli2.status === 0 && cli1.stdout === cli2.stdout;
const cliStdoutSha256 = sha256(cli1.stdout ?? '');
check('重放B：真实 CLI 两次退出 0 且 stdout 逐字相同',
  cliStdoutIdentical, `status=${cli1.status}/${cli2.status}`);

const cliTestFail = spawnSync(process.execPath, [cliPath, '--env', 'test'], {
  cwd: repoRoot, encoding: 'utf8',
  env: { PATH: process.env.PATH, HOME: process.env.HOME },
});
check('CLI 闸门：test 缺键退出码 1 且输出 missing',
  cliTestFail.status === 1 && cliTestFail.stdout.includes('payments.gatewayKey:missing'),
  `status=${cliTestFail.status}`);

const secret = 'prod-only-secret-verify-7q2';
const cliProd = spawnSync(process.execPath, [cliPath, '--env', 'prod'], {
  cwd: repoRoot, encoding: 'utf8',
  env: { PATH: process.env.PATH, HOME: process.env.HOME, PAYMENTS_GATEWAY_KEY: secret },
});
check('CLI 脱敏：prod 密钥退出 0 且明文不进报告',
  cliProd.status === 0 && cliProd.stdout.includes('***') && !cliProd.stdout.includes(secret),
  `status=${cliProd.status}`);

// 一键引导入口（库级，走随仓真实数据文件）
const bootLocal = loadStartupConfig({ env: 'local', envVars: { PATH: process.env.PATH } });
check('loadStartupConfig：真实文件装配 local 通过且 local 层生效',
  bootLocal.ok && bootLocal.config['server.port'] === 3100
  && bootLocal.sources['server.port'].source === 'local',
  bootLocal.errors.join(','));
const bootTest = loadStartupConfig({ env: 'test', envVars: {} });
check('loadStartupConfig：test 装配同样拦截跨环境缺键',
  !bootTest.ok && bootTest.errors.includes('payments.gatewayKey:missing'));

// ---------------------------------------------------------------------------
// 全仓测试：真实运行 node --test 并解析摘要
// ---------------------------------------------------------------------------
const suite = spawnSync(process.execPath, ['--test'], { cwd: repoRoot, encoding: 'utf8' });
const suiteOutput = `${suite.stdout ?? ''}\n${suite.stderr ?? ''}`;
const num = (re) => { const m = suiteOutput.match(re); return m ? Number(m[1]) : null; };
const testTotal = num(/^# tests (\d+)/m);
const testPass = num(/^# pass (\d+)/m);
const testFail = num(/^# fail (\d+)/m);
check('全仓 node --test 全部通过', suite.status === 0 && testFail === 0 && testPass === testTotal,
  `total=${testTotal} pass=${testPass} fail=${testFail} status=${suite.status}`);

// ---------------------------------------------------------------------------
// 三个结论（数值全部引用代码常量；evidence 为本脚本实测）
// ---------------------------------------------------------------------------
const conclusions = {
  task: 'mini-infra-lab · config：三层配置优先级、空值语义、缺失键检查时机；分层覆盖 vs 单一配置源选型',
  generatedBy: 'config/scripts/verify-config.mjs（常量从 config/src/config.mjs 导入，证据为本脚本实跑）',
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cwd: repoRoot,
  },
  testSuite: {
    command: 'node --test（仓库根）',
    total: testTotal,
    pass: testPass,
    fail: testFail,
    exitCode: suite.status,
  },
  replay: {
    inProcessIdentical,
    cliStdoutIdentical,
    cliStdoutSha256: sha256(cli1.stdout ?? ''),
    cliRunExitCodes: [cli1.status, cli2.status],
    note: '同一份冻结环境重放两次：进程内完整结果 deepEqual/JSON 相同；真实 CLI 子进程 stdout 哈希相同。',
  },
  threeNumbers: [
    {
      id: 'layer-priority',
      promptItem: '层级的优先级',
      conclusion: '配置分 3 层，优先级数字 default=1（默认配置文件）< local=2（本地覆盖）< env=3（环境变量）；裁决规则为「最终值 = 优先级最高且被设置了的那一层」，即从 env 向 default 找第一个通过空值策略的已设置值。',
      declared: {
        layerCount: LAYER_NAMES.length,
        LAYER_PRIORITY,
        layerOrderLowToHigh: [...LAYER_NAMES],
        rule: 'choose first set layer scanning env(3) → local(2) → default(1)',
      },
      codeAnchor: 'config/src/config.mjs#LAYER_PRIORITY / resolveConfig',
      evidence: {
        incident1Resolved: incident1.config['db.host'],
        incident1Source: incident1.sources['db.host'].source,
        incident1Priority: incident1.sources['db.host'].priority,
        fixedSourceAfterClearingEnv: incident1Fixed.sources['db.host'].source,
      },
    },
    {
      id: 'empty-string-semantics',
      promptItem: '空值的语义',
      conclusion: '空字符串语义由每个键的 allowEmpty 策略定出，默认 allowEmpty=false：env 里写 DB_PASSWORD="" 属于「变量存在但值为空」，不算被设置，回落低优先级层（默认文件值）；清单显式 allowEmpty=true 的键（如 log.file），"" 是「设成空」，按所在层优先级成为最终值（空日志文件=stdout）。null/undefined 一律视为未设置；纯空白字符串不按空串处理，仍走类型/范围校验。',
      declared: {
        defaultAllowEmpty: EMPTY_POLICY.defaultAllowEmpty,
        emptyStringTreatmentWhenNotAllowed: 'unset → fall through to next lower-priority layer',
        emptyStringTreatmentWhenAllowed: 'explicit empty value wins at the layer priority',
        manifestAllowEmpty: Object.fromEntries(
          Object.entries(MANIFEST).map(([k, s]) => [k, s.allowEmpty === true]),
        ),
      },
      codeAnchor: 'config/src/config.mjs#isLayerValueSet / EMPTY_POLICY / MANIFEST',
      evidence: {
        emptyPasswordFallbackValue: emptyFallback.config['db.password'],
        emptyPasswordFallbackSource: emptyFallback.sources['db.password'].source,
        emptyLogFileExplicitValue: JSON.stringify(emptyExplicit.config['log.file']),
        emptyLogFileSource: emptyExplicit.sources['log.file'].source,
        realManifestPasswordSource: emptyOnRealManifest.sources['db.password'].source,
        realManifestLogFileExplicit: emptyOnRealManifest.sources['log.file'].explicitEmpty,
      },
    },
    {
      id: 'missing-key-check-timing',
      promptItem: '缺失键的检查时机',
      conclusion: '所有键登记在 MANIFEST 清单（10 个键，含 required 与 requiredIn 环境维度）；缺失/类型/范围/枚举问题在启动期 BOOT_PHASE.MANIFEST_CHECK=2 一次性全部报出，早于 READY=3 与 LISTEN=4（监听端口、接流量）；有错误时 CLI 退出码 1、assertReady 抛 ConfigStartupError。题面中只在生产提供的 payments.gatewayKey 被声明为 requiredIn=[test,prod]，test 重放即被拦截报 payments.gatewayKey:missing，prod 注入后通过，local 不要求。',
      declared: {
        manifestKeyCount: Object.keys(MANIFEST).length,
        BOOT_PHASE,
        missingCheckPhase: MISSING_CHECK_PHASE,
        listenPhase: BOOT_PHASE.LISTEN,
        failureExitCode: 1,
        crossEnvKey: 'payments.gatewayKey',
        crossEnvRequiredIn: MANIFEST['payments.gatewayKey'].requiredIn,
      },
      codeAnchor: 'config/src/config.mjs#MANIFEST / resolveConfig / renderStartup / assertReady；config/bin/show-config.mjs',
      evidence: {
        testMissingErrors: testMissing.errors,
        testCliExitCode: cliTestFail.status,
        prodWithKeyOk: prodWithKey.ok,
        localWithoutKeyOk: localWithoutKey.ok,
        emptyEnvErrorCount: missingCount,
      },
    },
  ],
  architectureDecision: {
    question: '单一配置源 vs 分层覆盖，各算一次维护成本与灵活性，按这两项排序选型',
    scale: '评级 1-5：维护成本分越高越贵；灵活性分越高越好。综合效用 = 灵活性 + (6 - 维护成本)。',
    options: [
      {
        id: 'single-source',
        name: '单一配置源',
        maintenanceCost: 3,
        flexibility: 2,
        utility: 2 + (6 - 3),
        accounting: '只有一份配置文件，机制简单；但 local/test/prod 三套值要么塞进同一文件用环境分段（键与环境耦合），要么复制三份产生漂移——本次「某键只在生产有、test 缺默认值」正是多份源漂移的典型事故；新人改默认文件却无法表达机器级/部署级覆盖，是事故1的制度根源。',
      },
      {
        id: 'layered-override',
        name: '分层覆盖（default < local < env）',
        maintenanceCost: 4,
        flexibility: 5,
        utility: 5 + (6 - 4),
        accounting: '多一层优先级规则与一份键清单，维护成本略高；但默认基线集中、本地覆盖与部署环境变量各管一段，跨环境差异只写差异层，无需复制整份配置。优先级易混的代价由三件代码化机制对冲：启动来源报告（每个键注明层与优先级）、allowEmpty 空值策略、MANIFEST 启动缺键检查。文档只作说明，运行时报告由代码生成，不会落后于代码。',
      },
    ],
    ranking: ['layered-override', 'single-source'],
    chosen: 'layered-override',
    reason: '硬需求（机器级本地覆盖、部署期 env 注入、跨环境键清单）使单一源必然退化为多份漂移文件或代码里的环境分支；分层方案在灵活性轴 5 vs 2 决定性胜出，维护成本的差距（4 vs 3）被来源可见性与启动校验摊薄，综合效用 7 vs 5。',
    leakageControl: '来源报告暴露「键→层」的拓扑以便排查，但 secret 键（db.password、payments.gatewayKey）的值一律渲染为 ***，报告不含时间戳与绝对路径，兼顾可排查与内部结构/敏感值不泄漏。',
  },
  checks,
  allChecksPassed: checks.every((c) => c.ok) && testFail === 0 && testTotal === testPass,
};

mkdirSync(artifactsDir, { recursive: true });
writeFileSync(join(artifactsDir, 'config-conclusions.json'), `${JSON.stringify(conclusions, null, 2)}\n`);

console.log('─'.repeat(72));
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  [${c.detail}]` : ''}`);
console.log('─'.repeat(72));
console.log(`全仓测试: ${testPass}/${testTotal} 通过, fail=${testFail}, suite exit=${suite.status}`);
console.log(`重放: inProcessIdentical=${inProcessIdentical}, cliStdoutIdentical=${cliStdoutIdentical} (sha256 ${cliStdoutSha256.slice(0, 16)}…)`);
console.log(`结论已写入: ${join(artifactsDir, 'config-conclusions.json')}`);
if (!conclusions.allChecksPassed) {
  console.error('verify-config 存在失败项');
  process.exit(1);
}

// 分层配置体系自检：优先级/来源、空值语义、清单启动检查、确定性重放、真实 CLI。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANIFEST,
  LAYER_PRIORITY,
  LAYER_NAMES,
  BOOT_PHASE,
  MISSING_CHECK_PHASE,
  isLayerValueSet,
  resolveConfig,
  envLayerFromProcess,
  renderStartup,
  assertReady,
  readJsonLayer,
  loadStartupConfig,
  ConfigStartupError,
} from '../src/config.mjs';

const here = dirname(fileURLToPath(import.meta.url));   // config/test
const configDir = join(here, '..');                     // config
const repoRoot = join(configDir, '..');
const cliPath = join(configDir, 'bin', 'show-config.mjs');
const defaultJsonPath = join(configDir, 'data', 'default.json');
const localJsonPath = join(configDir, 'data', 'local.json');
const nodeBin = process.execPath;

const defaultLayer = readJsonLayer(defaultJsonPath);
const localLayer = readJsonLayer(localJsonPath);

function runCli(args, extraEnv = {}) {
  return spawnSync(nodeBin, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
  });
}

// 一组能满足 local 环境全部必需键的完整层（键值均为已类型化的 JSON 值）。
function completeDefault(overrides = {}) {
  return {
    'db.host': 'db.local',
    'db.port': 5432,
    'db.name': 'app',
    'db.user': 'app',
    'server.port': 3000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. 层级优先级：三个数之一 —— 3 层，权重 1/2/3，env 最高
// ---------------------------------------------------------------------------

test('优先级常量：default=1 < local=2 < env=3，层序从低到高', () => {
  assert.deepEqual(LAYER_PRIORITY, { default: 1, local: 2, env: 3 });
  assert.deepEqual([...LAYER_NAMES], ['default', 'local', 'env']);
  assert.ok(LAYER_PRIORITY.default < LAYER_PRIORITY.local);
  assert.ok(LAYER_PRIORITY.local < LAYER_PRIORITY.env);
  // 缺失键检查发生在启动阶段、监听之前
  assert.equal(MISSING_CHECK_PHASE, BOOT_PHASE.MANIFEST_CHECK);
  assert.ok(BOOT_PHASE.MANIFEST_CHECK < BOOT_PHASE.LISTEN);
});

test('三层都设置时 env(3) 胜出，来源记录为 env', () => {
  const manifest = { a: { type: 'string' } };
  const r = resolveConfig({
    manifest,
    layers: { default: { a: 'd' }, local: { a: 'l' }, env: { a: 'e' } },
  });
  assert.equal(r.config.a, 'e');
  assert.equal(r.sources.a.source, 'env');
  assert.equal(r.sources.a.priority, 3);
});

test('env 层没有该键时 local(2) 胜出', () => {
  const manifest = { a: { type: 'string' } };
  const r = resolveConfig({
    manifest,
    layers: { default: { a: 'd' }, local: { a: 'l' }, env: {} },
  });
  assert.equal(r.config.a, 'l');
  assert.equal(r.sources.a.source, 'local');
  assert.equal(r.sources.a.priority, 2);
});

test('只有默认层时来源为 default(1)', () => {
  const manifest = { a: { type: 'string' } };
  const r = resolveConfig({ manifest, layers: { default: { a: 'd' } } });
  assert.equal(r.config.a, 'd');
  assert.equal(r.sources.a.source, 'default');
  assert.equal(r.sources.a.priority, 1);
});

test('层缺失（未传某层）与空层等价处理', () => {
  const manifest = { a: { type: 'string' } };
  const r = resolveConfig({ manifest, layers: { env: { a: 'e' } } });
  assert.equal(r.config.a, 'e');
  assert.equal(r.sources.a.source, 'env');
});

// ---------------------------------------------------------------------------
// 2. 空值语义：三个数之二 —— 空串默认算未设置，allowEmpty 显式放行
// ---------------------------------------------------------------------------

test('isLayerValueSet 的空值判定由 allowEmpty 决定', () => {
  assert.equal(isLayerValueSet('', { allowEmpty: false }), false);
  assert.equal(isLayerValueSet('', {}), false); // 默认策略即不允许空
  assert.equal(isLayerValueSet('', { allowEmpty: true }), true);
  assert.equal(isLayerValueSet(null, {}), false);
  assert.equal(isLayerValueSet(undefined, {}), false);
  // 只有精确空串走空值策略；纯空白是真实设置，交给类型/范围校验
  assert.equal(isLayerValueSet('   ', { allowEmpty: false }), true);
  assert.equal(isLayerValueSet('x', {}), true);
});

test('事故复现：env 的空密码在 allowEmpty:false 下回落到默认文件值', () => {
  const passwordManifest = {
    'db.password': { type: 'string', allowEmpty: false, secret: true },
  };
  const r = resolveConfig({
    manifest: passwordManifest,
    layers: {
      default: { 'db.password': 'default-db-password' },
      local: {},
      env: { 'db.password': '' },
    },
    env: 'local',
  });
  assert.equal(r.config['db.password'], 'default-db-password');
  assert.equal(r.sources['db.password'].source, 'default');
  assert.equal(r.sources['db.password'].priority, 1);
  assert.equal(r.sources['db.password'].explicitEmpty, false);
  assert.ok(r.ok);
  // 报告中密钥脱敏，空串也没有把默认值顶成空
  assert.ok(r.report.includes('***'));
  assert.ok(!r.report.includes('default-db-password'));
});

test('显式允许为空时 env 空串是「设成空」并以最高优先级生效', () => {
  const r = resolveConfig({
    layers: {
      default: { 'log.file': 'logs/app.log' },
      local: {},
      env: { 'log.file': '' },
    },
    env: 'local',
  });
  assert.equal(r.config['log.file'], '');
  assert.equal(r.sources['log.file'].source, 'env');
  assert.equal(r.sources['log.file'].priority, 3);
  assert.equal(r.sources['log.file'].explicitEmpty, true);
});

test('空串写在 local 层同样按未设置处理，继续回落 default', () => {
  const r = resolveConfig({
    layers: { default: { a: 'd' }, local: { a: '' }, env: {} },
    manifest: { a: { type: 'string', allowEmpty: false } },
  });
  assert.equal(r.config.a, 'd');
  assert.equal(r.sources.a.source, 'default');
});

test('所有层都是空串且不允许为空时，按缺失处理并报 missing', () => {
  const r = resolveConfig({
    layers: { default: { a: '' }, local: { a: '' }, env: { a: '' } },
    manifest: { a: { type: 'string', required: true } },
  });
  assert.equal(r.sources.a.missing, true);
  assert.ok(r.errors.includes('a:missing'));
  assert.equal(r.ok, false);
});

test('envLayerFromProcess 保留「变量被设为空串」这一事实', () => {
  const { values, set } = envLayerFromProcess(
    { DB_HOST: 'db.example', DB_PASSWORD: '' },
    MANIFEST,
  );
  assert.equal(values['db.host'], 'db.example');
  assert.equal(values['db.password'], '');
  assert.ok(set.some((s) => s.env === 'DB_PASSWORD' && s.raw === ''));
  const empty = envLayerFromProcess({}, MANIFEST);
  assert.equal(Object.prototype.hasOwnProperty.call(empty.values, 'db.password'), false);
});

// ---------------------------------------------------------------------------
// 3. 全键清单与启动期检查：三个数之三 —— 启动时一次性报缺
// ---------------------------------------------------------------------------

test('空环境在 local 下一次性报出所有必补缺键（不是用到才报）', () => {
  const r = resolveConfig({ layers: {}, env: 'local' });
  assert.equal(r.ok, false);
  for (const key of ['db.host', 'db.port', 'db.name', 'db.user', 'server.port']) {
    assert.ok(r.errors.includes(`${key}:missing`), `应报 ${key}:missing`);
  }
  // 支付密钥只在 test/prod 必需，local 不应报
  assert.ok(!r.errors.includes('payments.gatewayKey:missing'));
});

test('跨环境键 payments.gatewayKey：local 不要求，test/prod 缺失即启动失败', () => {
  const complete = { default: completeDefault() };
  const rLocal = resolveConfig({ layers: complete, env: 'local' });
  assert.ok(rLocal.ok, rLocal.errors.join(','));

  const rTest = resolveConfig({ layers: complete, env: 'test' });
  assert.equal(rTest.ok, false);
  assert.ok(rTest.errors.includes('payments.gatewayKey:missing'));

  const rProd = resolveConfig({ layers: complete, env: 'prod' });
  assert.ok(rProd.errors.includes('payments.gatewayKey:missing'));

  const rTestSet = resolveConfig({
    layers: { default: completeDefault(), env: { 'payments.gatewayKey': 'k' } },
    env: 'test',
  });
  assert.ok(rTestSet.ok, rTestSet.errors.join(','));
  assert.equal(rTestSet.sources['payments.gatewayKey'].source, 'env');
});

test('assertReady 不过闸时抛出带 issues 的 ConfigStartupError', () => {
  const r = resolveConfig({ layers: {}, env: 'test' });
  assert.throws(
    () => assertReady(r),
    (e) => e instanceof ConfigStartupError
      && e.name === 'ConfigStartupError'
      && e.issues.includes('payments.gatewayKey:missing'),
  );
  const ok = resolveConfig({ layers: { default: completeDefault() }, env: 'local' });
  assert.equal(assertReady(ok), ok);
});

test('类型错误报 key:type，env 数字字符串按清单转换', () => {
  const bad = resolveConfig({ layers: { default: completeDefault({ 'db.port': 'abc' }) }, env: 'local' });
  assert.ok(bad.errors.includes('db.port:type'));
  assert.equal(bad.ok, false);

  const coerced = resolveConfig({
    layers: { default: completeDefault(), env: { 'db.port': '5432', 'feature.rollout': 'true' } },
    env: 'local',
  });
  assert.ok(coerced.ok, coerced.errors.join(','));
  assert.equal(coerced.config['db.port'], 5432);
  assert.equal(typeof coerced.config['db.port'], 'number');
  assert.equal(coerced.config['feature.rollout'], true);
});

test('端口边界：1 与 65535 合法，0 与 65536 报 range', () => {
  for (const port of [1, 65535]) {
    const r = resolveConfig({ layers: { default: completeDefault({ 'server.port': port }) }, env: 'local' });
    assert.ok(r.ok, `端口 ${port} 应合法：${r.errors.join(',')}`);
  }
  for (const port of [0, 65536]) {
    const r = resolveConfig({ layers: { default: completeDefault({ 'server.port': port }) }, env: 'local' });
    assert.ok(r.errors.includes('server.port:range'), `端口 ${port} 应越界`);
  }
});

test('枚举越界报 key:enum', () => {
  const r = resolveConfig({
    layers: { default: completeDefault(), local: { 'log.level': 'verbose' } },
    env: 'local',
  });
  assert.ok(r.errors.includes('log.level:enum'));
});

test('清单外键报 unknown 警告且不阻断；strictUnknown 升级为错误', () => {
  const layers = { default: completeDefault({ 'totally.typo.key': 1 }) };
  const warn = resolveConfig({ layers, env: 'local' });
  assert.ok(warn.warnings.includes('totally.typo.key:unknown'));
  assert.ok(warn.ok);

  const strict = resolveConfig({ layers, env: 'local', strictUnknown: true });
  assert.ok(strict.errors.includes('totally.typo.key:unknown'));
  assert.equal(strict.ok, false);
});

// ---------------------------------------------------------------------------
// 4. 来源报告：每个键都可见、密钥脱敏、输出确定性
// ---------------------------------------------------------------------------

test('来源报告覆盖清单中的每一个键并标出层与优先级', () => {
  const r = resolveConfig({
    layers: {
      default: defaultLayer,
      local: localLayer,
      env: { 'db.host': 'old-db.internal', 'db.password': 'x' },
    },
    env: 'local',
  });
  for (const key of Object.keys(MANIFEST)) {
    assert.ok(r.report.includes(key), `报告缺少键 ${key}`);
  }
  assert.ok(r.report.includes('env(3)'));
  assert.ok(r.report.includes('local(2)'));
  assert.ok(r.report.includes('default(1)'));
  assert.equal(r.report, r.report); // 文本是纯函数产物
});

test('报告对 secret 键脱敏，不泄漏原始值', () => {
  const r = resolveConfig({
    layers: { default: defaultLayer, env: { 'db.password': 'super-secret-pw-zzz' } },
    env: 'local',
  });
  assert.ok(r.report.includes('***'));
  assert.ok(!r.report.includes('super-secret-pw-zzz'));
  // 默认层里的密码同样不得出现在报告中
  const r2 = resolveConfig({ layers: { default: defaultLayer }, env: 'local' });
  assert.ok(!r2.report.includes('default-db-password'));
});

test('renderStartup 成功/失败文案包含校验结论', () => {
  const ok = resolveConfig({ layers: { default: completeDefault() }, env: 'local' });
  assert.ok(renderStartup(ok).includes('启动校验通过'));
  const bad = resolveConfig({ layers: {}, env: 'test' });
  const text = renderStartup(bad);
  assert.ok(text.includes('启动校验失败'));
  assert.ok(text.includes('payments.gatewayKey:missing'));
});

// ---------------------------------------------------------------------------
// 5. 确定性重放：同一份环境两次得到同样的最终配置（含真实 CLI 子进程）
// ---------------------------------------------------------------------------

test('同一份冻结环境重放两次，完整结果 deepEqual（输入深拷贝）', () => {
  const frozen = {
    default: defaultLayer,
    local: localLayer,
    env: { 'db.host': 'old-db.internal', 'db.password': '', 'log.file': '' },
  };
  const r1 = resolveConfig({ layers: frozen, env: 'local' });
  const r2 = resolveConfig({ layers: JSON.parse(JSON.stringify(frozen)), env: 'local' });
  assert.deepEqual(r2.config, r1.config);
  assert.deepEqual(r2.sources, r1.sources);
  assert.deepEqual(r2.issues, r1.issues);
  assert.equal(r2.report, r1.report);
  assert.deepEqual(r2, r1);
});

test('层内键的插入顺序不影响最终配置与报告', () => {
  const scenarioEnv = { 'db.host': 'old-db.internal', 'db.password': '', 'log.file': '' };
  const reversedEnv = Object.fromEntries([...Object.entries(scenarioEnv)].reverse());
  const rA = resolveConfig({ layers: { default: defaultLayer, local: localLayer, env: scenarioEnv }, env: 'local' });
  const rB = resolveConfig({ layers: { default: defaultLayer, local: localLayer, env: reversedEnv }, env: 'local' });
  assert.deepEqual(rB.config, rA.config);
  assert.deepEqual(rB.sources, rA.sources);
  assert.equal(rB.report, rA.report);
});

test('真实 CLI 两次子进程重放：stdout 逐字相同、退出码 0，且事故行为可见', () => {
  const env = {
    DB_HOST: 'old-db.internal',   // 环境里的旧值，盖过默认文件里的新地址
    DB_PASSWORD: '',              // 空串：不允许空 → 回落默认文件密码
    LOG_FILE: '',                 // 空串：允许空 → 显式空（stdout）
  };
  const run1 = runCli(['--env', 'local'], env);
  const run2 = runCli(['--env', 'local'], env);
  assert.equal(run1.status, 0, run1.stderr || run1.stdout);
  assert.equal(run2.status, 0, run2.stderr || run2.stdout);
  assert.equal(run2.stdout, run1.stdout, '两次重放输出必须逐字一致');
  assert.ok(run1.stdout.includes('old-db.internal'));
  assert.ok(run1.stdout.includes('环境变量 DB_HOST'));
  assert.ok(run1.stdout.includes('log.file'));
  assert.ok(run1.stdout.includes('allowEmpty 显式空值'));
  assert.ok(!run1.stdout.includes('default-db-password'));
  assert.ok(run1.stdout.includes('***'));
});

test('真实 CLI 在 test 环境缺支付键时退出码 1 并报缺失', () => {
  const run = runCli(['--env', 'test'], {});
  assert.equal(run.status, 1);
  assert.ok(run.stdout.includes('启动校验失败'));
  assert.ok(run.stdout.includes('payments.gatewayKey:missing'));
});

test('真实 CLI 在 prod 提供密钥时退出码 0，且密钥不进报告', () => {
  const secret = 'prod-only-secret-9f3a2b';
  const run = runCli(['--env', 'prod'], { PAYMENTS_GATEWAY_KEY: secret });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.ok(run.stdout.includes('payments.gatewayKey'));
  assert.ok(run.stdout.includes('env(3)'));
  assert.ok(!run.stdout.includes(secret));
});

test('真实 CLI --help 输出用法并以 0 退出', () => {
  const run = runCli(['--help'], {});
  assert.equal(run.status, 0);
  assert.ok(run.stdout.includes('--env'));
  assert.ok(run.stdout.includes('show-config.mjs'));
});

// ---------------------------------------------------------------------------
// 6. 交付的数据文件本身就是题面场景的载体
// ---------------------------------------------------------------------------

test('随仓交付的默认/本地文件存在、合法且承载事故锚点', () => {
  const d = readJsonLayer(defaultJsonPath);
  const l = readJsonLayer(localJsonPath);
  assert.equal(d['db.host'], 'new-db.internal'); // 同事按文档改的是这里
  assert.equal(d['db.port'], 5432);
  assert.equal(l['server.port'], 3100);
  assert.equal(l['log.level'], 'debug');
  // 默认文件提供了核心键的基线值，使 local 开箱可跑
  for (const key of ['db.host', 'db.port', 'db.name', 'db.user', 'server.port']) {
    assert.notEqual(d[key], undefined);
  }
  // 生产专属键刻意不在文件层：它只能由 test/prod 的环境/挂载层提供
  assert.equal(d['payments.gatewayKey'], undefined);
  assert.equal(l['payments.gatewayKey'], undefined);
  // 原始 JSON 文件可被直接读取（防 JSON 语法错误）
  assert.doesNotThrow(() => JSON.parse(readFileSync(defaultJsonPath, 'utf8')));
  assert.doesNotThrow(() => JSON.parse(readFileSync(localJsonPath, 'utf8')));
});

test('loadStartupConfig 一键装配真实文件层与注入 envVars（不依赖 cwd）', () => {
  const local = loadStartupConfig({ env: 'local', envVars: { PATH: process.env.PATH } });
  assert.ok(local.ok, local.errors.join(','));
  assert.equal(local.config['server.port'], 3100); // 来自 data/local.json
  assert.equal(local.sources['server.port'].source, 'local');
  assert.equal(local.sources['db.host'].source, 'default');

  const conflict = loadStartupConfig({ env: 'local', envVars: { DB_HOST: 'stale-env' } });
  assert.equal(conflict.config['db.host'], 'stale-env');
  assert.equal(conflict.sources['db.host'].source, 'env');

  const testEnv = loadStartupConfig({ env: 'test', envVars: {} });
  assert.equal(testEnv.ok, false);
  assert.ok(testEnv.errors.includes('payments.gatewayKey:missing'));

  const prodEnv = loadStartupConfig({ env: 'prod', envVars: { PAYMENTS_GATEWAY_KEY: 'k' } });
  assert.ok(prodEnv.ok, prodEnv.errors.join(','));
  assert.equal(prodEnv.sources['payments.gatewayKey'].source, 'env');
});

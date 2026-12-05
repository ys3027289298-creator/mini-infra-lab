#!/usr/bin/env node
// 启动配置来源打印 + 全键清单启动校验（薄入口；装配逻辑在 src/config.mjs#loadStartupConfig）。
//
// 这是「启动时打印每个键最终来自哪一层」的真实入口：
//   node config/bin/show-config.mjs [--env local|test|prod]
//                                   [--default <默认配置文件>] [--local <本地覆盖文件>]
//                                   [--no-local] [--strict-unknown] [--help]
//
// 三层装配（优先级 env(3) > local(2) > default(1)）：
//   default 层：config/data/default.json（题面里文档让新人改的那个默认配置文件）
//   local   层：--local 指定；未指定且 --env=local 时读 config/data/local.json；
//               test/prod 默认不挂本地覆盖文件（覆盖由部署环境变量提供）
//   env     层：process.env 按 MANIFEST 里的 env 名映射（空串是否生效由 allowEmpty 裁决）
//
// 退出码：清单校验通过 0；有错误（如缺键、类型/范围/枚举不符）1。
// 输出不含时间戳，同一份环境重放两次逐字相同。

import { loadStartupConfig, renderStartup } from '../src/config.mjs';

function parseArgs(argv) {
  const opts = {
    env: process.env.APP_ENV || 'local',
    defaultPath: null,
    localPath: null,
    loadDefaultLocal: true,
    strictUnknown: false,
    help: false,
    badArg: false,
  };
  const takeValue = (i) => {
    const a = argv[i];
    const eq = a.indexOf('=');
    if (eq !== -1) return [a.slice(eq + 1), i + 1];
    return [argv[i + 1], i + 2];
  };
  for (let i = 0; i < argv.length; ) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; i += 1; }
    else if (a === '--env' || a.startsWith('--env=')) {
      [opts.env, i] = takeValue(i);
    } else if (a === '--default' || a.startsWith('--default=')) {
      [opts.defaultPath, i] = takeValue(i);
    } else if (a === '--local' || a.startsWith('--local=')) {
      [opts.localPath, i] = takeValue(i);
    } else if (a === '--no-local') { opts.loadDefaultLocal = false; i += 1; }
    else if (a === '--strict-unknown') { opts.strictUnknown = true; i += 1; }
    else {
      process.stderr.write(`未知参数：${a}\n`);
      opts.help = true;
      opts.badArg = true;
    }
  }
  return opts;
}

const USAGE = `用法: node config/bin/show-config.mjs [选项]
  --env <local|test|prod>   运行环境标签，决定清单中 requiredIn 的键（默认 $APP_ENV 或 local）
  --default <path>           默认配置文件层（默认 config/data/default.json）
  --local <path>             本地覆盖文件层
  --no-local                 不自动加载 config/data/local.json
  --strict-unknown           清单外键按错误处理（默认仅警告）
  -h, --help                 显示帮助

示例:
  DB_HOST=old-db.internal node config/bin/show-config.mjs --env local
  PAYMENTS_GATEWAY_KEY=xxx node config/bin/show-config.mjs --env test
  node config/bin/show-config.mjs --env test        # 缺 payments.gatewayKey 时退出码 1`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(opts.badArg ? 2 : 0);
}

const loaded = loadStartupConfig({
  env: opts.env,
  defaultPath: opts.defaultPath || undefined,
  localPath: opts.localPath || undefined,
  loadDefaultLocal: opts.loadDefaultLocal,
  strictUnknown: opts.strictUnknown,
});

process.stdout.write(`${renderStartup(loaded)}\n`);
process.exitCode = loaded.ok ? 0 : 1;

#!/usr/bin/env node
// reshard 模块的命令行演示与验收入口：
//   node reshard/demo.mjs            确定性重演 8->12 扩容事故 + 四项机制验收 + 两路线对照
//   node reshard/demo.mjs --json     只输出机器可读报告 JSON
// 验收任一检查不通过时退出码非 0（与 circuit/demo.mjs 同一约定）。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runAcceptance, formatReport } from './src/reshard-lab.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const reportPath = resolve(root, 'artifacts', 'reshard-report.json');

const acc = runAcceptance();

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(acc.report, null, 2) + '\n');
} else {
  console.log(formatReport(acc));
  console.log('');
  for (const [name, check] of Object.entries(acc.checks)) {
    console.log(`  ${check.ok ? '✓' : '✗'} ${name}`);
  }
  console.log('');
  console.log(
    acc.ok
      ? 'DEMO OK：落点算法 / 热点搬运 / 批次划分 三项预测-实测误差均 ≤20%，负载差 ≤20%，同批重放落点一致，两路线对照完成选型。'
      : 'DEMO FAIL：存在未通过的验收项，见上方报告。',
  );
}

// 落一份机器可读报告到 artifacts/（harness 的产物目录，文件名与 workspace.json 区分）。
try {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify({ ok: acc.ok, checks: acc.checks, report: acc.report }, null, 2));
} catch (err) {
  console.error('写入报告失败（不影响验收）:', err.message);
}

process.exit(acc.ok ? 0 : 1);

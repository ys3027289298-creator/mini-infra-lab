#!/usr/bin/env node
// 购物车两条路线的对照计算入口：
//   node affinity/bench/cart-compare.mjs
// 跑完在 artifacts/ 下写出 cart-comparison.json 与 cart-decision.md；
// 三条误差线或重放校验不过时以非零码退出（可直接当验收脚本用）。
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runComparison } from '../src/affinity.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const outDir = join(repoRoot, 'artifacts');

const r = runComparison();

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const ms = (x) => `${Number(x).toFixed(2)}ms`;

function renderConsole(r) {
  const lines = [];
  lines.push('============================================================');
  lines.push(' 购物车扩容对照：一致性哈希+本地缓存  vs  全量共享存储+只读缓存');
  lines.push(` 种子=${r.seed}（确定性）  请求=${r.model.workload.requests}  用户=${r.model.workload.users}  键集=${r.model.keySetSize}`);
  lines.push('============================================================');

  lines.push('');
  lines.push('【事故复现】取模路由 20 -> 22（+2 节点）');
  const ib = r.incidentBaseline;
  lines.push(`  取模实测换落点比例 = ${pct(ib.modMeasuredImpactRatio)}（题面理论下界 1-20/22 = ${pct(ib.modLowerBound)}）`);
  lines.push(`  取模+本地内存：空车读 ${ib.legacyChLocal.emptyReads} 次，扩容后 30 分钟空车峰值 ${pct(ib.legacyChLocal.peakEarlyEmptyRatio)}，末次空读距扩容 ${(ib.legacyChLocal.recoveryMaxMs/3600000).toFixed(2)}h`);

  lines.push('');
  lines.push('【线 1】路由算法：一致性哈希每次伸缩的实测影响面 vs 理论式（误差≤20%）');
  for (const e of r.gates.routing.events) {
    lines.push(`  ${e.eventId.padEnd(12)} t=${String(e.tHours).padStart(2)}h ${String(e.oldNodes).padStart(2)}->${String(e.newNodes).padStart(2)} ` +
      `实测=${pct(e.measuredRatio).padStart(6)} 理论=${pct(e.theoryRatio).padStart(6)} 相对误差=${pct(e.relError).padStart(6)} ${e.pass ? 'PASS' : 'FAIL'}`);
  }
  lines.push(`  最大相对误差 = ${pct(r.gates.routing.maxRelError)}（阈值 ${pct(r.gates.routing.limit)}）=> ${r.gates.routing.pass ? 'PASS' : 'FAIL'}`);

  lines.push('');
  lines.push('【线 2】缓存层级：TTL 由修改频率标定，命中率实测 vs TTL 更新模型（误差≤20%）');
  const c = r.gates.cacheTier;
  lines.push(`  每用户日修改=${c.perUserWrites.toFixed(3)} 次，修改率=${c.modRatePerMs.toExponential(3)}/ms`);
  lines.push(`  标定 TTL = -ln(1-0.2)/m = ${c.ttlHours.toFixed(2)}h（${c.ttlMs.toFixed(0)}ms）`);
  lines.push(`  命中率 理论=${pct(c.theoryHitRatio)} 实测=${pct(c.measuredHitRatio)}（探针命中 ${c.probeHits}/${c.probeHits + c.probeMisses}）`);
  lines.push(`  相对误差 = ${pct(c.relError)}（阈值 ${pct(c.limit)}）=> ${c.pass ? 'PASS' : 'FAIL'}`);

  lines.push('');
  lines.push('【线 3】读写一致：同一套路由 vs 两套路由（误差/不一致率≤20%）');
  const cc = r.gates.readWriteConsistency;
  lines.push(`  写->后续读配对=${cc.writeReadPairs}`);
  lines.push(`  统一路由不一致率=${pct(cc.unifiedInconsistencyRate)} => ${cc.pass ? 'PASS' : 'FAIL'}`);
  lines.push(`  对照：读走 CH、写走另一套取模，不一致率=${pct(cc.dualBaselineInconsistencyRate)}（事故隐患）`);

  lines.push('');
  lines.push('【重放】同一串请求跑两次');
  lines.push(`  identical=${r.gates.replay.identical} mismatches=${r.gates.replay.mismatches} landingHash=0x${r.gates.replay.landingHash.toString(16).padStart(8, '0')} => ${r.gates.replay.pass ? 'PASS' : 'FAIL'}`);

  lines.push('');
  lines.push('【两条路线：延迟与扩容平滑度】');
  for (const [id, a] of Object.entries(r.architectures)) {
    lines.push(`  ${a.label}（${id}）`);
    lines.push(`    端到端延迟(记账): mean=${ms(a.latency.mean)} p50=${ms(a.latency.p50)} p95=${ms(a.latency.p95)} p99=${ms(a.latency.p99)}`);
    lines.push(`    读路径延迟: mean=${ms(a.latencyRead.mean)} p95=${ms(a.latencyRead.p95)} p99=${ms(a.latencyRead.p99)} | 写路径 p95=${ms(a.latencyWrite.p95)}`);
    lines.push(`    缓存: ${a.cache ? `hitRatio=${pct(a.cache.hitRatio)} hits=${a.cache.hits} misses=${a.cache.misses} ttl=${(a.cache.ttlMs/3600000).toFixed(2)}h` : '无独立缓存层（本地内存即存储）'}`);
    lines.push(`    平滑度: 空车读=${a.smoothness.emptyReads}（占读 ${pct(a.smoothness.emptyReadRatio)}），扩容后30分钟峰值空车=${pct(a.smoothness.peakEarlyEmptyRatio)}，最长恢复=${(a.smoothness.recoveryMaxMs/3600000).toFixed(2)}h`);
    for (const e of a.smoothness.perEvent) {
      if (e.earlyReads || e.empty) {
        lines.push(`      - ${e.eventId.padEnd(12)} 窗口读=${e.reads} 空=${e.empty} 前30min空车率=${pct(e.earlyEmptyRatio)} 末次空读=${(e.lastEmptyOffsetMs/60000).toFixed(1)}min`);
      }
    }
  }

  lines.push('');
  lines.push('【决策】');
  lines.push(`  规则: ${r.decision.rule}`);
  for (const a of r.decision.assessed) {
    lines.push(`  - ${a.id.padEnd(18)} p95=${ms(a.p95).padStart(9)} 早期空车峰值=${pct(a.peak).padStart(7)}  eligible=${a.eligible}${a.rejectReasons.length ? `  拒绝理由: ${a.rejectReasons.join('；')}` : ''}`);
  }
  lines.push(`  => 选择: ${r.decision.winner}`);
  lines.push('');
  lines.push(`  总验收 allPass=${r.allPass}`);
  return lines.join('\n');
}

function renderMarkdown(r) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const ms = (x) => `${Number(x).toFixed(2)}ms`;
  const L = [];
  L.push('# 购物车扩容路线对照报告（affinity）');
  L.push('');
  L.push(`由 \`node affinity/bench/cart-compare.mjs\` 生成；种子 \`${r.seed}\`，全流程确定性，重放落点一致。`);
  L.push('');
  L.push('## 结论');
  L.push('');
  L.push(`**选择 \`${r.decision.winner}\`：${r.architectures[r.decision.winner].label}。**`);
  L.push('');
  L.push(`决策规则：${r.decision.rule}。`);
  L.push('');
  L.push('理由：弹性伸缩一天多次（本模型排了 5 次伸缩事件，含事故的 20→22），');
  L.push('一致性哈希把单次影响面降到「新增/总数」（20→22 时理论 9.1%），但本地内存不随环迁移，');
  L.push('每次伸缩后被迁用户在预热窗口内仍读到空车；共享存储 + 只读 TTL 缓存使状态与节点拓扑解耦，');
  L.push('伸缩只产生缓存 miss 回源，不产生空车，p95 延迟仍在 SLA 内。');
  L.push('');
  L.push('## 事故复现（取模 + 本地内存）');
  L.push('');
  L.push('| 指标 | 数值 |');
  L.push('|---|---|');
  L.push(`| 20→22 取模实测换落点比例 | ${pct(r.incidentBaseline.modMeasuredImpactRatio)} |`);
  L.push(`| 题面理论下界 1-20/22 | ${pct(r.incidentBaseline.modLowerBound)} |`);
  L.push(`| 取模+本地 扩容后30分钟空车峰值 | ${pct(r.incidentBaseline.legacyChLocal.peakEarlyEmptyRatio)} |`);
  L.push(`| 全程空车读 | ${r.incidentBaseline.legacyChLocal.emptyReads} |`);
  L.push(`| 末次空读距扩容 | ${(r.incidentBaseline.legacyChLocal.recoveryMaxMs / 3600000).toFixed(2)}h（题面观测≈2h） |`);
  L.push('');
  L.push('## 三条误差线（阈值均为两成）');
  L.push('');
  L.push('| 维度 | 实测 | 理论/预期 | 相对误差 | 结论 |');
  L.push('|---|---|---|---|---|');
  const g1 = r.gates.routing;
  const worst = g1.events.reduce((a, e) => (e.relError > a.relError ? e : a), g1.events[0]);
  L.push(`| 路由算法（${worst.eventId} 最差事件） | ${pct(worst.measuredRatio)} | ${pct(worst.theoryRatio)} | ${pct(worst.relError)} | ${g1.pass ? 'PASS' : 'FAIL'} |`);
  const g2 = r.gates.cacheTier;
  L.push(`| 缓存层级（TTL=${g2.ttlHours.toFixed(2)}h，按修改频率标定） | 命中率 ${pct(g2.measuredHitRatio)} | ${pct(g2.theoryHitRatio)} | ${pct(g2.relError)} | ${g2.pass ? 'PASS' : 'FAIL'} |`);
  const g3 = r.gates.readWriteConsistency;
  L.push(`| 读写一致（统一路由不一致率） | ${pct(g3.unifiedInconsistencyRate)} | 0% | ${pct(g3.relErrorToExpected)} | ${g3.pass ? 'PASS' : 'FAIL'} |`);
  L.push(`| 同串重放落点 | identical=${r.gates.replay.identical} | 两次完全相同 | mismatches=${r.gates.replay.mismatches} | ${r.gates.replay.pass ? 'PASS' : 'FAIL'} |`);
  L.push('');
  L.push('### 路由事件明细');
  L.push('');
  L.push('| 事件 | t(h) | 节点变化 | 实测影响面 | 理论式 | 相对误差 |');
  L.push('|---|---|---|---|---|---|');
  for (const e of g1.events) {
    const change = `${e.oldNodes}→${e.newNodes}${e.added.length ? ` +[${e.added.join(',')}]` : ''}${e.removed.length ? ` -[${e.removed.join(',')}]` : ''}`;
    L.push(`| ${e.eventId} | ${e.tHours} | ${change} | ${pct(e.measuredRatio)} | ${pct(e.theoryRatio)} | ${pct(e.relError)} ${e.pass ? '✓' : '✗'} |`);
  }
  L.push('');
  L.push('> 对照：读写分走两套路由时，写后即读的不一致率为 ' +
    `${pct(g3.dualBaselineInconsistencyRate)}；统一为同一个 \`cartRoute\` 后为 0。`);
  L.push('');
  L.push('## 两条路线指标对照');
  L.push('');
  L.push('| 指标 | 一致性哈希+本地缓存 | 全量共享存储+只读TTL缓存 |');
  L.push('|---|---|---|');
  const a = r.architectures['ch-local'];
  const b = r.architectures['shared-ttl-cache'];
  L.push(`| 端到端平均延迟（记账模型） | ${ms(a.latency.mean)} | ${ms(b.latency.mean)} |`);
  L.push(`| 端到端 P95 延迟 | ${ms(a.latency.p95)} | ${ms(b.latency.p95)} |`);
  L.push(`| 读路径 P95 延迟（购物车主路径） | ${ms(a.latencyRead.p95)} | ${ms(b.latencyRead.p95)} |`);
  L.push(`| 写路径 P95 延迟 | ${ms(a.latencyWrite.p95)} | ${ms(b.latencyWrite.p95)} |`);
  L.push(`| 缓存命中率 | 无（本地内存即存储） | ${pct(b.cache.hitRatio)} |`);
  L.push(`| 全程空车读 | ${a.smoothness.emptyReads} | ${b.smoothness.emptyReads} |`);
  L.push(`| 扩容后30min空车峰值 | ${pct(a.smoothness.peakEarlyEmptyRatio)} | ${pct(b.smoothness.peakEarlyEmptyRatio)} |`);
  L.push(`| 最长恢复时间 | ${(a.smoothness.recoveryMaxMs / 3600000).toFixed(2)}h | 0 |`);
  L.push('');
  L.push('## 复现方式');
  L.push('');
  L.push('```bash');
  L.push('node --test affinity/test/affinity.test.mjs   # 自检（含三条误差线与重放）');
  L.push('node affinity/bench/cart-compare.mjs          # 重算并刷新 artifacts/ 下报告');
  L.push('```');
  L.push('');
  L.push('延迟为按层成本记账的确定性模型（常数见 `CART_COST_MS`，单位 ms）；');
  L.push('平滑度来自 40000 条固定种子请求在 5 次伸缩日程上的逐请求仿真。');
  L.push('');
  return L.join('\n');
}

const reportText = renderConsole(r);
console.log(reportText);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'cart-comparison.json'), JSON.stringify(r, null, 2) + '\n', 'utf8');
writeFileSync(join(outDir, 'cart-decision.md'), renderMarkdown(r), 'utf8');
console.log(`\n已写出: ${join(outDir, 'cart-comparison.json')}`);
console.log(`已写出: ${join(outDir, 'cart-decision.md')}`);

if (!r.allPass) {
  console.error('\n验收门槛未全部通过（路由/缓存/一致性误差或重放不一致）。');
  process.exit(1);
}
console.log('\n验收门槛全部通过（三条误差线 ≤ 20%，重放落点一致）。');

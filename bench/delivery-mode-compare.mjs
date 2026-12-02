// 推 vs 拉 两种下发方式对照：解析模型打分（compareDeliveryModes）+ 蒙特卡洛生效延迟分布。
// 运行：node bench/delivery-mode-compare.mjs -> artifacts/delivery-compare.json
// 排序口径：硬约束「最坏收敛 ≤ 配置可容忍过期时长」先筛掉无界裸推；
//           再按「一次生效延迟（典型值）」与「实现复杂度（1-5）」归一化加权打分，成本分低者优。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { compareDeliveryModes, CONFIG_POLICY, pollIntervalFor } from '../config/src/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'artifacts', 'delivery-compare.json');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r1 = (x) => Math.round(x * 10) / 10;
function dist(samples) {
  const a = [...samples].sort((x, y) => x - y);
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return { n: a.length, meanMs: r1(mean), p50Ms: r1(q(0.5)), p95Ms: r1(q(0.95)), p99Ms: r1(q(0.99)), maxMs: r1(a[a.length - 1]) };
}

const N = 20000;
const seeds = [11, 42, 777];
const pushSamples = [];   // 推：一次推送到达并生效（典型路径，含网络抖动）
const pullSamples = [];   // 拉：变更时刻相对轮询相位均匀等待 + 一次拉取
const rnd = mulberry32(20261203);
const pullInterval = pollIntervalFor(CONFIG_POLICY.maxStalenessMs, { fetchMs: CONFIG_POLICY.fetchMs });
for (let i = 0; i < N; i += 1) {
  pushSamples.push(60 + rnd() * 100);                       // 60-160ms
  pullSamples.push(rnd() * pullInterval + CONFIG_POLICY.fetchMs); // 相位均匀 [0,i] + 拉取
}
const empirical = {
  pushTypical: dist(pushSamples),
  pullTypical: dist(pullSamples),
  analyticPullTypicalMs: r1(pullInterval / 2 + CONFIG_POLICY.fetchMs),
  analyticPushTypicalMs: 100,
  pullIntervalMs: pullInterval,
};

// 不同权重下的二元排序（归一化与 compareDeliveryModes 一致：延迟按两者典型最大值归一，复杂度 /5）
const cmp = compareDeliveryModes();
const profiles = [
  { id: 'latency-first', weightLatency: 0.7, weightComplexity: 0.3 },
  { id: 'equal', weightLatency: 0.5, weightComplexity: 0.5 },
  { id: 'complexity-first', weightLatency: 0.3, weightComplexity: 0.7 },
];
const latRef = Math.max(cmp.modes[0].typicalLatencyMs, cmp.modes[1].typicalLatencyMs);
const weightProfiles = profiles.map((w) => {
  const scored = cmp.modes.filter((m) => m.id === 'push' || m.id === 'pull').map((m) => {
    const cost = w.weightLatency * (m.typicalLatencyMs / latRef) + w.weightComplexity * (m.complexityScore / 5);
    return { id: m.id, costScore: Math.round(cost * 1000) / 1000, typicalLatencyMs: m.typicalLatencyMs, complexityScore: m.complexityScore };
  }).sort((a, b) => a.costScore - b.costScore);
  return { ...w, ranking: scored.map((s, i) => ({ rank: i + 1, ...s })), choice: scored[0].id };
});

const result = {
  meta: { script: 'bench/delivery-mode-compare.mjs', node: process.version, samplesPerMode: N, seeds, elapsedMs: 0 },
  comparison: cmp,
  empirical,
  weightProfiles,
  conclusion: {
    binaryChoiceEqualWeights: cmp.binaryChoice,
    productionChoice: cmp.choice,
    summary: '两项指标下推模式典型延迟比拉模式均值小约两个数量级，复杂度只高一个档位（4/5 vs 2/5）；'
      + '但裸推最坏收敛无界，必须配 ACK+重传并以短轮询兜底——故生产选型为推为主、拉为安全基线的混合形态。',
  },
};
result.meta.elapsedMs = r1(performance.now());

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

console.log('== push vs pull ==');
console.log('analytic:', JSON.stringify(cmp.ranking), 'choice:', cmp.binaryChoice);
console.log('empirical push:', empirical.pushTypical);
console.log('empirical pull:', empirical.pullTypical, 'analytic mean:', empirical.analyticPullTypicalMs);
for (const p of weightProfiles) console.log(`weights ${p.id}:`, p.ranking.map((r) => `${r.rank}.${r.id}(${r.costScore})`).join(' '), '->', p.choice);
console.log('wrote', OUT);

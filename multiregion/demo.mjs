// 三地上线后的读/写路由复盘。场景：
// 1) cn 用户出国到 eu，读自己账号的订单，按就近被带去本地服务，本地副本有复制延迟；
// 2) cn 下单、eu 支付，两张单据跨了两个区域，对账对不上；
// 3) 受限数据按分类不许出境，而就近路由会把请求带出境。
// 三个数：就近读占比、跨步骤链路同区域的比例、驻留冲突被正确改道的比例，
// 各做解析预测与回放实测，误差两成；同一串请求重放两遍，版本逐字段相同。
import { conclusions, replay, syncPlan } from './src/multiregion.mjs';

// 区域与延迟：cn 到 ap 60ms、到 eu 160ms、到 us 200ms；复制延迟统一 200ms。
const regions = ['us', 'eu', 'cn', 'ap'];
const cluster = {
  regions,
  unhealthy: [],
  rtt: {
    cn: { cn: 10, ap: 60, eu: 160, us: 200 },
    eu: { eu: 10, us: 90, cn: 180, ap: 200 },
    us: { us: 10, eu: 90, ap: 160, cn: 200 },
    ap: { ap: 10, cn: 60, us: 160, eu: 200 },
  },
  defaultReplDelayMs: 200,
  replDelay: { cn: 200, ap: 200 },
  // 跨区读看到的旧数据超过 50ms 就不算「就近可用」
  lagBudgetMs: 50,
  // 解析预测用的写间隔
  sim: { writeIntervalMs: 400, replDelayMs: 200 },
};

// 1) 就近读场景：订单主区域是 ap（按实体标识钉住），一名 eu 用户出差时在读；
//    读均匀落在两次写之间（写间隔 400ms）。全区域可落，驻留不参与。
const GLOBAL = 'global/catalog';
const WRITE_ENTITY = 'order-42'; // stickyRegion('order-42', regions) === 'ap'
const nearness = [];
for (let t = 0; t <= 1200; t += 400) {
  nearness.push({ at: t, type: 'write', entity: WRITE_ENTITY, classification: GLOBAL, clientRegion: 'cn' });
}
for (let t = 0; t < 1200; t += 10) {
  nearness.push({ at: t, type: 'read', entity: WRITE_ENTITY, clientRegion: 'eu', consistency: 'eventual' });
}

// 2) 跨步骤写场景：cn 下单 -> eu 支付 -> us 记账，同一条链路带同一个 chainId。
const chains = [];
for (let i = 0; i < 32; i++) {
  const base = i * 1000;
  chains.push(
    { at: base + 0, type: 'write', entity: `order-${i}`, classification: 'cn/order', clientRegion: 'cn', chainId: `c-${i}`, step: 1 },
    { at: base + 20, type: 'write', entity: `pay-${i}`, classification: 'cn/order', clientRegion: 'eu', chainId: `c-${i}`, step: 2 },
    { at: base + 40, type: 'write', entity: `ledger-${i}`, classification: 'cn/order', clientRegion: 'us', chainId: `c-${i}`, step: 3 },
  );
}

// 3) 驻留场景：受限数据分类 cn/*，只许落在 cn；用户当前在 us/eu 时，就近会选到境外。
const residency = [];
for (let i = 0; i < 20; i++) {
  residency.push(
    { at: i * 1000, type: 'write', entity: `cust-${i}`, classification: 'cn/billing', clientRegion: 'us' },
    { at: i * 1000 + 10, type: 'read', entity: `cust-${i}`, clientRegion: 'us', classification: 'cn/billing', consistency: 'eventual' },
  );
}

// 4) 读己之写对照：cn 写完立刻在 eu 读；异步复制 200ms 内近区看不到。
const ryw = [];
for (let i = 0; i < 20; i++) {
  ryw.push(
    { at: i * 1000, type: 'write', entity: `sess-${i}`, user: `u${i}`, classification: 'cn/session', clientRegion: 'cn' },
    { at: i * 1000 + 15, type: 'read', entity: `sess-${i}`, user: `u${i}`, clientRegion: 'eu', consistency: 'eventual' },
    { at: i * 1000 + 400, type: 'read', entity: `sess-${i}`, user: `u${i}`, clientRegion: 'eu', consistency: 'eventual' },
  );
}

// 驻留规则按数据分类匹配；分类来自数据的来源与用途，不看用户身份。
const rules = [
  { name: 'cn-billing', match: (c) => c.startsWith('cn/'), allow: ['cn'] },
];

const residencyCluster = { ...cluster, residency: rules };
const chainCluster = { ...cluster, residency: rules };
const baseCluster = { ...cluster, residency: rules };

const nearnessReport = conclusions({ requests: nearness, cluster: baseCluster });
const chainReport = replay(chains, chainCluster);
const residencyReport = replay(residency, residencyCluster);

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const mark = (ok) => (ok ? '✓' : '✗');

const line = (k, v, ok) => console.log(`  ${k.padEnd(22)} ${v.padEnd(10)} ${ok === undefined ? '' : mark(ok)}`);

console.log('一、就近读判定（RTT 比 ≤ 0.6，且滞后在预算内）');
line('  解析预测', pct(nearnessReport.predicted.nearShare));
line('  回放实测', pct(nearnessReport.observed.nearShare), nearnessReport.checks.nearness);
console.log('  预算 50ms、写间隔 400ms、复制延迟 200ms：相位 ≤50ms 或 ≥200ms 时可就近');
console.log(`  → 50/400 + (400-200)/400 = ${pct(nearnessReport.predicted.nearShare)}`);

console.log('\n二、写请求粘性（按实体标识，跨步骤整条同区域）');
const chainMetrics = chainReport.metrics;
line('  跨步骤链路', `${chainMetrics.chains} 条`);
line('  同区域比例', pct(chainMetrics.chainSticky / Math.max(1, chainMetrics.chains)), chainMetrics.chainSticky === chainMetrics.chains);
console.log('  同一条链路的 3 个步骤都落在第一步钉住的区域，不按当步用户所在地重算');

console.log('\n三、驻留优先级（分类匹配先于就近，冲突必须改道）');
const resMetrics = residencyReport.metrics;
line('  就近冲突次数', `${resMetrics.residencyConflicts}`);
line('  正确改道比例', pct(resMetrics.residencyResolved / Math.max(1, resMetrics.residencyConflicts)),
  resMetrics.residencyViolations === 0);
line('  违规次数', `${resMetrics.residencyViolations}`);
console.log('  分类 cn/* 只许落 cn；即便用户当前在 us，也先按分类裁掉境外区域，再谈就近');

console.log('\n四、同步方式对照');
const sync = syncPlan('sync', { crossRegionRttMs: 90, processMs: 5 });
const asyncRyw = syncPlan('async-ryw', { replDelayMs: 200, processMs: 5 });
line('  强同步写延迟', `${sync.writeLatencyMs}ms`);
line('  强同步最大滞后', `${sync.maxStalenessMs}ms`);
line('  异步+读己之写写延迟', `${asyncRyw.writeLatencyMs}ms`);
line('  异步最大滞后', `${asyncRyw.maxStalenessMs}ms`);
const rywReport = conclusions({ requests: ryw, cluster: baseCluster, rywRequests: ryw });
line('  读己之写命中', pct(rywReport.ryw.metrics.rywOk / Math.max(1, rywReport.ryw.metrics.rywChecked)), rywReport.checks.readYourWrites);
line('  无读己之写命中', pct(rywReport.noRyw.metrics.rywOk / Math.max(1, rywReport.noRyw.metrics.rywChecked)));

console.log('\n回放确定性（同一串请求放两遍）');
const first = chainReport.finalVersions;
const again = replay(chains, chainCluster).finalVersions;
const rowEq = JSON.stringify(first) === JSON.stringify(again);
const entities = Object.keys(first).length;
const summed = Object.values(first).reduce((a, b) => a + b, 0);
console.log(`  ${entities} 个实体，版本求和 ${summed}；两遍结果${rowEq ? '逐字段相同' : '不一致'}`);

const ok = nearnessReport.checks.nearness
  && (chainMetrics.chainViolations === 0)
  && resMetrics.residencyViolations === 0
  && rowEq;
console.log(`\n整体：${ok ? '通过' : '不通过'}`);

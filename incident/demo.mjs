// 把 13:10 那次事故按时间线重放一次，给出三个可落地参数和它们的回放校验。
// 场景：推荐变慢 50ms -> 2s；详情串行调推荐；重试把请求放大 3 倍；
// 购物车和推荐共用线程池；熔断在半开时没有独立探测配额。
import { conclusions } from './src/incident.mjs';

// 事故里的依赖：详情串行调推荐，购物车也调推荐，下单调详情+购物车
const services = [
  { name: 'rec', baseMs: 50, needs: [] },
  { name: 'detail', baseMs: 10, needs: ['rec'] },
  { name: 'cart', baseMs: 8, needs: ['rec'] },
  { name: 'order', baseMs: 8, needs: ['detail', 'cart'] },
];

// 各下游的 P99 与目标 QPS（正常态）。故障态 rec 的 P99 会涨到 2s，
const deps = [
  { name: 'rec', p99Ms: 50, targetQps: 40 },
  { name: 'detail', p99Ms: 100, targetQps: 40 },
  { name: 'cart', p99Ms: 50, targetQps: 40 },
  { name: 'order', p99Ms: 80, targetQps: 40 },
];

// 13:10 起 rec 变慢并开始失败，持续 30 分钟；之后恢复。
// 时间一律用毫秒：30 分钟 = 1,800,000ms，回放窗口多给 5 分钟观察恢复。
const faultFrom = 0;
const faultTo = 30 * 60 * 1000;
const curve = [
  { service: 'rec', from: faultFrom, to: faultTo, addMs: 1950 },
  { service: 'rec', from: faultFrom, to: faultTo, fail: true },
];

const report = conclusions({
  deps,
  // 进来 40 QPS，下游能扛 160 QPS，重试放大上界 = 4
  incomingQps: 40,
  capacityQps: 160,
  // 详情页一次请求碰两个下游：rec、cart
  fanout: 2,
  // 熔断的冷却按「故障态 P99」算：推荐从 50ms 慢到 2s，冷却要覆盖这个量级，
  // 用正常态的 50ms 算只会得到 1s 冷却，故障期间每冷却一次放一次探测就再熔断
  p99Ms: 2000,
  errorRate: 0.5,
  services,
  curve,
  durationMs: 35 * 60 * 1000,
  tickMs: 1000,
  qps: 40,
  faultEnd: faultTo,
});

const line = (k, v) => console.log(`${k.padEnd(10)} ${v}`);
console.log('一、隔离粒度（每下游一组，组大小 = P99 × 目标 QPS × 1.2）');
for (const g of report.isolation) {
  const d = deps.find((x) => x.name === g.name);
  line(`  ${g.name}`, `${g.limit} 槽位  (P99 ${d.p99Ms}ms × ${d.targetQps} QPS)`);
}
console.log('\n二、重试预算（全局放大上界 capacity/incoming）');
line('  上界', `×${report.retry.bound.toFixed(1)}`);
line('  每请求', `${report.retry.retriesPerCall} 次重试 × ${report.retry.fanout} 个下游 = 放大 ×${report.retry.amp}`);
line('  结论', report.retry.ok ? '预算内' : '超预算，必须砍重试');

console.log('\n三、熔断与半开');
line('  连续失败阈值', `>${report.breaker.failureThreshold} 次`);
line('  冷却', `${report.breaker.openMs}ms`);
line('  半开探测配额', `${report.breaker.halfOpenProbes} 个（独立发放，不混正常流量）`);
line('  恢复成功后', `${report.breaker.successThreshold} 次探测成功才闭合`);

console.log('\n回放校验（同一段时序）');
const sec = (ms) => (ms === null ? '未恢复' : `${Math.round(ms / 1000)}s`);
const n = services.length;
line('  坏配置熔断', `${report.broken.trips} 次，${sec(report.broken.recoveredAt)}（探测配额为 0，半开永远等不到成功）`);
line('  好配置熔断', `${report.fixed.trips} 次，恢复 ${sec(report.fixed.recoveredAt)}`);
line('  ', `（${n} 个服务 × 故障期每 20s 重新探测一次，熔断次数本来就该随故障时长线性增长）`);
line('  预测恢复', sec(report.predictedRecovery));
line('  峰值放大', `×${report.fixed.peakAmp}，预算上界 ×${report.retry.bound}`);
console.log('\n逐项检查：');
for (const [k, v] of Object.entries(report.checks)) console.log(`  ${k} ${v ? '✓' : '✗'}`);
console.log(`\n整体：${report.ok ? '通过' : '不通过'}`);

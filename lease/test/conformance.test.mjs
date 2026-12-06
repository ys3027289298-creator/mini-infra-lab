import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  TOLERANCE,
  RENEW_RATIO,
  CLOCK_SKEW_RATIO,
  withinTolerance,
  renewIntervalMs,
} from '../src/policy.mjs';
import { buildLeasePolicy, runLeaseScenario } from '../src/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', 'src');

// 事故时的错误短租约（相对标定值偏差远超两成，是被淘汰的配置）。
const STORY_NAIVE_TTL = 100;

// 题目收尾的验收口径：盯住三件事——租约时长、续约检查、加锁顺序——
// 三者的偏差都不能超过两成。这里把每条规则变成可执行断言。

test('旋钮 1 · 租约时长：实现值 == p99+余量 的标定式，且相对 p99 的余量比例在 20% 带内', () => {
  const p = buildLeasePolicy();
  // 精确遵循标定式
  assert.equal(p.ttlMs, p.plan.p99Ms + p.plan.marginMs);
  assert.equal(p.plan.p99Ms, 420);
  assert.equal(p.plan.marginMs, 105);
  // 余量比例 = 105/420 = 0.25，相对设计值 0.25 无偏差；放宽到两成带也成立
  const marginRatioActual = p.plan.marginMs / p.plan.p99Ms;
  assert.ok(withinTolerance(marginRatioActual, 0.25, TOLERANCE));
  // TTL 相对 p99 的覆盖余量为 25%，且 TTL 本身落在「p99 的 1.2~1.4 倍」带内
  assert.ok(p.ttlMs > p.plan.p99Ms);
  assert.ok(withinTolerance(p.ttlMs / p.plan.p99Ms, 1.25, TOLERANCE));
  // 事故旧配置 100ms 相对标定 525ms 偏差远超两成——它正是被淘汰的错误值
  assert.equal(withinTolerance(STORY_NAIVE_TTL, p.ttlMs, TOLERANCE), false);
});

test('旋钮 2 · 续约检查：间隔 = TTL/3（两成带），且失败放弃行为在场景中被强制执行', () => {
  const p = buildLeasePolicy();
  assert.equal(p.intervalMs, renewIntervalMs(p.ttlMs));
  assert.ok(withinTolerance(p.intervalMs, p.ttlMs * RENEW_RATIO, TOLERANCE));
  assert.ok(Math.abs(p.intervalMs / p.ttlMs - RENEW_RATIO) <= TOLERANCE * RENEW_RATIO);
  // 退避预算保证 1+2 次尝试在 TTL 内完成
  assert.ok(p.intervalMs + 2 * p.backoffMs < p.ttlMs);

  const r = runLeaseScenario();
  const h = r.hardened;
  // 「续约失败就放弃」不是约定而是代码路径：A 三轮失败后 aborted，3 个写全被闸门拒
  assert.equal(h.aStatus, 'aborted');
  assert.equal(h.aCommittedWrites, 0);
  assert.equal(h.aGatedWrites, 3);
  // 场景实际使用的间隔与策略值一致（偏差 0）
  assert.equal(r.headline.knobs.renewIntervalMs, p.intervalMs);
  assert.ok(withinTolerance(r.headline.knobs.renewRatioActual, RENEW_RATIO, TOLERANCE));
});

test('旋钮 3 · 加锁顺序：统一入口排序合规率 100%（60 组随机乱序），AB-BA 无死锁', () => {
  const r = runLeaseScenario();
  const o = r.orderingExperiment;
  assert.equal(o.sweep.sets, 60);
  assert.equal(o.sweep.violations, 0); // 二进制约定：违规率 0，远优于两成偏差上限
  assert.equal(o.abbaNaive.deadlocked, true); // 对照：不排序会死锁
  assert.equal(o.abbaOrdered.deadlocked, false);
  assert.equal(o.abbaOrdered.completed, true);
  assert.deepEqual(o.abbaOrdered.canonicalOrder, ['order:O-1', 'stock:SKU-42']);
  assert.equal(r.headline.knobs.lockConvention, 'code-unit-ascending-v1');
});

test('时钟比例同样在两成带：预算反推 r 与 5% 工程默认一致', () => {
  const p = buildLeasePolicy();
  assert.ok(withinTolerance(p.clock.ratio, CLOCK_SKEW_RATIO, TOLERANCE));
  assert.ok(p.clock.ratio < 0.1); // 必须是 TTL 的很小一部分
});

test('模块零外部依赖：src 只 import node: 内置模块与本目录文件', () => {
  const forbidden = [];
  for (const file of readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))) {
    const text = readFileSync(join(srcDir, file), 'utf8');
    const imports = [...text.matchAll(/import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)]
      .map((m) => m[1]);
    for (const spec of imports) {
      if (spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/')) continue;
      forbidden.push(`${file}: ${spec}`);
    }
  }
  assert.deepEqual(forbidden, []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAcceptance, STORY, replayBottomOnlyShrink } from '../src/scenario.mjs';
import { summarizeMeasurements, propagateWithOverhead } from '../src/overhead.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const demoPath = path.join(repoRoot, 'deadline', 'demo.mjs');

test('统一验收清单 runAcceptance 的全部判定通过', () => {
  const acceptance = runAcceptance();
  const failed = acceptance.checks.filter((c) => !c.pass);
  assert.deepEqual(failed, [], `失败的验收项: ${failed.map((c) => c.name).join('；')}`);
  assert.equal(acceptance.allPass, true);
  assert.ok(acceptance.checks.length >= 16);
});

test('事故数字与题述一致：10/30/60 秒、40 秒下游、90 秒白费', () => {
  assert.equal(STORY.entryTimeoutMs, 10000);
  assert.equal(STORY.middleTimeoutMs, 30000);
  assert.equal(STORY.bottomTimeoutMs, 60000);
  assert.equal(STORY.entryTimeoutMs + STORY.middleTimeoutMs + STORY.bottomTimeoutMs, 100000);
  assert.equal(STORY.downstreamDurationMs, 40000);
  assert.equal(STORY.fanout, 3);
});

test('demo 脚本作为验收入口退出码为 0 且输出 DEMO OK', () => {
  const result = spawnSync(process.execPath, [demoPath], { cwd: repoRoot, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, `demo 退出码 ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /DEMO OK/);
  assert.match(result.stdout, /全部验收通过/);
  assert.match(result.stdout, /9770/);
  assert.match(result.stdout, /90000/);
});

test('demo 脚本在任意工作目录下都能用绝对路径运行', () => {
  const result = spawnSync(process.execPath, [demoPath], { cwd: '/tmp', encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
});

test('反例：只把最下层超时调小，中间层照样等自己的 30s，白算仍是 90000ms', () => {
  const r = replayBottomOnlyShrink({ bottomTimeoutMs: 5000 });
  assert.equal(r.bottomConfiguredTimeoutMs, 5000);
  assert.equal(r.middleWaitGaveUpAt, 30000);
  assert.equal(r.cancelSignalsSent, 0);
  assert.equal(r.downstreamEndAt, 40000);
  assert.equal(r.wastedAfterEntryMs, 90000);
  assert.equal(r.unchanged, true);
});

test('扣减额由实测采样的 p95 驱动：采样汇总 200ms 后传播得到 9770ms 截止点', () => {
  const samples = [100, 120, 140, 150, 160, 170, 180, 185, 190, 195, 198, 199, 200, 200, 200, 200, 200, 200, 200, 200];
  const measured = summarizeMeasurements(samples);
  assert.equal(measured.p95, 200);
  const r = propagateWithOverhead(10000, 0, { measuredOverheadMs: measured.p95, marginRatio: 0.15 });
  assert.equal(r.deductedMs, 230);
  assert.equal(r.downstreamDeadline, 9770);
});

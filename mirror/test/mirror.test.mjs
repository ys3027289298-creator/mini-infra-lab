
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldMirror, sanitize, sanitizeRecord, countSensitiveHits, maskValue,
  percentFromCapacity, quota, createMirrorAccount, permissionDrift,
  withinTolerance, chooseLanding, scoreLanding, LANDING_OPTIONS, isolate,
} from '../src/mirror.mjs';

// ---------- 事故复现：真实手机号与身份证号绝不能进入测试库 ----------

test('脱敏前能命中真实 PII，脱敏后命中数为零', () => {
  const record = {
    user: { phone: '13800138000', name: '张三' },
    idCard: '11010519491231002X',
    note: '普通文本不含敏感值',
  };
  assert.equal(countSensitiveHits(record), 2);
  const { value, hits } = sanitizeRecord(record);
  assert.equal(hits, 2);
  assert.equal(countSensitiveHits(value), 0); // 验收式子
  assert.equal(value.note, '普通文本不含敏感值');
});

test('按值识别：字段名不规范但值像手机号也被处理', () => {
  const { value, hits } = sanitizeRecord({ contact_info: '13911112222' });
  assert.equal(hits, 1);
  assert.equal(countSensitiveHits(value), 0);
});

test('嵌套数组里的身份证号同样被覆盖', () => {
  const record = { list: [{ id: 1, idCard: '11010519491231002X' }, { id: 2 }] };
  const { value, hits } = sanitizeRecord(record);
  assert.equal(hits, 1);
  assert.equal(countSensitiveHits(value), 0);
});

test('替身保留外观，格式校验仍可用', () => {
  assert.match(maskValue('phone', '13800138000'), /^138\*\*\*\*8000$/);
  assert.match(maskValue('idCard', '11010519491231002X'), /^\d{6}\*{8}\w{4}$/);
});

test('脱敏幂等：对已脱敏数据再脱敏一次结果不变', () => {
  const record = { phone: '13800138000' };
  const once = sanitizeRecord(record).value;
  const twice = sanitizeRecord(once).value;
  assert.deepEqual(once, twice);
});

test('同一段流量重放两次，脱敏结果完全一致', () => {
  const record = { phone: '13800138000', idCard: '11010519491231002X' };
  const replay1 = sanitizeRecord(structuredClone(record)).value;
  const replay2 = sanitizeRecord(structuredClone(record)).value;
  assert.deepEqual(replay1, replay2);
});

test('两个不同的真实手机号得到不同替身，不会塌缩成同一人', () => {
  const a = maskValue('phone', '13800138000');
  const b = maskValue('phone', '13911112222');
  assert.notEqual(a, b);
});

// ---------- 双通道同一口径：入口通道与镜像直写走同一个函数 ----------

test('入口通道与镜像直写对同一流量产出同一份脱敏结果', () => {
  const headers = { Authorization: 'Bearer t', accept: 'json' };
  const fields = { phone: '13800138000', ok: true };
  const viaEntry = sanitize(headers, structuredClone(fields)); // 测试环境入口
  const viaMirror = sanitize(headers, structuredClone(fields)); // 镜像直写通道
  assert.deepEqual(viaEntry, viaMirror);
  assert.equal(viaEntry.headers.Authorization, undefined);
  assert.equal(viaEntry.headers.accept, 'json');
  assert.equal(countSensitiveHits(viaEntry.fields), 0);
  assert.equal(viaMirror.hits, 1);
});

test('敏感头被剥掉、普通头保留', () => {
  const r = sanitize({ 'X-API-Key': 'k', Cookie: 'c=1', accept: 'json' }, {});
  assert.equal(r.headers['X-API-Key'], undefined);
  assert.equal(r.headers.Cookie, undefined);
  assert.equal(r.headers.accept, 'json');
});

// ---------- 采样：确定性、可复现、容量反推 ----------

test('关闭时不镜像', () => {
  assert.equal(shouldMirror({ id: 'a' }, { enabled: false }).reason, 'disabled');
});
test('百分之百全镜像、零比例不镜像', () => {
  assert.equal(shouldMirror({ id: 'a' }, { enabled: true, percent: 100 }).mirror, true);
  assert.equal(shouldMirror({ id: 'a' }, { enabled: true, percent: 0 }).reason, 'zero_percent');
});
test('采样结果对同一请求稳定（重放可复现）', () => {
  const cfg = { enabled: true, percent: 50 };
  assert.equal(shouldMirror({ id: 'x' }, cfg).mirror, shouldMirror({ id: 'x' }, cfg).mirror);
});
test('采样比例由测试环境容量反推，且受字节与 QPS 双瓶颈约束', () => {
  // 主流量 1000 QPS，测试库只剩 100 QPS：比例上限 10%
  assert.equal(percentFromCapacity({ mainQps: 1000, spareQps: 100 }).percent, 10);
  // 字节瓶颈更紧：每行 1KB、只剩 50KB/s → 只够 50 行/s → 5%
  const r = percentFromCapacity({
    mainQps: 1000, spareQps: 500, spareBytesPerSec: 50 * 1024, avgRowBytes: 1024,
  });
  assert.equal(r.percent, 5);
  assert.equal(r.estimatedMirrorQps, 50);
  // 没有余量时比例为零，不允许全量把流量翻倍
  assert.equal(percentFromCapacity({ mainQps: 1000, spareQps: 0 }).percent, 0);
});
test('镜像配额按比例', () => {
  assert.equal(quota(1000, 10).mirrorQps, 100);
});

// ---------- 独立账号：最小权限，越界写不进去 ----------

test('镜像账号只能写授权表上的授权操作', () => {
  const acct = createMirrorAccount({ name: 'mirror-writer', tables: ['orders', 'events'] });
  assert.equal(acct.write('orders', 'INSERT', {}).ok, true);
  const denied = acct.write('users', 'INSERT', { phone: '13800138000' });
  assert.deepEqual(denied, { ok: false, reason: 'access_denied', table: 'users', op: 'INSERT' });
  assert.equal(acct.can('orders', 'DROP TABLE'), false);
});

test('独立账号不含迁移管理员的宽权限', () => {
  const acct = createMirrorAccount({ tables: ['events'] });
  assert.ok(!acct.can('events', 'DELETE'));
  assert.ok(!acct.can('users', 'INSERT'));
});

test('权限漂移：多授权的表属于硬失败，整体偏差超两成不合格', () => {
  const intended = ['orders', 'events', 'metrics'];
  // 多给一张表：越权，哪怕占比低也不通过
  assert.equal(permissionDrift(['orders', 'events', 'metrics', 'users'], intended).ok, false);
  // 三张里缺一张：偏差 1/3 > 20%
  assert.equal(permissionDrift(['orders', 'events'], intended).ok, false);
  // 完全一致
  const ok = permissionDrift(['orders', 'events', 'metrics'], intended);
  assert.equal(ok.drift, 0);
  assert.equal(ok.ok, true);
});

// ---------- 两成误差：脱敏口径、账号权限、采样比例 ----------

test('采样实测比例与目标比例的误差不超过两成', () => {
  const cfg = { enabled: true, percent: 10 };
  let mirrored = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) if (shouldMirror({ id: `req-${i}` }, cfg).mirror) mirrored++;
  const actualPct = (mirrored / n) * 100;
  assert.equal(withinTolerance(actualPct, 10).ok, true);
});
test('目标为零时必须严格为零（敏感命中数不走相对误差）', () => {
  assert.equal(withinTolerance(0, 0).ok, true);
  assert.equal(withinTolerance(1, 0).ok, false);
});
test('两成边界内通过、超出即失败', () => {
  assert.equal(withinTolerance(11, 10).ok, true);   // +10%
  assert.equal(withinTolerance(13, 10).ok, false);  // +30%
});

// ---------- 路线选型：安全边界与可用性两个指标 ----------

test('只在入口脱敏是反模式，永不入选', () => {
  const pick = chooseLanding();
  assert.ok(pick);
  assert.notEqual(pick.id, 'entry-only-masking');
});
test('写库前脱敏在等权下胜出：保留调试能力且安全边界高', () => {
  const pick = chooseLanding();
  assert.equal(pick.id, 'sanitize-before-write');
  assert.ok(Math.abs(scoreLanding(LANDING_OPTIONS[0]) - 0.85) < Number.EPSILON);
});
test('只回放不落库最安全但可用性最低，安全权重极高时才会胜出', () => {
  const safeFirst = chooseLanding(LANDING_OPTIONS, { security: 0.95, usability: 0.05 });
  assert.equal(safeFirst.id, 'replay-without-store');
});

// ---------- 主链路隔离 ----------

test('镜像失败不影响主流程', () => {
  const f = isolate(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => f());
});

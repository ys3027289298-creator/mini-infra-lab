import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  daysLeft, needsRenewal, matchesHost, validateChain, renewalAheadDays,
  parseCertificateDate, parsePemChain, subjectAltNames, validatePemChain,
  chainCompleteness, propagationDays, alertLeadDays, evaluateCertificate,
  verifyRenewal, commandClaimsSuccess, createTlsProbe, planRenewal,
  rankDetectionMethods, chooseDetectionMethod, DETECTION_METHODS,
} from '../src/cert.mjs';

const DAY = 86400000;
const now = Date.UTC(2026, 0, 1);
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const read = (name) => fs.readFileSync(path.join(fixtures, name), 'utf8');
const leafOnly = read('server-leaf-only.pem');
const fullchain = read('server-fullchain.pem');
const rootPem = read('root.pem');

test('剩余天数', () => {
  assert.equal(daysLeft(now + 10 * DAY, now), 10);
});
test('过期是负数', () => {
  assert.ok(daysLeft(now - DAY, now) < 0);
});

test('快到期要轮换', () => {
  assert.equal(needsRenewal(now + 10 * DAY, now).renew, true);
});
test('还早就不要', () => {
  assert.equal(needsRenewal(now + 100 * DAY, now).renew, false);
});
test('已过期也标记', () => {
  assert.equal(needsRenewal(now - DAY, now).expired, true);
});
test('提前量可调', () => {
  assert.equal(needsRenewal(now + 10 * DAY, now, { aheadDays: 5 }).renew, false);
});

test('精确匹配', () => {
  assert.equal(matchesHost('a.com', 'a.com'), true);
});
test('通配符匹配一级', () => {
  assert.equal(matchesHost('x.a.com', '*.a.com'), true);
});
test('通配符不匹配裸域', () => {
  assert.equal(matchesHost('a.com', '*.a.com'), false);
});
test('通配符不匹配多级', () => {
  assert.equal(matchesHost('x.y.a.com', '*.a.com'), false);
});
test('不同域名不匹配', () => {
  assert.equal(matchesHost('b.com', '*.a.com'), false);
});

test('完整链通过', () => {
  const r = validateChain([{ subject: 'leaf', issuer: 'mid' }, { subject: 'mid', issuer: 'root' }, { subject: 'root', issuer: 'root' }]);
  assert.equal(r.ok, true);
});
test('断链被指出', () => {
  const r = validateChain([{ subject: 'leaf', issuer: 'x' }, { subject: 'mid', issuer: 'root' }]);
  assert.equal(r.reason, 'broken');
});
test('空链报错', () => {
  assert.equal(validateChain([]).reason, 'empty');
});

test('提前量含缓冲', () => {
  assert.equal(renewalAheadDays(3, 2), 12);
});
test('非法参数返回 -1', () => {
  assert.equal(renewalAheadDays(-1, 1), -1);
});

// —— 解析 notAfter，不按固定周期推算 ——
test('解析证书格式日期（GMT）', () => {
  assert.equal(parseCertificateDate('Mar  2 17:38:45 2027 GMT'), Date.UTC(2027, 2, 2, 17, 38, 45));
});
test('闰年 2 月 29 日是合法日期', () => {
  assert.equal(parseCertificateDate('Feb 29 17:38:45 2028 GMT'), Date.UTC(2028, 1, 29, 17, 38, 45));
});
test('日期解析与时区无关', () => {
  const t = parseCertificateDate('Mar  2 17:38:45 2027 GMT');
  assert.equal(new Date(t).toISOString(), '2027-03-02T17:38:45.000Z');
});
test('未带 GMT 的日期不接受', () => {
  assert.equal(parseCertificateDate('Mar 2 17:38:45 2027'), null);
});
test('乱码日期返回 null', () => {
  assert.equal(parseCertificateDate('not a date'), null);
  assert.equal(parseCertificateDate(null), null);
});
test('越界日期返回 null', () => {
  assert.equal(parseCertificateDate('Dec 32 17:38:45 2027 GMT'), null);
  assert.equal(parseCertificateDate('Feb 30 17:38:45 2027 GMT'), null);
  assert.equal(parseCertificateDate('Mar 2 25:38:45 2027 GMT'), null);
});

test('从真实证书取出 notAfter', () => {
  const parsed = parsePemChain(leafOnly);
  assert.equal(parsed.ok, true);
  const t = parseCertificateDate(parsed.certs[0].validTo);
  assert.ok(Number.isFinite(t) && t > Date.UTC(2027, 0, 1));
});
test('非证书文本解析失败', () => {
  assert.equal(parsePemChain('hello').reason, 'parse_failed');
});
test('空内容解析失败', () => {
  assert.equal(parsePemChain('').reason, 'parse_failed');
});

test('SAN 只取 DNS 项', () => {
  const { certs } = parsePemChain(leafOnly);
  assert.deepEqual(subjectAltNames(certs[0]), ['a.example.com', 'b.example.com']);
});

// —— 链校验 ——
test('真实链签名校验通过', () => {
  const { certs } = parsePemChain(fullchain); // 下发顺序：leaf, mid, root
  assert.equal(validatePemChain(certs).ok, true);
});
test('缺中间证书被判定不完整', () => {
  const r = chainCompleteness([...parsePemChain(leafOnly).certs]);
  assert.equal(r.reason, 'incomplete_chain');
  assert.deepEqual(r.missing, ['CN=Test Intermediate CA']);
});
test('完整链判定完整', () => {
  const { certs } = parsePemChain(fullchain); // leaf, mid, root 即下发顺序
  const r = chainCompleteness(certs, { trusted: [rootPem] });
  assert.equal(r.ok, true);
});

test('传播时间等于三项之和', () => {
  assert.equal(propagationDays({ signDays: 0.5, distributeDays: 1, refreshDays: 0.25 }), 1.75);
});
test('传播时间参数非法返回 -1', () => {
  assert.equal(propagationDays({ signDays: -1 }), -1);
});
test('告警阈值由传播时间反推', () => {
  assert.equal(alertLeadDays({ signDays: 1, distributeDays: 1, refreshDays: 2 }), 4.8);
});
test('阈值非法参数返回 -1', () => {
  assert.equal(alertLeadDays({ refreshDays: -1 }), -1);
});

// —— 到期判断：解析成功按 notAfter 算，失败按最保守假设 ——
test('到期判断按 notAfter 算，不按签发时间加固定周期', () => {
  // 90 天叶子证书（2026-12-02 → 2027-03-02）。
  // 若按「签发时间 + 1 年」口径，364 天时还会判未到期；按 notAfter 已过期。
  const shortLeaf = read('short-leaf.pem');
  const { certs } = parsePemChain(shortLeaf);
  const notBefore = parseCertificateDate(certs[0].validFrom);
  const at = notBefore + 364 * DAY;
  const r = evaluateCertificate(shortLeaf, { now: at, leadDays: 30 });
  assert.equal(r.expired, true);
  assert.equal(r.renew, true);
  assert.ok(notBefore + 365 * DAY > at, '固定周期口径在此时会判成未到期');
});

test('按 notAfter 计算剩余天数', () => {
  const parsed = parsePemChain(leafOnly);
  const notAfter = parseCertificateDate(parsed.certs[0].validTo);
  const r = evaluateCertificate(leafOnly, { now: notAfter - 100 * DAY, leadDays: 30 });
  assert.ok(r.days >= 99 && r.days <= 100);
  assert.equal(r.renew, false);
});

test('解析失败按快过期处理', () => {
  const r = evaluateCertificate('garbage', { now });
  assert.equal(r.ok, false);
  assert.equal(r.failSafe, true);
  assert.equal(r.renew, true);
  assert.equal(r.alert, true);
});

test('notAfter 不可解析时也按快过期处理', () => {
  const fake = { validTo: 'sometime' };
  const r = evaluateCertificate('-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----', { now });
  assert.equal(r.failSafe, true);
  assert.equal(r.renew, true);
});

test('同一份链校验两次结论一致', () => {
  const a = evaluateCertificate(fullchain, { now: Date.UTC(2026, 11, 3), leadDays: 30, trusted: [rootPem], requiredNames: ['a.example.com', 'b.example.com'] });
  const b = evaluateCertificate(fullchain, { now: Date.UTC(2026, 11, 3), leadDays: 30, trusted: [rootPem], requiredNames: ['a.example.com', 'b.example.com'] });
  assert.deepEqual(a, b);
});

test('完整链且域名齐全则健康', () => {
  // fullchain 已经是下发顺序（叶子在前），不需要再反转
  const r = evaluateCertificate(fullchain, { now: Date.UTC(2026, 11, 3), trusted: [rootPem], requiredNames: ['a.example.com', 'b.example.com'] });
  assert.equal(r.chain.ok, true);
  assert.equal(r.complete.ok, true);
  assert.deepEqual(r.names.map((n) => n.ok), [true, true]);
  assert.equal(r.healthy, true);
});

test('缺中间证书时不健康', () => {
  const r = evaluateCertificate(leafOnly, { now: Date.UTC(2026, 11, 3), trusted: [rootPem], requiredNames: ['a.example.com'] });
  assert.equal(r.complete.ok, false);
  assert.equal(r.healthy, false);
});

test('证书不覆盖某域名时单列该域名', () => {
  const r = evaluateCertificate(leafOnly, { now: Date.UTC(2026, 11, 3), requiredNames: ['a.example.com', 'evil.com'] });
  assert.deepEqual(r.names, [{ name: 'a.example.com', ok: true }, { name: 'evil.com', ok: false }]);
});

// —— 续期验证：必须真的握手 ——
test('只有退出码 0 不算续期成功', () => {
  const r = commandClaimsSuccess({ exitCode: 0 });
  assert.equal(r.sufficient, false);
  assert.equal(r.verified, false);
  assert.equal(r.reason, 'exit_code_only');
});

test('没有探针就报未验证', async () => {
  const r = await verifyRenewal({ pem: leafOnly, names: ['a.example.com'] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'handshake_not_performed');
});

test('探针握手失败则续期失败', async () => {
  const r = await verifyRenewal({ pem: fullchain, names: ['a.example.com'], trusted: [rootPem], probe: async () => ({ ok: false, error: { code: 'ECONNREFUSED' } }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'handshake_failed');
});

test('只连上一部分域名也不算成功', async () => {
  const r = await verifyRenewal({
    pem: fullchain,
    names: ['a.example.com', 'b.example.com'],
    trusted: [rootPem],
    probe: async (name) => ({ ok: name === 'a.example.com' }),
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.names.map((n) => n.ok), [true, false]);
  assert.equal(r.reason, 'handshake_failed');
});

test('装着的还是旧证书则续期失败', async () => {
  const oldfp = 'AA:BB';
  const r = await verifyRenewal({
    pem: fullchain,
    names: ['a.example.com'],
    trusted: [rootPem],
    probe: async () => ({ ok: true, fingerprint256: 'CC:DD' }),
    expectedFingerprint: oldfp,
  });
  assert.equal(r.reason, 'stale_cert');
});

test('多域名续期所有名字都要重新验证', () => {
  const p = planRenewal({ names: ['a.example.com', 'b.example.com'] });
  assert.equal(p.allMustValidate, true);
  assert.equal(p.failClosed, true);
  assert.deepEqual(p.names, ['a.example.com', 'b.example.com']);
});

test('优先 DNS 验证而不是 HTTP', () => {
  const p = planRenewal({ names: ['a.example.com'], dnsAvailable: true, httpAvailable: true });
  assert.equal(p.challenge, 'dns-01');
});

test('只有 HTTP 时给告警', () => {
  const p = planRenewal({ names: ['a.example.com'], dnsAvailable: false, httpAvailable: true });
  assert.equal(p.challenge, 'http-01');
  assert.match(p.warning, /reachable/);
});

test('没有验证方式就拒绝', () => {
  const p = planRenewal({ names: ['a.example.com'], dnsAvailable: false, httpAvailable: false });
  assert.equal(p.ok, false);
});

// —— 探测方式按成本与能发现的问题类型数排序 ——
test('成本相同时握手探测优先', () => {
  const best = chooseDetectionMethod();
  const pull = DETECTION_METHODS.find((m) => m.name === 'pull_parse');
  assert.equal(best.name, 'handshake');
  assert.equal(best.cost, 1);
  assert.ok(best.detectCount > pull.detects.length);
});
test('拉取解析看不到链不完整', () => {
  const pull = DETECTION_METHODS.find((m) => m.name === 'pull_parse');
  assert.equal(pull.detects.includes('incomplete_chain'), false);
  assert.equal(rankDetectionMethods().length, 2);
});

// —— 真实的 TLS 握手：完整链成功，只发叶子失败 ——
function serve(config, handler) {
  return new Promise((resolve) => {
    const server = tls.createServer(config, (socket) => socket.end());
    server.listen(0, '127.0.0.1', () => {
      if (handler) server.on('secureConnection', handler);
      resolve({ server, port: server.address().port });
    });
  });
}

test('完整链：探针握手成功并看到中间证书', async () => {
  const { server, port } = await serve({
    key: read('server.key'),
    cert: fullchain,
    ca: [rootPem],
  });
  try {
    const probe = createTlsProbe({ ca: [rootPem] });
    const r = await probe('127.0.0.1', { port, servername: 'a.example.com' });
    assert.equal(r.ok, true, String(r.authorizationError));
    const subjects = r.chain.map((c) => c.subject);
    assert.ok(subjects.includes('Test Intermediate CA'), JSON.stringify(subjects));
  } finally {
    server.close();
  }
});

test('只发叶子：客户端握手失败', async () => {
  const { server, port } = await serve({
    key: read('server.key'),
    cert: leafOnly,
    ca: [rootPem],
  });
  try {
    const probe = createTlsProbe({ ca: [rootPem] });
    const r = await probe('127.0.0.1', { port, servername: 'a.example.com' });
    assert.equal(r.ok, false);
  } finally {
    server.close();
  }
});

test('续期流程：只发叶子时验证不通过', async () => {
  const { server, port } = await serve({ key: read('server.key'), cert: leafOnly, ca: [rootPem] });
  try {
    const probe = createTlsProbe({ ca: [rootPem] });
    const r = await verifyRenewal({ pem: leafOnly, names: ['a.example.com'], trusted: [rootPem], port, address: '127.0.0.1', probe: (name, opts) => probe(name, { ...opts, address: '127.0.0.1' }) });
    assert.equal(r.ok, false);
  } finally {
    server.close();
  }
});

test('续期流程：完整链时验证通过', async () => {
  const { server, port } = await serve({ key: read('server.key'), cert: fullchain, ca: [rootPem] });
  try {
    const probe = createTlsProbe({ ca: [rootPem] });
    const r = await verifyRenewal({ pem: fullchain, names: ['a.example.com'], trusted: [rootPem], port, address: '127.0.0.1', probe: (name, opts) => probe(name, { ...opts, address: '127.0.0.1' }) });
    assert.equal(r.ok, true, JSON.stringify(r.checks));
  } finally {
    server.close();
  }
});

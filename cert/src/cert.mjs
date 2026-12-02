import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';

// 证书：到期检测、轮换窗口、SAN 匹配、链完整性
export function daysLeft(notAfterMs, now) {
  return Math.floor((notAfterMs - now) / 86400000);
}

// 该不该轮换：剩余天数小于轮换提前量就要动手，留出部署时间
export function needsRenewal(notAfterMs, now, { aheadDays = 30 } = {}) {
  const d = daysLeft(notAfterMs, now);
  return { days: d, renew: d <= aheadDays, expired: d < 0 };
}

// 域名匹配：通配符只覆盖一级，且不匹配裸域
export function matchesHost(host, pattern) {
  const h = String(host).toLowerCase();
  const p = String(pattern).toLowerCase();
  if (p === h) return true;
  if (!p.startsWith('*.')) return false;
  const suffix = p.slice(1);
  if (!h.endsWith(suffix)) return false;
  const prefix = h.slice(0, h.length - suffix.length);
  return prefix.length > 0 && !prefix.includes('.');
}

// 链完整性：每个证书的 issuer 要等于上一个的 subject
export function validateChain(chain) {
  if (!chain?.length) return { ok: false, reason: 'empty' };
  for (let i = 0; i < chain.length - 1; i++) {
    if (chain[i].issuer !== chain[i + 1].subject) return { ok: false, reason: 'broken', at: i };
  }
  return { ok: true };
}

// 轮换提前量：按部署耗时与吊销传播时间反推，太短会来不及
export function renewalAheadDays(deployDays, propagationDays) {
  if (deployDays < 0 || propagationDays < 0) return -1;
  return deployDays + propagationDays + 7;
}

const PEM_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// 证书里的时间是 ASN.1 UTCTime（"Mar  2 17:38:45 2027 GMT"），
// 不能用签发时间加固定周期来推算，只能解析 notAfter 本身。
export function parseCertificateDate(value) {
  const s = String(value ?? '').trim();
  const utc = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+GMT$/.exec(s);
  if (utc) {
    const month = MONTHS[utc[1].toLowerCase()];
    if (month === undefined) return null;
    const day = +utc[2];
    if (day < 1 || day > 31) return null;
    const [hour, minute, second] = [+utc[3], +utc[4], +utc[5]];
    if (hour > 23 || minute > 59 || second > 59) return null;
    const t = Date.UTC(+utc[6], month, day, hour, minute, second);
    // Date.UTC 会把 2 月 30 日滚到 3 月，日期越界要自己挡掉
    const d = new Date(t);
    if (d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
    return t;
  }
  // 少数实现给 ISO 格式，只有带 Z 的才接受，避免本地时区把结论改掉
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

// 解析 PEM 链：顺序即服务端下发顺序，第一张是叶子
export function parsePemChain(pem) {
  const blocks = String(pem ?? '').match(PEM_RE) ?? [];
  if (!blocks.length) return { ok: false, reason: 'parse_failed', detail: 'no_certificate' };
  const certs = [];
  for (const block of blocks) {
    try { certs.push(new X509Certificate(block)); }
    catch { return { ok: false, reason: 'parse_failed', detail: 'invalid_certificate' }; }
  }
  return { ok: true, certs };
}

// SAN 只从叶子取；中间证书上的名字不参与域名覆盖判断
export function subjectAltNames(cert) {
  const raw = String(cert?.subjectAltName ?? '');
  return raw.split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const at = x.indexOf(':');
      return at < 0 ? { type: '', value: x } : { type: x.slice(0, at).toUpperCase(), value: x.slice(at + 1).trim() };
    })
    .filter((x) => x.type === 'DNS')
    .map((x) => x.value.toLowerCase());
}

// 链校验：不仅看 issuer/subject 字符串，还要验签名，避免同名伪造
export function validatePemChain(certs) {
  if (!certs?.length) return { ok: false, reason: 'empty' };
  for (let i = 0; i < certs.length - 1; i++) {
    try {
      if (!certs[i].checkIssued(certs[i + 1])) return { ok: false, reason: 'broken', at: i };
      if (!certs[i].verify(certs[i + 1].publicKey)) return { ok: false, reason: 'bad_signature', at: i };
    } catch {
      return { ok: false, reason: 'broken', at: i };
    }
  }
  return { ok: true };
}

// 信任锚可以给 PEM、证书对象或 subject 字符串，统一成 subject 再比较
function trustedSubjects(trusted) {
  const out = new Set();
  for (const entry of trusted ?? []) {
    if (typeof entry === 'string') {
      const parsed = parsePemChain(entry);
      if (parsed.ok) { for (const cert of parsed.certs) out.add(cert.subject); }
      else out.add(entry);
    } else if (entry?.subject) {
      out.add(entry.subject);
    }
  }
  return out;
}

// 完整链：叶子到信任锚之间不能缺证书。只发叶子、不发中间证书时，
// 浏览器会走 AIA 去补，但不查 AIA 的客户端会握手失败。
export function chainCompleteness(certs, { trusted = [] } = {}) {
  if (!certs?.length) return { ok: false, reason: 'empty', missing: [] };
  const anchors = trustedSubjects(trusted);
  const missing = [];
  for (let i = 0; i < certs.length; i++) {
    const issuer = certs[i].issuer;
    const parentPresent = certs.slice(i + 1).some((p) => p.subject === issuer);
    const trustedHit = anchors.has(issuer);
    if (parentPresent || trustedHit) continue;
    // 最后一张自签的根证书就是锚点本身，不再往上看
    if (i === certs.length - 1 && issuer === certs[i].subject) continue;
    missing.push(issuer);
  }
  return missing.length
    ? { ok: false, reason: 'incomplete_chain', missing }
    : { ok: true, missing: [] };
}

// 传播时间 = 签名耗时 + 下发耗时 + 节点刷新周期
export function propagationDays({ signDays = 1, distributeDays = 1, refreshDays = 1 } = {}) {
  const parts = [signDays, distributeDays, refreshDays];
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return -1;
  return signDays + distributeDays + refreshDays;
}

// 告警阈值：从传播时间反推，留 20% 缓冲，避免签完还没铺开就报“已经好了”
export function alertLeadDays({ signDays = 1, distributeDays = 1, refreshDays = 1, bufferRatio = 0.2 } = {}) {
  const propagation = propagationDays({ signDays, distributeDays, refreshDays });
  if (propagation < 0) return -1;
  if (!Number.isFinite(bufferRatio) || bufferRatio < 0 || bufferRatio > 1) return -1;
  return Number((propagation * (1 + bufferRatio)).toFixed(2));
}

// 到期判断总入口：解析 notAfter，失败按最保守假设（当作快过期）
export function evaluateCertificate(pem, options = {}) {
  const now = options.now ?? Date.now();
  const leadDays = options.leadDays ?? alertLeadDays();
  const trusted = options.trusted ?? [];
  const requiredNames = options.requiredNames ?? [];
  const failSafe = (reason, detail) => ({
    ok: false,
    parsed: false,
    failSafe: true,
    renew: true,
    alert: true,
    expired: false,
    days: 0,
    notAfterMs: null,
    leadDays,
    fingerprint256: null,
    reason,
    detail: detail ?? null,
    chain: { ok: false, reason: 'unknown' },
    complete: { ok: false, missing: [] },
    sane: [],
    names: requiredNames.map((name) => ({ name, ok: false })),
    healthy: false,
  });

  const parsed = parsePemChain(pem);
  if (!parsed.ok) return failSafe(parsed.reason, parsed.detail);
  const leaf = parsed.certs[0];
  const notAfterMs = parseCertificateDate(leaf.validTo);
  if (notAfterMs === null) return failSafe('parse_failed', 'invalid_not_after');
  if (!Number.isFinite(now)) return failSafe('invalid_now');

  const days = daysLeft(notAfterMs, now);
  const renew = days <= leadDays;
  const chain = validatePemChain(parsed.certs);
  const complete = chainCompleteness(parsed.certs, { trusted });
  const sans = subjectAltNames(leaf);
  const names = requiredNames.map((name) => ({ name, ok: sans.some((pattern) => matchesHost(name, pattern)) }));
  const healthy = chain.ok && complete.ok && names.every((n) => n.ok);

  return {
    ok: true,
    parsed: true,
    failSafe: false,
    renew,
    alert: renew,
    expired: days < 0,
    days,
    notAfterMs,
    leadDays,
    fingerprint256: leaf.fingerprint256 ?? null,
    reason: renew ? 'renewal_due' : 'ok',
    detail: null,
    chain,
    complete,
    sane: sans,
    names,
    healthy,
  };
}

// 续期验证：续完必须真的连一次。命令返回 0 不算，只有握手成功才算。
// address 是实际连接的地址（测试或内网用），SNI 仍用域名，两者不能混。
export async function verifyRenewal({ pem, names, probe, expectedFingerprint, port = 443, address, trusted = [] } = {}) {
  const parsed = parsePemChain(pem);
  if (!parsed.ok) {
    return { ok: false, reason: 'parse_failed', checks: [], names: [], failures: [{ check: 'parse', reason: 'parse_failed' }] };
  }
  const leaf = parsed.certs[0];
  const fingerprint = expectedFingerprint ?? leaf.fingerprint256 ?? null;
  const sans = subjectAltNames(leaf);
  const targets = (names?.length ? [...names] : sans).map(String);
  const checks = [];

  const chain = validatePemChain(parsed.certs);
  checks.push({ check: 'chain', ok: chain.ok, reason: chain.ok ? 'ok' : chain.reason });
  const complete = chainCompleteness(parsed.certs, { trusted });
  checks.push({ check: 'complete', ok: complete.ok, reason: complete.ok ? 'ok' : complete.reason, missing: complete.missing });

  if (!targets.length) {
    checks.push({ check: 'names', ok: false, reason: 'no_names' });
    return { ok: false, reason: 'no_names', checks, names: [], fingerprint256: fingerprint };
  }
  // 没有握手探针就只能是“未验证”，哪怕 CLI 退出码是 0
  if (typeof probe !== 'function') {
    checks.push({ check: 'handshake', ok: false, reason: 'handshake_not_performed' });
    return { ok: false, reason: 'handshake_not_performed', checks, names: targets.map((name) => ({ name, ok: false })), fingerprint256: fingerprint };
  }

  const probed = [];
  for (const name of targets) {
    let result;
    try { result = await probe(name, { port, servername: name, address }); }
    catch (error) { result = { ok: false, error: { message: error?.message } }; }
    const got = result?.fingerprint256 ?? result?.leafFingerprint ?? result?.leaf?.fingerprint256 ?? null;
    let reason = 'ok';
    // 能连上但装着的还是旧证书，同样算续期失败
    if (!result?.ok) reason = 'handshake_failed';
    else if (got && fingerprint && got !== fingerprint) reason = 'stale_cert';
    probed.push({
      name,
      ok: reason === 'ok',
      reason,
      fingerprint256: got,
      error: result?.error?.code ?? result?.authorizationError ?? null,
    });
  }
  const handshakeOk = probed.every((x) => x.ok);
  const handshakeReason = probed.some((x) => x.reason === 'stale_cert') ? 'stale_cert' : 'handshake_failed';
  checks.push({ check: 'handshake', ok: handshakeOk, reason: handshakeOk ? 'ok' : handshakeReason });

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    reason: ok ? 'ok' : (checks.find((c) => !c.ok)?.reason ?? 'failed'),
    checks,
    names: probed,
    fingerprint256: fingerprint,
  };
}

// 退出码只能说明命令跑完了，不能证明证书装上了
export function commandClaimsSuccess({ exitCode } = {}) {
  return {
    verified: false,
    sufficient: false,
    reason: exitCode === 0 ? 'exit_code_only' : 'command_failed',
    exitCode,
  };
}

function peerChain(peer) {
  const out = [];
  const seen = new Set();
  let current = peer;
  while (current && current.raw && !seen.has(current.fingerprint256)) {
    seen.add(current.fingerprint256);
    out.push({
      subject: current.subject?.CN ?? '',
      issuer: current.issuer?.CN ?? '',
      fingerprint256: current.fingerprint256,
      ca: !!current.ca,
    });
    current = current.issuerCertificate === current ? null : current.issuerCertificate;
  }
  return out;
}

// 主动探测：真的建一条 TLS 连接，能发现只发叶子证书这类链不完整问题
export function createTlsProbe({ ca, rejectUnauthorized = true, timeoutMs = 5000 } = {}) {
  return function probe(host, { port = 443, servername = host, address } = {}) {
    return new Promise((resolve) => {
      let socket;
      let settled = false;
      const timer = setTimeout(() => finish({ ok: false, error: { code: 'ETIMEDOUT' } }), timeoutMs);
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket?.destroy(); } catch { /* 已断开 */ }
        resolve(result);
      }
      try {
        socket = tls.connect({ host: address ?? host, port, servername, ca, rejectUnauthorized }, () => {
          const peer = socket.getPeerCertificate(true);
          finish({
            ok: socket.authorized === true,
            authorizationError: socket.authorized ? null : String(socket.authorizationError ?? ''),
            protocol: socket.getProtocol(),
            fingerprint256: peer?.fingerprint256 ?? null,
            chain: peerChain(peer),
          });
        });
      } catch (error) {
        finish({ ok: false, error: { code: error.code ?? 'CONNECT_FAILED', message: error.message } });
        return;
      }
      socket.on('error', (error) => finish({ ok: false, error: { code: error.code ?? 'CONNECT_FAILED', message: error.message } }));
    });
  };
}

// 多域名续期：所有名字都要重新验证，任何一个失败整张签不下来；
// 有 DNS 验证就走 DNS，HTTP 验证要求每个域名当时可访问，是额外的单点。
export function planRenewal({ names = [], dnsAvailable = true, httpAvailable = true } = {}) {
  const list = [...names].map(String);
  if (!list.length) return { ok: false, reason: 'no_names', names: [], allMustValidate: true, failClosed: true };
  if (dnsAvailable) {
    return { ok: true, challenge: 'dns-01', names: list, allMustValidate: true, failClosed: true, warning: null };
  }
  if (httpAvailable) {
    return {
      ok: true,
      challenge: 'http-01',
      names: list,
      allMustValidate: true,
      failClosed: true,
      warning: 'http-01 requires every host reachable at validation time',
    };
  }
  return { ok: false, reason: 'no_challenge', names: list, allMustValidate: true, failClosed: true };
}

// 两种探测方式的对照：各算一次探测成本，比较能发现的问题类型数
export const DETECTION_METHODS = [
  { name: 'handshake', cost: 1, detects: ['expiry', 'name_mismatch', 'incomplete_chain', 'untrusted_chain', 'protocol_version', 'unreachable'] },
  { name: 'pull_parse', cost: 1, detects: ['expiry', 'name_mismatch'] },
];

export function rankDetectionMethods(methods = DETECTION_METHODS) {
  return [...methods]
    .map((m) => ({ ...m, detects: [...(m.detects ?? [])], detectCount: (m.detects ?? []).length }))
    .sort((a, b) => a.cost - b.cost || b.detectCount - a.detectCount || String(a.name).localeCompare(String(b.name)));
}

// 成本相同时选能发现问题更多的那一个
export function chooseDetectionMethod(methods = DETECTION_METHODS) {
  return rankDetectionMethods(methods)[0] ?? null;
}

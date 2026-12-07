
// 只读状态服务：零依赖 node:http，把熔断器快照以 JSON 暴露给界面/运维。
// 路由只有 GET/HEAD，没有任何变更状态的接口——恢复完全由熔断器自己的触发与试探驱动。
// 界面是同目录 dashboard.html（自包含，无外部依赖）。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { runAcceptance } from './recovery-lab.mjs';

const dashboardUrl = new URL('./dashboard.html', import.meta.url);
let dashboardCache = null;
async function dashboardHtml() {
  if (dashboardCache === null) dashboardCache = await readFile(dashboardUrl, 'utf8');
  return dashboardCache;
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 给快照补几个界面直接用的派生字段（不改动熔断器内部状态）
export function decorateSnapshot(snap) {
  const now = snap.now ?? Date.now();
  return {
    ...snap,
    ageMs: snap.openedAt ? Math.max(0, now - snap.openedAt) : 0,
    cooldownLeftMs: snap.state === 'open'
      ? Math.max(0, snap.openMs - (now - (snap.openedAt ?? now)))
      : 0,
  };
}

function labPayload() {
  const a = runAcceptance();
  return {
    ok: a.ok,
    checks: a.checks,
    classes: a.classes.map((c) => ({
      key: c.key,
      label: c.label,
      need: c.cls.need,
      weights: c.cls.weights,
      slo: c.cls.slo,
      recommendation: c.recommendation.chosen,
      recommendationBasis: c.recommendation.basis,
      reason: c.recommendation.reason,
      scoreChoice: c.choice.chosen,
      timed: pickMetrics(c.timed),
      continuous: pickMetrics(c.continuous),
    })),
  };
}
function pickMetrics(r) {
  return {
    recoveryMs: r.recoveryMs,
    fullRecoveryMs: r.fullRecoveryMs,
    probeRequests: r.probeRequests,
    reopens: r.reopens,
  };
}

export function createStatusServer({ registry = null, enableLab = true } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const p = url.pathname;
      const method = req.method || 'GET';

      if (method !== 'GET' && method !== 'HEAD') {
        return json(res, 405, { error: 'method_not_allowed', readOnly: true, allow: 'GET, HEAD' });
      }

      if (p === '/api/health') {
        return json(res, 200, { ok: true, service: 'circuit-status', readOnly: true, now: Date.now() });
      }

      if (p === '/api/circuits') {
        return json(res, 200, { readOnly: true, circuits: registry ? registry.list().map(decorateSnapshot) : [] });
      }

      const one = p.match(/^\/api\/circuits\/([^/]+)\/?$/);
      if (one) {
        if (!registry) return json(res, 404, { error: 'registry_unavailable' });
        const name = decodeURIComponent(one[1]);
        const breaker = registry.get(name);
        if (!breaker) return json(res, 404, { error: 'not_found', name });
        return json(res, 200, decorateSnapshot(breaker.snapshot()));
      }

      if (p === '/api/lab') {
        if (!enableLab) return json(res, 404, { error: 'lab_disabled' });
        return json(res, 200, labPayload());
      }

      if (p === '/' || p === '/index.html') {
        const html = await dashboardHtml();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(method === 'HEAD' ? undefined : html);
      }

      return json(res, 404, { error: 'not_found', path: p });
    } catch (error) {
      return json(res, 500, { error: 'internal', message: String(error?.message ?? error) });
    }
  });
}

export function startStatusServer(options = {}) {
  const { port = 0, host = '127.0.0.1' } = options;
  const server = createStatusServer(options);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const base = `http://${host}:${address.port}`;
      resolve({
        server,
        port: address.port,
        url: `${base}/`,
        api: { health: `${base}/api/health`, circuits: `${base}/api/circuits`, lab: `${base}/api/lab` },
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

// 直接 `node circuit/src/status-server.mjs` 时起一个带演示熔断器的只读服务，
// 方便人工打开界面看恢复过程（真实定时器驱动一段脚本化故障）。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { createDemoRegistry } = await import('../demo-scenario.mjs');
  const registry = createDemoRegistry();
  const port = Number(process.env.PORT || 4178);
  const started = await startStatusServer({ registry, port, host: '127.0.0.1' });
  console.log(`circuit 只读状态面板: ${started.url}`);
  console.log(`API: ${started.api.circuits}  对照实验: ${started.api.lab}`);
  const shutdown = async () => { await registry.stop?.(); await started.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

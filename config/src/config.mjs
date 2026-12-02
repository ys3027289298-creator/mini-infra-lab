// 配置中心：分层覆盖、热更新、版本、校验
//
// 事故复盘后补齐的下发链路（对应 artifacts/report.md 的三个结论）：
//   1) 推送是尽力投递：每条推送带 id/version，接收方生效后回 ACK；发送方超时重发，
//      确认耗尽即降级为短轮询。轮询间隔由「配置可容忍的过期时长」按最坏收敛上界导出
//      （pollIntervalFor），而不是拍一个常数。
//   2) 启动加载失败不再只打日志：resolveBootConfig 产出显式 report 事件流；
//      回退链为 上次成功快照(last_good) -> 本地基础配置(local_base) -> 硬编码默认(default)。
//   3) 配置版本与代码版本绑定（createReleaseRegistry）：发布记录 codeVersion<->configVersion
//      与配置快照，回滚代码时用 rollbackPlan 把配置一起切回；应用前用
//      checkCodeConfigCompatibility 拦住「旧代码 + 新字段」的不兼容组合。
//   另：连接地址等基础配置只信本地兜底文件（splitBaseAndDynamic/composeConfigLayers）；
//      推/拉两种下发方式用 compareDeliveryModes 按生效延迟与实现复杂度打分排序。
// 所有生效路径都做版本/内容去重，事件重放是纯函数（replayConfigEvents），同输入必同结果。

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// 一、原有能力：分层合并与带校验的版本存储（行为保持不变）
// ---------------------------------------------------------------------------

export function resolve(layers) {
  const out = {};
  for (const l of layers) for (const [k, v] of Object.entries(l)) out[k] = v;
  return out;
}

// 按 schema 校验一份配置；只检查 schema 中声明的键，未知字段交给兼容性检查。
export function validateConfig(cfg, schema = {}) {
  const issues = [];
  for (const [k, spec] of Object.entries(schema)) {
    const v = cfg?.[k];
    if (v === undefined) {
      if (spec.required) issues.push(`${k}:missing`);
      continue;
    }
    if (spec.type && typeof v !== spec.type) issues.push(`${k}:type`);
    if (spec.range && (v < spec.range[0] || v > spec.range[1])) issues.push(`${k}:range`);
  }
  return issues;
}

export function createStore({ schema = {} } = {}) {
  const history = [];
  let current = {};
  const subs = new Set();
  return {
    // 更新前先校验，非法配置不落地
    apply(next) {
      const issues = validateConfig(next, schema);
      if (issues.length) return { ok: false, issues };
      history.push({ ...current });
      current = { ...next };
      for (const f of subs) f(current);
      return { ok: true, version: history.length };
    },
    get() { return { ...current }; },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    // 回滚到上一版
    rollback() {
      if (!history.length) return { ok: false, reason: 'no_history' };
      current = history.pop();
      for (const f of subs) f(current);
      return { ok: true };
    },
    get version() { return history.length; },
  };
}

// ---------------------------------------------------------------------------
// 二、时效策略：短轮询间隔由「可容忍的过期时长」导出
// ---------------------------------------------------------------------------

export const CONFIG_POLICY = Object.freeze({
  maxStalenessMs: 60_000,        // 开关类配置可容忍的最长过期（SLA）
  fetchMs: 200,                  // 一次全量拉取+落地的建模耗时（同机房典型量级）
  ackTimeoutMs: 2_000,          // 推送 ACK 等待超时
  ackRetries: 2,                 // 超时后最多重发次数（首发 + 2 次重发 = 3 投）
  minPollIntervalMs: 1_000,      // 短轮询间隔下限
  fullPullIntervalMs: 300_000,   // 没有推送时的常规全量拉取周期（事故前的旧兜底，5 分钟）
  pollMissesTolerated: 1,        // 轮询允许连续失败的次数（最坏要多等一个间隔）
});

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

// ACK 确认窗口：从首发到判定推送通道不可用的总时长 = (重发次数+1) * 单次超时。
export function ackDeadlineMs({ ackTimeoutMs = CONFIG_POLICY.ackTimeoutMs, ackRetries = CONFIG_POLICY.ackRetries } = {}) {
  return (num(ackRetries, CONFIG_POLICY.ackRetries) + 1) * num(ackTimeoutMs, CONFIG_POLICY.ackTimeoutMs);
}

// 最坏收敛上界：降级检测 degradeMs + (容忍失败数+1) 个轮询间隔 + 一次拉取耗时。
// 反解 interval 使上界 ≤ maxStalenessMs，向下取整并夹到最小间隔。
export function pollIntervalFor(maxStalenessMs, opts = {}) {
  const T = num(maxStalenessMs, NaN);
  const fetchMs = num(opts.fetchMs, CONFIG_POLICY.fetchMs);
  const degradeMs = num(opts.degradeMs, 0);
  const misses = Math.max(0, num(opts.pollMissesTolerated, CONFIG_POLICY.pollMissesTolerated));
  const minIntervalMs = num(opts.minIntervalMs, CONFIG_POLICY.minPollIntervalMs);
  if (!Number.isFinite(T) || T <= 0) return -1; // 与仓库其它 estimate 函数一致：非法参数返回 -1
  const budget = T - fetchMs - degradeMs;
  const cycles = misses + 1;
  if (budget <= 0) return minIntervalMs; // SLA 紧到放不下一次拉取+降级：取最密间隔
  return Math.max(minIntervalMs, Math.floor(budget / cycles));
}

export function worstCaseConvergenceMs(intervalMs, opts = {}) {
  const fetchMs = num(opts.fetchMs, CONFIG_POLICY.fetchMs);
  const degradeMs = num(opts.degradeMs, 0);
  const misses = Math.max(0, num(opts.pollMissesTolerated, CONFIG_POLICY.pollMissesTolerated));
  return degradeMs + (misses + 1) * num(intervalMs, 0) + fetchMs;
}

// ---------------------------------------------------------------------------
// 三、确定性工具：稳定序列化 / 内容指纹 / 深比较（重放幂等的基础）
// ---------------------------------------------------------------------------

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

// FNV-1a 32bit：无随机、无时钟、跨进程稳定，用于内容去重与配置指纹。
export function contentHash(value) {
  const s = stableStringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

// ---------------------------------------------------------------------------
// 四、推送确认（ACK）状态机：纯时间驱动，at 可注入，便于仿真与测试
// ---------------------------------------------------------------------------

export function createAckTracker({ timeoutMs = CONFIG_POLICY.ackTimeoutMs, maxRetries = CONFIG_POLICY.ackRetries, now = () => Date.now() } = {}) {
  const pending = new Map(); // id -> 投递记录

  return {
    // 发出一条需要确认的推送
    send({ id, version = null, at = now() }) {
      const rec = { id: String(id), version, attempts: 1, sentAt: at, deadlineAt: at + timeoutMs };
      pending.set(rec.id, rec);
      return { action: 'sent', id: rec.id, version, attempt: 1, deadlineAt: rec.deadlineAt };
    },
    // 收到客户端 ACK
    acknowledge(id, { at = now() } = {}) {
      const rec = pending.get(String(id));
      if (!rec) return { action: 'ignored_unknown_ack', id: String(id) };
      pending.delete(rec.id);
      return { action: 'acked', id: rec.id, version: rec.version, attempts: rec.attempts, rttMs: at - rec.sentAt };
    },
    // 推进虚拟/真实时钟：到期未确认 -> 重发；重发耗尽 -> 降级短轮询
    tick({ at = now() } = {}) {
      const actions = [];
      for (const rec of [...pending.values()]) {
        if (at < rec.deadlineAt) continue;
        if (rec.attempts <= maxRetries) {
          rec.attempts += 1;
          rec.sentAt = at;
          rec.deadlineAt = at + timeoutMs;
          actions.push({ action: 'retry_push', id: rec.id, version: rec.version, attempt: rec.attempts, at });
        } else {
          pending.delete(rec.id);
          actions.push({ action: 'degrade_to_poll', id: rec.id, version: rec.version, attempts: rec.attempts, at });
        }
      }
      return actions;
    },
    pendingCount() { return pending.size; },
    pendingIds() { return [...pending.keys()]; },
  };
}

// ---------------------------------------------------------------------------
// 五、启动加载：显式上报 + last-good 回退链
// ---------------------------------------------------------------------------

export function reportEvent(kind, payload = {}) {
  return Object.freeze({ kind, ...payload });
}

function isValidConfig(cfg, schema) {
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) && validateConfig(cfg, schema).length === 0;
}

// 启动时决定实例生效哪份配置。
// loaded: 动态配置加载结果 { ok:true, config, version } 或 { ok:false, error }。
// 回退顺序：远端新值 -> 上次成功快照 lastGood -> 本地基础配置 baseConfig(+defaults) -> 硬编码 defaults。
// 每一次失败/降级都生成 report 事件（调用方必须把它接到指标/告警，而不是只 console.log）。
export function resolveBootConfig({
  loaded = null,
  schema = {},
  lastGood = null,       // { version, config } | null：上次成功生效并持久化的值
  baseConfig = {},       // 本地基础配置（连接地址等，随制品在本机）
  defaults = {},         // 硬编码安全默认（最后手段）
  at = 0,
  report = null,         // 可选 sink：(event) => void，显式上报通道
} = {}) {
  const reports = [];
  const emit = (ev) => { reports.push(ev); if (typeof report === 'function') report(ev); };
  const fallback = (source, reason, extra = {}) => {
    emit(reportEvent('config_fallback', { at, source, reason, ...extra }));
    if (source === 'last_good' && isValidConfig(lastGood?.config, schema)) {
      return { ok: true, degraded: true, source, config: clone(lastGood.config), version: lastGood.version ?? null, reports };
    }
    if (source === 'local_base') {
      const config = composeConfigLayers({ defaults, localBase: baseConfig });
      return { ok: true, degraded: true, source, config, version: null, reports };
    }
    emit(reportEvent('config_default_used', { at, reason }));
    return { ok: true, degraded: true, source: 'default', config: clone(defaults), version: null, reports };
  };

  if (loaded?.ok && isValidConfig(loaded.config, schema)) {
    return {
      ok: true, degraded: false, source: 'remote',
      config: composeConfigLayers({ defaults, localBase: baseConfig, dynamic: loaded.config }),
      version: loaded.version ?? null, reports,
    };
  }

  // 远端加载失败或校验不通过：显式上报（事故里这一步只有日志、无人看见）
  const error = loaded?.ok === false ? (loaded.error?.message ?? String(loaded.error ?? 'load_failed')) : 'no_loaded_config';
  const issues = loaded?.ok ? validateConfig(loaded.config, schema) : null;
  emit(reportEvent('config_load_failed', { at, stage: 'startup', error, issues, version: loaded?.version ?? null }));

  if (lastGood && isValidConfig(lastGood.config, schema)) {
    return fallback('last_good', 'remote_unavailable_or_invalid', { lastGoodVersion: lastGood.version ?? null });
  }
  if (lastGood) emit(reportEvent('last_good_unusable', { at, issues: validateConfig(lastGood.config, schema) }));
  if (baseConfig && Object.keys(baseConfig).length) return fallback('local_base', 'no_usable_last_good');
  return fallback('default', 'no_base_config');
}

// 本地快照存储：上次成功值落盘，启动时读回（last-good 的载体）。
export function createMemorySnapshot(initial = null) {
  let data = initial ? clone(initial) : null;
  return {
    read() { return data ? clone(data) : null; },
    write(snap) { data = clone(snap); },
  };
}

export function createFileSnapshot(filePath) {
  return {
    read() {
      try { return JSON.parse(readFileSync(filePath, 'utf8')); }
      catch (err) { if (err?.code === 'ENOENT') return null; throw err; }
    },
    write(snap) {
      mkdirSync(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(snap, null, 2), 'utf8');
      renameSync(tmp, filePath); // 原子替换，避免写到一半被启动读取
    },
  };
}

// ---------------------------------------------------------------------------
// 六、事件溯源 + 确定性重放：同一份配置/同一串事件重放两次，结果必须相同
// ---------------------------------------------------------------------------

export function createConfigReducer({ schema = {} } = {}) {
  const state0 = () => ({
    version: 0,                 // 当前生效的配置中心版本
    config: {},                 // 当前生效配置
    decisions: [],              // 每个事件的裁决（applied/duplicate/stale/rejected/rolled_back）
    appliedVersions: [],        // 真正落地过的版本序列
    mode: 'push',               // push | poll
  });

  function reduce(state, event) {
    const next = { ...state, config: { ...state.config }, decisions: [...state.decisions], appliedVersions: [...state.appliedVersions] };
    const at = event.at ?? 0;

    if (event.type === 'delivery_mode') {
      next.mode = event.mode === 'poll' ? 'poll' : 'push';
      next.decisions.push({ at, type: event.type, mode: next.mode });
      return next;
    }

    if (event.type === 'rollback') {
      // 发布回滚是权威恢复：允许把版本切回绑定的旧配置快照
      const issues = validateConfig(event.config, schema);
      if (issues.length) {
        next.decisions.push({ at, type: 'rollback', version: event.version, applied: false, reason: 'invalid', issues });
        return next;
      }
      next.version = event.version ?? next.version;
      next.config = clone(event.config);
      next.appliedVersions.push(next.version);
      next.decisions.push({ at, type: 'rollback', version: next.version, applied: true, origin: event.origin ?? 'release_rollback' });
      return next;
    }

    // config_update：推送 / 轮询 / 启动加载统一入口
    const version = event.version ?? null;
    const cfg = event.config ?? {};
    const issues = validateConfig(cfg, schema);
    if (issues.length) {
      next.decisions.push({ at, type: 'config_update', version, applied: false, reason: 'rejected', issues, origin: event.origin });
      return next;
    }
    if (version != null && version === state.version && deepEqual(cfg, state.config)) {
      next.decisions.push({ at, type: 'config_update', version, applied: false, reason: 'duplicate_version', origin: event.origin });
      return next;
    }
    if (version != null && version < state.version) {
      next.decisions.push({ at, type: 'config_update', version, applied: false, reason: 'stale_version', currentVersion: state.version, origin: event.origin });
      return next;
    }
    if (deepEqual(cfg, state.config)) {
      next.decisions.push({ at, type: 'config_update', version, applied: false, reason: 'unchanged', origin: event.origin });
      return next;
    }
    next.version = version ?? state.version + 1;
    next.config = clone(cfg);
    next.appliedVersions.push(next.version);
    next.decisions.push({ at, type: 'config_update', version: next.version, applied: true, origin: event.origin ?? event.type, hash: contentHash(cfg) });
    return next;
  }

  return { state0, reduce };
}

// 纯函数重放：不读时钟、不碰随机、无副作用；同一事件序列任意次重放结果深相等。
export function replayConfigEvents(events, opts = {}) {
  const { state0, reduce } = createConfigReducer(opts);
  let state = state0();
  for (const ev of events ?? []) state = reduce(state, ev);
  return state;
}

// ---------------------------------------------------------------------------
// 七、配置客户端：把存储、幂等闸门、ACK、轮询降级、快照、上报接成一个可测对象
//    定时器与传输全部注入；生产接线时 setTimer 传全局 setTimeout 即可。
// ---------------------------------------------------------------------------

export function createConfigClient(options = {}) {
  const {
    schema = {},
    baseConfig = {},
    defaults = {},
    snapshot = createMemorySnapshot(),
    report: reportSink = null,
    transport = {},                       // { fetchFull(), ack?(msg), subscribePush?(fn) }
    clock = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    maxStalenessMs = CONFIG_POLICY.maxStalenessMs,
    ackTimeoutMs = CONFIG_POLICY.ackTimeoutMs,
    ackRetries = CONFIG_POLICY.ackRetries,
    fetchMs = CONFIG_POLICY.fetchMs,
    pollMissesTolerated = CONFIG_POLICY.pollMissesTolerated,
    fullPullIntervalMs = CONFIG_POLICY.fullPullIntervalMs,
    pollIntervalMs: pollIntervalOverride = null,
  } = options;

  const store = createStore({ schema });
  const reports = [];
  const eventLog = [];                   // 生效事件日志，可交给 replayConfigEvents 重放
  const ack = createAckTracker({ timeoutMs: ackTimeoutMs, maxRetries: ackRetries, now: clock });

  let currentVersion = 0;
  let mode = 'push';                     // push | poll
  let shortPollTimer = null;
  let fullPullTimer = null;
  let started = false;
  let active = false;

  const emit = (kind, payload = {}) => {
    const ev = reportEvent(kind, { at: clock(), ...payload });
    reports.push(ev);
    if (typeof reportSink === 'function') reportSink(ev);
    return ev;
  };

  const pollInterval = pollIntervalOverride ?? pollIntervalFor(maxStalenessMs, {
    fetchMs, pollMissesTolerated, degradeMs: ackDeadlineMs({ ackTimeoutMs, ackRetries }),
  });

  function persist(version, config) {
    try { snapshot.write({ version, config: clone(config), savedAt: clock() }); }
    catch (err) { emit('snapshot_write_failed', { error: err?.message ?? String(err) }); }
  }

  // 唯一的生效入口：版本/内容幂等 + 校验 + 落地 + 记日志 + 持久化
  function applyConfig({ version = null, config, origin }) {
    if (version != null && currentVersion !== 0 && version < currentVersion) {
      return { applied: false, reason: 'stale_version', version, currentVersion };
    }
    if (version != null && version === currentVersion && deepEqual(config, store.get())) {
      return { applied: false, reason: 'duplicate_version', version };
    }
    const r = store.apply(config);
    if (!r.ok) {
      emit('config_rejected', { origin, version, issues: r.issues });
      eventLog.push({ type: 'config_update', version, config: clone(config), at: clock(), origin, rejected: true, issues: r.issues });
      return { applied: false, reason: 'invalid', issues: r.issues };
    }
    currentVersion = version ?? currentVersion + 1;
    eventLog.push({ type: 'config_update', version: currentVersion, config: clone(config), at: clock(), origin });
    persist(currentVersion, store.get());
    emit('config_applied', { origin, version: currentVersion, hash: contentHash(store.get()) });
    return { applied: true, version: currentVersion };
  }

  // 轮询一次（短轮询降级 / 全量拉取共用）；声明为局部函数，供定时器闭包与对外方法共用
  async function pollOnce(origin = 'poll') {
    if (typeof transport.fetchFull !== 'function') return { applied: false, reason: 'no_transport' };
    let loaded;
    try { loaded = await transport.fetchFull(); }
    catch (err) { emit('poll_failed', { origin, error: err?.message ?? String(err) }); return { applied: false, reason: 'fetch_error' }; }
    if (loaded?.ok === false) { emit('poll_failed', { origin, error: loaded.error?.message ?? String(loaded.error) }); return { applied: false, reason: 'fetch_error' }; }
    return applyConfig({ version: loaded?.version ?? null, config: loaded?.config ?? {}, origin });
  }

  function scheduleShortPoll() {
    if (!active || shortPollTimer != null) return;
    const tick = async () => {
      shortPollTimer = null;
      await pollOnce();
      if (active && mode === 'poll') scheduleShortPoll();
    };
    shortPollTimer = setTimer(tick, pollInterval);
  }

  function scheduleFullPull() {
    if (!active || fullPullTimer != null) return;
    const tick = async () => {
      fullPullTimer = null;
      await pollOnce('full_pull');
      if (active && mode === 'push') scheduleFullPull();
    };
    fullPullTimer = setTimer(tick, fullPullIntervalMs);
  }

  return {
    // ---- 状态 ----
    get mode() { return mode; },
    get version() { return currentVersion; },
    get pollIntervalMs() { return pollInterval; },
    get reports() { return reports; },
    get eventLog() { return eventLog; },
    get ackTracker() { return ack; },
    get: () => store.get(),
    subscribe: (fn) => store.subscribe(fn),

    // ---- 启动：本地快照 + 首次加载（失败走回退链并显式上报）----
    async start() {
      if (started) return { ok: false, reason: 'already_started' };
      started = true;
      active = true;
      const lastGood = snapshot.read();
      let loaded = null;
      try {
        if (typeof transport.fetchFull === 'function') loaded = await transport.fetchFull();
      } catch (err) { loaded = { ok: false, error: err }; }
      const decision = resolveBootConfig({
        loaded, schema, lastGood, baseConfig, defaults, at: clock(),
        report: (ev) => {
          if (!reports.includes(ev)) reports.push(ev);
          if (typeof reportSink === 'function') reportSink(ev);
        },
      });
      const res = applyConfig({
        version: decision.version ?? (lastGood?.version ?? null),
        config: decision.config, origin: `startup_${decision.source}`,
      });
      if (decision.degraded) emit('startup_degraded', { source: decision.source, reports: decision.reports.length });

      // 推送通道：收到通知 -> 幂等生效 -> 回 ACK
      if (typeof transport.subscribePush === 'function') {
        transport.subscribePush((msg) => this.handlePush(msg));
      }
      // 旧兜底：周期性全量拉取（推送正常时也保留，作为通道级最后防线）
      scheduleFullPull();
      // 启动即降级（加载失败走了 last-good/本地默认）说明中心/通道不可用：直接进短轮询追赶
      if (decision.degraded) this.enterPollMode('startup_load_fallback');
      return { ...decision, applied: res };
    },

    // ---- 推送消息入口（客户端侧）----
    handlePush(msg) {
      const { id, version, config } = msg ?? {};
      const result = applyConfig({ version, config: config ?? {}, origin: 'push' });
      // 无论是否重复，都回 ACK：重复通知说明发送方在重传，确认后可停止重发
      const ackMsg = { id: id ?? null, version: version ?? currentVersion, ok: result.applied || result.reason === 'duplicate_version' };
      if (typeof transport.ack === 'function') { try { transport.ack(ackMsg); } catch (err) { emit('ack_send_failed', { error: err?.message ?? String(err) }); } }
      return { ...result, ack: ackMsg };
    },

    // ---- 轮询一次（短轮询降级 / 全量拉取共用，实现见上方局部函数）----
    pollOnce,

    // ---- 模式切换：ACK 耗尽/通道故障 -> 短轮询；推送恢复 -> 回推送 ----
    enterPollMode(reason = 'ack_exhausted') {
      if (mode === 'poll') return { ok: true, unchanged: true };
      mode = 'poll';
      if (fullPullTimer != null) { clearTimer(fullPullTimer); fullPullTimer = null; }
      emit('delivery_mode_change', { from: 'push', to: 'poll', reason, pollIntervalMs: pollInterval });
      scheduleShortPoll();
      return { ok: true, mode, pollIntervalMs: pollInterval };
    },
    enterPushMode(reason = 'push_recovered') {
      if (mode === 'push') return { ok: true, unchanged: true };
      mode = 'push';
      if (shortPollTimer != null) { clearTimer(shortPollTimer); shortPollTimer = null; }
      emit('delivery_mode_change', { from: 'poll', to: 'push', reason });
      scheduleFullPull();
      return { ok: true, mode };
    },

    // 发送方侧推进 ACK 状态机；tick 出 degrade_to_poll 时自动切短轮询
    tickAck(at = clock()) {
      const actions = ack.tick({ at });
      for (const a of actions) {
        emit(`push_${a.action}`, a);
        if (a.action === 'degrade_to_poll') this.enterPollMode('ack_timeout_exhausted');
      }
      return actions;
    },
    trackPush(notice) { return ack.send(notice); },
    trackAck(id, at = clock()) { return ack.acknowledge(id, { at }); },

    // ---- 发布回滚：把绑定的旧配置快照权威恢复 ----
    restoreBoundConfig({ version, config }) {
      eventLog.push({ type: 'rollback', version, config: clone(config), at: clock(), origin: 'release_rollback' });
      const r = store.apply(config);
      if (!r.ok) { emit('rollback_rejected', { version, issues: r.issues }); return { applied: false, reason: 'invalid', issues: r.issues }; }
      currentVersion = version ?? currentVersion;
      persist(currentVersion, store.get());
      emit('release_rollback_applied', { configVersion: currentVersion });
      return { applied: true, version: currentVersion };
    },

    stop() {
      active = false;
      if (shortPollTimer != null) clearTimer(shortPollTimer);
      if (fullPullTimer != null) clearTimer(fullPullTimer);
      shortPollTimer = fullPullTimer = null;
      started = false;
    },
  };
}

// ---------------------------------------------------------------------------
// 八、基础配置本地兜底与集中/分散取舍
// ---------------------------------------------------------------------------

// 连接地址/引导端点这类基础配置：放进动态配置会在配置中心故障时连任何服务都连不上，
// 因此必须随制品在本地有一份兜底，且合成生效配置时本地基础键权威。
export const BASE_CONFIG_KEYS = Object.freeze([
  'configCenterEndpoint',
  'pushGatewayEndpoint',
  'serviceEndpoints',
  'dbAddr',
  'mqAddr',
  'cacheAddr',
  'logEndpoint',
]);

export function splitBaseAndDynamic(config, { baseKeys = BASE_CONFIG_KEYS } = {}) {
  const base = {};
  const dynamic = {};
  for (const [k, v] of Object.entries(config ?? {})) {
    (baseKeys.includes(k) ? base : dynamic)[k] = v;
  }
  return { base, dynamic };
}

// 分层合成：安全默认 <- 动态配置（业务开关）<- 本地基础配置（连接地址，本地权威）。
export function composeConfigLayers({ defaults = {}, localBase = {}, dynamic = {} } = {}) {
  return resolve([defaults, dynamic, localBase]);
}

const ADDRESS_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\[[^\]]+\]|[^:/\s]+):\d{1,5}(?:\/\S*)?$/i;

export function validateBaseConfig(base, { required = ['configCenterEndpoint'] } = {}) {
  const issues = [];
  for (const k of required) {
    const v = base?.[k];
    if (v === undefined || v === null || v === '') issues.push(`base:missing:${k}`);
  }
  for (const [k, v] of Object.entries(base ?? {})) {
    if (typeof v === 'string' && /(addr|endpoint|url)/i.test(k) && !ADDRESS_LIKE.test(v.trim())) {
      issues.push(`base:bad_address:${k}`);
    }
  }
  return issues;
}

export function loadLocalBaseConfig(reader) {
  try {
    const config = reader();
    const issues = validateBaseConfig(config);
    return { ok: issues.length === 0, config: config ?? {}, issues };
  } catch (err) {
    return { ok: false, config: {}, issues: ['base:read_failed'], error: err?.message ?? String(err) };
  }
}

// 集中 vs 分散的结构化对照（评分 1-5，分数方向在 note 里说明）。
export function topologyTradeoff() {
  return [
    { topology: 'centralized', manageability: 5, changeRadius: 'global', blastRadius: 5, availabilityDependency: 'high',
      note: '统一版本/审计/灰度，好管理；配置中心或推送通道故障时，全部实例的动态更新受阻（故障面大）' },
    { topology: 'distributed', manageability: 2, changeRadius: 'per-node', blastRadius: 1, availabilityDependency: 'low',
      note: '各节点本地文件/缓存自治，故障面小；但一致性、审计、灰度与版本绑定成本高' },
  ];
}

// 推荐形态：混合——业务/开关类配置集中下发并绑定代码版本；连接地址等基础配置本地随制品兜底；
// 运行态以 last-good 快照为最后防线。
export function recommendTopology() {
  return {
    mode: 'hybrid',
    rule: '动态业务配置集中（版本化 + 灰度 + 与代码版本绑定）；基础连接配置本地兜底；实例保留 last-good 快照',
    rationale: '集中解决管理与一致性，本地兜底把「配置中心挂了连不上服务」的致命单点拆掉',
  };
}

// ---------------------------------------------------------------------------
// 九、配置版本 <-> 代码版本绑定；回滚时代码与配置一起回
// ---------------------------------------------------------------------------

export function createReleaseRegistry() {
  const releases = new Map(); // codeVersion(String) -> binding
  const order = [];

  return {
    // 发布时记录：这次发布对应的配置版本与配置快照（不可变绑定）
    recordRelease({ codeVersion, configVersion, config = null, configHash = null, releasedAt = 0, note = null } = {}) {
      if (codeVersion === undefined || codeVersion === null) throw new Error('recordRelease: codeVersion required');
      if (configVersion === undefined || configVersion === null) throw new Error('recordRelease: configVersion required');
      const binding = Object.freeze({
        codeVersion: String(codeVersion),
        configVersion: String(configVersion),
        config: config ? clone(config) : null,
        configHash: configHash ?? (config ? contentHash(config) : null),
        releasedAt, note,
      });
      releases.set(binding.codeVersion, binding);
      if (!order.includes(binding.codeVersion)) order.push(binding.codeVersion);
      return binding;
    },
    getRelease(codeVersion) {
      const b = releases.get(String(codeVersion));
      return b ? { ...b, config: b.config ? clone(b.config) : null } : null;
    },
    list() { return order.map((k) => this.getRelease(k)); },
    // 回滚到某个代码版本：取出该次发布绑定的配置版本/快照，生成「代码+配置」同回计划
    rollbackPlan(codeVersion) {
      const b = releases.get(String(codeVersion));
      if (!b) return { ok: false, reason: 'no_config_binding', codeVersion: String(codeVersion) };
      return {
        ok: true,
        code: { targetVersion: b.codeVersion },
        config: { targetVersion: b.configVersion, hash: b.configHash, config: b.config },
        steps: [
          { step: 1, action: 'drain', target: 'instances' },
          { step: 2, action: 'switch_code', targetVersion: b.codeVersion },
          { step: 3, action: 'restore_config', targetVersion: b.configVersion, hash: b.configHash },
          { step: 4, action: 'verify', checks: ['code_version', 'config_version', 'compatibility'] },
        ],
      };
    },
  };
}

// 兼容性闸门：用某代码版本声明认识的字段集合（或该版本 schema 的键）检查配置。
// 事故形态：代码回滚到 v1，配置仍是 v2，v2 带 v1 不认识的新字段 -> 旧代码直接报错。
export function checkCodeConfigCompatibility({ codeVersion = null, config = {}, knownFields = null, schemaByCode = null } = {}) {
  const issues = [];
  let fields = knownFields;
  if ((!fields || !fields.length) && schemaByCode?.[codeVersion]) fields = Object.keys(schemaByCode[codeVersion]);
  if (fields && fields.length) {
    const known = new Set(fields.map(String));
    for (const k of Object.keys(config ?? {})) {
      if (!known.has(k)) issues.push(`unknown_field:${k}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

// 执行一起回滚：取计划 -> 用客户端权威恢复绑定配置。
export function applyReleaseRollback(registry, codeVersion, client) {
  const plan = registry.rollbackPlan(codeVersion);
  if (!plan.ok) return plan;
  const applied = client?.restoreBoundConfig?.({
    version: plan.config.targetVersion,
    config: plan.config.config,
  }) ?? { applied: false, reason: 'no_client' };
  return { ...plan, applied };
}

// ---------------------------------------------------------------------------
// 十、推 vs 拉：各算一次生效延迟与实现复杂度，按两项加权排序选一个
// ---------------------------------------------------------------------------

const r1 = (x) => Math.round(x * 10) / 10;
const r3 = (x) => Math.round(x * 1000) / 1000;

export function compareDeliveryModes(input = {}) {
  const maxStalenessMs = num(input.maxStalenessMs, CONFIG_POLICY.maxStalenessMs);
  const fetchMs = num(input.fetchMs, CONFIG_POLICY.fetchMs);
  const pushLatencyMs = num(input.pushLatencyMs, 100);      // 推送到达+生效的典型延迟（同机房）
  const complexityPush = num(input.complexityPush, 4);     // 1(最简单)..5(最复杂)
  const complexityPull = num(input.complexityPull, 2);
  const wLatency = num(input.weightLatency, 0.5);
  const wComplexity = num(input.weightComplexity, 0.5);

  const ackWindow = ackDeadlineMs({ ackTimeoutMs: input.ackTimeoutMs, ackRetries: input.ackRetries });
  const pollOnlyInterval = pollIntervalFor(maxStalenessMs, { fetchMs });
  const hybridInterval = pollIntervalFor(maxStalenessMs, { fetchMs, degradeMs: ackWindow });

  // 拉模式：配置变更时刻相对轮询相位均匀 -> 平均等待 interval/2；最坏多等一个失败周期
  const pullTypicalMs = r1(pollOnlyInterval / 2 + fetchMs);
  const pullWorstMs = worstCaseConvergenceMs(pollOnlyInterval, { fetchMs });
  // 硬化推模式（ACK+重传+耗尽降级短轮询）：最坏 = 确认窗口 + 轮询上界
  const pushHybridWorstMs = worstCaseConvergenceMs(hybridInterval, { fetchMs, degradeMs: ackWindow });
  // 裸推（尽力投递、无确认无降级）：丢消息后只能等常规全量拉取，最坏无界到 fullPull 周期
  const naivePushWorstMs = CONFIG_POLICY.fullPullIntervalMs + fetchMs;

  const modes = [
    {
      id: 'push', label: '推模式（通道实时推送；工程上必须配 ACK+重传+轮询降级）',
      typicalLatencyMs: pushLatencyMs,
      worstCaseLatencyMs: r1(pushHybridWorstMs),
      naiveBestEffortWorstMs: naivePushWorstMs,
      unboundedWithoutFallback: true,
      intervalMs: null, ackWindowMs: ackWindow, hybridPollIntervalMs: hybridInterval,
      complexityScore: complexityPush,
      complexityReasons: ['长连接/推送通道维护', '消息 id 与 ACK 关联', '超时重传与去重', '通道健康判定与模式切换'],
      meetsStalenessSla: pushHybridWorstMs <= maxStalenessMs,
    },
    {
      id: 'pull', label: '拉模式（固定间隔短轮询，间隔由 SLA 导出）',
      typicalLatencyMs: pullTypicalMs,
      worstCaseLatencyMs: pullWorstMs,
      naiveBestEffortWorstMs: pullWorstMs,
      unboundedWithoutFallback: false,
      intervalMs: pollOnlyInterval, ackWindowMs: 0, hybridPollIntervalMs: pollOnlyInterval,
      complexityScore: complexityPull,
      complexityReasons: ['一个定时器 + 一个 GET + 校验落地', '无推送通道状态机'],
      meetsStalenessSla: pullWorstMs <= maxStalenessMs,
    },
  ];

  // 按「一次生效延迟（典型值）」与「实现复杂度」两项归一化加权，成本分越低越优。
  const latencyRef = Math.max(modes[0].typicalLatencyMs, modes[1].typicalLatencyMs);
  for (const m of modes) {
    const latencyNorm = m.typicalLatencyMs / latencyRef;
    const complexityNorm = m.complexityScore / 5;
    m.latencyNorm = r3(latencyNorm);
    m.complexityNorm = r3(complexityNorm);
    m.costScore = r3(wLatency * latencyNorm + wComplexity * complexityNorm);
  }
  const ranking = [...modes].sort((a, b) => a.costScore - b.costScore).map((m, i) => ({
    rank: i + 1, id: m.id, costScore: m.costScore, typicalLatencyMs: m.typicalLatencyMs, complexityScore: m.complexityScore,
  }));

  return {
    basis: {
      maxStalenessMs, fetchMs, pushLatencyMs,
      weights: { latency: wLatency, complexity: wComplexity },
      note: '延迟为显式建模常量（同机房典型量级）；分布级实测见 bench/config-delivery-sim.mjs 的时间线仿真',
    },
    intervals: { ackWindowMs: ackWindow, pullOnlyIntervalMs: pollOnlyInterval, hybridPollIntervalMs: hybridInterval },
    modes,
    ranking,
    binaryChoice: ranking[0].id,
    choice: 'push-primary-with-poll-fallback',
    decision: [
      `两项打分排序：${ranking.map((r) => `${r.rank}.${r.id}(cost=${r.costScore})`).join(' < ')}，`,
      `纯按典型延迟+复杂度加权，推模式胜出（典型 ${pushLatencyMs}ms vs 拉均 ${pullTypicalMs}ms；复杂度 ${complexityPush}/5 vs ${complexityPull}/5 的一次性成本）。`,
      `但裸推是尽力投递，丢消息最坏要等 ${naivePushWorstMs}ms 的全量拉取、且无界；`,
      `因此落地选择「推为主 + ACK 确认/重传（窗口 ${ackWindow}ms）+ 确认耗尽降级 ${hybridInterval}ms 短轮询」的混合形态，`,
      `其最坏收敛 ${r1(pushHybridWorstMs)}ms ≤ 容忍时长 ${maxStalenessMs}ms；纯拉模式同样满足 SLA（最坏 ${pullWorstMs}ms）且最简单，作为永远在线的安全基线。`,
    ].join(''),
  };
}

// 持锁方会话：驱动续约、执行「续约失败就主动放弃」这条最关键规则，
// 并给所有写操作提供统一闸门（writeGate / guardWrite）。
//
// 状态机（全部由注入的虚拟时钟 tick(at) 驱动，不读墙钟、不发网络）：
//
//   holding ──续约轮次成功──────────────────────► holding（nextDueAt 推后 R）
//      │
//      ├──某次续约尝试失败且还有重试次数──► retrying ──到退避时刻──► 再尝试
//      │
//      ├──1 次正式 + 2 次重试全部失败──────► aborted（立即释放全部锁，写闸门关闭）
//      │
//      ├──本地时钟发现 at >= expiresAt──────► aborted('lease_expired')
//      │
//      └──业务正常完成 finish()─────────────► released（释放全部锁）
//
// 关键语义：进入 aborted 后 guardWrite 一律拒绝；会话不会「不知道自己失去了
// 锁还继续写」。即使释放调用因存储不可用而失败，停止写入这一最高优先级也已生效。

import {
  RENEW_RATIO,
  RENEW_MAX_ATTEMPTS,
  renewIntervalMs,
  retryBackoffMs,
} from './policy.mjs';

export const SESSION_STATUS = Object.freeze({
  HOLDING: 'holding',
  ABORTED: 'aborted',
  RELEASED: 'released',
});

export function createLeaseSession({
  store,
  // 一组已通过统一入口取得的租约：[{ key, token }]
  leases,
  owner,
  ttlMs,
  startAt = 0,
  renewInterval = renewIntervalMs(ttlMs, { ratio: RENEW_RATIO }),
  maxAttempts = RENEW_MAX_ATTEMPTS, // 1 次正式 + 2 次重试
  retryBackoff = retryBackoffMs(renewInterval),
  // 可注入的续约调用：({ key, token, owner, at, attempt }) => { ok, token?, expiresAt?, reason? }
  // 抛异常视为本次尝试失败。默认逐把调 store.renew。
  renewCall = null,
  releaseCall = null,
  onEvent = null,
} = {}) {
  if (!store) throw new TypeError('createLeaseSession: store 必填');
  if (!Array.isArray(leases) || leases.length === 0) throw new TypeError('leases 至少一把锁');

  const tokensByKey = new Map(leases.map((l) => [l.key, l.token ?? null]));
  let status = SESSION_STATUS.HOLDING;
  let expiresAt = startAt + ttlMs;
  let mode = 'idle'; // idle（等待下一轮续约）| renewing（本轮已开始）| retrying（失败退避中）
  let nextDueAt = startAt + renewInterval;
  let attemptsUsed = 0;
  let lastRenewOkAt = startAt;
  const events = [];

  function emit(e) {
    const ev = { at: e.at ?? startAt, ...e };
    events.push(ev);
    if (onEvent) onEvent(ev);
    return ev;
  }

  function defaultRenew({ key, token, at }) {
    return store.renew(key, owner, { at, token });
  }

  function renewOne(ctx) {
    try {
      const r = renewCall ? renewCall(ctx) : defaultRenew(ctx);
      return r ?? { ok: false, reason: 'renew_empty_result' };
    } catch (err) {
      return { ok: false, reason: 'renew_exception', error: String(err?.message ?? err) };
    }
  }

  // 一轮续约要续全部锁；任一把最终失败即整轮失败（本会话放弃全部锁）。
  function runRenewAttempt(at, attempt) {
    const results = [];
    for (const lease of leases) {
      const r = renewOne({ key: lease.key, token: tokensByKey.get(lease.key), owner, at, attempt });
      results.push({ key: lease.key, ...r });
      if (r.ok) {
        if (typeof r.token === 'number') tokensByKey.set(lease.key, r.token);
        if (typeof r.expiresAt === 'number') expiresAt = r.expiresAt;
      }
    }
    const failed = results.find((r) => !r.ok);
    return { ok: !failed, results, failure: failed ?? null };
  }

  function releaseAll(at) {
    const release = releaseCall ?? (({ key, token, at: t }) => store.release(key, owner, { at: t, token }));
    const out = [];
    for (const lease of [...leases].reverse()) {
      try {
        const r = release({ key: lease.key, token: tokensByKey.get(lease.key), at });
        out.push({ key: lease.key, ...(r ?? { ok: true }) });
      } catch (err) {
        out.push({ key: lease.key, ok: false, reason: 'release_exception', error: String(err?.message ?? err) });
      }
    }
    return out;
  }

  function abort(reason, detail = {}, at = startAt) {
    if (status !== SESSION_STATUS.HOLDING) return status;
    status = SESSION_STATUS.ABORTED;
    mode = 'aborted';
    const releases = releaseAll(at);
    emit({ type: 'abort', reason, detail, at, releases });
    return status;
  }

  // 时钟推进。at 是当前虚拟时刻；返回本次 tick 产生的动作列表。
  function tick(at) {
    const actions = [];
    if (status !== SESSION_STATUS.HOLDING) {
      return { status, actions, nextDueAt };
    }
    // 处理所有在 at 时刻已到期的续约/重试动作（带步数上限防脚本死循环）。
    let guard = 0;
    while (status === SESSION_STATUS.HOLDING && at >= nextDueAt && guard < 64) {
      guard += 1;
      if (mode === 'idle') {
        mode = 'renewing';
        attemptsUsed = 0;
      }
      attemptsUsed += 1;
      const round = runRenewAttempt(at, attemptsUsed);
      if (round.ok) {
        mode = 'idle';
        attemptsUsed = 0;
        lastRenewOkAt = at;
        nextDueAt = at + renewInterval;
        actions.push({ type: 'renew_ok', at, attempt: attemptsUsed || 1, expiresAt });
        emit({ type: 'renew_ok', at, expiresAt, keys: leases.map((l) => l.key) });
        break; // 下一次续约在未来的 nextDueAt
      }
      const reason = round.failure?.reason ?? 'renew_failed';
      actions.push({ type: 'renew_failed', at, attempt: attemptsUsed, reason });
      emit({ type: 'renew_failed', at, attempt: attemptsUsed, reason, key: round.failure?.key });
      if (attemptsUsed >= maxAttempts) {
        // 最关键规则：续约（含两次重试）最终失败 → 持锁方必须主动放弃，
        // 而不是继续写。
        abort('renew_failed', { reason, attempts: attemptsUsed }, at);
        actions.push({ type: 'abort', at, reason: 'renew_failed' });
        break;
      }
      mode = 'retrying';
      nextDueAt = at + retryBackoff;
      // 退避时刻在未来；等后续 tick 到达再重试。
      break;
    }
    // 本地到期兜底：即使续约状态机没走到，时钟显示租约已到期也视为失去锁。
    if (status === SESSION_STATUS.HOLDING && at >= expiresAt) {
      abort('lease_expired', { expiresAt }, at);
      actions.push({ type: 'abort', at, reason: 'lease_expired' });
    }
    return { status, actions, nextDueAt, expiresAt };
  }

  // 写闸门：所有外部写（扣库存、建发货单、写 WMS 账）前必须过这一关。
  function writeGate() {
    if (status === SESSION_STATUS.HOLDING) {
      return { allowed: true, status, tokens: Object.fromEntries(tokensByKey) };
    }
    return {
      allowed: false,
      status,
      reason: status === SESSION_STATUS.ABORTED ? 'lease_aborted' : 'session_released',
      tokens: Object.fromEntries(tokensByKey),
    };
  }

  function guardWrite(label, at = startAt) {
    const gate = writeGate();
    if (!gate.allowed) {
      emit({ type: 'write_rejected', label, reason: gate.reason, at });
      return { ok: false, reason: gate.reason, label };
    }
    return { ok: true, label, at, tokens: gate.tokens };
  }

  // 业务正常结束：释放锁并进入 released。
  function finish(at = startAt) {
    if (status === SESSION_STATUS.HOLDING) {
      const releases = releaseAll(at);
      status = SESSION_STATUS.RELEASED;
      mode = 'released';
      emit({ type: 'finish_release', at, releases });
    }
    return { status, expiresAt };
  }

  return {
    owner,
    leases: leases.map((l) => ({ ...l })),
    get status() {
      return status;
    },
    get expiresAt() {
      return expiresAt;
    },
    get nextRenewAt() {
      return nextDueAt;
    },
    get renewInterval() {
      return renewInterval;
    },
    get retryBackoff() {
      return retryBackoff;
    },
    get attemptsUsed() {
      return attemptsUsed;
    },
    tokenOf(key) {
      return tokensByKey.get(key) ?? null;
    },
    tick,
    writeGate,
    guardWrite,
    abort,
    finish,
    events,
  };
}

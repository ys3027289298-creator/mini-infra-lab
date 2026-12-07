// 持锁会话：续期由持有者自己做，续不上就主动放弃而不是硬撑。
//
// 状态机（全部由注入的虚拟时钟驱动，不读墙钟）：
//
//   holding ──到续期点(取得后 2/3 TTL)且续期成功──────► holding（到期时刻后推）
//      │
//      ├──任一续期失败（成功/异常/返回过期）───────► aborted（立即释放 + 关写闸门）
//      │
//      ├──本地发现 at >= expiresAt────────────────► aborted('lease_expired')
//      │
//      └──业务完成 finish()─────────────────────► released
//
// 为什么续期失败就放弃：续期失败意味着「锁服务端可能已经不认为我持有」。
// 硬撑下去会在锁实际失效后继续写，与另一个 worker 重叠——这正是
// 「过期短于任务时长」事故的同一后果，只是换了触发方式。
//
// 时机：取得锁后经过 TTL 的 2/3 时续一次，留 1/3 做失败收尾。
// 不能让续期拖到过期边沿才做；一次结算可能跨多个续期点，
// 每次续期成功后，下一个续期点是「距上次成功经过 2/3 TTL」。

import { renewPoint, renewWindowMs } from './policy.mjs';

export const SESSION_STATUS = Object.freeze({
  HOLDING: 'holding',
  ABORTED: 'aborted',
  RELEASED: 'released',
});

export function createSession({
  store,
  // 已取得的租约：[{ key, token }]
  leases,
  holder,
  ttlMs,
  startAt = 0,
  // 可注入的续期调用：(ctx) => { ok, expiresAt?, reason? }；抛异常按失败处理。
  renewCall = null,
  releaseCall = null,
} = {}) {
  if (!store) throw new TypeError('createSession: store 必填');
  if (!Array.isArray(leases) || leases.length === 0) throw new TypeError('createSession: leases 至少一把锁');

  const tokens = new Map(leases.map((l) => [l.key, l.token ?? null]));
  const renewEveryMs = renewPoint(0, ttlMs);
  const windowMs = renewWindowMs(ttlMs);
  let status = SESSION_STATUS.HOLDING;
  let expiresAt = startAt + ttlMs;
  let nextRenewAt = startAt + renewEveryMs;
  let renewals = 0;
  const events = [];

  function emit(e) {
    const ev = { at: startAt, ...e };
    events.push(ev);
    return ev;
  }

  function releaseAll(at, reason) {
    const out = [];
    for (const lease of [...leases].reverse()) {
      let r;
      try {
        r = releaseCall
          ? releaseCall({ key: lease.key, token: tokens.get(lease.key), holder, at, reason })
          : store.release(lease.key, holder, { at, token: tokens.get(lease.key), reason });
      } catch (err) {
        r = { ok: false, reason: 'release_exception', error: String(err?.message ?? err) };
      }
      out.push({ key: lease.key, ok: Boolean(r?.ok), ...(r ?? {}) });
    }
    return out;
  }

  function summary() {
    return { status, expiresAt, nextRenewAt, renewals };
  }

  function abort(reason, at, detail = {}) {
    if (status !== SESSION_STATUS.HOLDING) return summary();
    status = SESSION_STATUS.ABORTED;
    const releases = releaseAll(at, `abort:${reason}`);
    emit({ type: 'abort', reason, at, detail, releases });
    return summary();
  }

  // 续一轮：所有锁都要续；任一失败即整轮失败。
  function runRenew(at) {
    const results = [];
    for (const lease of leases) {
      let r;
      try {
        r = renewCall
          ? renewCall({ lease, holder, at, token: tokens.get(lease.key) })
          : store.renew(lease.key, holder, { at, token: tokens.get(lease.key) });
      } catch (err) {
        r = { ok: false, reason: 'renew_exception', error: String(err?.message ?? err) };
      }
      results.push({ key: lease.key, ...(r ?? { ok: false, reason: 'empty_result' }) });
    }
    return { ok: results.every((r) => r.ok), results, failure: results.find((r) => !r.ok) ?? null };
  }

  // 时钟推进到 at。返回本次 tick 产生的动作与状态。
  function tick(at) {
    const actions = [];
    if (status !== SESSION_STATUS.HOLDING) return { actions, ...summary() };
    // 本地兜底：已经过期还没续上，直接放弃。
    if (at >= expiresAt) {
      abort('lease_expired', at);
      actions.push({ type: 'abort', reason: 'lease_expired', at });
      return { actions, ...summary() };
    }
    if (at >= nextRenewAt) {
      const round = runRenew(at);
      if (!round.ok) {
        // 续不上：主动放弃，不硬撑。
        abort(`renew_failed:${round.failure?.reason ?? 'unknown'}`, at, round.failure);
        actions.push({ type: 'abort', reason: 'renew_failed', at, detail: round.failure?.reason ?? null });
        return { actions, ...summary() };
      }
      renewals += 1;
      const latest = Math.max(...round.results.map((r) => r.expiresAt ?? at + ttlMs));
      for (const r of round.results) if (r.expiresAt != null) expiresAt = Math.max(expiresAt, r.expiresAt);
      expiresAt = latest;
      nextRenewAt = at + renewEveryMs;
      emit({ type: 'renew', at, expiresAt, renewals });
      actions.push({ type: 'renew', at, expiresAt });
    }
    return { actions, ...summary() };
  }

  // 写闸门：所有结算写入之前都要过这里。aborted 后一律拒绝。
  function guardWrite({ at = startAt } = {}) {
    if (status === SESSION_STATUS.ABORTED) return { allowed: false, reason: 'lease_aborted' };
    if (status === SESSION_STATUS.RELEASED) return { allowed: false, reason: 'released' };
    if (at >= expiresAt) {
      abort('lease_expired', at);
      return { allowed: false, reason: 'lease_expired' };
    }
    return { allowed: true };
  }

  function finish(at = startAt) {
    if (status !== SESSION_STATUS.HOLDING) return summary();
    status = SESSION_STATUS.RELEASED;
    const releases = releaseAll(at, 'done');
    emit({ type: 'finish', at, releases });
    return summary();
  }

  return {
    tick,
    guardWrite,
    finish,
    abort,
    summary,
    get status() { return status; },
    get expiresAt() { return expiresAt; },
    get nextRenewAt() { return nextRenewAt; },
    get renewals() { return renewals; },
    get renewWindowMs() { return windowMs; },
    events,
  };
}

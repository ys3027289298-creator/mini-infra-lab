
// 定时任务：下一次触发、错过补偿、并发互斥、时区
export function nextRun(intervalMs, lastAt, now) {
  if (!(intervalMs > 0)) return null;
  if (now < lastAt + intervalMs) return lastAt + intervalMs;
  // 要返回未来的下一次，不是已经错过的那个点
  const missed = Math.floor((now - lastAt) / intervalMs) + 1;
  return lastAt + missed * intervalMs;
}

// 错过多次：默认只补一次，补太多次会打爆下游
export function catchUp(intervalMs, lastAt, now, { maxCatchUp = 1 } = {}) {
  if (!(intervalMs > 0) || lastAt >= now) return [];
  const missed = Math.floor((now - lastAt) / intervalMs);
  const n = Math.min(missed, maxCatchUp);
  const out = [];
  for (let i = 1; i <= n; i++) out.push(lastAt + i * intervalMs);
  return out;
}

// 互斥：上一次没跑完不该再起一个。
// 只用于展示状态，不能拿它做互斥：查和启动之间有一道缝，
// 两个节点会同时查到「没人跑」，然后同时启动。真正的抢占用 tryAcquire。
export function canStart(runningSince, now, { lockMs } = {}) {
  if (runningSince == null) return { ok: true };
  if (lockMs && now - runningSince > lockMs) return { ok: true, reason: 'lock_expired' };
  return { ok: false, reason: 'still_running' };
}

// 时区偏移：按时区调整触发点，跨夏令时会差一小时
export function shiftForZone(baseMs, offsetMinutes) {
  return baseMs - offsetMinutes * 60000;
}

// 锁过期：历史执行耗时的九十九分位乘安全系数，向上取整。
// 系数是给偶发慢执行留的余量；过期短则撞车，长则节点挂掉后恢复慢。
export function lockExpiry(p99Ms, { factor = 1.5, floorMs = 0 } = {}) {
  if (!(factor > 0)) return null;
  const base = Math.max(0, Number(p99Ms) || 0);
  return Math.max(floorMs, Math.ceil(base * factor));
}

// 续租间隔：到期前留出至少两次续租的余量，默认三分之一。
// 两次的余量意味着单次续租抖动不会直接丢掉锁。
export function renewAfter(ttlMs, { fraction = 1 / 3 } = {}) {
  if (!(ttlMs > 0) || !(fraction > 0 && fraction <= 1)) return null;
  return Math.max(1, Math.floor(ttlMs * fraction));
}

// 原子抢占的判断：等价于一条条件更新
//   UPDATE lock SET owner=?, expires_at=? WHERE expires_at <= now OR owner=?
// 成功即写入成功，失败即写失败，调用方据此决定跑不跑。
// 两种实现语义对照：
//   row：行锁 + 超时字段，单条条件更新，受数据库隔离级别影响；
//   zk ：外部协调服务临时节点，按版本号 CAS，语义清晰但多一个依赖。
export function tryAcquire(lock, { owner, now, ttlMs, mode = 'row', renew = false, readVersion } = {}) {
  if (!owner || !(ttlMs > 0)) return { ok: false, reason: 'bad_request', lock };
  // 协调服务按版本号提交：调用方读到哪个版本就只能写哪个版本，
  // 期间别人提交过（哪怕是刚拿锁），版本对不上就是写失败。
  if (mode === 'zk' && readVersion !== undefined && readVersion !== (lock?.version ?? 0)) {
    return { ok: false, reason: 'stale_version', lock };
  }
  const held = lock && lock.expiresAt > now;
  if (held) {
    if (renew && lock.owner === owner) {
      // 续租也走同一次写入：只有持有者能把 expiresAt 推后
      return { ok: true, lock: { ...lock, expiresAt: now + ttlMs, ttlMs, renewals: (lock.renewals ?? 0) + 1 } };
    }
    return { ok: false, reason: renew ? 'not_owner' : 'held', lock };
  }
  const next = {
    owner, expiresAt: now + ttlMs, ttlMs, mode,
    version: mode === 'zk' ? (lock?.version ?? 0) + 1 : (lock?.version ?? 0),
  };
  return { ok: true, lock: next };
}

// 内存版协调者：把「读」和「写」合在一次操作里，模拟数据库条件更新
// 或协调服务的原子提交。真实系统里这一步由存储保证原子，不在这里做两次往返。
export function createLockStore({ mode = 'row' } = {}) {
  let current = null;
  return {
    // 调用方传入它读到的版本，提交时由存储比对
    acquire({ owner, now, ttlMs, renew = false, readVersion }) {
      const r = tryAcquire(current, { owner, now, ttlMs, mode, renew, readVersion });
      if (r.ok) current = r.lock;
      return r;
    },
    peek() { return current; },
  };
}

// 抢占方式选型：各算一次抢占延迟与故障恢复时间，按两项之和排序
export function rankAcquire(candidates) {
  return [...candidates]
    .map((c) => ({ ...c, score: (c.acquireMs ?? 0) + (c.recoverMs ?? 0) }))
    .sort((a, b) => a.score - b.score || a.mode.localeCompare(b.mode));
}

// 幂等台账：冲正记录带批次号，重复批次直接跳过
export function createLedger() {
  const applied = new Map();
  return {
    has(batchId) { return applied.has(batchId); },
    entries(batchId) { return [...(applied.get(batchId) ?? [])]; },
    apply(batchId, entry = {}) {
      if (applied.has(batchId)) return false;
      applied.set(batchId, [entry]);
      return true;
    },
  };
}

// 带批次号执行一次：台账里已有就跳过；执行过程中续租失败就主动中止。
// 中止比跑两遍安全——对账可以重跑，重复冲正不行。
// 外部调用不在我们的事务里，中止撤不回，所以这类步骤只登记「待确认」，不在这里做。
export function batchRun(ledger, batchId, { steps = 1, renew } = {}) {
  if (!batchId || !(steps >= 0)) return 'rejected';
  if (ledger.has(batchId)) return 'skipped';
  for (let i = 0; i < steps; i++) {
    // 每一步前续租一次；续租失败说明锁已丢，立刻停手
    // 续租的节奏由调用方按 renewAfter(ttl) 控制，这里只演示失败即中止
    if (renew && !renew(i).ok) return 'aborted';
  }
  return ledger.apply(batchId) ? 'applied' : 'skipped';
}

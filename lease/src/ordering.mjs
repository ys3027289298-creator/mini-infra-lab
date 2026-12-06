// 锁粒度与全局加锁顺序：订单维度（order:<id>）与库存维度（stock:<sku>）
// 是两个维度，分别加锁时顺序不一致会死锁。约定：所有锁键规范化后按标识
// 做 UTF-16 码元升序，统一入口内部自动排序，调用方不需要、也不允许自选顺序。
//
// 「约定靠自觉不够」：createOrderedLockEntry 是唯一推荐入口，排序在入口内
// 完成；获取中途失败会回滚已取得的锁；释放按逆序。

import { LOCK_ORDER_CONVENTION } from './policy.mjs';

// 约定常量从策略模块透出，调用方与测试可只依赖 ordering 入口。
export { LOCK_ORDER_CONVENTION };

// 规范化：去首尾空白；不做大小写折叠（标识大小写敏感，折叠会改变排序语义）；
// 空键直接抛错，避免静默锁到同一个 undefined 键。
export function canonicalLockKey(key) {
  if (typeof key !== 'string') throw new TypeError('lock key 必须是字符串');
  const k = key.trim();
  if (!k) throw new RangeError('lock key 不能为空');
  return k;
}

// 全局唯一排序规则：UTF-16 码元升序（与 JS 字符串默认比较一致，但显式写出，
// 让跨语言/跨实现的调用方有同一个约定）。
export function compareLockKey(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// 去重 + 规范化 + 排序。同一事务里重复请求同一把锁只加一次。
export function sortLockKeys(keys) {
  return [...new Set((keys ?? []).map(canonicalLockKey))].sort(compareLockKey);
}

// 统一加锁入口。
//
//   const entry = createOrderedLockEntry(store, { admit });
//   const h = entry.acquire(['stock:SKU-42', 'order:O1'], 'node-A', { at: 0, nodeId: 'node-A' });
//   // h.ok === true；h.orderedKeys 永远是 ['order:O1','stock:SKU-42']
//   ... 临界区 ...
//   h.release();
//
// store 需提供 createFencedLeaseStore 风格的 acquire/release（也兼容
// lease.mjs 的 createLease）。admit(nodeId) 可选，返回 { fit, reason }，
// 用于在加锁前做时钟偏差等参与资格校验（fail-closed）。
export function createOrderedLockEntry(store, { now = () => 0, admit = null, onEvent = null } = {}) {
  const emit = (e) => {
    if (onEvent) onEvent({ at: now(), ...e });
  };

  function acquire(rawKeys, owner, { at, nodeId } = {}) {
    const t = at ?? now();
    const orderedKeys = sortLockKeys(rawKeys);
    if (orderedKeys.length === 0) {
      return { ok: false, reason: 'no_keys', orderedKeys: [] };
    }
    const effectiveNode = nodeId ?? owner;
    if (admit) {
      const verdict = admit(effectiveNode);
      if (!verdict || verdict.fit === false) {
        const reason = verdict?.reason ?? 'node_refused';
        emit({ type: 'admit_denied', nodeId: effectiveNode, reason, at: t });
        return { ok: false, reason, nodeId: effectiveNode, orderedKeys };
      }
    }

    const acquired = [];
    const grants = [];
    for (const key of orderedKeys) {
      const res = store.acquire(key, owner, { at: t });
      if (!res.ok) {
        // 加锁失败：按逆序回滚本次已取得的锁，绝不留下半套锁。
        for (const g of [...acquired].reverse()) {
          try {
            store.release(g.key, owner, { at: t, token: g.token });
          } catch {
            // 回滚释放失败不掩盖原始失败；租约到期兜底。
          }
        }
        emit({
          type: 'acquire_failed', key, owner, reason: res.reason,
          orderedKeys, rolledBack: acquired.map((g) => g.key), at: t,
        });
        return {
          ok: false,
          reason: res.reason,
          failedKey: key,
          orderedKeys,
          acquiredKeys: acquired.map((g) => g.key),
        };
      }
      const grant = { key, token: res.token ?? null };
      acquired.push(grant);
      grants.push(res);
      emit({ type: 'acquire', key, owner, token: grant.token, at: t });
    }

    let released = false;
    const tokens = Object.fromEntries(acquired.map((g) => [g.key, g.token]));
    const handle = {
      ok: true,
      owner,
      orderedKeys,
      grants,
      tokens,
      tokenOf(key) {
        return tokens[canonicalLockKey(key)] ?? null;
      },
      release({ at: releaseAt } = {}) {
        if (released) return { ok: true, alreadyReleased: true };
        const rt = releaseAt ?? now();
        for (const g of [...acquired].reverse()) {
          store.release(g.key, owner, { at: rt, token: g.token });
          emit({ type: 'release', key: g.key, owner, token: g.token, at: rt });
        }
        released = true;
        emit({ type: 'release_all', owner, keys: orderedKeys, at: rt });
        return { ok: true, keys: orderedKeys };
      },
      get released() {
        return released;
      },
    };
    emit({ type: 'acquire_all', owner, keys: orderedKeys, tokens, at: t });
    return handle;
  }

  return { acquire, convention: LOCK_ORDER_CONVENTION };
}

// ---------------------------------------------------------------------------
// AB-BA 死锁对照模拟器（确定性，供场景与测试使用）。
//
// 两个事务都要拿同一对资源，但业务代码传入顺序相反：
//   T1 先拿 a 再拿 b；T2 先拿 b 再拿 a。
// 每个时间步，持有锁的事务在临界区里前进；想拿的锁被占就等待并记一条
// 等待边（wait-for graph）。跑满脚本步数后：
//   - 不排序（naive）：形成 T1→T2→T1 环，双方都卡在等待 → 死锁；
//   - 统一排序（ordered）：双方都按 [a,b] 申请，T1 先拿全、做完释放，
//     T2 随后拿全 → 两个事务都完成。
// 这是纯离散模拟，不读墙钟、不发网络。
export function simulateLockContention({
  keyA = 'order:O-1',
  keyB = 'stock:SKU-42',
  steps = 12,
  useOrderedEntry = false,
} = {}) {
  const canonical = sortLockKeys([keyA, keyB]); // [a, b]，a < b
  const t1Wants = useOrderedEntry ? canonical : [keyA, keyB];
  const t2Wants = useOrderedEntry ? canonical : [keyB, keyA];
  const holders = new Map(); // key -> tx
  const state = {
    T1: { wants: t1Wants, idx: 0, held: [], done: false, waitingFor: null, progress: 0 },
    T2: { wants: t2Wants, idx: 0, held: [], done: false, waitingFor: null, progress: 0 },
  };
  const log = [];
  const waitEdges = [];

  function tryAcquire(tx, key, t) {
    const cur = holders.get(key);
    if (cur === tx) return true;
    if (cur) {
      state[tx].waitingFor = key;
      waitEdges.push({ at: t, from: tx, waitsForKey: key, heldBy: cur });
      return false;
    }
    holders.set(key, tx);
    state[tx].held.push(key);
    state[tx].waitingFor = null;
    log.push({ at: t, event: 'acquire', tx, key, order: state[tx].held.length });
    return true;
  }

  for (let t = 0; t < steps; t += 1) {
    // 每步先让已持锁且还在临界区的事务推进一点；拿到全部锁后“干活”2 步再释放。
    for (const tx of ['T1', 'T2']) {
      const s = state[tx];
      if (s.done) continue;
      if (s.idx < s.wants.length) {
        const key = s.wants[s.idx];
        if (tryAcquire(tx, key, t)) s.idx += 1;
        continue;
      }
      // 已拿齐：模拟临界区工作
      s.progress += 1;
      if (s.progress >= 2) {
        for (const key of [...s.held].reverse()) {
          holders.delete(key);
          log.push({ at: t, event: 'release', tx, key });
        }
        s.held = [];
        s.done = true;
        log.push({ at: t, event: 'complete', tx });
      }
    }
  }

  // 死锁判定：还有未完成事务，且等待图里存在环（这里只需检查双方互等）。
  const unfinished = ['T1', 'T2'].filter((tx) => !state[tx].done);
  const waitMap = new Map(); // tx -> 它等待的锁的持有者
  for (const tx of unfinished) {
    const wkey = state[tx].waitingFor;
    if (wkey) waitMap.set(tx, holders.get(wkey));
  }
  let deadlocked = false;
  const cycle = [];
  for (const [from, to] of waitMap) {
    if (waitMap.get(to) === from) {
      deadlocked = true;
      cycle.push([from, to]);
    }
  }
  const completed = ['T1', 'T2'].every((tx) => state[tx].done);
  return {
    useOrderedEntry,
    canonicalOrder: canonical,
    inputOrders: { T1: t1Wants, T2: t2Wants },
    completed,
    deadlocked,
    cycle,
    unfinished,
    waitEdges: waitEdges.length,
    log,
  };
}

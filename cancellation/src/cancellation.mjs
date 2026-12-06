
// 取消传播：父节点取消要向下广播，已完成的不能取消
export function createNode(id, parent = null) {
  return { id, parent, children: [], cancelled: false, done: false };
}

export function attach(parent, child) {
  (parent.children ??= []).push(child);
  child.parent = parent;
  // 挂到已取消的父节点上要立即跟着取消，否则会漏
  if (parent.cancelled) cancel(child);
  return child;
}

export function cancel(node, visited = new Set()) {
  if (!node || visited.has(node.id)) return visited;
  visited.add(node.id);
  if (node.done) return visited;
  node.cancelled = true;
  for (const c of node.children ?? []) cancel(c, visited);
  return visited;
}

// 检查：执行到一半要能问一句是不是已经取消了，不能一路跑到底
export function check(node) {
  return node.cancelled ? { aborted: true, reason: "cancelled" } : { aborted: false };
}

// 清理：取消时要释放已占用资源，成功完成的路径也要清理
export function cleanup(node, resources) {
  return { released: resources.filter((r) => r.owner === node.id).length };
}

// ---- 订单取消：传播范围、版本校验、补偿上限 ----
// 只改订单状态 = 下游库存和支付按自己的节奏继续跑，界面已取消、钱还在扣。
// 影响范围由「创建订单时登记的派生关系」定出；取消按这份登记向下游传播。
// 在途请求带订单版本，版本对不上的在服务端丢弃并回滚；已扣的靠补偿退回，
// 补偿重试次数由用户能接受的退款到账时间定上限，用尽转人工。

// 派生关系：创建订单时登记。下游服务各自独立跑，取消只能靠这份登记找到它们。
// 同一派生 id 重复登记不新增——重放同一串事件不会把范围撑大。
export function createDerivation({ orderId, tasks = [] } = {}) {
  const registered = [];
  for (const t of tasks) {
    if (!t?.id || registered.some((d) => d.id === t.id)) continue;
    registered.push({ id: t.id, kind: t.kind ?? 'task', service: t.service ?? 'unknown' });
  }
  return {
    orderId,
    list() { return registered.map((d) => ({ ...d })); },
    size() { return registered.length; },
    covers(taskId) { return registered.some((d) => d.id === taskId); },
    // 取消影响范围：登记过的全部派生任务。已完成的也在范围内——它靠补偿收口
    scope() { return registered.map((d) => ({ ...d })); },
  };
}

// 覆盖度：登记到的派生任务 / 全部实际派生任务。
// 下游自己再派生的任务（如仓库拆拣货单）不会自己出现在登记表里，
// 必须在创建时就预测并登记，否则取消时看不到它——这就是维护派生关系的成本。
export function registrationCoverage(derivation, allTasks = []) {
  const total = allTasks.length;
  const covered = allTasks.filter((t) => derivation.covers(t.id)).length;
  return { covered, total, ratio: total ? covered / total : 1 };
}

// 版本校验：请求发起时带上订单当时的主版本。取消会推进版本；
// 版本对不上（迟到请求一定对不上）就在服务端丢弃，并让调用方回滚它的影响。
// 先扣后查的反例：扣完了才发现订单已取消，钱已经少了。
export function fenceRequest({ requestVersion }, { currentVersion, cancelled = false }) {
  if (cancelled) {
    return { accept: false, reason: 'cancelled', rollback: true, expectedVersion: currentVersion };
  }
  if (requestVersion === currentVersion) return { accept: true, reason: 'current' };
  if (requestVersion < currentVersion) {
    return { accept: false, reason: 'stale', rollback: true, expectedVersion: currentVersion };
  }
  return { accept: false, reason: 'future', rollback: false, expectedVersion: currentVersion };
}

// 补偿预算：重试上限由「用户能接受的退款到账时间」倒推。
// 总耗时 = 首次尝试 + 各次重试的指数退避；装不下就少重试一次。
// 不做无限重试：无限重试只是把库存故障挪成退款队列故障。
export function compensationBudget({ deadlineMs, firstAttemptMs = 1000, backoffMs = 1000 } = {}) {
  if (!(deadlineMs > 0) || !(firstAttemptMs > 0)) {
    return { maxRetries: 0, totalMs: 0, fits: false, reason: 'bad_budget' };
  }
  if (firstAttemptMs > deadlineMs) {
    return { maxRetries: 0, totalMs: firstAttemptMs, fits: false, reason: 'first_attempt_exceeds_deadline' };
  }
  let totalMs = firstAttemptMs;
  let wait = backoffMs > 0 ? backoffMs : 1;
  let maxRetries = 0;
  while (totalMs + wait <= deadlineMs) {
    totalMs += wait;
    maxRetries += 1;
    wait *= 2;
  }
  return { maxRetries, totalMs, fits: true };
}

// 补偿执行：每次尝试可能成功；超过上限仍未成功就转人工，不再重试。
export function runCompensation({ maxRetries, attempt }) {
  for (let i = 0; i <= maxRetries; i++) {
    if (attempt(i)) return { ok: true, tries: i + 1, escalated: false };
  }
  return { ok: false, tries: maxRetries + 1, escalated: true, reason: 'manual_intervention' };
}

// FNV-1a 哈希取 [0,1)：补偿的每次尝试结果用 (订单, 任务, 第几次) 决定，
// 不碰随机数，同一串事件重放两次得到同样的成功/转人工分布。
export function hashUnit(s) {
  let h = 0x811c9dc5;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h / 4294967296;
}

export function attemptFromHash(orderId, taskId, p) {
  // 序号必须放在最前面：FNV-1a 才把这个字节向后级联，得到互相独立的哈希。
  // `${prefix}${i}` 只差最后一个字节，哈希几乎不变，5 次重试等于只判了一次。
  return (i) => hashUnit(`${i}|${orderId}|${taskId}`) < p;
}

// 解析预测：单次退款成功率 p、最多尝试 maxRetries+1 次时，
// 在到账窗口内收口的比例 = 1 - (1-p)^(maxRetries+1)。
export function predictSettled({ p, maxRetries }) {
  if (!(p >= 0 && p <= 1) || !(maxRetries >= 0)) return null;
  return 1 - Math.pow(1 - p, maxRetries + 1);
}

// 两种传播方式对照：同步（取消请求扇出等全部下游确认）与异步（发消息，靠补偿兜底）。
// 两条路各算一次一致性窗口与实现复杂度，按这两个指标挑。
export function propagationPlan(mode, {
  downstreams = 2, ackMs = 50, messageDelayMs = 500, compensationMs = 200,
} = {}) {
  if (mode === 'sync') {
    return {
      mode,
      consistencyWindowMs: ackMs, // 取消返回时下游都已确认，窗口只是一个 RTT
      implementationComplexity: 1, // 扇出调用 + 失败整体回滚，状态最少
      latencyMs: downstreams * ackMs,
      needsCompensation: false,
      note: '一致但慢：下游失败会拖住取消；仍挡不住取消前已发出的在途请求，那要靠版本校验',
    };
  }
  if (mode === 'async') {
    return {
      mode,
      // 窗口 = 消息到达延迟 + 补偿时间：窗口内下游还可能继续扣，退回来才算收口
      consistencyWindowMs: messageDelayMs + compensationMs,
      implementationComplexity: 2, // 队列、幂等消费、补偿任务、重试上限
      latencyMs: messageDelayMs,
      needsCompensation: true,
      note: '快但要做补偿：取消立刻返回；窗口内的重复扣减靠补偿与版本校验收口',
    };
  }
  return null;
}

// 按一致性窗口与实现复杂度加权，总分更低的一条入选。
export function choosePlan(options, { windowWeight = 1, complexityWeight = 1 } = {}) {
  const valid = (options ?? []).filter((o) => o && o.consistencyWindowMs >= 0 && o.implementationComplexity >= 0);
  if (!valid.length) return null;
  const score = (o) => o.consistencyWindowMs * windowWeight + o.implementationComplexity * complexityWeight;
  return [...valid].sort((a, b) => score(a) - score(b) || String(a.mode).localeCompare(String(b.mode)))[0];
}

// 回放：同一串取消按时间重放，逐订单给出最终状态与聚合指标。
// mode='status' 复现反例（只改状态）；mode='propagate' 是补完传播 + 版本校验 + 补偿后的行为。
export function replayCancel(scenario = {}, {
  mode = 'propagate',
  p = 0.6,
  compensation = {},
} = {}) {
  const budget = compensationBudget(compensation);
  const orders = [...(scenario.orders ?? [])]
    .sort((a, b) => (a.cancelAt ?? 0) - (b.cancelAt ?? 0) || String(a.id).localeCompare(String(b.id)));
  const agg = {
    orders: 0, derivedTasks: 0, reachedTasks: 0,
    crossings: 0, rejected: 0,
    refunds: 0, refunded: 0, escalated: 0, autoRefunded: 0,
    stockLeaked: 0, moneyUnsettled: 0, moneyEscalated: 0, settledOrders: 0,
  };
  const results = [];

  for (const o of orders) {
    agg.orders += 1;
    const tasks = (o.tasks ?? []).map((t) => ({ ...t }));
    agg.derivedTasks += tasks.length;
    let stockHeld = 0;
    let moneyCharged = 0;
    const reached = [];
    let crossings = 0, rejected = 0, refunds = 0, refunded = 0, escalated = 0;
    let autoRefunded = 0, escalatedAmount = 0;

    // 在途的库存扣减请求：返回到达时刻，取消之后到达的就是「迟到请求」
    const req = o.deduct;
    if (req) {
      const arriveAt = (req.dispatchedAt ?? 0) + (req.arriveDelayMs ?? 0);
      const qty = req.qty ?? 1;
      if (arriveAt <= (o.cancelAt ?? 0)) {
        stockHeld += qty;
        // 取消时按范围释放这笔占用；直接派生的库存任务视为已登记
        if (mode === 'propagate' && req.registered !== false) stockHeld -= qty;
      } else {
        crossings += 1;
        if (mode === 'propagate') {
          // 请求带的版本在取消前，服务端版本已推进 → 丢弃并回滚
          rejected += 1;
        } else {
          stockHeld += qty; // 迟到扣减照样生效 = 泄漏
        }
      }
    }

    for (const t of tasks) {
      const beforeCancel = t.completeAt <= (o.cancelAt ?? 0);
      const registered = t.registered !== false;
      const stock = t.kind === 'shipment' ? (t.qty ?? 1) : 0;
      const money = t.kind === 'payment' ? (t.amount ?? 100) : 0;

      if (mode === 'status') {
        // 只改状态：下游收不到取消，一律按自己的节奏跑到完成
        if (money) moneyCharged += money;
        if (stock) stockHeld += stock;
        t.state = 'done';
        continue;
      }

      if (beforeCancel) {
        t.state = 'done';
        if (registered) {
          reached.push(t.id);
          // 已完成的派生任务靠补偿收口：库存释放，支付退款
          if (money) {
            moneyCharged += money;
            refunds += 1;
            const out = runCompensation({
              maxRetries: budget.maxRetries,
              attempt: attemptFromHash(o.id, t.id, p),
            });
            if (out.ok) { refunded += 1; moneyCharged -= money; autoRefunded += money; }
            else { escalated += 1; escalatedAmount += money; }
          }
          // 已占用库存：取消时释放，最终不占
        } else {
          // 未登记 → 取消找不到它，已完成的那部分没人收口
          if (money) moneyCharged += money;
          if (stock) stockHeld += stock;
        }
      } else if (registered) {
        // 还没完成、且在范围内：传播到达，取消掉，不会产生副作用
        t.state = 'cancelled';
        reached.push(t.id);
      } else {
        // 未登记、又没完成：取消后它照跑照完成 = 范围漏掉的泄漏
        t.state = 'done';
        if (money) moneyCharged += money;
        if (stock) stockHeld += stock;
      }
    }

    agg.reachedTasks += reached.length;
    agg.crossings += crossings;
    agg.rejected += rejected;
    agg.refunds += refunds;
    agg.refunded += refunded;
    agg.escalated += escalated;
    agg.autoRefunded += autoRefunded;
    agg.stockLeaked += stockHeld;
    agg.moneyUnsettled += moneyCharged; // 自动退款没收回来的，转人工的那部分也在内
    agg.moneyEscalated += escalatedAmount; // 其中明确转人工的
    const settled = stockHeld === 0 && moneyCharged === 0;
    if (settled) agg.settledOrders += 1;

    results.push({
      orderId: o.id,
      version: mode === 'status' ? 1 : 2,
      tasks: tasks.map((t) => ({ id: t.id, state: t.state ?? null })),
      reached: [...reached].sort(),
      stockHeld,
      moneyCharged,
      escalated,
      settled,
    });
  }

  const m = agg.orders;
  return {
    results,
    metrics: {
      ...agg,
      // 范围覆盖：传播到达的派生任务占全部实际派生任务
      scopeCoverage: agg.derivedTasks ? agg.reachedTasks / agg.derivedTasks : 1,
      // 版本校验：迟到请求被丢弃的比例
      rejectShare: agg.crossings ? agg.rejected / agg.crossings : 1,
      // 补偿收口：退款在到账窗口内成功的比例
      settleShare: agg.refunds ? agg.refunded / agg.refunds : 1,
      leaked: agg.stockLeaked > 0 || agg.moneyUnsettled > agg.moneyEscalated,
    },
  };
}

// 与 incident 相同的口径：预测与实测偏差不超过两成。
export function withinTolerance(predicted, actual, tol = 0.2) {
  if (!(predicted >= 0) || !(actual >= 0)) return null;
  if (predicted === 0) return actual === 0;
  return Math.abs(actual - predicted) / predicted <= tol;
}

// 三个盯住点一次算完：传播范围、版本校验、补偿上限；
// 同一串事件重放两遍，逐订单最终状态必须逐字段相同。
export function conclusions({ scenario, p = 0.6, compensation = {}, tolerance = 0.2 } = {}) {
  const budget = compensationBudget(compensation);
  const first = replayCancel(scenario, { mode: 'propagate', p, compensation });
  const again = replayCancel(scenario, { mode: 'propagate', p, compensation });
  const naive = replayCancel(scenario, { mode: 'status', p, compensation });
  const m = first.metrics;

  const predicted = {
    // 登记表在创建时就是完整的，范围应当覆盖全部派生任务
    scopeCoverage: 1,
    // 取消前的在途请求版本必然过时，全部要被丢弃
    rejectShare: 1,
    settleShare: predictSettled({ p, maxRetries: budget.maxRetries }),
  };
  const observed = {
    scopeCoverage: m.scopeCoverage,
    rejectShare: m.rejectShare,
    settleShare: m.settleShare,
  };
  const deterministic = JSON.stringify(first.results) === JSON.stringify(again.results);

  const checks = {
    scope: withinTolerance(predicted.scopeCoverage, observed.scopeCoverage, tolerance),
    fence: m.crossings === 0 || withinTolerance(predicted.rejectShare, observed.rejectShare, tolerance),
    compensation: m.refunds === 0 || withinTolerance(predicted.settleShare, observed.settleShare, tolerance),
    deterministic,
  };

  return {
    predicted, observed, metrics: m, naiveMetrics: naive.metrics,
    results: first.results, checks,
    ok: Object.values(checks).every(Boolean),
  };
}

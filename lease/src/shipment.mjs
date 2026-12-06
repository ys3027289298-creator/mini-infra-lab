// 下单 → 发货链路的 hardened 版本：
//
//   订单事件(MQ 至少一次，可能重放)
//     → 时钟参与资格校验（clockGuard：偏差超标/未对时拒绝）
//     → 统一加锁入口（order:<id> 与 stock:<sku> 全局排序后依次加）
//     → 持锁会话（TTL=p99+M；每 TTL/3 续约；续约 1+2 次失败即放弃）
//     → 管道写：扣库存 / 建发货单 / 写 WMS 出库账
//         每写先过会话写闸门，再进 fencing+幂等账本册
//     → 正常结束释放锁
//
// 本模块只提供链路原语与装配；确定性时间轴脚本（事故复现、攻击注入、对照）
// 在 scenario.mjs。所有时钟可注入，不读墙钟、不发网络。

import { createFencedLeaseStore, createFencedLedger } from './fence.mjs';
import { createOrderedLockEntry, sortLockKeys } from './ordering.mjs';
import { createLeaseSession } from './session.mjs';
import { createClockGuard } from './clock.mjs';
import {
  CLOCK_SKEW_RATIO,
  RENEW_RATIO,
  planLeaseTtl,
  renewIntervalMs,
  retryBackoffMs,
} from './policy.mjs';

export const orderLockKey = (orderId) => `order:${orderId}`;
export const stockLockKey = (sku) => `stock:${sku}`;
export const wmsResourceKey = (orderId) => `wms-out:${orderId}`;

// 业务幂等键：同一订单的同一类副作用在任何节点、任何代际只入账一次。
export const idemKeys = {
  stockDeduct: (orderId, sku) => `deduct:${orderId}:${sku}`,
  shipment: (orderId) => `ship:${orderId}`,
  wmsOutbound: (orderId) => `wms-out:${orderId}`,
};

export const WRITE_STAGES = Object.freeze({
  STOCK: 'stock',
  SHIPMENT: 'shipment',
  WMS: 'wms',
});

export function createShipmentChain(options = {}) {
  const now = options.now ?? (() => 0);
  const ttlMs = options.ttlMs ?? 420;
  const renewRatio = options.renewRatio ?? RENEW_RATIO;
  const renewInterval = options.renewInterval ?? renewIntervalMs(ttlMs, { ratio: renewRatio });
  const retryBackoff = options.retryBackoff ?? retryBackoffMs(renewInterval);
  const skewRatio = options.skewRatio ?? CLOCK_SKEW_RATIO;

  const store = options.store ?? createFencedLeaseStore({ now, ttlMs });
  const ledger = options.ledger ?? createFencedLedger();
  const clockGuard = options.clockGuard
    ?? createClockGuard({ now, ttlMs, maxSkewRatio: skewRatio });
  const entry = options.entry
    ?? createOrderedLockEntry(store, { now, admit: (nodeId) => clockGuard.checkNode(nodeId) });

  // 库存账（数量）。场景默认 SKU-42 初始 10 件。
  const inventory = options.inventory ?? new Map([['SKU-42', 10]]);
  const shipments = []; // 发货单/包裹记录（客户视角的「发了一件」）
  const wmsOutbound = []; // 仓库出库账记录
  const chainEvents = [];

  function emit(e) {
    chainEvents.push({ at: now(), ...e });
  }

  function stockOf(sku) {
    return inventory.get(sku) ?? 0;
  }

  // 开始一次发货尝试（一个节点处理一条订单事件）。
  // rawKeys 故意允许调用方按任意维度顺序传入；统一入口内部排序。
  // renewCall 可注入脚本化续约（故障/抖动），缺省走真实 store.renew。
  function beginAttempt({
    orderId,
    sku = 'SKU-42',
    qty = 1,
    nodeId = 'node-A',
    at = 0,
    rawKeys,
    renewCall = null,
  } = {}) {
    const keys = rawKeys ?? [stockLockKey(sku), orderLockKey(orderId)]; // 故意 stock 在前
    const acquired = entry.acquire(keys, nodeId, { at, nodeId });
    if (!acquired.ok) {
      emit({ type: 'attempt_denied', orderId, nodeId, reason: acquired.reason, at });
      return { ok: false, reason: acquired.reason, detail: acquired, orderId, nodeId };
    }
    const orderedKeys = acquired.orderedKeys;
    const leases = orderedKeys.map((key) => ({ key, token: acquired.tokens[key] }));
    const session = createLeaseSession({
      store,
      leases,
      owner: nodeId,
      ttlMs,
      startAt: at,
      renewInterval,
      retryBackoff,
      renewCall,
      onEvent: (e) => emit({ ...e, orderId, nodeId }),
    });
    emit({ type: 'attempt_begin', orderId, sku, qty, nodeId, at, orderedKeys, tokens: acquired.tokens });
    return {
      ok: true,
      orderId,
      sku,
      qty,
      nodeId,
      at,
      keys: orderedKeys,
      handle: acquired,
      session,
      tokens: acquired.tokens,
      writes: [],
    };
  }

  // 执行一个管道写阶段。返回结构化结果；任何安全闸门/账本册拒绝都如实上报。
  function writeStage(attempt, stage, { at = attempt.at, payload = null } = {}) {
    const { orderId, sku, qty, session } = attempt;
    let resourceKey;
    let idemKey;
    let tokenKey;
    let type;
    if (stage === WRITE_STAGES.STOCK) {
      resourceKey = stockLockKey(sku);
      idemKey = idemKeys.stockDeduct(orderId, sku);
      tokenKey = resourceKey;
      type = 'stock_deduct';
    } else if (stage === WRITE_STAGES.SHIPMENT) {
      resourceKey = orderLockKey(orderId);
      idemKey = idemKeys.shipment(orderId);
      tokenKey = resourceKey;
      type = 'shipment';
    } else if (stage === WRITE_STAGES.WMS) {
      resourceKey = wmsResourceKey(orderId);
      idemKey = idemKeys.wmsOutbound(orderId);
      tokenKey = orderLockKey(orderId); // WMS 账沿用订单代际令牌
      type = 'wms_outbound';
    } else {
      return { ok: false, outcome: 'bad_stage', stage };
    }

    const gate = session.guardWrite(stage, at);
    if (!gate.ok) {
      attempt.writes.push({ stage, outcome: 'gated', reason: gate.reason, at });
      emit({ type: 'write_gated', orderId, nodeId: attempt.nodeId, stage, reason: gate.reason, at });
      return { ok: false, outcome: 'gated', reason: gate.reason, stage };
    }

    const token = session.tokenOf(tokenKey) ?? attempt.tokens[tokenKey];
    const result = ledger.append({
      resourceKey,
      token,
      idemKey,
      type,
      payload: payload ?? { orderId, sku, qty },
      at,
      nodeId: attempt.nodeId,
    });

    if (!result.ok) {
      attempt.writes.push({ stage, outcome: 'rejected', reason: result.reason, at, token });
      emit({
        type: 'write_rejected', orderId, nodeId: attempt.nodeId, stage,
        reason: result.reason, at, token,
      });
      if (result.reason === 'stale_fence') {
        // 令牌已过期代际：本会话权威丧失，立即放弃，不再写后续阶段。
        session.abort('stale_fence', { resourceKey, highWater: result.highWater }, at);
      }
      return { ok: false, outcome: 'rejected', reason: result.reason, stage, detail: result };
    }

    // 入账成功后的领域副作用（库存数量、发货单、WMS 出库记录）。
    if (stage === WRITE_STAGES.STOCK) {
      inventory.set(sku, stockOf(sku) - qty);
    } else if (stage === WRITE_STAGES.SHIPMENT) {
      shipments.push({
        orderId, sku, qty, nodeId: attempt.nodeId, at,
        token, seq: result.entry.seq,
      });
    } else if (stage === WRITE_STAGES.WMS) {
      wmsOutbound.push({
        orderId, sku, qty, nodeId: attempt.nodeId, at,
        token, seq: result.entry.seq,
      });
    }
    attempt.writes.push({ stage, outcome: 'written', at, token, seq: result.entry.seq });
    emit({ type: 'write_committed', orderId, nodeId: attempt.nodeId, stage, at, token, seq: result.entry.seq });
    return { ok: true, outcome: 'written', stage, entry: result.entry };
  }

  // 幂等重放时的「已处理」识别：账本册里已有该订单的发货幂等键。
  function alreadyShipped(orderId) {
    return ledger.entryByIdem(idemKeys.shipment(orderId)) ?? null;
  }

  function finishAttempt(attempt, { at } = {}) {
    const t = at ?? attempt.at;
    const r = attempt.session.finish(t);
    emit({ type: 'attempt_finish', orderId: attempt.orderId, nodeId: attempt.nodeId, status: r.status, at: t });
    return r;
  }

  return {
    ttlMs,
    renewInterval,
    retryBackoff,
    skewRatio: clockGuard.limitMs / ttlMs,
    store,
    ledger,
    clockGuard,
    entry,
    inventory,
    shipments,
    wmsOutbound,
    chainEvents,
    stockOf,
    beginAttempt,
    writeStage,
    finishAttempt,
    alreadyShipped,
    planTtl: (samplesMs, opts = {}) => planLeaseTtl({ samplesMs, ...opts }),
  };
}

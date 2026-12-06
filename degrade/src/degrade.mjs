// 降级：非核心功能要能关掉，哪些是非核心要有清单、活动前确认。
// 降级开关走配置中心下发，不发版就能生效；生效时间 = 下发时刻 + 下发延迟，
// 延迟太长，等开关生效时雪崩已经发生。活动前要演练一次，
// 演练结论看的是「实际释放了多少资源」，而不是清单上的计划值。

// 核心功能（交易、支付、库存扣减）不允许被降级开关关闭
export function isCore(feature) {
  return feature.core === true || feature.tier === 'core';
}

// 生成降级清单：核心项只登记不可关；非核心项汇总可释放资源（CPU/内存/容量）
export function buildChecklist(features) {
  const switches = [];
  const core = [];
  const releasable = { cpu: 0, memoryMb: 0, rps: 0 };
  for (const f of features ?? []) {
    if (isCore(f)) {
      core.push({ id: String(f.id), name: f.name });
      continue;
    }
    const release = {
      cpu: f.releaseCpu ?? f.cpu ?? 0,
      memoryMb: f.releaseMemoryMb ?? f.memoryMb ?? 0,
      rps: f.releaseRps ?? f.rps ?? 0,
    };
    switches.push({ id: String(f.id), name: f.name, tier: f.tier ?? 'optional', ...release });
    for (const k of Object.keys(releasable)) releasable[k] += release[k];
  }
  return { switches, core, releasable };
}

// 开关时效：下发后还要等 deliveryDelayMs 才在全量实例生效
export function switchTiming({ issuedAtMs, deliveryDelayMs, avalancheAtMs, leadMs = 0 }) {
  if (!(deliveryDelayMs >= 0)) throw new Error('deliveryDelayMs must be >= 0');
  const effectiveAtMs = issuedAtMs + deliveryDelayMs;
  const marginMs = avalancheAtMs - effectiveAtMs - leadMs;
  return { effectiveAtMs, marginMs, inTime: marginMs >= 0 };
}

// 演练报告：逐项对比计划释放与实测释放，汇总实际释放量与兑现率。
// measurements 形如 { [switchId]: { cpu, memoryMb, rps } }
export function drillReport(checklist, measurements = {}) {
  const items = checklist.switches.map((s) => {
    const measured = measurements[s.id] ?? {};
    const planned = { cpu: s.cpu, memoryMb: s.memoryMb, rps: s.rps };
    const actual = {
      cpu: measured.cpu ?? 0,
      memoryMb: measured.memoryMb ?? 0,
      rps: measured.rps ?? 0,
    };
    const ratio = (key) => (planned[key] > 0 ? actual[key] / planned[key] : actual[key] > 0 ? Infinity : 1);
    return {
      id: s.id,
      name: s.name,
      planned,
      actual,
      realization: { cpu: ratio('cpu'), memoryMb: ratio('memoryMb'), rps: ratio('rps') },
      // 开关真的生效：每项至少在一个资源上测出正释放
      worked: Object.values(actual).some((v) => v > 0),
    };
  });
  const plannedTotal = { ...checklist.releasable };
  const actualTotal = items.reduce(
    (acc, it) => ({
      cpu: acc.cpu + it.actual.cpu,
      memoryMb: acc.memoryMb + it.actual.memoryMb,
      rps: acc.rps + it.actual.rps,
    }),
    { cpu: 0, memoryMb: 0, rps: 0 },
  );
  const realization = {};
  for (const k of Object.keys(plannedTotal)) {
    realization[k] = plannedTotal[k] > 0 ? actualTotal[k] / plannedTotal[k] : actualTotal[k] > 0 ? Infinity : 1;
  }
  return {
    items,
    planned: plannedTotal,
    actual: actualTotal,
    realization,
    allSwitchesWork: items.length > 0 && items.every((i) => i.worked),
  };
}

// 配置驱动的开关板：issue 记录一次下发（含延迟），pump 把到点的开关置为生效。
// 核心开关受保护不可关闭；清单外的 id 拒绝。时钟可注入。
export function createSwitchBoard({ checklist, deliveryDelayMs = 0, now = () => 0 } = {}) {
  const state = new Map();
  for (const c of checklist.core) state.set(c.id, true); // 核心恒开
  for (const s of checklist.switches) state.set(s.id, true); // 非核心默认在线
  const pending = [];

  return {
    // 下发一个开关动作：on=false 表示关闭（降级），on=true 表示恢复
    issue(id, on, { at = now(), delayMs = deliveryDelayMs } = {}) {
      const key = String(id);
      if (checklist.core.some((c) => c.id === key)) return { ok: false, reason: 'core_protected' };
      if (!state.has(key)) return { ok: false, reason: 'unknown_switch' };
      if (!(delayMs >= 0)) return { ok: false, reason: 'bad_delay' };
      const effectiveAtMs = at + delayMs;
      pending.push({ id: key, on: Boolean(on), effectiveAtMs });
      return { ok: true, effectiveAtMs };
    },
    // 推进时钟：所有到点的下发动作生效，返回本次生效数与仍在途数
    pump(t = now()) {
      const due = pending.filter((p) => p.effectiveAtMs <= t);
      for (const p of due) {
        state.set(p.id, p.on);
        pending.splice(pending.indexOf(p), 1);
      }
      return { applied: due.length, pending: pending.length };
    },
    isOn(id) { return state.get(String(id)) ?? false; },
    state() { return Object.fromEntries(state); },
    pendingCount() { return pending.length; },
  };
}


// 资源配额：按命名空间、超额拒绝、回收、使用率
export function createQuota({ cpu, memory, storage }) {
  const total = { cpu, memory, storage };
  const used = { cpu: 0, memory: 0, storage: 0 };
  return {
    // 申请前先看够不够，不够就拒，不做超卖
    request({ cpu: c = 0, memory: m = 0, storage: s = 0 }) {
      const need = { cpu: c, memory: m, storage: s };
      for (const k of Object.keys(need)) {
        if (used[k] + need[k] > total[k]) return { ok: false, reason: `${k}_exceeded`, left: total[k] - used[k] };
      }
      for (const k of Object.keys(need)) used[k] += need[k];
      return { ok: true };
    },
    release({ cpu: c = 0, memory: m = 0, storage: s = 0 }) {
      const rel = { cpu: c, memory: m, storage: s };
      for (const k of Object.keys(rel)) used[k] = Math.max(0, used[k] - rel[k]);
      return { ...used };
    },
    usage() {
      const out = {};
      for (const k of Object.keys(total)) out[k] = total[k] ? used[k] / total[k] : 0;
      return out;
    },
    get available() { return { cpu: total.cpu - used.cpu, memory: total.memory - used.memory, storage: total.storage - used.storage }; },
  };
}

// 超卖系数：允许分配超过物理量一定比例，靠超卖率提升利用率但有风险
export function oversell(physical, ratio) {
  if (physical < 0 || ratio < 0 || ratio > 1) return -1;
  return Math.floor(physical * (1 + ratio));
}

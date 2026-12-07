
// 消息邮箱：投递、取件、满、批量
export function deliver(box, msg, cap) {
  if (box.length >= cap) return { ok: false, reason: "full", dropped: msg };
  return { ok: true, box: [...box, { ...msg, seq: box.length }] };
}

// 取件：按序号取，取走要删，重复取返回空
export function take(box, seq) {
  const hit = box.find((m) => m.seq === seq);
  if (!hit) return { ok: false, reason: "gone" };
  return { ok: true, msg: hit, box: box.filter((m) => m.seq !== seq) };
}

// 批量：一次取若干条，取够数量就停
export function drain(box, n) {
  return { taken: box.slice(0, n), left: box.slice(n) };
}

// 满：满了要拒绝并给出丢弃数量，不能静默丢弃
export function overflow(cap, incoming, current) {
  const overflowed = Math.max(0, current + incoming - cap);
  return { overflowed, accepted: incoming - overflowed };
}

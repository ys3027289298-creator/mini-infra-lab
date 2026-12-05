
// 仲裁：多数派计算、读写法定人数、可用性判定
export function majority(total) {
  return Math.floor(total / 2) + 1;
}

// 法定人数：读加写要大于总数，否则可能读到旧值
export function quorum(total, { read = null, write = null } = {}) {
  const r = read ?? majority(total);
  const w = write ?? majority(total);
  return { read: r, write: w, safe: r + w > total, total };
}

// 可用：存活的副本数够不够组成仲裁
export function available(alive, total) {
  const need = majority(total);
  return { available: alive >= need, need, alive, total };
}

// 选主：多数派认同的那个才能当主，票数相同按 id 保证确定性
export function elect(votes) {
  const sorted = Object.entries(votes).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
  if (!sorted.length) return null;
  const totalVotes = Object.values(votes).reduce((a, b) => a + b, 0);
  return { leader: sorted[0][0], votes: sorted[0][1], quorum: sorted[0][1] >= majority(totalVotes) };
}

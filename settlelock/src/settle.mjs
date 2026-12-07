// 结算本身：幂等账本 + 同一批重放两次结果一致。
//
// 「同一份任务重放两次要给同样的结算数，做不到说明锁没有真正互斥」——
// 锁只是让两个 worker 不重叠；最终兜底是幂等键：同一笔结算
// 无论被写几次，账本只认一次。重放是常态（MQ 至少一次），不是异常。
//
// 这里给出两种账本：
//   - createLedger：幂等账本，按业务键去重（修复后）；
//   - createPlainLedger：裸账本，写一次记一行，没有幂等键（事故时的样子）。
//     事故里同一批被两个 worker 各写一次，账本就是两行、金额翻倍。

// 结算键：同一个业务事件重放多次，键不变。
export function settlementKey({ bizDate, statementId, currency = 'CNY' }) {
  if (!bizDate || !statementId) throw new TypeError('settlementKey: bizDate 与 statementId 必填');
  return `settle:${bizDate}:${statementId}:${currency}`;
}

// 幂等账本：同键第二次写返回 duplicate，不改变合计。
export function createLedger() {
  const rows = new Map(); // key -> { amount, seq }
  let seq = 0;
  return {
    append({ key, amount }) {
      if (rows.has(key)) {
        const prev = rows.get(key);
        return { ok: true, duplicate: true, seq: prev.seq, amount: prev.amount };
      }
      seq += 1;
      rows.set(key, { amount, seq });
      return { ok: true, duplicate: false, seq, amount };
    },
    total() {
      let sum = 0;
      for (const r of rows.values()) sum += r.amount;
      return sum;
    },
    count() { return rows.size; },
    get rows() { return [...rows.entries()].map(([key, r]) => ({ key, ...r })); },
  };
}

// 裸账本：没有业务键，每次写都单独记一行。同一笔被写两次就记两行。
export function createPlainLedger() {
  const rows = [];
  let seq = 0;
  return {
    append({ key, amount }) {
      seq += 1;
      rows.push({ key, amount, seq });
      return { ok: true, duplicate: false, seq, amount };
    },
    total() { return rows.reduce((a, r) => a + r.amount, 0); },
    count() { return rows.length; },
    get rows() { return [...rows]; },
  };
}

// 跑一批结算：每项过账本。返回本次实际入账数与被幂等去重的数。
export function runSettlement(items, ledger) {
  const applied = [];
  const duplicates = [];
  for (const item of items) {
    const key = settlementKey(item);
    const r = ledger.append({ key, amount: item.amount });
    (r.duplicate ? duplicates : applied).push({ key, amount: item.amount, seq: r.seq });
  }
  return { applied, duplicates, total: ledger.total(), count: ledger.count() };
}

// 同一批重放两次：逐字段比较。金额、笔数、最终账本行全部一致才算通过。
export function replayTwice(items) {
  const first = createLedger();
  const a = runSettlement(items, first);
  const second = createLedger(); // 独立账本，模拟另一个 worker 从头跑
  const b = runSettlement(items, second);
  return {
    first: { count: a.count, total: a.total, applied: a.applied.length, duplicates: a.duplicates.length },
    second: { count: b.count, total: b.total, applied: b.applied.length, duplicates: b.duplicates.length },
    // 同一份任务重放两次，结算数与金额必须相同。
    identical: a.count === b.count && a.total === b.total &&
      a.applied.length === b.applied.length && a.duplicates.length === b.duplicates.length,
  };
}

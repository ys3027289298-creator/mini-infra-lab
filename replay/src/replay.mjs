
// 回放：录制、按序回放、比对、时间缩放
export function record(calls) {
  return calls.map((c, i) => ({ ...c, seq: i + 1 }));
}

// 回放：按序号顺序，不能乱序，否则状态会错
export function next(tape, cursor) {
  if (cursor >= tape.length) return { done: true };
  return { done: false, call: tape[cursor], cursor: cursor + 1 };
}

// 比对：回放的响应和录制的响应要一致，差异要能定位到第几个调用
export function compare(recorded, replayed) {
  for (let i = 0; i < Math.min(recorded.length, replayed.length); i++) {
    if (JSON.stringify(recorded[i]) !== JSON.stringify(replayed[i])) {
      return { same: false, at: i + 1, expect: recorded[i], actual: replayed[i] };
    }
  }
  return { same: recorded.length === replayed.length, at: null };
}

// 时间缩放：回放要快进，缩放倍数由录制时长定出
export function scale(elapsedMs, factor) {
  return Math.max(0, Math.round(elapsedMs * factor));
}

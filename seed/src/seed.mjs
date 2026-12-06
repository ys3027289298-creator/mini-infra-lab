
// 随机种子的组成：种子必须同时包含客户端标识与当前时间，再带上策略版本做域分隔。
// 如果所有客户端用同一个随机种子，或者种子只用标识，重连节奏就会重新同步。

// FNV-1a 32 位字符串哈希：稳定、无依赖，顺序标识也能打散
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// mulberry32：小而稳的确定性伪随机数发生器，同一种子得到同一序列
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 正式种子：策略版本 | 客户端标识 | 当前时间，拼进同一个哈希。
// 标识保证客户端之间互不相同，时间保证同一台设备跨轮重连互不相同，两者缺一不可。
export function deriveSeed(clientId, nowMs, { version = 'v1' } = {}) {
  return fnv1a(`${version}|${String(clientId)}|${Math.floor(nowMs)}`);
}

// 为「某个客户端在某个时刻」构造独立随机流
export function rngFor(clientId, nowMs, opts = {}) {
  return mulberry32(deriveSeed(clientId, nowMs, opts));
}

// 取该随机流的第一个 [0,1) 数
export function randomFor(clientId, nowMs, opts = {}) {
  return rngFor(clientId, nowMs, opts)();
}

// 错误做法对照：种子只含标识。同一台设备每次重连拿到的随机数完全相同，
// 多轮退避之间仍然同步。保留它是为了在测试里锁死这个反例。
export function clientOnlySeed(clientId) {
  return fnv1a(`client:${String(clientId)}`);
}

# ratelimit

限流工具箱：令牌桶、漏桶、滑动窗口（基础原语），以及本次事故链修复的
**多维度同时限（user / ip / endpoint，AND 判据）**、**分布式全局额度分配**
（共享计数 / 动态均分）与**窗口对照核验**。

```bash
node --test                                  # 全仓库自检（545 项全过）
node --test ratelimit/test/                  # 仅本模块（50 项）
node ratelimit/bench/run-ratelimit-bench.mjs # 跑事故场景，写 bench/ratelimit-results.json
npm run ratelimit:report                     # 同上（package.json 脚本）
```

场景引擎 `src/scenario.mjs` 不读墙钟、不发网络、流量用固定种子构造；
`test/bench-conformance.test.mjs` 把 20 项 conformance 全部纳入 `node --test`，
数值断言带 `TOLERANCE = 0.2`（两成容差带）。

## 事故链与三个结论

线上现象：限流上线后正常用户报「请求过于频繁」，刷子仍在跑。同一条链上有
三个独立问题，本模块逐条落成可测行为，核验数字由 `src/scenario.mjs` 一次性
产出（`ratelimit/bench/ratelimit-results.json`）：

| # | 结论 | 旧实现的问题 | 本模块的结论（确定性实测） |
| --- | --- | --- | --- |
| 1 | **计数维度 = 3：user / ip / endpoint，任一超限即拒** | 只按来源 IP 计数；写字楼 120 人共用 2 个出口、校园网 80 人共用 1 个出口，几百人的额度被合并 | 旧纯 IP 策略在同一事故串上 **560 次拒绝全部落在正常用户**（3 个 NAT 出口聚合 300/300/320，阈值 120），刷子经 16 个代理 IP 分散后 **0 拦截**；改为「用户标识为主、IP 仅未登录兜底」后正常 0 误伤，但 48 个轮换账号（每号 12 次 < 每用户 20）**全部绕过**；三维 AND 后正常用户 **0 误伤**，刷子 **496/576 被拦（86.1%）**，全部由 endpoint 维度（`/api/feed` 上限 600，正常基线 520）兜底 |
| 2 | **全局额度要共享计数，或按当前实例数动态均分** | 8 个实例各自计数，且把配置的「全局限 100」当成每实例限额 | 同一饱和串下本地各自计数实放 **800 = 100 × 8（8 倍）**；若再叠加固定窗口边界双放，8 实例最坏实放 **1600 = 100 × 8 × 2**——与事故叙述的「一百…一千六」对齐。共享一个滑动计数 store 后严格封顶 **100**；最大余数法动态均分 N=8 得 13×4 + 12×4 = **100**（单份最大相对误差 4%），扩到 N=16 重算得 7×4 + 6×12 = **100**（最大误差 12%）；把 N=8 的旧份额 13 冻结进配置、扩到 16 实例后实放 **208**（旧错误复现）。229 个 `(G, n)` 扫掠组合最大相对误差 **15.0% ≤ 20%** |
| 3 | **窗口类型选滑动窗口** | 固定窗口简单，但窗口边界两侧各放满一次，边界邻域最坏放过 **2 倍**流量 | 同一组边界双爆发（L=10，W=1000ms，边界 t=1000，两侧各 10 次）：固定窗口放行 **20 = 2×L**；滑动窗口放行 **10 = 1×L**（边界后首批请求因旧时间戳仍在窗内被拒）。结论：多维度计数器用滑动窗口，代价是记录窗口内每次请求的时间戳（内存随流量增长，已在 store 中按过期裁剪） |

**重放确定性**：同一串事故请求在两个独立世界（全新限流器与存储、相同注入
时间戳）各跑一遍，两次拒绝次数都是 **496**，决策序列（含 `rejectedBy`）
`JSON` 深相等；`runRateLimitScenario()` 连跑两次，结论 JSON 字节一致
（bench 产物两次运行 `diff` 无差异）。

## 1. 计数维度：为什么是三个，判据是什么

维度的选择标准不是「能想到多少种 key」，而是**攻击者能轻易更换的标识有
哪些**：批量注册账号成本低（换 user）、代理池廉价（换 IP）、改请求路径
方便（换 endpoint）。只锁任何一个维度都会被对应的轮换绕过，因此三维同时
计数：

```
请求放行  ⇔  ∀ d ∈ {user, ip, endpoint} : count_d(window) < limit_d
请求拒绝  ⇔  ∃ d : count_d(window) ≥ limit_d        # rejectedBy 给出全部违规维度
```

实现为 `createMultiDimensionLimiter` + `createSlidingCounterStore.authorize`：
先对所有维度统一裁剪、判定，**全部未超限才一起写入**；任一维度超限则整请求
拒绝且所有维度都不计数（与本模块既有 `createSlidingWindow`「放行才入窗」
口径一致，也让重放结果确定）。

维度键的解析规则（`resolveRequestDimensions`）：

| 维度 | 已登录请求 | 未登录请求 | 作用 |
| --- | --- | --- | --- |
| `user` | `u:<userId>` | `anon:<ip>`（IP 兜底） | 账号级配额，挡住单账号刷屏；未登录时退化为按出口标识 |
| `ip` | `ip:<sourceIp>` | `ip:<sourceIp>` | 来源级粗粒度 backstop，覆盖未登录与账号池；NAT 场景配额按出口聚合规模放宽（实验取 400，最大正常聚合 320） |
| `endpoint` | `ep:<归一化路径>` | 同左 | 接口级总量保护，挡住「换账号 + 换 IP」的聚合刷接口；路径先去 `?query/#hash` |

关键取舍——**维度多则拦得准但误伤也多**：每个维度的限额必须按该维度键的
真实聚合规模标定。user 维按单人（20/分钟），ip 维按「一个出口背后的组织
规模」（数百），endpoint 维按接口总预算（略高于正常基线 520，取 600）。
事故串里正常用户每个账号最多 5 次、每个 NAT 出口最多 320 次、`/api/feed`
正常基线 520，三道限额都留了余量；刷子的 576 次 feed 把接口桶推过 600，
超出正常基线的部分恰好是 496 次拒绝。

```js
import { createMultiDimensionLimiter } from './src/ratelimit.mjs';

const limiter = createMultiDimensionLimiter({
  windowMs: 60_000,
  dimensions: { user: 20, ip: 400, endpoint: 600 }, // 出现的键即启用的维度
  // store 可注入共享实现（多实例共享计数时传同一个 store）
});
const r = limiter.check(
  { userId: 'u-123', ip: '203.0.113.7', endpoint: '/api/feed?page=2' },
  Date.now(), // 测试/场景里换成注入时钟，判定路径本身不读墙钟
);
if (!r.ok) return rejectResponse(r.violated[0]?.retryAfter ?? 1000); // 429 + Retry-After
```

对照策略只是维度配置不同：`{ ip: 120 }` 复现旧的纯 IP 计数，
`{ user: 20 }` 复现「只按用户」的第一步修复。

## 2. 全局额度分配：八个实例为什么放出八倍

`createGlobalCluster` 把三种分配模式做成可对照的实验台：

- `mode: 'naive'`（事故形态）：每个实例一个本地滑动 store，每实例限额直接
  等于配置的全局值 `G=100`。负载均衡把流量摊到 8 个实例，每个实例都能放满
  100 → 集群每窗口实放 `8 × 100 = 800`。配置写的是「全局 100」，运行时
  语义却是「每实例 100」。
- `mode: 'shared'`（推荐）：8 个实例注入**同一个** `createSlidingCounterStore`，
  全局只有一条 `global` 计数，`G=100` 就是真实上限，饱和流量下实测恰好
  放行 100。生产把内存 store 换成 Redis ZSET（滑动窗口）或 Lua 多键
  check-and-add 即可，`authorize(entries, at)` 的接口形状不变。
- `mode: 'split'`（无共享存储时的替代）：`splitGlobalQuota(G, memberIds)`
  用最大余数法把 G 分成 n 份——先 `floor(G/n)`，余数按实例 id 确定性地
  +1，保证 `Σq = G` 且零头分配可重放。成员变化（扩容/缩容）后调
  `cluster.rebalance(newIds)`，下一个判定即按新份数执行。

```js
import { splitGlobalQuota, createGlobalCluster } from './src/ratelimit.mjs';

splitGlobalQuota(100, ['i0', 'i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7']);
// quotas: i0..i3 = 13, i4..i7 = 12；sum = 100；maxRelError = 0.04

const cluster = createGlobalCluster({ mode: 'split', globalLimit: 100, instanceIds: members8 });
// 扩容到 16 个实例：
cluster.rebalance(members16); // 立即重算为 4×7 + 12×6 = 100
```

**「扩容之后每份配额还是旧的」**是静态均分的典型坑：若在 N=8 时算出份额
（ceil=13）后把 `perInstanceLimit=13` 写死进配置，扩到 N=16 后总额度变成
`16 × 13 = 208`（场景实测），全局额度随实例数线性膨胀。动态重算或共享
计数才能让「配置的 G」始终是全局口径。

取舍：共享计数精确、与实例数无关，但引入存储依赖与一次网络往返（可用
Redis + 本地短窗兜底）；动态均分无额外组件，但有取整零头（两成容差扫掠
证明 G≥5n 时误差 ≤15%）且不感知实例间负载不均（忙实例可能先到配额、
闲实例有余量，可再叠加用量反馈微调）。

## 3. 窗口类型：固定 vs 滑动

| 窗口 | 机制 | 边界行为 | 成本 | 本模块实现 |
| --- | --- | --- | --- | --- |
| 固定窗口 | `floor(t/W)` 分桶计数，桶切换归零 | 边界前后两个桶各放满 L，边界邻域最坏 **2L**（实测 20/10） | 一个计数器，最省 | `createFixedWindowLimiter` |
| 滑动窗口 | 记录窗口内每次请求时间戳，过期裁剪 | 任意长度 W 的滚动区间内 ≤ L（实测边界双爆发只放 10） | 内存随窗口内请求数增长 | `createSlidingWindow`（既有）、`createSlidingCounterStore`（多维/集群共用） |

需要平滑突发（允许瞬时突发、按长期速率补充）的场景仍用文件顶部的
`createTokenBucket`；多维判定与全局配额统一采用滑动窗口，因为它的计数
语义精确、且每个决策只依赖注入的时间戳，天然支持确定性重放。

## 4. 确定性重放与核验

- 所有判定函数的时间来自参数 `at` 或注入的 `now`，判定路径不调用
  `Date.now()`、不使用随机数；`mulberry32(seed)` 只在场景里构造流量。
- `runTrace(limiter, trace)` 返回逐请求决策；同一 trace 传给两个全新
  限流器，`decisions` 与 `rejectReasons` 深相等、拒绝次数相等。
- `src/scenario.mjs` 导出 `runRateLimitScenario()`：20 项 `checks`、
  三个结论的结构化 `conclusions`、`replay` 字段与总 `pass`。
- `bench/run-ratelimit-bench.mjs` 把完整结果写到
  `bench/ratelimit-results.json` 并以退出码反映检查结果；该 JSON 是
  可被外部核验脚本直接读取的「三个数」：
  `conclusions.dimensions.count = 3`、
  `conclusions.globalQuota.naiveLocalEffectiveAllowance = 800`
  （`fixedBoundaryWorstCaseAllowance = 1600`）、
  `conclusions.window.fixedBoundaryBurstFactor = 2 / sliding = 1`。

## 文件与验证

```
ratelimit/
  src/ratelimit.mjs                 # 既有令牌桶/滑动窗/层级/429（保持不变）
                                    # + 三维 AND 限流器、滑动计数 store、
                                    #   固定窗、最大余数均分、集群实验台、runTrace、容差
  src/scenario.mjs                  # 事故链确定性场景：流量构造 + 三实验 + 20 项 conformance
  bench/run-ratelimit-bench.mjs     # CLI：运行场景并写 bench/ratelimit-results.json
  bench/ratelimit-results.json      # 最近一次运行的完整结果（两次运行字节一致）
  test/ratelimit.test.mjs           # 原有 11 项自检（保持通过）
  test/multidim.test.mjs            # 维度解析、AND 语义、NAT 误伤、分窗恢复（11 项）
  test/distributed.test.mjs         # 均分/扫掠、8× 复现、共享封顶、扩容重算、冻结反例（11 项）
  test/window.test.mjs              # 固定边界 2× vs 滑动 1×、store 原子性与裁剪（6 项）
  test/replay.test.mjs              # 同串重放决策/拒绝次数一致、种子确定性（5 项）
  test/bench-conformance.test.mjs   # 场景 20 项检查 + 三结论数值 + 双跑一致性（6 项）
```

一句话总结：**维度按攻击者可轮换的标识取满 user/ip/endpoint 且 AND 放行；
全局额度用共享计数或随实例数动态均分，让配置的 G 始终是全局口径；窗口选
滑动以消除边界两倍突发；整条事故串固定种子、注入时钟，重放两次拒绝次数
与决策序列完全一致。**

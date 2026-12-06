# lease

租约分布式锁工具箱：基础租约原语（获取 / 续期 / 到期 / 抢占 / 释放，
`src/lease.mjs` 与 13 项自检保持不变），以及本次「同一笔订单两小时发两次货」
事故链的完整硬化方案——**TTL 按 p99+余量标定、TTL/3 续约且失败即放弃、
时钟偏差预算与准入、订单/库存两维全局排序的统一加锁入口、fencing 令牌 +
幂等账本册、订单发货端到端确定性场景**。

```bash
node --test                      # 全仓库自检（630 项全过）
node --test lease/test/          # 仅本模块（82 项：原 13 + 新增 69）
node lease/bench/run-lease-bench.mjs   # 跑事故场景，写 bench/lease-results.json
npm run lease:report             # 同上（package.json 脚本）
npm test                         # 等价 node --test
```

场景引擎 `src/scenario.mjs` 不读墙钟、不发网络、不读文件；耗时样本与时钟
误差用固定种子（`SCENARIO_SEED = 20261207`）构造，bench 产物两次运行
md5 一致，两个独立世界的 43 条决策记录 `JSON` 深相等。数值断言统一带
`TOLERANCE = 0.2`（两成容差带），对应题目收尾「租约时长、续约检查、
加锁顺序三者偏差都不能超过两成」。

## 事故链与修复总览

线上现象：同一笔订单 `ORD-20261207-0001`（`SKU-42` × 1）两小时内发了两次，
客户多收一件，仓库账却只出了一次。链路：

```
订单事件(MQ 至少一次，可能重投)
  → 节点 A 获取 order 维度分布式锁（带过期时间的租约，TTL=100ms）
  → A 处理发货管道（实测典型 260ms，> TTL），期间无续约、过程中不再检查
  → t=100 租约到期，锁自动释放（存储侧只在下一次判定时体现）
  → t=130 重放事件落到节点 B，B 抢到锁，从头再处理一遍
  → A 不知道自己已失去锁，t=260 继续写；B t=390 写；两边写入都成功
  → 两张发货单 / 两次扣库 → 客户收到两件
```

场景里用旧实现（`createLease` + 裸账本册）确定性复现：**发货 2 单、
WMS 出库 2 条、库存 10→8、A 丢锁后仍在处理的重叠窗口 130ms**。

链路上有五个独立缺口，本模块逐条落成可测行为，核验数字由
`src/scenario.mjs` 一次产出（`bench/lease-results.json`，11 项检查全过）：

| # | 缺口 | 题目给出的规则 | 本模块的可测结论（确定性实测） |
| --- | --- | --- | --- |
| 1 | TTL 按什么定 | `TTL > p99(处理耗时) + 余量`；用 p99 不用 max（max 可能是卡死请求） | 200 个固定样本（197 常规 90–239ms + 长尾 420/460 + 卡死 9000）：最近秩 **p99=420**，余量 `ceil(420×25%)=105` → **TTL=525**；TTL=100 只覆盖 18/200，TTL=525 覆盖 199/200（唯独不覆盖 9000 卡死值），按 max 定 TTL=9000 虽全覆盖但失效发现要等 9s |
| 2 | 长 TTL 后失效发现变慢 | 续约间隔 = TTL/3，留出两次失败重试余地；**续约失败必须主动放弃，不能继续写**（最关键） | `R=floor(525/3)=175`，退避 `floor(175/4)=43`；脚本化续约三轮（1 正式+2 重试，每轮两把锁共 6 次调用）全失败，A 在 **t=265 abort** 并释放 order+stock 双锁；t=300/305/310 的三个提交写全部被写闸门拒绝（`lease_aborted`），**A 零写入**；重放 B 正常续约 2 次后提交，最终 1 单 |
| 3 | 租约判定依赖各节点时钟 | 时钟偏差要小于 TTL 的很小一部分，比例由可接受重叠概率定；超标节点拒绝参与；定期对同一时间源对时并记录 | 残余误差模型 σ=6ms、重叠预算 `1e-4` → `z=3.8906`、限值 **23.34ms、r=0.04446**（与 5% 工程默认偏差 11%，在两成带内）；蒙特卡洛扫掠 r=0.02 时经验越界率 8.17%，r=0.04446 时 0.0225%，r≥0.05 四万样本 0 越界；集群 6 个健康节点（最大偏差 ≤22ms）全放行，60/200/300ms 三个偏差节点全拒；硬化链路里 +200ms 的 `clock-rogue` 与未对时的 `node-ghost` 在**加锁前**被拒（`clock_skew` / `unsynced`） |
| 4 | 订单维度与库存维度分别加锁，顺序不一致会死锁 | 顺序全局统一，按标识排序后依次加；约定靠自觉不够，要有统一加锁入口自动排序 | 约定 `code-unit-ascending-v1`（键规范化后按 UTF-16 码元升序、去重）；统一入口 `createOrderedLockEntry` 内部排序、失败回滚、逆序释放。AB-BA 对照：不排序时 T1/T2 互等形成环（22 条等待边，`deadlocked=true`）；统一排序后两事务都完成，顺序恒为 `order:O-1 < stock:SKU-42`；60 组随机乱序（含重复键）键集合**违规 0** |
| 5 | 旧节点 ungraceful 地继续写（STW/分区/未检查） | （工程纵深）锁要有代际令牌，资源侧拒绝旧令牌；业务键幂等兜底 | `createFencedLeaseStore` 每次新所有权代际发单调 token；B 持 token 3/4 提交后，A 的旧令牌 1/2 迟到写被 `createFencedLedger` 以 `stale_fence` 拒绝（高水位 3/4）；C 用新代际 token 5/6 重放同一订单，fencing 放行但三道写全部命中幂等键 `duplicate`。最终：**发货单 1、WMS 出库 1、库存 10→9、账本册 3 条入账** |

目标不变量由 `test/shipment-scenario.test.mjs` 与
`test/bench-conformance.test.mjs` 守护：**同一笔订单无论重放多少次、
经历租约过期/续约故障/时钟偏差/乱序加锁/旧写迟到，都只能出一次货。**

## 1. 租约时长：p99 + 余量，而不是最大值

```js
import { buildPipelineSamples, buildLeasePolicy } from './lease/src/scenario.mjs';
import { planLeaseTtl, renewIntervalMs } from './lease/src/policy.mjs';

const plan = planLeaseTtl({ samplesMs: buildPipelineSamples(), marginRatio: 0.25 });
// plan.p99Ms = 420, plan.marginMs = 105, plan.ttlMs = 525
const interval = renewIntervalMs(plan.ttlMs); // 175 = floor(525/3)
```

为什么是 p99 不是 max：样本里那个 `9000ms` 是一个卡死的请求（GC 停顿、
下游挂起、网络黑洞），它不代表正常处理耗时。按 max 定值，租约要到 9s
才到期，节点真挂掉之后故障切换要等 9s——锁的可用性代价不可接受。p99
把 99% 的正常请求（含健康长尾 420/460）包住，再显式加 25% 余量吸收
抖动；剩余 1% 的极端长尾不靠调 TTL 硬扛，而靠下一节的续约与放弃。

覆盖扫掠（`runTtlSweep`，200 样本）：

| 候选 TTL | 覆盖数 | 超标样本 | 说明 |
| --- | --- | --- | --- |
| 100（事故旧值） | 18/200 | 182 | 典型 260ms 管道必然超租约 → 事故形态 |
| 200 | 140/200 | 60 | 仍覆盖不了常规偏慢 |
| 300 | 197/200 | 420, 460, 9000 | 差健康长尾 |
| 420（=p99） | 198/200 | 460, 9000 | 最近秩口径下 p99 本身 |
| **525（=p99+M，采用）** | **199/200** | **9000** | 健康长尾全兜住，只剩卡死值 |
| 9000（=max） | 200/200 | — | 全覆盖但失效发现最慢 9s，不可取 |

取舍写在代码注释和场景对照里：**TTL 长则正常处理被到期打断的概率低、
重叠少，但节点真挂后锁释放慢、故障切换慢；TTL 短则切换快，但处理稍慢
就会被抢锁。** 标定式把 TTL 锚在实测分位上，续约再把「长 TTL 的失效慢」
补上——健康持有者靠续约无限延续（只要它真活着且能续约），死掉的持有者
停止续约，最坏一个 TTL 后释放。

反例（题目点名）：只在获取时检查一次到期，处理过程中不再检查。
`runNaiveIncident` 就是这个反例的可执行复现：A 在 t=0 获取后再没看过
租约，t=100 到期、t=130 被 B 抢占、A 到 t=260 照样写。

## 2. 续约：间隔 TTL/3，失败就放弃（最关键的一条）

```js
import { createFencedLeaseStore } from './lease/src/fence.mjs';
import { createLeaseSession } from './lease/src/session.mjs';

const store = createFencedLeaseStore({ ttlMs: 525 });
const g1 = store.acquire('order:ORD-1', 'node-A', { at: 0 });
const g2 = store.acquire('stock:SKU-42', 'node-A', { at: 0 });
const session = createLeaseSession({
  store,
  leases: [{ key: 'order:ORD-1', token: g1.token }, { key: 'stock:SKU-42', token: g2.token }],
  owner: 'node-A', ttlMs: 525, startAt: 0,
  // renewCall 可注入故障脚本；缺省逐把调 store.renew
});
session.tick(175); // 到第一个续约点：成功则 nextRenewAt=350，过期延到 700
// 每个外部写之前：
const gate = session.guardWrite('shipment');
if (!gate.allowed) return; // aborted/released —— 绝不继续写
```

节奏与重试预算：`R = TTL/3 = 175ms`。一个续约轮次允许 **1 次正式 +
2 次重试**（`RENEW_MAX_ATTEMPTS=3`），重试退避 `R/4 = 43ms`，因此
第 3 次尝试的时刻上界是 `R + 2·(R/4) = 1.5R = TTL/2 < TTL`
（`test/session-renew.test.mjs` 在 5 个 TTL 上扫了这个不等式），
两次失败重试的余地在租约到期前绰绰有余。

**最关键的语义在 `session.mjs` 的状态机里**：续约尝试最终失败（返回
`ok:false`、返回 `expired`、或抛异常）时，会话立即进入 `aborted`：

1. 主动调用 `releaseAll` 释放订单与库存两把锁（释放本身失败也不影响
   结论——停止写入是最高优先级）；
2. 此后 `writeGate()` / `guardWrite()` 一律返回
   `{ allowed:false, reason:'lease_aborted' }`，所有管道写在进账本册
   之前就被拦；
3. 本地时钟发现 `at >= expiresAt` 也会兜底 abort（`lease_expired`）。

很多实现只启动续约定时器却不检查续约结果——续约 RPC 失败后照样埋头写，
等于把事故原封不动保留。场景里 A 的故障脚本让续约连续不可用，实测时间线：

| 虚拟时刻 | 事件 |
| --- | --- |
| 0 | A 经统一入口取得 `order:ORD-1`(token 1) + `stock:SKU-42`(token 2) |
| 150/151 | 时钟偏差节点 `clock-rogue`(+200ms) 与未对时节点 `node-ghost` 在加锁前被拒（`clock_skew` / `unsynced`，见 §3） |
| 175 | A 第 1 次续约尝试失败 `store_unavailable`，排退避 218 |
| 220 | A 第 2 次（重试 1）失败，排退避 263 |
| 265 | A 第 3 次（重试 2）失败 → **abort `renew_failed`，双锁释放** |
| 300/305/310 | A 的 stock / shipment / wms 三个提交写全部 `gated: lease_aborted` |
| 300 | 重放 B（健康节点）取得双锁（token 3/4），输入键顺序故意 stock 在前 |
| 340/350/360 | B 三阶段写全部 `written`：库存 10→9、发货单 1、WMS 账 1 |
| 475 / 650 | B 两次续约成功，过期时间逐次后推 |
| 500/501 | A 的遗留旧令牌写（token 1/2）被 fencing 拒（`stale_fence`，高水位 3/4，见 §5） |
| 750–800 | C 第三次重放，新令牌 5/6，三道写全部命中幂等键 `duplicate` |

「改成续约失败就放弃之后，重叠的窗口消失了」在这个时间线里是字面成立的：
A 在任何提交之前就放弃并释放了锁，B 拿到的是一套干净的锁和一个只写过
一次的账。

## 3. 时钟：偏差比例由重叠概率定，超标节点拒绝参与

租约到期是时间判定，节点时钟不一致会让「我认为没到期 / 你认为到期了」
同时成立。模块 `src/clock.mjs` 提供 `createClockGuard`：

- `recordSync(nodeId, { sourceMs, nodeMs, rttMs })`：所有节点定期与
  **同一个时间源**对时，按 NTP 口径 `offset = nodeMs - sourceMs - rtt/2`
  校正，每节点保留最近 64 条样本，`syncStats` 给均值/标准差/最大绝对偏差；
- `checkNode(nodeId)`：从未对时 → `unsynced`（fail-closed）；
  `maxAbsSkewMs > limitMs` → `clock_skew` 并带回实测偏差与限值；
- 准入接在统一加锁入口的 `admit` 钩子里，**不合格节点在任何锁获取之前
  被拒**，无法进入临界区。

比例不是拍脑袋的 5%，而是从可接受重叠概率反推（`policy.skewLimitForBudget`）：
周期对时校正后残余误差建模为 `X ~ N(0, σ²)`（σ 由对时残差估计，场景取
6ms），要求时钟越界事件概率 `P(|X| > r·TTL) = 2(1-Φ(r·TTL/σ)) ≤
pOverlap`（取 `1e-4`），于是 `r = σ·z(1-pOverlap/2)/TTL`：

```
z = 3.8906 → limit = 23.34ms → r = 0.04446（TTL=525）
```

确定性蒙特卡洛（`measureClockOverlap`，固定种子 Box-Muller，每档 4 万
样本）校验这条尾部曲线：

| r（偏差/TTL） | 界 (ms) | 经验越界率 |
| --- | --- | --- |
| 0.02 | 10.50 | 0.081675 |
| 0.03 | 15.75 | 0.008750 |
| **0.04446（预算反推）** | 23.34 | 0.000225（9/40000，与 1e-4 同量级） |
| 0.05（工程默认） | 26.25 | 0（0/40000） |
| 0.08 / 0.10 / 0.15 / 0.20 | 42 / 52.5 / 78.75 / 105 | 0 |

r 太小（如 2%）意味着大量正常节点的残余偏差都会越线，要么被拒（可用性
损失）要么靠更频繁对时；r 太大则时钟误差吃掉续约/安全余量。预算定比例、
对时记录定个体准入，两件事分开。场景里预算反推值 0.04446 与保守默认
`CLOCK_SKEW_RATIO = 0.05` 的相对偏差 11.1%，落在两成带内
（`test/conformance.test.mjs` 旋钮 3 之外的时钟断言）。

## 4. 锁粒度与全局顺序：统一入口自动排序

我们锁的是**订单维度**（`order:<orderId>`），扣库存是**库存维度**
（`stock:<sku>`）。一个发货事务要同时拿两把锁；若订单服务按
`[order, stock]`、库存服务按 `[stock, order]` 各自加锁，AB-BA 死锁
不可避免。

约定只有一条、写成版本化常量 `LOCK_ORDER_CONVENTION =
'code-unit-ascending-v1'`：键先 `trim` 规范化（不折叠大小写）、去重，
再按 UTF-16 码元升序。但「约定靠自觉不够」，所以所有调用方必须走
`createOrderedLockEntry(store, { admit })`：

```js
const entry = createOrderedLockEntry(store, { admit: (node) => clockGuard.checkNode(node) });
// 调用方完全不用关心顺序：哪怕传 ['stock:SKU-42', 'order:ORD-1']
const h = entry.acquire(['stock:SKU-42', 'order:ORD-1'], 'node-B', { at: 300, nodeId: 'node-B' });
h.orderedKeys; // ['order:ORD-1', 'stock:SKU-42']
h.tokens;      // { 'order:ORD-1': 3, 'stock:SKU-42': 4 }
// ...临界区...
h.release();   // 按逆序释放
```

入口保证：排序在入口内完成；任一锁获取失败时按逆序回滚本次已得锁
（不留半套锁）；`admit` 不通过则一把都不加。`simulateLockContention`
用确定性离散模拟对照两种顺序：

- 不排序：T1 持 `order` 等 `stock`、T2 持 `stock` 等 `order`，等待图
  成环 `[T1→T2, T2→T1]`，12 步后两事务都未完成（`deadlocked=true`，
  22 条等待边）；
- 统一排序：双方都按 `[order, stock]` 申请，T1 先拿全、干活、释放，
  T2 随后拿全，`completed=true`。

另外 60 组固定种子的随机键集合（2–6 键、从 24 个真实形态键池中抽取、
30% 概率重复、随机打乱传入顺序）经统一入口后，实际加锁序列与排序期望
**60/60 完全一致，0 违规**。

## 5. 端到端链路与纵深防御：fencing + 幂等

前四条把「正常链路的重叠窗口」关掉了；还有两种不干净的情况需要最后防线：
持锁进程被暂停/分区后恢复、旧写迟到；以及 MQ 重投本身在新锁代际下重复
到达。`src/shipment.mjs` 把装配收敛成 `createShipmentChain`：

```
beginAttempt(nodeId, orderId, sku)  → admit 时钟准入 → 统一入口排序加双锁
                                     → createLeaseSession（续约+失败放弃+写闸门）
writeStage(attempt, 'stock'|'shipment'|'wms')
                                     → session.guardWrite → fencedLedger.append
                                     → 入账成功才改库存/发货单/WMS 记录
finishAttempt(attempt)               → session.finish 释放
```

`createFencedLedger.append` 的判定顺序是 **fencing 高水位 → 业务幂等键**：

- 每个锁代际一个全局单调 token；账本册按资源记 `highWater`，
  `token < highWater` 的写返回 `stale_fence`（旧持有者的迟到写在存储层
  落不进去）；
- `idemKey`（`deduct:<order>:<sku>`、`ship:<order>`、`wms-out:<order>`）
  唯一，同键第二条返回 `duplicate`——即使它带着更新的合法 token
  （新代际重放）也不会产生第二单、第二次扣库。

注意分工，不夸大任何一层：**TTL 标定 + 续约失败放弃**负责让重叠窗口在
正常与续约故障形态下不发生（A 在提交前退出）；**时钟准入**排除时间判定
不可信的节点；**统一排序**消除跨维死锁；**fencing** 拦住「放弃机制
没覆盖到的 ungraceful 旧写」；**幂等键**是业务不变量的最终兜底
（ exactly-once 效果在「同一订单的发货副作用」这个粒度上成立）。
场景对每层都有独立对照运行（`runNaiveIncident` / `runTtlOnlyTailWorld`
/ `runHardenedWorld` / 各实验），不是只跑一条 happy path。

## 取舍与另一条路线

- **租约长短**：长 TTL 重叠少、但失效发现慢；短 TTL 切换快、但处理稍慢
  就被抢。本方案用 p99+余量锚定 TTL，再用 TTL/3 续约把两者解耦——
  活着且能续约的持有者不受 TTL 上限影响，死掉的持有者最多一个 TTL 被
  接管。续约失败即放弃是这套设计能成立的前提，缺了它续约反而会制造
  「以为自己还持锁」的假象。
- **另一条路：单点串行 / 一致性路由**。把同一订单（或同一类请求）按
  标识哈希路由到固定节点（本仓库 `affinity` / `hashring` / `route`
  模块是相关原语），该订单的发货在节点内串行，天然没有跨节点锁重叠。
  代价：① 热点——大单量订单/热门 SKU 压在一个节点，需要按
  `orderId` 而非粗粒度路由并配合再均衡（`hashring` 的虚拟节点/迁移）；
  ② 可用性——路由目标节点宕机后，该订单要等路由重新分配与队列重放，
  故障域集中；③ 实现复杂度在路由表、扩缩容迁移、节点身份与在途请求
  接管。租约锁路线是「多节点对等 + 存储侧仲裁」，可用性随节点数扩展，
  复杂度集中在租约/时钟/顺序/令牌这套协议；两条路也可以叠加（路由减少
  锁竞争，锁与幂等兜底路由失效）。本模块选择把锁路线做到可证伪、可测。

## 三个盯住参数的两成 conformance

`test/conformance.test.mjs` 把题目最后一句落成断言（`TOLERANCE=0.2`）：

| 盯住项 | 规范值 | 实现实测 | 核验 |
| --- | --- | --- | --- |
| 租约时长 | `TTL = p99 + M`，M≈0.25·p99 | p99=420、M=105、TTL=525；`TTL/p99=1.238`，对 1.25 设计点偏差 0.9% | 精确等于标定式 + 两成带；旧值 100 对 525 偏差 81% 被判定不合格 |
| 续约检查 | 间隔 `= TTL/3`；失败必放弃 | 175/525 = 0.3333（偏差 0）；退避预算 `175+2×43=261<525`；故障轮 A  aborted 且 3 写全拒 | 比例扫掠 TTL∈[60,100000] 全部在两成带；行为由场景断言 |
| 加锁顺序 | 全局按标识升序，统一入口 | 60 组乱序键 0 违规（合规率 100%）；AB-BA 旧序死锁、统一序完成 | 二进制约定 0 违规，远优于两成偏差上限 |
| （时钟，附加） | r 由重叠预算定，默认 ≤5% | 预算反推 r=0.04446，对 0.05 偏差 11.1% | `withinTolerance` 通过；超标节点拒绝 |

## 文件地图

```
lease/
  README.md                          本文档
  package 脚本在仓库根 package.json（test / lease:report）
  src/
    lease.mjs                        原有基础租约（未改行为，13 项旧测试全保留）
    policy.mjs                       三旋钮常量 + p99/TTL 标定 + 续约间隔/退避
                                     + 正态分位/时钟比例反推 + 确定性蒙特卡洛
    clock.mjs                        对时记录、偏差统计、fail-closed 准入
    fence.mjs                        带 token 的 fenced 租约存储 + fencing+幂等账本册
                                     + 旧实现裸账本册对照
    ordering.mjs                     键规范化/排序约定 + 统一加锁入口 + AB-BA 模拟
    session.mjs                      持锁会话状态机：续约重试、失败 abort、写闸门
    shipment.mjs                    订单→发货链路装配（时钟准入/排序双锁/闸门/账）
    scenario.mjs                     确定性事故场景 + 全部检查 + 两遍重放确定性
  test/
    lease.test.mjs                   原有 13 项（未改）
    policy.test.mjs                  15 项：公式/分位/容差/时钟标定/PRNG
    fence.test.mjs                   13 项：令牌代际/ stale_fence / duplicate
    ordering.test.mjs                9 项：排序/回滚/准入/AB-BA 模拟
    session-renew.test.mjs           10 项：续约成功/抖动重试/全败放弃/到期兜底
    clockskew.test.mjs               7 项：对时校正/准入/预算比例/样本上限
    shipment-scenario.test.mjs       7 项：headline 不变量/时间线/确定性/JSON 契约
    conformance.test.mjs             5 项：三旋钮两成带 + 零外部依赖扫描
    bench-conformance.test.mjs        3 项：bench 检查纳入 node --test
  bench/
    run-lease-bench.mjs              核验 CLI（退出码反映检查是否全过）
    lease-results.json               最近一次确定性运行的完整产物（可复现）
```

零外部依赖：`src/` 全部 import 仅来自 `node:` 内置模块与本目录文件
（`conformance.test.mjs` 自动扫描守护），Node 18 即可运行。

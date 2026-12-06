# affinity

购物车会话亲和：用户标识 → 节点的路由、一致性哈希、读写同路由、缓存层级与扩容平滑度对照。

自检：`node --test affinity/test/affinity.test.mjs`（全仓 `node --test` 共 584 项全过）。
对照计算入口：`node affinity/bench/cart-compare.mjs`（退出码 0 表示三条误差线与重放校验全过，并刷新 `artifacts/cart-comparison.json`、`artifacts/cart-decision.md`）。

## 事故与复现

一次扩容 +2 节点后，`hash(uid) % N` 的模数变化，绝大多数用户被重新映射到没有本地购物车副本的节点，购物车大面积变空，约两小时后随预热/回源恢复。

本模块用固定种子（`CART_SEED=20261207`）的确定性模型复现这条链：

- 取模路由 20→22：50000 个键实测换落点 **91.0%**（与「几乎所有用户」一致；题面下界 `1-20/22=9.1%` 只是下界）。
- 取模 + 节点本地内存仿真：扩容后 30 分钟空车读峰值 **79.4%**，末次空读距扩容 **1.97h**（对应题面观测的近两小时）。

## 两条候选路线（各算一次延迟与扩容平滑度）

| 路线 | 实现 | 优势 | 致命前提 |
|---|---|---|---|
| `ch-local` | FNV-1a 一致性哈希环（1024 虚拟节点/物理节点）+ 节点本地内存，写穿数据库 | 读路径 p95 **0.35ms**，最快 | 成员稳定；弹性伸缩一天数次时每次换环都让被迁用户的本地副本失效 |
| `shared-ttl-cache` | 全量共享数据库 + 前置只读 TTL 缓存（写后失效），读写共用同一个环路由 | 伸缩只造成缓存 miss 回源，**全天 0 次空车**；读 p95 **7.10ms**（SLA 20ms 内） | 延迟高于本地内存 |

一天的伸缩日程（`createTopologySchedule`）：1h `20→22`（事故）、5h `22→24`、9h `24→21`、14h `21→25`、20h `25→23`。

## 三条验收线（误差均 ≤ 两成）

`runComparison()` 输出 `gates`，bench 与测试都按同一阈值 `STALENESS_BUDGET=0.2` 判定：

1. **路由的算法** — 每个伸缩事件用 50000 键实测 CH 影响面，对照理论式：
   扩容 `受影响比例 ≈ 新增节点 / 扩容后总数`；缩容 `≈ 移除节点 / 缩容前总数`。
   实测五个事件相对误差最大 **11.1%**（`e_incident`：8.1% vs 9.1%），全部 PASS。
   虚拟节点数取 1024 是为了让环上分布足够均匀（事故环最大节点占比 5.97%，理想 1/22=4.55%；160 副本时偏差可超过 20%）。
2. **缓存的层级** — TTL 由购物车修改频率标定。设修改为泊松速率 `m`、允许窗口内发生修改的概率上界 `eps=0.2`：
   `TTL = -ln(1-eps) / m`。请求串实测每用户日修改 3.584 次，得 `TTL≈1.49h`。
   TTL 只读缓存命中率实测 **68.8%**，TTL 更新模型理论值 `λr·TTL/(1+λr·TTL)=69.4%`，相对误差 **0.9%**，PASS。
3. **读写的一致** — 读写必须调用同一个路由函数（`cartRoute`/`routeWorkload` 同一环）。3499 个「写后该用户首次读」配对，统一路由不一致率 **0%**；
   对照「读走 CH、写走另一套 h*31 取模」的旧实现，不一致率 **96.2%**（即题面的写完立刻读读不到）。

**重放**：同一串 40000 请求跑两次，落点序列逐条相同（`identical=true, mismatches=0`，`landingHash=0x87248e52`）；`runComparison()` 两次调用的完整 JSON 也逐字节相等。

## 指标怎么算的（不是拍脑袋）

- **延迟**：按请求实际穿过的层逐段累加的记账模型，常数集中在 `CART_COST_MS`（routeHop 0.30、localMem 0.05、sharedCache 0.80、dbRead 6.0、dbWrite 9.0、cacheInvalidate 0.80，单位 ms），每个请求只记一个端到端样本，再出 mean/p50/p95/p99，并拆读/写路径。
- **平滑度**：逐请求状态机仿真。本地路线维护「购物车副本在哪个节点」；拓扑切换时旧预热计划作废、按新环重新对账，被迁用户按 `fnv('warm:'+user)` 错峰在 2h 窗口内预热（窗口按事故恢复时长标定）。统计全程空车读、每个事件前 30 分钟的早期空车峰值、末次空读偏移。共享路线权威库每用户始终有车，缓存 miss 只回源，故空车恒为 0。
- **决策** `decideWinner`：先过可用性硬门槛（`emptyReads===0` 且扩容后 30 分钟空车峰值 ≤ 1%、p95 ≤ 20ms），过门路线取 p95 更低者。 canonical 结果下 `ch-local` 因 469 次空车、峰值 7.5% 被否决，`shared-ttl-cache` 入选；合成用例验证两条都过门时快的本地路线会胜出、更快但有空车时仍被否决——规则没有写死结论。

## 结论

按「延迟 + 扩容平滑度」两个指标选 **全量共享存储 + 前置只读 TTL 缓存，且读写共用同一套路由**：

- 弹性伸缩由定时任务一天触发多次、客户端会话不断，一致性哈希只保证「影响面小」，保证不了本地副本存在；本地缓存路线在每次伸缩后都有 4%–8% 的早期空车，重复发生即 repeated incident。
- 共享存储把状态与节点拓扑解耦；只读缓存把 6ms 级数据库读降到 1.1ms 级缓存命中，TTL 用修改频率 + 两成陈旧预算反解，写后失效保证写后读可见。
- 测试必须覆盖**扩容本身**（拓扑日程 + 重放），而不只是扩容前压测——本模块的 bench 就是这个回归入口。

## API 一览

- 既有亲和 API（语义不变）：`pick`（旧 h*31 取模基线）、`stablePick`、`fallback`、`sticky`。
- 哈希/环：`fnv1a32`、`mulberry32`、`createCartRing`、`ringRoute`、`cartRoute`、`modRouteKey`。
- 拓扑与影响面：`createTopologySchedule`、`phaseAt`、`measureRingImpact`、`measureModImpact`。
- 负载与缓存：`generateWorkload`、`estimateRates`、`ttlFromModRate`、`expectedTtlHitRatio`、`probeTtlCache`。
- 一致性与仿真：`probeReadWriteRouting`、`routeWorkload`、`landingHash`、`simulateLocalCache`、`simulateSharedCache`、`decideWinner`、`runComparison`。

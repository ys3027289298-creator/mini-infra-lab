# reshard

缓存扩容（8 台 -> 12 台）重分布的完整演练模块。事故链路是：取模定位的模数从 8 变成 12，
余数空间整体重排，约三分之二的键换落点，而新落点上没有副本，请求全部穿透数据库
（题面观测：读请求十分钟涨 6 倍，扩容第一分钟命中率 98% -> 11%）。

本模块把题面的四条修复线全部落成**确定性可回放的代码 + 验收**：

1. **落点算法**：取模（旧）对照一致性哈希环 + 虚拟节点（新）；环弧占比给出迁移比例的
   解析预测，键集回放给出实测，两者误差 ≤ 2%。一致性路线按 `8→9→10→11→12` 逐节点
   分批加，每步单批受影响比例最大 **11.2% < 20%**。
2. **热点搬运**：频次只取最近一个统计窗（`SlidingFrequencyWindow` / Zipf 频次模型），
   按累计覆盖 95% 选出 318 个热点键，切换前先搬到新落点；观察窗穿透从 60382 降到 8239
   （**7.33 倍**）。
3. **批次划分**：批数不由拍脑袋定，而由“每批能容忍的穿透量”预算贪心装填；预算 800 事件
   切出 **11 批**，预测峰值 800 / 回放实测峰值 801（误差 0.1%），分批峰值只占一次性
   穿透总量的 **1.3%**，峰值被摊平。
4. **节点容量**：虚拟节点数由 12 节点环上的负载方差曲线选出（最小达标 v=192），
   选定后各节点负载差 `spread=(max-min)/mean = 16.0% ≤ 20%`（CV=0.053）；
   v=1 时 spread 高达 323%。

外加题面要求的**两条路线对照**：一致性哈希 vs 预分片 + 映射表，各算一次迁移量与维护
成本，按两个指标加权选型（结论：本场景选一致性哈希；迁移量两者同量级，维护成本
90 vs 380 分，权重敏感性 0.1–0.9 全部选 CH）。

## 跑自检与演示

```bash
node --test reshard/                 # 31 个用例：21 个原语单测 + 10 个验收/lab 用例
npm test                             # 全仓 710 个用例（含本模块）
node reshard/demo.mjs                # 确定性事故重演 + 完整验收报告；验收失败退出码非 0
node reshard/demo.mjs --json         # 只输出机器可读报告
npm run reshard:demo                 # 同上
```

`demo.mjs` 跑完会把同一份报告写到 `artifacts/reshard-report.json`
（`{ ok, checks, report }`）。报告里所有数字由固定参数生成，没有 `Math.random`、不读墙钟；
`runAcceptance()` 内部把整份 `runLab()` 跑两遍做 `deepEqual`，并要求同一批键两次落点
指纹相同。

## 验收对照（`runAcceptance()` 逐项判定）

| 题面盯住的点 | 规划值 | 回放实测 | 误差/结果 | 判定 |
|---|---|---|---|---|
| 落点算法 · 取模 8→12 受影响比例 | 66.67%（lcm(8,12)=24 余数枚举，16/24 变） | 66.79%（13357/20000 键） | 0.18% | ✓ |
| 落点算法 · CH 逐步扩容 4 步 | 环弧占比 11.1/9.7/9.5/7.9% | 11.2/9.5/9.6/8.0% | 最大 1.8%（限 20%） | ✓ |
| 落点算法 · 单步 blast | — | 最大 11.2% | 全部 < 20% | ✓ |
| 热点搬运 · 迁移键中热点流量占比 | 86.39%（统计窗频次） | 86.36%（下一窗回放） | 0.04%（限 20%） | ✓ |
| 热点搬运 · 预搬削峰 | CH 一次性无预热 60382 穿透 | CH+预搬 8239 | 消除 52143，×7.33 | ✓ |
| 批次划分 · 峰值穿透 | 800（预算装填峰值） | 801（逐批回放峰值） | 0.13%（限 20%） | ✓ |
| 批次划分 · 批数 | 预算 800 / 冷权重 8238 → 11 批 | 11 批，逐批 799–801 | 每批误差 ≤0.1% | ✓ |
| 虚拟节点均衡 | 方差扫候选，选最小达标 v=192 | spread 16.0%、CV 0.053 | ≤ 20% | ✓ |
| 重放确定性 | 同一批键两次落点 | 指纹 `235ce695`=`235ce695`；整报告双跑 deepEqual | 一致 | ✓ |
| 两路线选型 | 迁移 34.2% vs 33.0%；维护 90 vs 380 | 加权总分 CH 0.986 / 表 0.542 | 选 consistency | ✓ |

> 关于“改成一致性之后受影响降到两成以下”的口径：一次性把 8 节点环换成 12 节点环，
> 新增 4 个节点按环段所有权合计约 34% 的键会换主（这是一致性哈希的结构性事实，
> 映射表重平衡同理为 33% 槽位）。题面的修复不是“一次性换环”，而是**环上逐节点分批
> 加 + 每批观察**：每次只新增一个节点，该节点只接管新环上自己的弧段（约 1/(n+1)），
> 所以每一切换步的受影响比例落在 8%–11.2%，稳定低于两成；跨全程累计触及的键约 1/3，
> 但任意一个切换窗口内的 blast radius 都被批次预算压在两成以内，再叠加热点预搬，
> 实际穿透峰值只剩一次性方案的 1.3%。

## 关键设计

### 哈希：为什么默认用 `hash32` 而不是裸 FNV-1a

`fnv1a` 是仓库 `hashring` 模块用过的确定性哈希，但它对 `cache-0#vn0…vn511` 这种
“长公共前缀 + 短后缀”的结构化虚拟节点键雪崩不足：同一节点的虚拟节点会聚成窄带
（实测裸 FNV 下 v=512 时各节点负载差仍有 40%+，方差不随 v 收敛）。`hash32` 在
FNV 之后接 Murmur3 `fmix32` 雪崩收尾，虚拟节点才真正散开（v=128 时弧段差降到
~22%，v=192 时负载 spread 16%）。所有落点函数默认 `hash = hash32`，也可注入
任意确定性哈希；**确定性只要求同输入同输出，不依赖具体哈希**。

### 三件事的“规划 vs 实测”误差怎么来的

- **落点算法**：规划值 `nodeArcShare(newRing, 新增节点)` 只由环上各点哈希间距决定，
  不看键集；实测值是对 20000 个 `key-i` 逐键路由后 `diffPlacements` 的比例。
  两者的差来自键样本抽样，20000 键下误差 ≤ 2%。
- **热点搬运**：规划用统计窗频次算“迁移键里热点占多少流量”；实测把同一批键放进
  带确定性漂移（`driftFrequency`，每键系数由 `hash32('window-drift:'+key)` 决定，
  ±8%）的下一观察窗磁带，逐事件计数。误差来自两个时间窗的波动，实测 0.04%。
- **批次划分**：规划按 `1 + 统计窗频次`（首访底噪 + 重复访问）做预算装填；
  实测用 `1 + 漂移后频次` 生成的分层磁带逐批计数。每批预测都不超过预算，
  实测峰值 801 对预测 800，误差 0.13%。

穿透记账口径在代码注释里写明：切换观察窗内，未预热/未完成本批迁移的冷键，其每次
访问都计一次穿透——对应事故现场“DB 已被打满、回填跟不上”的饱和窗口；常规
cache-aside 回填语义另由 `LRUCache` / `replayCache` 原语提供并单测覆盖。

### 批次算法（`planBatches`）

迁移键按观察窗权重降序（热点优先）、同频按键名字典序（确定性）；逐键贪心装入当前批，
再加入会超过 `budget`（每批允许的穿透事件数）就封批，`maxBatchKeys` 是兜底闸。
预热键（切换前已搬好的热点）权重记 0、不占预算。预算由 DB 容忍的每窗读上限导出，
因此批数是预算的函数，而不是固定拍一个数。

### 虚拟节点选型（`planVirtualNodes`）

扫候选 `v ∈ {1,2,4,…,512}`，对每个 v 建环、在键集上计各节点负载，算总体方差 / CV /
`spread=(max-min)/mean`；选满足 `spread ≤ 0.2` 的最小 v（够用即可，环构建与路由成本
随 v 线性增长）。曲线原样放进报告 `balance.curve`，可审计“数量由方差定出”。

### 两条路线对照（`comparePlacementStrategies` 逻辑在 lab + `chooseByTwoMetrics`）

| 指标（8→12，20000 键） | 一致性哈希 + vnodes | 预分片 1024 槽 + 映射表 |
|---|---|---|
| 迁移键（键级实测） | 6830（34.15%） | 6592（32.96%） |
| 结构迁移量 | 加 4 节点环段合计 33.9% | 最小改动重平衡改派 340/1024 槽（33.2%，全部旧节点→新节点） |
| 单步 blast 控制 | 环天然按 `1/(n+1)` 切，逐加最大 11.2% | 靠显式槽批次，可控但要自己建迁移工具 |
| 维护成本（透明账，分） | **90**：哈希契约摊销 12 + 环规划 30 + 切换校验 30 + 复杂度折算 18；无表发布/一致性项 | **380**：落点简单 10 + 表发布订阅 45 + 版本应用校验 30 + 340 条表项核对 170 + 槽数预判 25 + 迁移工具 40 + 表版本错路由风险 60 |
| 归一总分（权重 迁移0.4/维护0.6） | **0.986** | 0.542 |

两条路的**总迁移量其实同量级**（8→12 都是 +50% 容量，均衡重分布都要动约 1/3 键/槽），
真正的差别在运维形态：CH 不用维护映射表、扩容影响面由环自动给出且天然小步；代价是
所有访问方必须实现同一套哈希/vnode 约定、环与 v 数要按方差调（“实现复杂”）。
映射表路线落点最简单（`hash(key)%S` 查表）、迁移完全可控可审计，但要管一张表：
存储/发布/各端原子应用版本/表项核对/固定槽数 S 的未来容量预判/版本不一致的错路由风险。
`weightSensitivity` 显示迁移权重从 0.1 扫到 0.9 选型都是 CH——因为迁移量差距在 20%
以内，而维护成本差 4 倍以上。本仓客户端同构、扩容频繁、要求无映射状态的确定性落点，
故采纳 CH，并以热点预搬 + 预算分批把穿透峰值压平。

**反例**：只在低峰期扩容（`lowPeakOnly` 策略）不改变落点算法，取模换模数仍有 66.7%
键换落点；低峰只降低当时流量绝对值，下一个高峰/下一次换模数事故原样重演——
时机选择不能替代分布设计。

## API（`reshard/src/reshard.mjs`）

```js
// 哈希与误差
hash32 / fnv1a / withinTolerance(pred, actual, tol=0.2) / relError(pred, actual)
// 落点
moduloPlacement(key, nodes)                       // 旧：h % nodes.length
moduloChangePrediction(oldN, newN)                // lcm 枚举的解析受影响比例
createRing(nodes, { virtualNodes, hash })         // 有序环（确定性 tie-break）
ringLookup(ring, h) / ringPlace(ring, key)
ringArcLengths(ring) / nodeArcShare(ring, node) / allNodeArcShares(ring, nodes)
placementMap(keys, placer) / diffPlacements(oldMap, newMap)
replayPlacementTwice(keys, placerFactory)         // 同批两次落点一致性
// 均衡
countLoads(ring, keys) / loadStats(loads)          // variance/cv/spread/maxDev
planVirtualNodes(keys, nodes, { maxSpread, candidates })
// 热点
frequencyCounts(tape) / class SlidingFrequencyWindow
makeZipfFrequency(n, { baseline, scale, exponent })
selectHotKeys(freq, { topK | coverage | minCount }) / hotCoverage(hot, freq)
buildStratifiedTape(freq) / driftFrequency(freq, { minFactor, maxFactor, ratio })
// 批次
planBatches(moved, freq, { warmKeys, budget, maxBatchKeys, windowRatio })
measureBatchPenetration(batches, tape, warmKeys)
// 缓存原语
class LRUCache / replayCache(tape, routing, caches)
// 映射表对照
slotOf(key, S) / buildMappingTable(nodes, S) / tablePlacement(tableObj, key)
rebalanceTableMinMove(oldTableObj, oldNodes, newNodes, S) / tableKeyDiff(keys, old, next)
// 选型
maintenanceCost(strategy, { movedSlotCount }) / chooseByTwoMetrics(rows, weights) / weightSensitivity(rows)
```

`reshard/src/reshard-lab.mjs` 提供 `LAB_CONFIG`、`runLab(cfg?)`（纯 JSON 报告）、
`runAcceptance(cfg?)`（`{ ok, checks, report }`，双跑确定性校验）、`formatReport(acc)`。

## 文件

- `src/reshard.mjs` — 全部机制原语（纯函数、零依赖、Node 18）。
- `src/reshard-lab.mjs` — 确定性事故复盘、规划/实测误差校验、`runAcceptance`、中文报告。
- `demo.mjs` — 命令行演示与验收入口（退出码反映验收），写 `artifacts/reshard-report.json`。
- `test/reshard.test.mjs` — 21 个原语/不变量用例。
- `test/reshard-lab.test.mjs` — 10 个端到端验收/确定性/对照/反例用例。

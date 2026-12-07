# deadline

截止时间（deadline）传播链路模块。处理一次真实故障暴露的四个缺口：

1. **时间怎么往下扣**：上游配 10s、中间层配 30s、最下层配 60s，超时各自配在数据库配置表里、各配各的，加起来 100s。入口第 10s 返回超时、用户离开后，下游还在算 40s，后面的计算全部白占资源。修复方式是让请求携带**绝对截止点**从入口一路下传：下层超时不能超过上层剩余时间；中间层把序列化、鉴权、查缓存的实测耗时（取 p95）加 15% 余量从剩余时间里扣掉，再把更早的截止点传给下游。
2. **取消信号发不发**：中间层并行调三个下游时，截止点到了而三个都没回来，必须立刻向全部分支发送取消信号并清除底层等待，不能只在等待侧不再 await。
3. **缓存路径受不受约束**：缓存命中不花计算时间，但慢缓存本身可能超过剩余时间；读缓存前查截止点，读取过程中用信号竞速，慢缓存及时退回。
4. **剩多少就不重试**：重试消耗剩余时间；剩余时间低于一次调用的典型耗时（可加退避时长）时重试是负收益，直接跳过。

最后用灰度分桶让新旧两套链路同时跑一段时间，按请求标识确定性分流，用同一套浪费/取消/重试指标对照，达标后再全量。

## 事故数字（`node deadline/demo.mjs` 可重演）

| 量 | 旧链路 | 新链路 |
| --- | --- | --- |
| 三层固定超时 | entry 10000 / middle 30000 / bottom 60000ms，合计 100000ms | 固定值保留为各层上限兜底 |
| 入口截止点 | 10000ms（各层互不知道） | D0 = 10000ms |
| 中间开销扣减 | 不扣 | 实测 200ms × 1.15 = **230ms** |
| 下传下游截止点 | 各层自己的 30000/60000ms | **9770ms（绝对时刻）** |
| 三个并行下游（各需 40000ms） | 全部算到 40000ms | 9770ms 同时全部取消 |
| 取消信号 | **0 个** | **3 个**（每个分支一个，带原因） |
| 用户离开（t=10000）后的白算 | 3 × (40000−10000) = **90000ms** | **0ms**（9770 < 10000 已停） |
| 重试门（剩 1000ms / 典型 40000ms） | 照样重试，大概率再超时 | `insufficient_remaining`，不重试 |
| 慢缓存（读 500ms / 剩 300ms） | 陪缓存等完 | `cache_deadline` 并取消读 |
| 灰度 120 请求 50% 分流 | 旧泳道白算 = 旧样本数 × 90000 | 新泳道白算 = 0，判定 `promote` |

## 跑自检与演示

```bash
node --test deadline/          # 本模块全部测试（原有用例 + 传播/取消/缓存/重试/灰度/验收）
node deadline/demo.mjs         # 事故重演 + 真实定时器取消/缓存/重试试证 + 17 项验收，失败退出码非 0
npm test                       # 仓库全量测试（node --test 递归发现所有模块）
```

`demo.mjs` 里的真实异步实证只用几十毫秒级定时器：3 个 400ms 在途调用对 60ms 截止点，约 70ms 全部取消并清除定时器；200ms 慢缓存对 60ms 截止点被取消；80ms 预算下典型耗时 1000ms 的重试只发一次调用即被时间门拦下。

## 文件与 API

| 文件 | 导出 | 职责 |
| --- | --- | --- |
| `src/deadline.mjs` | `remaining` `propagate` `downstreamTimeout` `tooLate`（原有，行为不变）+ 再导出下面全部 | 既有截止点原语与统一出口 |
| `src/overhead.mjs` | `summarizeMeasurements` `overheadAllowance` `deadlineFromBudget` `budgetFromDeadline` `propagateWithOverhead` `clampTimeoutToRemaining` `DEFAULT_MARGIN_RATIO` | 实测开销汇总、15% 余量扣减、绝对截止点换算、超时夹紧 |
| `src/signal.mjs` | `createSignal` `createScope` `cancelSignals` `DeadlineAbortError` `isAbortError` | 可广播取消信号、父→子作用域广播、幂等取消 |
| `src/fanout.mjs` | `simulateFanout` `runParallelWithDeadline` `timedTask` | 并行扇出的虚拟时间推演（精确数字）与真实定时器取消执行器 |
| `src/cache-gate.mjs` | `cacheGateBeforeRead` `simulateCacheRead` `createSlowCache` `readCacheWithDeadline` | 缓存路径截止点前置检查、慢缓存竞速取消 |
| `src/retry-gate.mjs` | `minRemainingForRetry` `canRetryByRemaining` `retryDecision` `runWithRetry` | 重试最小剩余时间门与带截止点的重试循环 |
| `src/config-table.mjs` | `createConfigTable` `oldStackView` `boundLayerTimeout` `STORY_LAYERS` | 数据库配置表模型、10/30/60 分层视图、剩余夹紧 |
| `src/gray.mjs` | `createGrayRouter` `stableBucket` `splitByLane` `summarizeLane` `rolloutDecision` `runGrayExperiment` `runGrayExperimentAsync` | 确定性灰度分桶、双泳道指标、全量判定 |
| `src/scenario.mjs` | `runAcceptance` `replayOldChain` `replayNewChain` `replaySlowCacheCase` `replayBottomOnlyShrink` `replayGrayRollout` `STORY` | 完整事故重演、“只调小最下层超时”反例与 17 项统一验收清单 |
| `src/index.mjs` | 同上（`export * from './deadline.mjs'`） | 包入口 |

导入方式（任选其一）：

```js
import { runAcceptance, propagateWithOverhead } from './src/deadline.mjs';
import { runAcceptance } from './src/index.mjs';
import { simulateFanout } from './src/fanout.mjs';
```

## 关键设计取舍

- **传绝对截止点，不传剩余毫秒预算**：截止点是一个时间点，每层只做 `deadline - now` 比较；传预算则每层都要自己减已经花掉的时间，换算次数越多漂移和遗漏越多。
- **扣减额按实测 p95 × (1 + 15%)**：余量比例和实测耗时都做成参数，由各中间层自己的测量数据决定，不写死。
- **取消必须发到下游**：`simulateFanout` 让每个脚本化分支订阅同一个 `createSignal`，取消事件带目标与原因；`runParallelWithDeadline`/`timedTask` 在信号触发时 `clearTimeout` 并以 `DeadlineAbortError` 失败，真实停止在途工作。
- **旧的固定超时不删除，降级为兜底上限**：`clampTimeoutToRemaining` 与 `boundLayerTimeout` 保证配置值再大也被父链路剩余夹住；灰度期新旧链路按请求哈希共存，`rolloutDecision` 要求新泳道零白算、样本足量、失败率不超阈值，且旧对照组确实复现浪费才允许全量。
- **反例对照保留在代码里**：`replayOldChain`/`simulateFanout({ cancelOnDeadline: false })` 专门复现“只把最下层超时调小、中间层照样等自己超时、上游放弃后下游继续算”的错误改法。

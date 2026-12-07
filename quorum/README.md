# quorum

`node --test` 跑自检。

一条变更记录把集群规模从 5 改成 7，阈值没动，还是 3。阈值就是多数派，算式是
`floor(规模/2) + 1`：5 得 3，7 得 4。7 节点仍写 3，等于任意 3 个节点活着就能选出主，
两个机房各出 3 个节点就能各选一个主——一次机房故障就能出双主。

这条变更带出三个问题，第三个最隐蔽，要等下一次扩容才发作：

| 问题 | 表现 | 本模块的处置 |
|---|---|---|
| **阈值写死** | 7 节点、3 票就算多数派，任一机房故障都可能双主 | `majority` 由规模派生；`elect` / `electUnder` 用派生阈值判票；`thresholdPlan` 把「写死」与「派生」各算一次 |
| **仲裁位置不当** | 仲裁在第三机房，到两个主机房往返都超 20ms，票到得慢，选举被拖到超时又重选，反复几轮就是长时间无主 | `arbiterPlacement` 按「往返 < 心跳间隔的 1/3」判定；`partitionElection` 把双主与长时间无主两种结局都复现出来 |
| **字段分在两处** | 规模在一张配置表，阈值在另一张，改一张不会提醒另一张 | `loadClusterConfig` 把两张表合成一份并做一致性检查，`bootCluster` 不通过就拒绝启动；`createConfigCache` 处理运行时两条刷新路径不同步 |

## 阈值：写死 vs 派生，各算一次

| 规模 | 多数派 | 写死 3 是否成立 | 派生 |
|---|---|---|---|
| 3 | 2 | 否 | 2 |
| 4 | 3 | 是 | 3 |
| 5 | 3 | 是 | 3 |
| 6 | 4 | 否 | 4 |
| 7 | 4 | **否** | 4 |
| 9 | 5 | 否 | 5 |

`thresholdPlan({ sizes, pinned })` 返回每一行的对照与 `failingSizes`。写死省一次取整，
前提是规模固定；一旦扩容这个前提就不成立。派生多一步取整，奇数偶数规模都对，规模一变阈值自动跟着变。
默认参数就是这次变更的现场：`sizes=[5,7]`、`pinned=3`，`failingSizes=[7]`。

### 配置校验的算式

`loadClusterConfig` 同时接受两张表：`cluster`（规模、节点列表、心跳）与 `quorum`（阈值），
外加从注册中心拉到的节点列表。启动时跑一次，任一不满足就带 `issues` 返回、`bootCluster`
`booted=false`：

- `threshold_mismatch`：声明了阈值但它不等于 `floor(规模/2)+1`（比如 7 配 3）。
- `size_nodes_mismatch`：申报规模与节点列表长度不一致。
- `nodes_source_mismatch`：配置表里的节点与注册中心拉到的节点不是同一组。
- `duplicate_node` / `node_id_missing` / `size_invalid` / `heartbeat_invalid`。

阈值可以完全不写——缺省就按规模派生；一旦写了，就必须是对的。这样「只改一张表」
只有两种结果：要么另一张表根本没写阈值（派生兜住），要么检查当场打回，不会带着错值启动。

### 运行时两条刷新路径

配置表与注册中心各有一条刷新路径，到达时机不同步。`createConfigCache` 要求两条都到齐才合并、
再跑同一套检查，通过才原子切换；只有一条到达时旧快照继续生效（`waiting`），
到齐后发现不一致也保留旧快照（fail-closed）。缓存里的 `rttLimitMs` 就是心跳的三分之一，
和 `arbiterPlacement` 用同一个口径，不另写一个数。

## 仲裁位置：往返延迟 < 心跳间隔 1/3

心跳 50ms → 预算 50/3 ≈ **16.67ms**。题面仲裁机房到两个主机房往返都超 20ms：

```
arbiterPlacement({ links: [{ id: 'dc1', rttMs: 24 }, { id: 'dc2', rttMs: 22 }], heartbeatMs: 50 })
// { ok: false, reason: 'rtt_exceeds_limit', limitMs: 16.67, worstMs: 24, slackMs: -7.33, over: [dc1, dc2] }
```

判据是严格小于：等于预算不算通过。预算随心跳缩放，心跳改成 100ms 时 20ms 的往返就合格了——
所以「20ms 行不行」不是常数判断，是跟着心跳走的。

`partitionElection` 把两个结局分开算（7 节点、每侧 3 个节点，选举窗口 = 心跳/3 ≈ 16.67ms）：

| 场景 | 阈值 | 仲裁往返 | 结果 | 无主时长 |
|---|---|---|---|---|
| 阈值写死 | 3 | 任意 | **双主**：两侧本地 3 票各自够 | 0 |
| 阈值派生、仲裁近 | 4 | 10ms | 单主，一轮选出 | 0 |
| 阈值派生、仲裁远 | 4 | 24ms（> 窗口） | 无主，每轮等超时再重选 | `maxRounds × 16.67` = 83.3ms（5 轮） |

这张表说明两个问题的修法是耦合的：只把阈值改成 4，仲裁位置不改，双主没了但会卡在无主；
两个都要对才能既不出双主、也不长时间无主。

## 确定性

所有函数都是纯函数，不用随机数与当前时间；`arbiterPlacement` 的结论只取决于测量值与心跳，
`partitionElection` 的胜者同刻按机房 id 定序，`thresholdPlan` 与 `loadClusterConfig` 的输出逐字段可复现。

## API 一览

- 既有多数派 API（语义不变）：`majority`、`quorum`、`available`、`elect`（新增可选 `{ total, threshold }`；两者都不传时沿用旧行为，生产调用要显式传）。
- 阈值派生与选主：`thresholdPlan`、`electUnder`。
- 启动校验：`loadClusterConfig`、`bootCluster`。
- 仲裁位置与分区选主：`arbiterPlacement`、`partitionElection`。
- 运行时缓存：`createConfigCache`。

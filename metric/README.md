# metric

`node --test` 跑自检。

## 多实例聚合

`aggregateIncrements` / `aggregateSnapshots` 管住三件事：

- 语义：增量上报直接累加；快照上报先转成增量，上报值比上次小即判为重启，只计重启后的新增。
- 对齐：所有上报落到固定的 `windowMs` 起点，不再把不同实例的“最近一分钟”混在一起。
- 去重：键是 `实例|时间窗|序号`，重试复用同一序号即只算一次；`at/window/seq` 相同的记录按排序取第一份，换序重算结果一致。

`spikeRatio(历史累积, 窗口均值)` 是尖峰高度公式；`compareUploadStrategies` 按带宽或可回溯性排序局部聚合与全量上传两种方案。

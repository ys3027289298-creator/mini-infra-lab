# rollback

`node --test` 跑自检。

回滚要按变更清单逐项回，只回镜像会留下配置、库、缓存里的旧数据/新数据不一致。四类变更的回滚耗时与难度不同：

| 类别 | 默认耗时 | 手段 |
| --- | --- | --- |
| image | 秒级 | 切回旧镜像 |
| config | 分钟级 | 配置中心回上一版 |
| database | 二十分钟 | 跑反向脚本 |
| cache | 等 TTL 或主动清 | 清缓存 |

- `estimateManifestMs(manifest)` 返回各类耗时之和（`totalMs`），以及决定实际恢复时间的最长一类（`criticalClass` / `criticalMs`）。清单里有数据库反向脚本时，恢复时间是脚本耗时，不是镜像的秒级。
- `rollbackOrder(manifest, { canOldIgnoreNewData })` 定顺序：新版本写的数据老版本能忽略，应用先回；不能忽略（备份列、新格式解析不了）则数据库和缓存先回，再切应用。
- `classifyChange` 按变更是否可逆分流：数据库加字段可逆，删字段/删表/改类型不可逆，不可逆的进 `requiresApproval`，`rollbackPlan(...).ok` 不放行。
- `verifyRollbackReport({ processUp, observed, baseline, tolerance })` 回滚后验证：进程起来了还不够，关键指标要回到基线，缺指标也不算通过。

同一清单重放两次给出同样的顺序（类别优先级 + 类内 id 稳定排序）。

回滚计划（`rollbackPlan`）把清单摘要、顺序、耗时合成一份：四类各自的条目数与不可逆项、先回谁后回谁、总耗时和决定恢复时间的那一类。只改了镜像没改清单里的配置/库/缓存，`manifestSummary` 会把 `present` 里缺的类别暴露出来。

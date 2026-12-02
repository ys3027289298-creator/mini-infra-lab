# bench

配置下发链路的可复跑实验脚本（零依赖，Node 18+，固定种子）。

```bash
npm run bench:all
# 或逐个：
node bench/config-delivery-sim.mjs      # 事故路径 vs ACK+轮询修复 / 启动回退 / 重放确定性
node bench/delivery-mode-compare.mjs    # 推 vs 拉：生效延迟分布 + 复杂度加权排序
node bench/release-binding-sim.mjs      # 配置-代码版本绑定：代码-only 回滚 vs 一起回滚
```

产出写到 `artifacts/`：

- `config-delivery-sim.json`：5 种子 × 1000 实例的时间线仿真（SLA 达成率、收敛延迟分布、
  ACK/重传/降级计数、启动回退策略对照、2000 组随机事件日志重放分歧数）。
- `delivery-compare.json`：`compareDeliveryModes()` 解析打分、20000 样本延迟分布、三种权重画像排序。
- `release-binding-sim.json`：200 发布 / 2000 次回滚的不兼容计数、确定性重跑、真实客户端端到端回滚。

口径声明：网络 RTT/丢失率是显式建模常量（同机房典型量级，写在各脚本 `MODEL` 里），
但 ACK 状态机、轮询间隔公式、版本幂等、事件重放、发布绑定与兼容性裁决全部执行
`config/src/config.mjs` 的真实代码。所有随机数走 mulberry32 固定种子，重复运行计数一致。

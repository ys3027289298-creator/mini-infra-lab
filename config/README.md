# config

配置中心：分层覆盖、带校验的版本存储、热更新订阅，以及事故复盘补齐的
**可靠下发（ACK + 短轮询降级）、启动失败显式上报与 last-good 回退、
配置与代码版本绑定一起回滚、本地基础配置兜底、推/拉对照**。

## 自检

```bash
node --test config/                 # 原 12 例 + 新增 18 例
node --test                         # 全仓 299 例
npm run bench:config                # 下发链路仿真 -> artifacts/config-delivery-sim.json
npm run bench:delivery              # 推/拉对照 -> artifacts/delivery-compare.json
npm run bench:binding               # 版本绑定仿真 -> artifacts/release-binding-sim.json
```

完整结论与数字见 `artifacts/report.md`、`artifacts/conclusions.json`。

## 导出速览（`src/config.mjs`）

| 能力 | 导出 |
|---|---|
| 分层合并 / 校验 / 版本存储 | `resolve`、`validateConfig`、`createStore`（原 API 行为不变） |
| 轮询间隔由容忍过期导出 | `CONFIG_POLICY`、`pollIntervalFor(maxStalenessMs,{fetchMs,degradeMs,...})`、`ackDeadlineMs()`、`worstCaseConvergenceMs()` |
| 确定性指纹/比较 | `stableStringify`、`contentHash`、`deepEqual` |
| 推送确认状态机 | `createAckTracker`（`send/acknowledge/tick`，到期 `retry_push` → `degrade_to_poll`） |
| 启动回退链 + 显式上报 | `resolveBootConfig({loaded,schema,lastGood,baseConfig,defaults,report})`、`reportEvent`、`createMemorySnapshot`、`createFileSnapshot` |
| 事件溯源 / 重放幂等 | `createConfigReducer`、`replayConfigEvents(events,{schema})` |
| 可接线客户端 | `createConfigClient({transport,clock,setTimer,report,snapshot,...})`：`start/handlePush/pollOnce/enterPollMode/enterPushMode/tickAck/trackPush/trackAck/restoreBoundConfig/stop` |
| 基础配置本地兜底 | `BASE_CONFIG_KEYS`、`splitBaseAndDynamic`、`composeConfigLayers`、`validateBaseConfig`、`loadLocalBaseConfig`、`topologyTradeoff`、`recommendTopology` |
| 配置-代码绑定与一起回滚 | `createReleaseRegistry`（`recordRelease/rollbackPlan`）、`checkCodeConfigCompatibility`、`applyReleaseRollback` |
| 推/拉打分排序 | `compareDeliveryModes({...})`（返回延迟/复杂度归一化成本分与 `ranking/choice`） |

## 关键默认值（可按业务 SLA 覆盖）

- 可容忍过期 `maxStalenessMs = 60_000`；ACK 超时 `2_000`、重发 `2` 次（确认窗口 `6_000ms`，三投）。
- 纯拉短轮询间隔 `pollIntervalFor(60000) = 29_900ms`（最坏收敛 60s，含一次失败轮询）。
- 推+ACK 降级形态间隔 `pollIntervalFor(60000,{degradeMs:6000}) = 26_900ms`（最坏收敛恰为 60s）。
- 旧的无推送兜底全量周期 `fullPullIntervalMs = 300_000`。

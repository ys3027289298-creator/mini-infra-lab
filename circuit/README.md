# circuit

熔断模块。在原始三态（closed / open / half_open）基础上补齐了这次事故暴露的四段恢复链路：

1. **独立的半开触发**：打开熔断时自挂恢复定时器，触发条件不属于任何一次被熔断的调用；
   也支持外部健康探测 `triggerHalfOpen('probe')`。零流量、调用全被拒，恢复路径照样自己走通。
2. **连续成功试探**：半开必须连续 `successThreshold` 次成功才继续，单次偶然成功不闭合；
   任一次失败立即重开并重新冷却。次数按故障性质在 `recovery-lab` 的类别画像里定。
3. **按比例逐步放量**：试探通过后进入 `ramping`，按 `ramp.stages`（如 `[0.1,0.25,0.5,1]`）
   用确定性比例门放行，每档停留 `stageMs` 且累计足够成功才进档；放量期失败立刻重开，避免二次打挂。
4. **缓存共享状态 + 只读服务/界面**：计数与状态序列化进 `MemoryCache`（可换 Redis 适配器），
   多实例水合同一份状态；`status-server.mjs` 只提供 GET/HEAD JSON 接口和只读面板 `dashboard.html`，
   没有任何手动关闭入口。

## 事故对照

原始实现的半开只能在 `canPass()` 里懒触发，而恢复定时器在熔断打开时被一起停掉——
没有调用经过时就没有任何东西把 open 推到 half_open，于是熔断开了 40 分钟靠人手动关。
`demo.mjs` 的 `[2]` 用 40 分钟虚拟时间复现了这个反例（`autoTimer:false` 时仍是 open），
`[1]` 则演示修复后独立定时器在零调用下 2s 自动进半开并走完整条恢复链。

## 跑自检与演示

```bash
node --test circuit/          # 37 个测试：原有用例 + 恢复/服务/对照实验
node circuit/demo.mjs        # 确定性事故重演 + 两路线对照报告（验收失败退出码非 0）
node circuit/demo.mjs --serve # 启动只读面板（默认 4178，PORT=0 随机端口）
node circuit/src/status-server.mjs  # 同上，直接起带演示场景的服务
```

面板地址 `http://127.0.0.1:4178/`，接口：

- `GET /api/health`
- `GET /api/circuits`、`GET /api/circuits/:name`（只读快照）
- `GET /api/lab`（两条恢复路线的确定性对照结果）

面板每 1s 拉一次状态、5s 拉一次对照实验；支持深浅色（`?theme=dark`）。
`demo-scenario.mjs` 用真实定时器每 60s 重演一次“故障→打开→独立触发→连续试探→比例放量→闭合”。

## 主要 API

```js
import {
  createBreaker,            // 状态机；旧参数与默认行为完全兼容（不传 ramp 时试探够数直接 closed）
  createCachedBreaker,      // 缓存支撑：{ store, key, ...options }，store 实现 get/set/delete
  MemoryCache,              // 带 TTL 的内存缓存；接 Redis 时包一层 JSON 适配器即可
  BreakerRegistry,          // 只读注册表，状态服务从这里读快照
  createManualTimers,       // 测试用手工定时器：advance(ms) 精确触发
  createRatioGate,          // 确定性比例门（无随机，同序列重放一致）
  failureRate,              // 窗口失败率熔断（原有）
  withinTolerance,          // 两成误差校验
} from './src/circuit.mjs';

const b = createBreaker({
  failureThreshold: 3,      // 连续失败到次数 -> open
  successThreshold: 3,      // 半开要求的连续成功次数（按故障性质定：瞬时 2、依赖型 3、级联 4）
  openMs: 6000,             // 独立恢复定时器冷却
  halfOpenProbes: 3,        // 半开每轮探测配额（默认等于 successThreshold）
  now: () => Date.now(),    // 注入时钟；测试可传虚拟时钟
  autoTimer: true,          // 打开时自挂独立定时器（生产路径）
  timers,                   // 可注入手工定时器驱动
  ramp: { stages: [0.25, 0.5, 1], stageMs: 2500, stageSuccesses: 2 },
  onSnapshot: (snap) => {},  // 每次迁移/记账后的快照钩子（缓存持久化用）
});

b.record(false);            // 记账；或 await b.call(async () => downstream()) 走完整链路
b.canPass();                // { ok } / { ok:false, reason:'probe_quota'|'ramp_ratio', left }
b.tick(t);                  // 显式时间泵：驱动独立触发与爬坡进档（测试/仿真用）
b.triggerHalfOpen('probe'); // 外部健康探测触发半开
b.snapshot();               // 只读快照：state/计数/爬坡/最近迁移历史
b.dispose();                // 清定时器
```

状态迁移：

```
closed --连续失败达阈值--> open
open   --独立定时器到期 / 外部健康探测 / canPass 兜底--> half_open
half_open --连续 successThreshold 次成功--> ramping（配了 ramp）| closed（未配）
half_open --任一次失败--> open（重新冷却、trips+1）
ramping --每档停留够且档内成功够--> 下一档；末档观察满 --> closed
ramping --任一次失败--> open（爬坡作废）
```

## 两条恢复触发路线的对照

`src/recovery-lab.mjs` 用整数毫秒确定性 tick 仿真同一条故障串，对三类故障画像
（瞬时重启 / 服务恢复后还要连数据库 / 长依赖级联）各跑两条路线，算恢复速度与探测开销：

- **定时试探（timed）**：冷却到点进半开再发一串探测。简单、探测仅 N 次；
  但冷却不知道下游何时真就绪，定短了会探到坏窗口、一次失败就再等一个冷却。
  `sweepTimedCooldown` 给出冷却在 ±20% 规划误差带内的代价（如 dbDependent 类：
  冷却 ×0.8 时恢复从 92s 恶化到 146s 并重开 1 次）。
- **持续探测（continuous）**：独立探针每 2–3s 一直打（含熔断期），
  下游真正就绪即被连续成功串捕捉，不依赖冷却对齐；代价是熔断期间的额外探测流量
  （dbDependent 类 48 次 vs 定时 3 次）。

选型规则见 `chooseStrategy`（两指标 min-max 归一 + 类别权重加权）与
`recommendForClass`（再用 ±20% 误差带的最坏恢复对照类别 SLO）：
本批画像下 **瞬时类选定时试探**（短故障、开销敏感），
**数据库阶段就绪类与级联类选持续探测**（误判冷却的恢复代价超过多一路探针流量）。
`runAcceptance()` 校验三类的预测-实测误差均 ≤20%、双次重放迁移逐字段一致，`demo.mjs` 末尾打印 PASS。

## 文件

- `src/circuit.mjs` — 状态机、缓存、比例门、定时器驱动、快照、失败率
- `src/recovery-lab.mjs` — 两路线确定性仿真、类别画像、规划预测、两成校验、选型与验收
- `src/status-server.mjs` — 零依赖只读 HTTP 服务
- `src/dashboard.html` — 只读监控面板（状态卡片 + 爬坡条 + 迁移时间线 + 路线对照图/表，深浅色）
- `demo-scenario.mjs` — 面板用的实时循环故障场景
- `demo.mjs` — 命令行演示与验收入口
- `test/circuit.test.mjs` — 原始 11 个用例（保持兼容）
- `test/recovery.test.mjs` — 新状态机/缓存/定时器/爬坡用例
- `test/status-server.test.mjs` — HTTP 与只读约束用例
- `test/recovery-lab.test.mjs` — 对照实验、确定性、误差与选型用例

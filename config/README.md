# config

分层配置：三层优先级、每个键的来源追踪、空字符串语义、全键清单与启动期缺键检查。

## 自检与核验

```bash
node --test config/test/        # config 模块 41 例（原 12 例原样保留 + 分层体系 29 例）
node --test                     # 全仓 43 个测试文件、535 例全过（基线 506 + 新增 29）
node config/scripts/verify-config.mjs
                                # 复现三个事故场景 + 双重放 + 全仓测试（20 项检查），
                                # 产出 artifacts/config-conclusions.json，失败退出码非 0
```

启动时打印每个键最终来自哪一层（真实入口，退出码即启动闸门）：

```bash
node config/bin/show-config.mjs --env local
DB_HOST=old-db.internal DB_PASSWORD= LOG_FILE= \
  node config/bin/show-config.mjs --env local     # 复现优先级冲突 + 空串两种语义
node config/bin/show-config.mjs --env test         # 缺 payments.gatewayKey → 退出码 1
PAYMENTS_GATEWAY_KEY=xxx node config/bin/show-config.mjs --env prod
```

## 三层模型

| 层 | 角色 | 优先级 | 载体 |
|---|---|---:|---|
| `default` | 默认配置文件（文档让新人改的那个） | 1（最低） | `config/data/default.json` |
| `local` | 本地覆盖 | 2 | `config/data/local.json`（`--local` 可换路径；仅 `--env local` 自动加载） |
| `env` | 环境变量覆盖 | 3（最高） | `process.env`，按 `MANIFEST[*].env` 映射 |

裁决式子（`config/src/config.mjs#resolveConfig`）：

```
最终值[key] = 优先级最高且「被设置」的那一层提供的值
```

从 `env(3)` 向 `default(1)` 找第一个通过空值策略的已设置层；每个键在结果里带
`source / priority / raw / value / explicitEmpty`，报告由 `formatProvenance` 生成。
报告是代码的产物，不是文档描述——文档会落后于代码，运行时来源不会。

## 空值语义（由键的 `allowEmpty` 决定）

- `allowEmpty: false`（默认）：环境变量写成 `DB_PASSWORD=""` 属于「存在但为空」，
  **不算设置**，继续回落到低优先级层（默认文件值）。判断在 `isLayerValueSet`。
- `allowEmpty: true`：`""` 是显式的「设成空」，按所在层优先级生效。
  例：`log.file` 允许空，`LOG_FILE=""` 最终值为空串（输出到 stdout），来源 `env(3)`。
- `null`/`undefined` 一律视为未设置；只有精确空串 `''` 走该策略，纯空白字符串仍是真实值。

## 全键清单与启动检查

`MANIFEST`（`config/src/config.mjs:106`）是所有键的唯一权威清单，每项声明
`env / type / required / requiredIn / allowEmpty / secret / range / enum`。

- `required: true`：所有环境必需（`db.host`、`db.port`、`db.name`、`db.user`、`server.port`）。
- `requiredIn: ['test','prod']`：跨环境键（`payments.gatewayKey`）——题面中它只在生产有，
  test 重放时启动检查一次性报出 `payments.gatewayKey:missing`（CLI 退出 1，
  `assertReady` 抛 `ConfigStartupError`），检查阶段 `BOOT_PHASE.MANIFEST_CHECK=2`，
  早于 `LISTEN=4`，即监听端口/接流量之前 fail fast。
- 类型（env 数字/布尔字符串按声明转换，转换失败报 `key:type`）、`range`、`enum` 同样在启动期校验；
  清单外键报 `key:unknown` 警告（`--strict-unknown` 升级为错误）。
- `secret: true` 的键（`db.password`、`payments.gatewayKey`）在来源报告中一律渲染为 `***`。

## 三个结论（可核对数值）

1. **层级的优先级**：3 层，`LAYER_PRIORITY = { default: 1, local: 2, env: 3 }`，env 最高；
   规则取最高优先级的已设置层。
2. **空值的语义**：默认 `allowEmpty=false` → 空串按未设置回落；每键可 `allowEmpty:true`
   显式区分「设成空」与「没设」，显式空按层优先级生效。
3. **缺失键的检查时机**：启动期、服务监听前（phase 2 < phase 4），缺键一次性全部报出，
   有错误则进程非零退出。

以上常量在 `config/src/config.mjs` 中定义，被 `config/test/layered-config.test.mjs`
的 29 个用例断言，并由 `config/scripts/verify-config.mjs` 实测后写入
`artifacts/config-conclusions.json`；同一环境重放两次的最终配置与 CLI 输出逐字相同。

## 架构选型：分层覆盖（对照单一配置源）

| 方案 | 维护成本（1 低–5 高） | 灵活性（1 低–5 高） | 效用 = 灵活性 + (6−成本) |
|---|---:|---:|---:|
| 单一配置源 | 3 | 2 | 5 |
| **分层覆盖（选用）** | 4 | 5 | **7** |

单一源机制最简单，但一套配置要适配 local/test/prod：差异只能塞进同一文件的环境分段
或复制多份文件——后者必然漂移（本次「某键只在生产有、test 没有默认值」就是漂移事故），
且机器级覆盖无处安放（新人只能去改默认文件，正是优先级冲突事故的制度根源）。
分层覆盖多一层规则与清单维护成本，但默认基线集中、本地与部署各有覆盖作用域；
优先级易混的风险由来源报告、空值策略、启动清单检查三件代码化机制对冲。
完整事故复盘与证据见 `artifacts/report.md`。

## 原有能力

`resolve(layers)` 的朴素末层覆盖合并与 `createStore`（schema 校验、热更新、订阅、
版本号、回滚）保持不变，原有 12 个测试原样通过。

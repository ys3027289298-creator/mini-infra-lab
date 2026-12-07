# settlelock

结算批次的分布式锁工具：TTL 标定、持有者续期、带持有者的重入、异常退出兜底释放、缓存故障降级、两种等锁方式对照。`node --test` 跑自检。

事故：结算任务卡死，两个 worker 各自等着对方释放锁；等到超时后整批重跑，重跑又卡在同一个地方。锁是带过期时间的键，过期时间 30 秒，一次结算平均 45 秒——过期短于任务时长，锁在任务做完之前失效，另一个 worker 拿到锁，两边同时写同一批数据。后果不是报错，是同一笔结算被算两次，金额翻倍。

本模块把修复后的行为落成可回放、可自检的函数：

1. **TTL 标定**（`policy.mjs`）：`TTL = p99(实测耗时) × 1.5`。p99 不用平均值；判定是严格大于。
2. **续期**（`session.mjs`）：持有者在过期前 1/3 处自行续期；续不上就主动放弃并关闭写闸门。
3. **重入**（`lock.mjs`）：锁键只由资源决定，锁的值带持有者；同持有者靠比较持有者标识识别自己。
4. **释放**（`cleanup.mjs`）：异常路径在进程退出时统一清理，清理记录同步写数据库；定时任务兜底扫过期。
5. **降级**（`degrade.mjs`）：锁在服务端缓存里，缓存不可用时降级成单 worker，只放一个执行者。
6. **对照**（`strategy.mjs`、`scenario.mjs`）：抢锁与排队各算一次吞吐和正确性；同一批重放两次给同样的结算数。

## 事故链：TTL 30s 对结算 45s

```
t=0    w1 取得锁（TTL=30s），开始跑一批 45s 的结算
t=30   锁到期，缓存侧判为可抢占；w1 不知道自己已经丢了锁，继续跑
t=35   w2 取得同一把锁，从头跑同一批
t=45   w1 写入账本
t=50   w2 写入账本
       → 同一笔结算入账两次，金额 100 → 200（翻倍）
```

`runNaiveIncident()` 确定性复现：`settledCount=2`、`totalAmount=200`、`doubling=true`。事故账本没有业务幂等键，两次写就是两行钱。

## 1. TTL 必须严格大于最长耗时，最长耗时取 p99

```js
import { calibrateTtl, ttlVerdict } from './settlelock/src/policy.mjs';

const plan = calibrateTtl(samples);      // 200 个实测样本
// plan.longestMs = 58000（p99，最近秩第 198 个）
// plan.ttlMs     = 87000（= ceil(58000 × 1.5)）
// plan.ratio     = 1.5
const v = ttlVerdict(30_000, samples);   // 事故配置
// v.sufficient = false, v.risk = 'duplicate_write'
```

为什么不是平均值：200 个样本里 197 个常规 + 长尾 52–58s，平均值约 47s，p99 是 58s。按平均值定 TTL 会把偏慢的那批漏掉。为什么不是 max：样本里有一个 120s 的卡死请求，按 max 定 TTL 会让失效发现慢到 2 分钟，可用性代价不可接受。p99 覆盖正常长尾，剩下的极端值由续期兜底。

比值 1.5 是本模块的标定值，要求 `TTL/p99 > 1`。一边是慢（TTL 长，失败任务等得久），一边是错（TTL 短，两个 worker 同时写），不在一个量级，所以宁可长。

## 2. 续期在过期前 1/3 处，续不上就放弃

```js
import { createLockStore } from './settlelock/src/store.mjs';
import { createSession } from './settlelock/src/session.mjs';

const store = createLockStore({ ttlMs: 87_000 });
const g = store.acquire('settle:batch-1', 'w1', { at: 0 });
const s = createSession({ store, leases: [{ key: 'settle:batch-1', token: g.token }], holder: 'w1', ttlMs: 87_000, startAt: 0 });

s.tick(58_000);                 // 2/3 处：续期成功，到期后推到 145000
s.guardWrite({ at: 70_000 });   // { allowed: true }
// 续期失败：
s.tick(116_000);                // renew 返回失败 → abort，立即释放锁
s.guardWrite({ at: 117_000 });  // { allowed: false, reason: 'lease_aborted' }
```

长任务的时长会超过任何预设的过期时间，续期是唯一办法。续期必须由持有者自己做；时机在过期前的三分之一处，留出收尾窗口。续不上就主动放弃而不是硬撑——硬撑会在锁实际失效后继续写，和另一个 worker 重叠，后果与事故相同。`session.mjs` 的写闸门在 abort 后拒绝一切结算写入。

## 3. 重入：锁的值带持有者，判据是比较持有者

同一个 worker 递归调用时会再次尝试加锁。若锁的标识只有资源编号、没带持有者，它就无法识别出「这把锁就是我自己的」，要么把自己锁死，要么把别人的锁当自己的。

修复后的语义：**锁键只由资源决定**（`settle:batch-1`），**锁的值带持有者**（`{ holder: 'w1', token, expiresAt }`）；重入时比较锁值里的 holder。

```js
lockKey('batch-1');                 // 'settle:batch-1' —— 键不带 holder
store.acquire('settle:batch-1', 'w2'); // w2 与 w1 争同一个键 → 'held'，互斥成立
store.acquire('settle:batch-1', 'w1'); // 同 holder → reentrant: true, depth +1
```

不能把 holder 字面拼进键：那样两个 worker 会锁到两个不同的键，互斥直接消失。`test/lock.test.mjs` 有一条测试专门钉住「同资源不同 holder 必须争同一个键」。

## 4. 释放：异常路径有兜底，清理写进数据库

任务异常退出时锁没释放，要等过期，这段等待里所有请求都在排队。三层兜底：

1. 正常完成或可捕获异常：业务 `finally` 里 `store.release`；
2. 进程退出（`exit` / `SIGINT` / `SIGTERM` / `uncaughtException`）：`createExitCleanup` 在退出事件里按注册逆序同步释放，`createCleanupLog` 同步写清理记录（进程退出时异步回调不会被调度，所以写库必须同步）；
3. 以上都没走到（`kill -9`、断电）：只能等 TTL 过期，由定时任务 `sweep` 扫掉并落库（`reason='ttl_sweep'`）。

```js
const log = createCleanupLog({ recordCleanup: (row) => db.insertCleanup(row) });
const exit = createExitCleanup({ release: store.release, cleanupLog: log, emitter: process });
exit.attach();                        // 绑定四类退出事件
exit.register('settle:batch-1', { holder: 'w1', token });
// …进程异常退出 → drain 同步释放 + 写库，释放失败也计进 summary.failed
```

## 5. 缓存挂了：降级成单 worker

锁在服务端的缓存里。缓存不可用时所有锁同时失效，这时不能假装锁还在，也不能让所有 worker 一起上。

```js
chooseMode({ ok: false });            // { mode: 'single_worker', allowConcurrent: false }
degradeActions([{id:'w1',priority:2},{id:'w2',priority:2}]);  // 只有一个 role='run'
```

选主按优先度、再按 id 字典序，结果确定，所有 worker 选出同一个。降级只降吞吐（单 worker 吞吐 = 1/批耗时，与 worker 数无关），不降正确性——同一时刻只有一个执行者，结果和分布式锁下相同。

## 6. 抢锁与排队：两种做法各算一次吞吐和正确性

两种策略共用同一条正确性判据：后来者取得锁的时刻 < 先来者完成时刻 ⇒ 重叠执行 ⇒ 重复写。

| 配置 | 策略 | 吞吐（批/秒） | 锁调用/批 | 重复写 | 结论 |
| --- | --- | --- | --- | --- | --- |
| TTL 87s ≥ 任务 58s | 抢锁 | 0.0345 | 6.0 | 0 | acceptable |
| TTL 87s ≥ 任务 58s | 排队 | 0.0345 | 3.0 | 0 | acceptable |
| TTL 30s < 任务 45s | 抢锁 | 0.0444 | 5.0 | 4 | rejected_duplicate |
| TTL 30s < 任务 45s | 排队 | 0.0444 | 3.0 | 4 | rejected_duplicate |

结论：两种策略都救不了「TTL 短于任务时长」——TTL 不够时两种都重复写。两者的差别在锁服务调用量和公平性：抢锁冲突即重试，调用量高、无队头阻塞；排队冲突只入队一次，调用量低、有队头等待。吞吐由结算本身定，正确性由 TTL 标定定；策略选择和 TTL 标定必须分开算。这正是事故的教训：只换策略不调 TTL，翻倍照样发生。

## 重放确定性

`replayTwice` 用两个独立账本跑同一批结算，逐字段比较。幂等账本按业务键（业务日期 + 结算单号 + 币种）去重，同键第二次写返回 `duplicate`。同一份任务重放两次给同样的结算数与金额；做不到说明锁没有真正互斥。

## 文件地图

```
settlelock/
  src/
    policy.mjs      TTL 标定（p99×1.5）/ 事故配置判定 / 续期时机（2/3 处）
    lock.mjs        锁键（只由资源决定）、锁值（带 holder）、重入判据、批量获取回滚
    store.mjs       缓存侧锁存储：获取/续期/释放/扫过期/排队/不可用态，清理记录
    session.mjs     持锁会话状态机：2/3 处续期、续不上 abort、写闸门
    cleanup.mjs     进程退出兜底释放、同步清理日志、递归重入
    degrade.mjs     缓存故障 → 单 worker 选主与吞吐代价
    settle.mjs      幂等账本 / 裸账本反例 / 重放两次比较
    strategy.mjs    抢锁与排队的吞吐、锁调用量、重复写对照
    scenario.mjs    事故与修复两条确定性时间线 + 15 项检查
  test/             152 项 node:test 自检
  bench/run-settlelock-bench.mjs   核验 CLI，写 settlelock-results.json（退出码反映检查）
```

零外部依赖：`src/` 只 import `node:` 内置与本目录文件，Node 18 可运行。场景不读墙钟、不读文件、不发网络。

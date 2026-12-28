# P25 本地负载回放

按[容量估算与压测方案](../../20-产品设计/20261227-容量估算与压测方案.md)生成双设备账号、工作正文、控制记录、快照和附件。使用 Node.js 24，安装依赖后在项目根目录运行。

## 快速复验

```powershell
node --test tests/bench.test.ts tests/bench-timeline.test.ts tests/bench-process.test.ts
node scripts/bench/index.ts --smoke
node scripts/bench/index.ts --smoke --loopback --profile reading --domains hot
node scripts/bench/index.ts --smoke --loopback --server-process
```

默认在进程内回放，不监听端口。`--smoke` 固定为 2 账号、1 秒排程，默认每台副设备补拉 64 kB。`--loopback` 开启本机 `127.0.0.1` 随机端口的 HTTP 和 WebSocket，需要允许回环连接。

`bench-timeline.test.ts` 用模拟时钟复验跨桶积压、峰值时刻、错误采样上限和旧报告兼容性。`bench-process.test.ts` 默认复验启动、异常退出和超时回收。下面的 PowerShell 命令另行启用真实回环测试，逐项复验两种进程模式的业务量和子进程退出后的清理，结束后恢复原环境变量。

```powershell
$previous = $env:MAXFO_BENCH_LOOPBACK
try {
    $env:MAXFO_BENCH_LOOPBACK = '1'
    node --test --test-concurrency=1 tests/bench.test.ts tests/bench-timeline.test.ts tests/bench-process.test.ts
} finally {
    $env:MAXFO_BENCH_LOOPBACK = $previous
}
```

每次回放新建临时 SQLite 库和对象目录，结束后清理。主设备确认副设备，仅测试实例启用 `allowTestMessages`。模型和工具的输入输出使用同尺寸合成数据，以临时密钥加密后经个人归档接口发送。不调用模型、不读取个人数据，也不接收外部地址、生产凭据或数据路径。

## 分档复现

```powershell
node scripts/bench/index.ts --accounts 300 --seconds 1800 --profile reading --plan
node scripts/bench/index.ts --accounts 30 --seconds 5 --profile light --loopback --payload-percent 25 --concurrency 8 --report short-light.json
node scripts/bench/index.ts --accounts 30 --seconds 10 --profile light --loopback
node scripts/bench/index.ts --accounts 100 --seconds 1800 --profile collaboration --domains split --loopback
node scripts/bench/index.ts --accounts 100 --seconds 1800 --profile collaboration --domains hot --loopback
```

| 参数 | 取值与作用 |
| --- | --- |
| `--plan` | 仅输出计划量，不建库、不连接 |
| `--server-process` | 需同时指定 `--loopback`。在同一主机另启服务端进程，测试结束后关闭子进程并清理独立数据库。省略时保持原有单进程行为 |
| `--accounts` | 30、100、300，每个账号两端 |
| `--profile` | `light` 轻载、`collaboration` 多人协作、`reading` 集中精读 |
| `--seconds` | 1 至 1800，默认 10。完整档用 1800 秒。短测对每账号调用数向上取整，至少演练两轮消息，默认保留单笔原尺寸 |
| `--concurrency` | 1 至 64，默认 16，限制并发 RPC。WebSocket 长连接数按设备计算 |
| `--payload-percent` | 1 至 100，默认 100。短测可按百分比缩小每条消息、调用、增量、快照、附件及补拉历史的净载荷。账号、双端连接和业务次数保持原计划。协议开销和分片数另算 |
| `--report` | 可选文件名，如 `short-light.json`。报告写入项目下的 `artifacts/bench`，拒绝覆盖已有文件，终端仅输出摘要。省略时输出完整 JSON |
| `--domains` | `split` 分散写入，`hot` 集中到一名有效写者，默认 `mixed` 最后约三分之一集中。比较时固定其余参数 |
| `--omit` | `attachments`、`body`、`recovery` 可分别排除附件、模型和工具文本、域增量及快照。保留聊天、控制与设备历史 |
| `--control-p99-ms`、`--receipt-p99-ms` | 可选，以毫秒预设暂停到回执和群消息到回执的 p99 上限 |

完整档每 10 人一组，每账号每 10 秒发一条 2 kB 消息，每组每分钟发 2 MB 附件，两端各下载一次。三分之一时断开所有副设备，同时重连，每端补拉预置的 10 MB 历史。后三分之一全员进大群。每秒提交一次暂停请求，验证调度端受理、目标设备确认、恢复、撤权及旧资格拒绝。另测已删记录的过期游标、分片不全、重放去重和慢接收端。

缩量排查可用 5 秒、并发 8，30 账号用 25%，100 账号用 8%，300 账号精读用 2%。不同缩放比例不能直接比较容量。完整精读档 300 账号仅正文及域增量、快照的净上行就达 64.2 GB。先用 `--plan` 查看计划，运行时会预检临时盘余量。预置、分发、编码、索引和日志另有开销。

## 看报告

分进程报告在汇总表中标为 `loopback-process`。请求数、拒绝、排队与排程时延取自客户端，SQLite 计数与直方图取自服务端。HTTP 监听器统计仍包含预置。进程间只交换阶段指令和统计信息。两端业务调用均使用原有 HTTP 与 WebSocket。

`measurement.processes.client` 与 `measurement.processes.server` 分别记录 CPU、文件系统操作和事件循环延迟。顶层 CPU 与文件系统操作量为两端合计，`peakRssBytes` 仍采样负载进程，`lifetimeMaxRssBytes` 为各进程从启动到采样时的峰值，含预置。两个峰值可能不同时出现。分进程仍共享本机硬件，不能推断远程 PostgreSQL 容量。

Windows 下子进程隐藏窗口。服务端异常断开会中止客户端排程、在途请求和连接，命令以非零码退出，输出脱敏错误码。关闭命令、正常退出和强制终止后的退出确认各最多等待 5 秒。`BENCH_SERVER_EXIT_*` 带子进程退出码或信号，`BENCH_SERVER_REAP_TIMEOUT` 表示未能确认进程退出，此时临时文件可能仍被占用。不要将失败轮次计入容量结论。

汇总命令只读 `artifacts/bench` 下的本地报告。省略文件名时汇总全部，也可指定一个或多个文件。以下示例读取上文生成的 `short-light.json`。

```powershell
node scripts/bench/summary.ts
node scripts/bench/summary.ts short-light.json
$report = Get-Content -Raw -Encoding UTF8 'artifacts/bench/short-light.json' | ConvertFrom-Json
$timeline = $report.measurement.timeline
$timeline.windows | ConvertTo-Json -Depth 4
$timeline.transportSamples | Format-Table atMs, action, reused, idleMs
```

### 时延与积压

预置与回放分别记录在 `setup` 和 `measurement`。汇总表的时延取自回放阶段，末尾为 99 的列是取整到毫秒的 p99。`ctrlN` 是暂停回执样本数，5 秒排程只有 5 次机会。先看排程延后 `lag99` 和额外排空时间 `drainMs`。排程到期后仍等待已安排的操作完成，吞吐按实际回放耗时 `elapsedMs` 计算。

`latencyMs` 用微秒直方图统计，输出样本数 `n` 及以毫秒计的 `p50`、`p95`、`p99` 和 `max`。

- 比较启动延后 `scheduleLag`、RPC 等待并发名额的 `clientQueue`、同域串行等待 `domainQueue` 和 `sqliteBeginWait`。`scheduleLag.controlCycle` 等分项记录各类操作的启动延后，回执从实际发起时计时。
- 暂停流程看 `controlIngress`、`schedulerAccepted`、`controlReceipt`。重连看首屏 `firstScreen`、各设备补拉 `recovery` 和全部清空 `backlogCleared`。
- `receipt` 计至发送端查到正式回执。`delivery` 从同一起点计至接收端分页核对密文，包含等待本轮同群消息发完、排队和拉取。WebSocket 只传唤醒信号，不能用 `delivery` 推算单条推送时延。

### 10 秒峰值与失败定位

`setup.timeline` 与 `measurement.timeline` 各自从零计时。`windows` 按 10 秒分桶，`startMs` 为桶起点，恰好 10,000 ms 的采样进入第二桶。没有事件也没有未完成 RPC 的桶可省略。满一小时后的事件合并到 `overflow=true` 的桶。旧版 v1 报告缺少 `timeline` 时仍能汇总，缺失列不能按零解读。

| 汇总表（回放阶段） | 在 `windows` 中复核 |
| --- | --- |
| `queueMaxMs` / `queueWinMs`、`domainMaxMs` / `domainWinMs`、`lagMaxMs` / `lagWinMs` | 分别查 `clientQueue`、`domainQueue`、`scheduleLag`。`MaxMs` 是峰值，`WinMs` 是所在桶起点。桶内 `maxMs` 并列时保留首次采样时刻 `atMs`。`receipt` 和 `controlReceipt` 的峰值也在桶内 |
| `pendingMax` / `pendingAtMs` | `maxPending` 包括排队和执行中的 RPC，跨桶未完成的请求从下一桶起点延续。`maxPendingAtMs` 记录桶内首次达到峰值的时刻 |
| `firstFailMs` / `transportErrors` | `firstFailMs` 取首个失败桶的 `firstFailureAtMs`。`transportErrors` 是各桶传输错误数之和。两列独立统计 |

### 回环 HTTP 连接

客户端连接池按 4 秒空闲超时回收连接，早于回环服务默认的 5 秒保活时间。单次 HTTP 请求仍使用 60 秒的 `AbortSignal`，传输失败后不自动重试写入。复验时固定原负载参数和 `--loopback`，每轮换用新报告名，对比 `transportErrors` 及失败样本。1 秒冒烟无法验证 4 秒回收效果。

排查 `ECONNRESET` 时，先在 `rejected` 确认操作和错误码，再对照同阶段的 `timeline.transportSamples`。每个请求最多计一次传输错误，每阶段保留前 10 个样本，总数继续累计。样本记录出错时刻 `atMs`、操作名 `action`（未知为 `other`）及是否复用连接 `reused`。`idleMs` 是连接上次归还池到本次复用的空闲毫秒数，缺失表示无可用记录。仅凭失败样本无法推算复用率或判定断连原因。

`rejected` 含所有失败的 RPC，预期拒绝另计入 `counts.expectedRejections`。正常收到的业务拒绝不计入传输错误。`failures` 包括意外失败、计数偏差和阈值超限。任一阶段有失败时 `ok=false`，命令返回非零退出码。未设阈值时 `ok=true` 只表示本次操作与一致性检查通过。

### 对比边界

分开比较 `direct`、`loopback` 和 `loopback-process`，检查 `environment.requestScheduling` 和整机负载 `hostCpuBusyPercent`。进程内直调模式每次 RPC 让出一次事件循环，按序列化估算 JSON 大小。三种模式的 JSON 字节数均不计 HTTP 头和 WebSocket 帧。数据库写事务、逻辑写入和 WAL 峰值分别报告。单机 SQLite 结果无法验证异机 PostgreSQL 容量、全链路密钥恢复或真实计费路径。

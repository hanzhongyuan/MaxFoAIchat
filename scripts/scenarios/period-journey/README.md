# 周期周报的重启与接管复盘

用 Node.js 24.15 以上的 24.x、已安装的项目依赖和 Chrome 或 Edge，从仓库根目录执行。脚本使用回环地址、临时账号和隔离的 SQLite 文件。不会启动个人客户端或读取日常账号库。测试结束清理临时账号和服务，留存的证据写入 `artifacts/period-journey/` 下的新目录。

```powershell
node scripts/scenarios/period-journey/harness.mjs
node scripts/scenarios/period-journey/run.mjs clean
node scripts/scenarios/period-journey/run.mjs partition
node scripts/scenarios/period-journey/run.mjs accepted
node scripts/scenarios/period-journey/run.mjs delivered
```

| 运行方式 | 预设条件 |
| --- | --- |
| `harness` | 独立使用 GoalManager 和 TaskScheduler。第一期已完成，第二期缺少来源证据，第三期取消。重开 SQLite 后验证缺省策略、权限、两个连接交错恢复和结果乱序。 |
| `clean` | 上周结果迟于本周，等上周结果返回后再移交。新端重启，重复刷新，再退出两周。最后在界面确认本机模型、重试旧失败期，并重送同一重试请求。 |
| `partition` | 上周仍在运行，本周已有候选。断开旧设备连接，模拟调度资格过期，新设备接管。 |
| `accepted` | 断开前由群主验收本周候选。 |
| `delivered` | 断开前由群主验收，并把本周正式文件写入本机临时工作区，保留文件副本。 |

## 如何解读证据

- 浏览器由 Playwright 驱动，使用完整 Vue 界面的独立构建。浏览器操作包括创建周期安排、确认追溯补做、查看任务、预览并确认接管。注册、建群、项目验收、正式交付和重复命令经同一浏览器上下文对宿主发出 HTTP 请求。没有自动点击整个桌面应用。
- 宿主由 `host.mjs` 在独立 Node.js 子进程里启动 `openApp`。同一台电脑上有两套安装目录和不同设备标识，使用同一个本机协作服务。模拟两周指宿主进程退出后，将测试时钟增加 1,209,600,000 毫秒。断线试验另将测试时钟推进 301 秒，并实际关闭该设备的协作服务监听。操作系统日期和时间保持不变。
- 测试替身收到产品的本机模型请求后，先保存请求正文，再提取周报日期，附上设备和本次调用编号作答。第三期首次请求返回 HTTP 400，第四期延后。每次响应另存原文。此处检验派工、回执和状态恢复，不评价推理质量、付费或外部服务。
- `report.json` 保存各次执行的阶段、检查结果、设备进程、模型请求、接管清单和界面可见文本。时间字段 `real` 为实际运行时刻，`simulated` 为模拟时刻，均用 UTC 存储。周报安排使用 Asia/Shanghai。页面截屏和分阶段 JSON 另存。每期分别统计任务行、模型请求、工作计划消息、候选消息。重复执行不一定增加任务行。
- 产品检查未全部通过时，运行脚本保留证据并返回非零退出码。若出现 `failure`，说明脚本没有跑完。只读复核脚本只核对记录完整性与事实一致性，复核通过并不代表产品检查全部通过。

```powershell
node scripts/scenarios/period-journey/verify.mjs clean-NonBMq partition-msF30U accepted-0E1AP3 delivered-O7DsCJ delivered-1e9Klo harness-wWHm05
```

复核新一轮时，将目录名替换为本次实际生成的名称。首轮结果和页面截图见[本机复盘记录](../../../artifacts/period-journey/README.md)。


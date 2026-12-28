# 技能复制、试跑、换版与回退验收

在仓库根目录使用 Node.js 24.15 以上的 24.x 版本及仓库锁定的依赖。三个驱动互相独立，每次运行都会在 `artifacts/skill-replay/` 下创建新目录，并在首行打印路径。临时安装和 SQLite 文件会在退出时回收。

## 离线复测

以下 PowerShell 命令依次运行技能库和边界场景，从各自的输出中提取本轮目录名，再严格复核两份记录。全程无需浏览器、外部模型或人工代答。

~~~powershell
node scripts/scenarios/skill-replay/harness.mjs | Tee-Object -Variable harness
if ($LASTEXITCODE -ne 0) { throw '技能库场景未通过' }
node scripts/scenarios/skill-replay/edge-cases.mjs --strict | Tee-Object -Variable edges
if ($LASTEXITCODE -ne 0) { throw '边界场景未通过' }
$harnessDir = ($harness[0] -split '[/\\]')[-1]
$edgesDir = ($edges[0] -split '[/\\]')[-1]
node scripts/scenarios/skill-replay/verify.mjs --strict $harnessDir $edgesDir
~~~

### 技能库和宿主

- **跨库接收与复制**。甲、乙作者和接收人各用独立的 SQLite 库。测试适配器给两套父子技能分配相同的外部编号，核对身份映射、重复导入、冲突拒绝和副本依赖。甲按件数统计两仓结果为 13 和 11，乙按商品编码去重后为 2 和 1。两组输出可区分来源。
- **依赖换版与恢复**。月报执行到一半暂停，同时发起两次相同验证，应只评估一次。重开数据库后核对本月继续使用 v2，下月采用 v3。原件、旧字段仍必需的周报和另一作者的副本继续使用各自的 v2。
- **修复与递归限制**。新版需覆盖原有回归样例。修复失败时有旧版则回退，没有旧版则保持暂停。核对同身份跨版递归、静态与动态循环、最大深度限制和跨来源引用。
- **宿主接口**。通过 `Learning.command` 保存普通文本技能，再检查额外的依赖字段及接收、分享、验证依赖、修复等操作的限制。跨库和组合执行由 `SkillManager` 直接验证，覆盖范围限于技能库，未走真实跨账号传输或审批。

### 回退边界

| 场景 | 严格复核条件 |
| --- | --- |
| 回退后重新选用新版 | 依次请求子技能 v2、v1、v2。每次验证通过，绑定版本与请求一致，实际任务依次输出 `k21`、`K21`、`k21`。 |
| 连续执行修复失败 | 从可用 v1 和有误的 v2 开始。v3 通过首个缺陷样例、未通过原回归样例后，恢复选用 v1。 |
| 中断后恢复修复失败 | 评估器在第二个样例处抛错，重开 SQLite 后按原批次恢复。终态、可用版本和当前选择应与连续执行一致，不再有正在试跑的批次。 |

## 浏览器复测

先构建当前版本的 `dist`，准备能访问本机回环地址的 Chrome 或 Edge。也可用 `MAXFO_TEST_BROWSER` 指定 Chromium 可执行文件。驱动在临时安装中运行网页界面，使用真实会话和本地代答通道。

~~~powershell
node scripts/scenarios/skill-replay/desktop.mjs --terminal
~~~

按终端提示操作。每次收到请求后，先读该次的 system 和 user 消息，再输入单行结果并回车。省略 `--terminal` 时，等到出现 `request-NN.json` 后才新建对应的 `answer-NN.json`，内容格式为 `{"answer":"本次处理结果"}`。不要预写、复用或覆盖答案。

复核覆盖十次技能操作、三次试跑和七张截图。重点检查 v1 启用后，失败的 v2 是否保留 v1，修订的 v3 是否启用，回退和重登后是否仍选用 v1，以及重新选用 v3 后创建的副本是否从待试跑的 v1 开始。浏览器结果仅覆盖当前网页构建和样例，不代表打包后的 Electron 或外部模型质量。

## 单独复核已有记录

输入驱动输出路径的最后一级目录名，支持一次指定多个 `desktop-`、`harness-` 或 `edges-` 开头的目录。

~~~powershell
$runs = (Read-Host '输入证据目录名，多个用空格分隔').Trim() -split '\s+'
node scripts/scenarios/skill-replay/verify.mjs --strict @runs
~~~

复核会对照操作状态、依赖版本、样例和任务输出。浏览器记录还会核对模型请求、答复及截图摘要。省略 `--strict` 时，边界场景的产品行为偏差只会打印警告，严格模式会返回非零退出码。两种模式都会提示输入源码或构建产物的摘要变化。若有变化，应使用当前版本重跑对应驱动，旧记录只能说明当次运行情况。

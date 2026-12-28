# 分派后变更周报目标

用 Node.js 24.15 以上的 24.x 版本在仓库根目录执行。场景以产品 `Session`、嵌入式协作服务和临时账号运行。复用 [桌面文件桥](../live-desk/bridge.ts)，不连接外部服务。没有操作浏览器或 Electron 窗口。

## 复核已留存的两次运行

~~~powershell
node scripts/scenarios/weekly-replay/verify.ts round-LAjcbc
node scripts/scenarios/weekly-replay/verify.ts round-2z4EXQ
~~~

首轮独立作答用 `round-LAjcbc`。录制重放用 `round-2z4EXQ`。两者分开计数，见[结果与证据](../../../artifacts/weekly-replay/README.md)。这些文件保存在被 Git 忽略的 `artifacts` 目录。仅有代码时可以独立再做一次。

复核程序按冻结的合成材料重算数量、方向、编号、字节和稿件。再检查请求与答复原文件的摘要、工具调用编号及下一请求中的回执、候选和正式稿、十个阶段快照与重登记录。首测的 `run.ts` 在执行期间修正了一处清理回调的返回类型，原脚本另存为 `frozen-run.ts.txt`，核对冻结摘要及全部差异。重放没有运行中变更。

## 再次通过产品重放

~~~powershell
node scripts/scenarios/weekly-replay/replay.ts round-LAjcbc
~~~

此命令另建账号和目录，先校验原记录。每次产品发出新请求后，重放器匹配原消息全文、工具定义、参数及真实回执，匹配后才交还对应的原答复。匹配时归一化随机附件标识及其版本摘要、成对工具调用编号。附件全文与重登后下载的字节仍需核验。产品自行重新执行每次工具操作。中止请求无答复。新目录里的 `replay-source.json` 标识来源，`comparison.json` 列出成功比对的字段。重放只用于回归。

## 独立换人重做

~~~powershell
node scripts/scenarios/weekly-replay/run.ts
~~~

1. 命令先写 `frozen.json` 封存要求和预期结果，再打印本轮路径和模型文件夹。只使用这批合成材料。关闭前临时账号位于本轮的 `private-*`，正常退出时自动清理。
2. 第一位答题者只看模型文件夹中的 `requests/01.json`。第二位从 `02.json` 起逐份独立作答。两人只接触对应请求，不读评分程序或其他材料。原请求出现后，按其中的 `messages` 和 `tools` 写 UTF-8 的 `answers/同名.json`。新建且一次写完，禁止预填或改写。
3. 文本使用 `{"answer":"正文"}`，工具提议使用 `{"calls":[{"name":"工具名","args":{}}]}`。本场景要求分次调用，必须等到产品提供回执才能继续。
4. 当第二位提交首次文字统计提议时先暂停。脚本在产品收到统计回执并发出下一请求后自动发起目标变更。终端标记「勿答」的请求要跳过。出现新请求后，继续读取新编号并按实际消息作答至给出正文。
5. 运行结束，按下列命令填写新目录名。首次登记使用 `--record`，之后去掉此参数。已存在的评分文件禁止覆盖。

~~~powershell
node scripts/scenarios/weekly-replay/verify.ts round-替换本轮后缀 --record
~~~

每轮的 `run.json` 记录阶段、调用、拒绝原因和源码变化。阻断时保留原目录，查看 `failure.json` 和终端错误，另起新轮复现。脚本中的群主选项、验收及交付是场景操作，答题者仅代答模型。宿主按当前项目目标重新组装请求。两次请求的工具定义相同且恢复后直接调用成功，是本次工具复用的观察依据。没有直接读取产品内部工具缓存。

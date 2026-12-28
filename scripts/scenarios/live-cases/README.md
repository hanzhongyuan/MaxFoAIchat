# 三组本机聊天盲答

在项目根目录使用 Node.js 24.15 或更高的 24.x 版本、已安装的依赖、本机 Chromium 和已有的 `dist`。请勿在测试中输入个人材料。题目、附件及回答会归档到本机。

每组都复用 [本机聊天宿主](../live-desk/serve.ts)，通过真实聊天界面登录随机临时账号、创建「小满」、发送、刷新、下载核对附件并查看工作记录。每组使用独立进程和独立代答人。只有回环 HTTP 请求获准通过。模型端由文件桥接管，工具由产品执行。完整题面和期望值只提供给主持人。

| 编号 | 用户轮次 | 复核点 |
| --- | --- | --- |
| dispatch | 3 | 三份同名、等长的不同 CSV。逐版重算、比较相邻版本与首版，并核对每份下载内容 |
| clarification | 3 | 先集中确认缺项，补交材料后核算，最后仅更正库存。第一轮和第三轮无附件 |
| unicode | 2 | 长中文、组合 emoji、标点和 LF 原文传入工具，测试超限和等于字节上限 |

## 新测

先生成冻结计划，保留终端中的目录编号和 SHA-256。

~~~powershell
node scripts/scenarios/live-cases/run.mjs --freeze
~~~

在三个终端分别运行以下命令。将 `suite-XXXXXX` 换为本次目录编号。每组只能启动一次。

~~~powershell
node scripts/scenarios/live-cases/run.mjs --start suite-XXXXXX dispatch
node scripts/scenarios/live-cases/run.mjs --start suite-XXXXXX clarification
node scripts/scenarios/live-cases/run.mjs --start suite-XXXXXX unicode
~~~

每个终端显示单独的 `artifacts/live-desk/run-*` 目录。给代答人只转交该目录路径、需完成的用户终答数和[文件收发约定](../live-desk/README.md)。要求一次只读当前请求，独占新建同名答案，不列目录，不读其他文件，不联网。每轮工具调用均要等候下一次真实请求。隔离依赖新对话上下文和操作约定，同一用户下的本地文件没有操作系统级权限隔离。

## 离线复核

~~~powershell
node scripts/scenarios/live-cases/run.mjs --verify suite-XXXXXX dispatch
node scripts/scenarios/live-cases/run.mjs --verify suite-XXXXXX clarification
node scripts/scenarios/live-cases/run.mjs --verify suite-XXXXXX unicode
~~~

在 `artifacts/live-cases/suite-*` 查看预登记计划、摘要和三条运行索引，在对应的 `artifacts/live-desk/run-*` 查看逐请求原文、代答、产品回执、逐轮界面观察、刷新后截图、工作记录和得分。复核会重算本机归档，检查结果是否与首次得分一致。失败时保留已有证据。环境启动失败且未产生请求的尝试不算答题成绩。

结果只说明这里的合成样例和当前环境表现。归档摘要可检查内容是否变化，无法独立证明答题者身份、线上服务性能或界面像素内容的正确性。

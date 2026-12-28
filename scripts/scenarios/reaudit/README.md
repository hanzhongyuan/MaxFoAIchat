# 默认六岗位的用户路径评审

这轮用桌面会话派发六项并行工作。小满看首次试用，知远看团队派工，念安看旧机重登后的记忆及批准，知夏看误派和撤回，启明看中断接续，小禾看交付与备份对账。每项材料限产品说明、验收表、界面文字和历史测试记录。涉及不同岗位的相同流程保留交叉视角。

## 运行评审

在仓库根目录以 Node.js 24 运行。

~~~powershell
node scripts/scenarios/reaudit/run.ts --materials-only
node scripts/scenarios/reaudit/run.ts
~~~

第一条只核对当前选文能否组装。第二条才创建项目并等待六份答复。每轮以 `runner-source.txt` 保存当时的运行器，方便复核同一界面文案后续变更前的评审。

运行器在 `artifacts/reaudit/round-*` 新建临时项目。它复用 `scripts/review/round.ts` 的注册、建群、计划、验收和正式交付流程。六项各用一个默认模板。材料中的数字是原文件行号，`plan.json` 留存源文件摘要与所选行号，`requests` 留存当时实际发出的文案。界面文案没有包含条件分支，后续核实仍须检查真实操作。校验材料时若发现文案已变化，先核对新版本并调整选文，再开新轮。

每个请求交给一名独立代答者，只允许读取该请求的 `input.messages` 和 `input.tools`。按终端给出的对应路径在 `answers` 新建一次 UTF-8 Markdown 正文。代答者不看其他资料，不加载工具，不查仓库或其他答案。目录权限由工作约定限制，同一系统账号下没有操作系统级的隔离。脚本没有监听端口和网络模型回退。正式交付后读回内容并另存 `reports`，临时账号随会话清理。

## 核对实收和复现实验

将第一条命令中的轮次名换成实际目录名。第二条命令可独立运行，无需已有评审结果或外部模型。

~~~powershell
node scripts/scenarios/reaudit/verify.ts round-HdPRvF
node scripts/scenarios/reaudit/check.ts
node --test tests/outbox-assignee.test.ts
~~~

`verify.ts` 用传输编号、岗位和请求正文重算请求引用，对照材料摘要、默认岗位指令、原答、正式交付文件及项目事件与群内回执，确认六个岗位都在首份候选提交前接手。此处使用当前默认模板进行比对，日后模板变动可能导致旧档无法通过。摘要只能核对档案内部的一致性。

`check.ts` 单独新建两名合成用户、三套本机安装目录和嵌入式服务，以演示模型复核试用、派工、已提交后暂停、验收、两版成果及离线待发。结果保存在新建的 `artifacts/reaudit/check-*/check.json`。`passed` 说明脚本中的行为断言成立，待发箱返回字段需另看 `outbox.items`。同名不同人、重邀、换人、丢失回执的专项断言见 `tests/outbox-assignee.test.ts`。

本轮没有安装便携包、操作真实桌面窗口、接入外部模型、付费或真实外发。测试目录模拟了不同设备，自动验收只说明软件收到并交付了指定文本，评审建议仍须逐条复核。

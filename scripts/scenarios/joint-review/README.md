# 十个分项与一次汇总的联合复核

## 离线复核已有轮次

在有原档的仓库根目录使用 Node.js 24.15.0 至 24.x。核对试用场景 `--field` 的存档只需一条命令。它读取 `artifacts/joint-review/round-GGJamm/`，不执行存档中的脚本，不派工、不联网、不改写记录。

~~~powershell
node scripts/scenarios/joint-review/verify.ts round-GGJamm
~~~

预期退出码为 0，`receiptBound` 为 `true`，`capturedVerified`、`answersMatched`、`delivered` 均为 11，`byteDifferences` 和 `answerDifferences` 均为空数组。先看汇总意见可直接打开该轮的 `reports/synthesis.md`。若出现 `drift`，按下文区分历史材料和当前代码。

复核其他轮次时传目录名。省略轮次会查最早的 `round-ozdATE`，其严格核对预期返回 1。没有本机存档时，最后一条命令可用内存样例测试事件顺序。

~~~powershell
node scripts/scenarios/joint-review/verify.ts round-ep2MC8
node scripts/scenarios/joint-review/verify.ts round-ozdATE
node scripts/scenarios/joint-review/verify.ts round-ozdATE --receipts-only
node --test tests/joint-review-timeline.test.ts
~~~

| 轮次 | 源文件 / 选文段数 | 事件 / 群消息 | 现存答复正文与交付一致 | 实收快照 | 退出码（严格 / 仅回执） |
| --- | ---: | ---: | ---: | --- | ---: |
| `round-GGJamm` | 30 / 35 | 46 / 34 | 11/11 | 11 份，回执按请求记录字节摘要 | 0 / 0 |
| `round-ep2MC8` | 24 / 28 | 48 / 36 | 11/11 | 11 份，另有离线核对时记录的整组摘要 | 0 / 0 |
| `round-ozdATE` | 20 / 26 | 46 / 34 | 7/11 | 当时未保存 | 1 / 0 |

三轮各有 11 份 v1 交付稿与回执正文摘要相符，回执均记录外部请求 0 次。有快照的两轮中，当前 `answers/` 与 `captured/` 各 11 份逐字节相同。`round-ozdATE` 的 `answers/` 按接收端规则解码 UTF-8 并去除首尾空白后，`planning`、`memory`、`verification`、`synthesis` 四份仍与交付稿不同。原始记录无法说明改动人或原因。保留这些差异，禁止用交付稿回填实收记录。

`--receipts-only` 仍列出 `answerDifferences`，只允许现存答复与回执正文的差异不影响退出码。两种模式都要求请求、答复、交付文件齐全。若有 `captured/`，还要求每份实收快照去除首尾空白后与回执和交付稿一致。`byteDifferences` 单独报告现存答复与快照的字节差异，仅首尾空白变化不会让严格核对失败。没有快照时该字段为 `null`。

## 检查当前选文与发起新一轮

只检查当前材料时保留 `--materials-only`。下列命令只输出各岗位的选文长度，不创建轮次。`--field` 必须放在前面，省略它会选择另一套常规题目。

~~~powershell
node scripts/scenarios/joint-review/run.ts --field --materials-only
node scripts/scenarios/joint-review/run.ts --materials-only
~~~

[运行器](run.ts)从 `docs/`、`scripts/`、`src/`、`tests/`、`ui/` 选取本地 `.ts`、`.md`、`.csv` 文件，按指定行号摘录，保留原路径和行号。选文须非空，能原样通过文本清理，每个分项拼接后的长度须小于 20,000 个 UTF-16 代码单元。汇总无直接选文，显示 0。源码变动可能使原行号指向别处，发起前应核对选文是否仍能回答问题。

**仅在需要重新派工时**执行 `node scripts/scenarios/joint-review/run.ts --field`。它会在 `artifacts/joint-review/` 新建 `round-xxxxxx` 目录，保存运行器副本和计划，创建临时项目，等待本地答复。按终端打印的目录操作。

1. 逐份读取 `requests/*.json` 的 `input.messages`。十个分项各自只读所附选文，用中文在 320 字内给出原路径、行号和证据不足之处。不得调用工具或声称亲测。
2. 按每个请求的 `reply` 字段，将完整的非空 UTF-8 正文一次性放入 `answers/` 对应文件，不复用旧答复。接收端每隔约 300 毫秒读取一次，连续两次读到相同字节就会尝试接收。建议在目录外写完再移入，避免提交半稿。
3. 十项验收后再读 `synthesis` 请求。只用其中十份已验收结论，按严重程度列三项优先事项和通过条件，说明哪些数字不能合并，保留证据位置和不确定性。中文 600 字以内，禁止调用工具、编造实测或自行发布。按同一方式提交。
4. 等待运行器写出 `receipts.json`。用上面的 `verify.ts` 命令换入新目录名核对。单次模型请求超时设为 20 分钟，计划下发后的整轮等待上限为 40 分钟。中止或缺少回执的目录不能计为完成。

`round-GGJamm` 的十项涉及首次刷新、周报改稿、记忆冲突、知识覆盖、工具与转述纠错、回归判定、百账号计时、技能推荐、发布恢复和群聊补信。汇总优先建议复验通知重试时的可见范围、失联后的消息补齐和原测试集的回归结果。自动验收核对答复传递和交付，无法证明建议中的问题已经发生或修复。字数、引用和结论仍需人工复核。

## 管理员催办

三轮均有建群和计划事件各一条，工作计划群消息一条。每项任务各有接手、提交、验收、交付四条事件，后三步各对应一条群消息。加上十一项任务，全轮共 46 条事件、34 条群消息。仅 `round-ep2MC8` 有两次催办，每次另有事件和群消息各一条。序号从 1 起算。

| 催办岗位 | 项目事件序号 | 群消息序号 | 接手至催办 |
| --- | ---: | ---: | ---: |
| `memory` | 34 | 23 | 184,943 毫秒 |
| `harness` | 41 | 30 | 180,864 毫秒 |

本场景无中途进展或改派记录。按照 [项目复核规则](../../../src/app/projects/review.ts) 和 [管理员发言逻辑](../../../src/app/automation/index.ts)，校验器只接受接手至少 180,000 毫秒、尚未提交的步骤，每项至多一次。事件正文须为“请说明当前进度或需要的帮助。”，群消息须由“AI 管理员”以“管理员”角色发送，正文须在这句话前加上用「」括起的完整任务标题。

导出的催办事件只有时间和文案，群消息只有序号、发送人、角色和正文。校验器按原顺序配对。同次复核有多项到期时，催办事件须按计划顺序连续出现并使用同一时间。输出的 `followUps` 使用项目事件时间，群消息没有独立时间戳。未知事件、错岗、错序、单边缺失和重复催办均不通过。

## 汇总接手时完成了哪些工作

十个分项互无前置依赖，汇总依赖全部十项。`round-GGJamm` 和 `round-ozdATE` 的第 41、42、43 条事件依次为 `verification` 验收、`synthesis` 接手、`verification` 正式交付。`round-ep2MC8` 第 43、44、45 条事件依次为 `harness` 验收、`synthesis` 接手、`harness` 正式交付。三轮汇总接手时十项均已验收，九项已交付，最终十一项均有交付记录。事件顺序不能推算模型同时并发数。

校验器按计划中的依赖顺序，用每份回执的任务版本和已核对的交付稿重建“已验收材料”各段，与汇总请求的整条用户消息逐字比对。三轮各十段全部相符。任务版本来自交付回执，同时核对群消息，无法据此确定代码版本。

## 复核依据

- 核对十一名受派者、系统指令和候选稿提交身份。模板指纹取自十一组岗位、姓名、职责和完整系统消息，复核时逐项比对了 `src/app/defaults/index.ts` 中的默认指令。
- 用 `SHA256(JSON.stringify([传输编号, 岗位, input]))` 重算各请求引用，核对每份请求、答复文件名、正文摘要、接手、提交、验收和交付事件。
- `round-GGJamm` 的 `plan.json` 声明 `answerBinding: sha256-capture-v1`。校验器按请求引用查 `receipts.json` 的 `captures`，逐份核对 `captured/` 原始字节的 SHA-256。快照缺失或摘要不符时，两种模式都会失败。其余两轮没有这项绑定。
- `plan.json` 保存完整源文件摘要和选文行号。校验器始终复算请求内选文摘要，对当前指纹相符的文件再逐行核对。源码变更或不可读会列入 `drift`，不会以当前文本替换历史材料。例如，`round-GGJamm` 的运行器副本早于当前的选文路径校验，`round-ep2MC8` 的选文包含修订前的校验器。
- 校验器为表中三轮保存了运行器副本、计划和回执的基准摘要，另为 `round-ep2MC8` 保存了十一份快照摘要的整组指纹。即使成对删改催办使数量相符，回执摘要也会变化。这些摘要不能充当独立签名。其他兼容轮次不套用这三轮的存档摘要。

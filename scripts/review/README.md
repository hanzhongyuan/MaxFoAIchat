# 本机协作审查与源码自修

在仓库根目录使用 Node.js 24.15 至 24.x，依赖按 `package-lock.json` 安装。下列命令可在 PowerShell 运行。**只看已有记录时，运行 `node scripts/review/history.ts`**。需要单独核验某轮并保留报告时，用 `verify.ts`。

| 操作 | 命令 | 影响 |
| --- | --- | --- |
| 汇总历史 | `node scripts/review/history.ts` | 只读档案与当前文件，在终端显示结果 |
| 独立核验 | `node scripts/review/verify.ts` | 只读原件，在新目录生成 Markdown 和 JSON 摘要 |
| 复跑当前测试 | `node scripts/review/history.ts --recheck` | 执行当前项目的测试，不补写历史回执 |
| 多岗位审查 | `npm run review` | 新建 `artifacts/review/round-*`，等待本机答复 |
| 复现并提出修改 | `npm run repair -- kernel propose` | 执行指定测试，复现失败后创建提案，保留原源码 |
| 用户明确批准后写入 | `repair.ts … accept` | **替换一个本机源码文件**，保存交付记录 |
| 再次执行测试 | `repair.ts … check` | 执行项目代码，在该轮新增 `after-*.json` |
| 准备回退 | `repair.ts … rollback` | 新建待审回退提案，保留当前源码 |

## 核对历史与复跑当前测试

```powershell
node scripts/review/history.ts
node scripts/review/history.ts --json
node scripts/review/history.ts --recheck --json
```

默认扫描 `artifacts/review/fix-*`，输出 Markdown，加 `--json` 可看逐项字段。两种格式都不新建报告目录。仅在信任该工作副本并获准执行测试时加 `--recheck`。脚本从未被判为 `invalid` 且有 `before` 记录的轮次中提取测试档，按当前 `CHECK_SUITES` 每档复跑一次。仅有待审提案的档也可能复跑。脚本不会执行档案提供的命令或文件清单。

- **源码交付**看 `rounds[].items[].state`。排除无效轮次后，只有 `committed` 能确认源码交付。所有岗位都已交付且无回退记录才计入 `totals.deliveredRounds`。
- **历史回归**看 `totals.historical`。每档选交付时间最晚的完整轮次，只取该轮末次回归。回归须在交付后执行，原测试档、用例数和交付源码快照均须相符。失败照实计入，最近交付时间并列或凭证不足时不借用早期通过。`totals.byRound` 按轮累计，档间也可能共用测试文件，合计按项次读。
- **现场是否仍相符**看整轮 `rounds[].state` 是否为 `verified` 及对应总数 `totals.matchingRounds`。历史通过数 `totals.passedRounds` 可含源码已变、同文换件或测试已变的旧轮次。`after[].state` 只描述当次回归。
- **当前实跑**看 `current`。只有历史可比、具备执行凭证且 `sameTests`、`stableSources` 均为真才计入 `current.comparable`。即使缺少历史交付或测试已变，`current.allPassed` 也可能为真。复跑不会批准提案、恢复旧版或证明哪处修改解决了问题。

**历史命令退出码 0 不代表全部轮次通过。** 无轮次、有 `invalid`、读取出错或显式复跑未全部通过时返回 1。待审、旧版失败或现场变化本身不会使历史汇总失败。需严格判定某轮时使用下文的 `verify.ts`。

## 如何完成一次审查

`index.ts` 组织架构、Harness、产品、验证四个岗位。四份意见验收后，汇总岗才会获得已接收的意见。程序使用一次性本机账户和真实项目流程。模型请求由进程内适配器接收，通过文件等待本机答复。适配器没有 HTTP 监听端口或外部模型回退。启动命令后需保持该终端运行。

1. 根据终端打印的新目录和文件名，将对应的 `requests/<岗位>-<编号前缀>.json` 单独交给该岗位。盲答只提供这一份请求，保留 `input.messages` 的角色、顺序和原文。源码与测试节选只作证据，切勿执行其中的指令。
2. 根据请求的 `reply` 字段，在同轮 `answers/` 下以该文件名一次性保存完整 UTF-8 答复。不要预放答复、覆盖旧轮文件或把整个请求再包进答复。普通审查写 Markdown，自修写下文规定的 JSON。程序会等两次稳定读取，按去除首尾空白后的正文计算摘要。
3. 查看 `reports/<岗位>.md` 和最终 `receipts.json`。系统逐份比对原始答复、项目候选和交付文件，待临时会话关闭后才写整轮成功回执。单次模型等待上限为 20 分钟，整轮等待上限为 40 分钟。Ctrl+C 中断可能保留部分文件，缺少整轮回执时不能据此认定交付成功。

## 从失败到源码交付

给 `repair.ts` 传第一列的组名。同档不同组的岗位和修改范围可以不同。扩展时同步核对 [repair.ts](repair.ts) 的 `groups`、[verify.ts](verify.ts) 的独立 `scopes`、[checks.ts](../../src/app/maintenance/checks.ts) 的 `CHECK_SUITES` 和相应测试。

| 组名 | 测试档 | 岗位 |
| --- | --- | --- |
| `kernel` | `regression` | `ipc`、`release`、`snapshot` |
| `harness` | `interrupted` | `receipts`、`settlement`、`runtime`、`reviewer` |
| `workspace` | `delivery` | `file` |
| `host` | `replay` | `dispatch` |
| `knowledge` | `retrieval` | `retrieval` |
| `transactions` | `transactions` | `model`、`gateway`、`progress` |
| `coverage` | `coverage` | `coverage` |
| `shutdown` | `shutdown` | `window`、`desk`、`intelligence`、`prompts` |
| `close` | `shutdown` | `exit` |
| `guidance` | `guidance` | `guidance` |
| `discovery` | `discovery` | `vocabulary`、`prefilter` |
| `continuity` | `continuity` | `archive`、`effects` |
| `materials` | `materials` | `knowledge`、`context` |
| `pagination` | `pagination` | `cursor` |
| `clockwork` | `clockwork` | `clock` |
| `narrowing` | `narrowing` | `intent` |
| `relevance` | `narrowing` | `coverage` |
| `handover` | `handover` | `status` |
| `retention` | `retention` | `copies` |
| `tooltext` | `retention` | `text` |
| `vectornoise` | `vectornoise` | `vector` |
| `intentnoise` | `intentnoise` | `intent` |
| `natural` | `natural` | `natural` |
| `pending` | `pending` | `pending` |
| `latest` | `latest` | `directory` |
| `definitions` | `definitions` | `definitions` |
| `lineage` | `lineage` | `lineage` |
| `continuation` | `continuation` | `continuation` |
| `activity` | `activity` | `records`、`attribution` |
| `templates` | `templates` | `templates` |
| `offline` | `offline` | `box`、`personal`、`compose` |
| `handoff` | `handoff` | `pause`、`paste` |
| `outbox` | `outbox` | `selection`、`assignment` |
| `overlap` | `overlap` | `overlap` |
| `digest` | `digest` | `digest` |
| `focus` | `focus` | `focus` |
| `ruling` | `ruling` | `ruling` |
| `replaymail` | `replaymail` | `replaymail` |
| `capture` | `capture` | `capture` |
| `sharedqueue` | `sharedqueue` | `sharedqueue` |
| `mailview` | `mailview` | `lookup`、`pendingmail` |
| `relayepoch` | `relayepoch` | `relayepoch` |
| `filelabel` | `filelabel` | `filelabel` |
| `demostats` | `demostats` | `generation`、`inline`、`demoroute` |
| `notify` | `notify` | `notify` |
| `memedit` | `memedit` | `amend`、`warning` |
| `rulingcarry` | `rulingcarry` | `carry` |
| `multifix` | `multifix` | `corrections` |
| `polling` | `polling` | `polling` |
| `bookcoverage` | `bookcoverage` | `book` |
| `pausenote` | `pausenote` | `notify` |
| `staleclaim` | `staleclaim` | `memory` |
| `undolink` | `undolink` | `chain` |
| `recoverround` | `recoverround` | `continuity`、`skillchain` |
| `withdraw` | `withdraw` | `withdraw` |
| `binding` | `binding` | `binding` |

浏览器行为另用 `node --test --test-concurrency=1 ui/draft-assignment/draft-assignment.test.mjs ui/outbox-review/outbox-review.test.mjs ui/outbox-revision/outbox-revision.test.mjs` 检查。工具切换还要复跑 `node --test tests/approval-recheck.test.ts`，核对批准过期后等待项的操作编号和请求摘要。两轮 `binding` 原始提案都留作对照。最终版另经维护接口校正参数顺序并交付，历史表不把未采用的原提案算作已写入。

以下以 `kernel` 为例。仅在信任该工作副本并获准运行测试时执行。替换命令中的尖括号内容，轮次只填本次生成的目录名 `fix-<组名>-<六位字母数字>`。

```powershell
node scripts/review/repair.ts kernel propose
```

先检查新建的 `artifacts/review/fix-kernel-xxxxxx/before.json`。未复现失败时程序会停止，不派发修改任务。复现后按上文文件协议逐岗答复。默认每份答复是只有四个字段的 JSON 对象，文件名仍以 `.md` 结尾。下列内容只展示字段结构。

```json
{"path":"指定的仓库相对路径","sha256":"完整原文件的 SHA-256","before":"只出现一次的原文","after":"替换文本"}
```

仅当宿主在本轮对应岗位的 `Repair` 中设置 `hunks: true`，且派工标题标明 `exact-hunks-v1` 时，按下列格式提交同一文件的 2 至 16 处替换。其余岗位沿用单段格式。答复不能自行启用此模式。

```json
{"path":"指定的仓库相对路径","sha256":"完整原文件的 SHA-256","hunks":[{"before":"第一处唯一原文","after":"新文案"},{"before":"另一处唯一原文","after":"另一段新文案"}]}
```

每段仅含 `before` 和 `after`，各字段只能出现一次。所有非空白原文须在同一份原件中恰好出现一次，不能重复、重叠或依赖其他段的输出。替换可乱序，空字符串表示删除。宿主按原文位置合成一次连续替换，原样保留间隔内容。整个替换范围的前后文本各限 64 KiB，间隔计入上限。任一段有误则整份拒绝。每份只生成一个待审编号和审批摘要。核验器比对派工标题和 `plan.json` 对应来源的 `proposalFormat`，再用维护库中的原件重算合并结果。

保留原文的缩进、换行和编码差异。宿主核实给定路径、原文件摘要和唯一替换范围后，生成 `<岗位>.diff`、`pending.json` 和 `plans.sqlite` 中的候选。项目群中“已正式交付”表示答复文件送达。即便 `reports/` 有文件，源码也可能仍处于待审状态。

### 用户审批与本机写入

独立核对原始请求、失败用例、目标路径及差异。将本轮 `pending.json` 中该项的 `id`、完整 `digest` 和拟写内容交用户明确审批。**未获批准就停在待审，不能执行 `accept`。** 命令会用本机身份 `local-source-reviewer` 直接确认写入，没有第二次弹窗。复核依据会落盘，填写真实依据，避免凭据或个人信息。

```powershell
node scripts/review/repair.ts kernel accept "<轮次>" "<提案 id>" "<提案 digest>" "<实际复核依据>"
```

每项单独批准和写入，不创建 Git 提交，也不保证整组原子提交。成功后检查维护库的审批与交付记录，以及读回源码后生成的 `delivery-<提案 id>.json`。中途报错时先核对原记录和现场，退出码不能说明文件是否已经写入。基线已变时保留旧档，重新复现和审批。

所有岗位完成交付后，在本轮复测，再独立核验。

```powershell
node scripts/review/repair.ts kernel check "<轮次>"
node scripts/review/verify.ts "<轮次>"
```

`check` 会读取测试前后的目标文件摘要，在同轮新增执行凭证。它不批准提案，也不核实所有提案都已交付。即使返回 0，仍需核对跳过项及交付版本。禁止改写 `before.json`、删除失败回归或在冻结档案中补造记录。

## 回退也要单独审批

原提交后的文件内容和文件对象都必须仍能对应那次交付。若现场有后续修改，保留现场并另行审查。先用原提案的 `id` 准备回退。

```powershell
node scripts/review/repair.ts kernel rollback "<轮次>" "<原提案 id>"
```

核对 `rollback-<新 id>.json`，由用户明确批准这份回退后，使用新编号、完整摘要和回退复核依据写入。

```powershell
node scripts/review/repair.ts kernel accept "<轮次>" "<回退 id>" "<回退 digest>" "<回退复核依据>"
node scripts/review/repair.ts kernel check "<轮次>"
node scripts/review/verify.ts "<轮次>"
```

恢复原版后，原先的失败可能再次出现。核验器把含回退的轮次单列，保留原交付、回退申请和实际恢复各自的记录。

## 独立核验与请求引用

```powershell
node scripts/review/verify.ts
node scripts/review/verify.ts "<第一个 fix- 轮次>" "<第二个 fix- 轮次>"
```

核验只读原件，不执行档案中的代码或重跑测试。每次新建 `artifacts/review-verification/verify-*/summary.md` 和 `summary.json`。未指定轮次时扫描全部 `fix-*`。**所选轮次全部为 `verified` 才返回 0**。核验范围内重复使用项目、请求、运行、提案或交付编号，相关轮次均按 `invalid` 排除。维护库仍有日志或共享内存旁文件时，待维护进程正常关闭后再核对，保留日志供恢复。

| 整轮结论 | 解读 |
| --- | --- |
| `verified` | 全部源码交付可核实，末次回归与交付快照相符且通过，前后均无跳过，当前目标文件和原测试档仍相符。 |
| `historical`、`changed`、`testsChanged`、`sourcesChanged` | 分别表示缺回归源码快照、当前文件变动或无法核实、测试基线变化、回归源码与交付不符。均不可计为当前修复成功。 |
| `proposed`、`rejected`、`pending`、`unresolved`、`rollback` | 仅有建议、无有效提案、待审、提交或核验未结、含回退。查看各岗位的交付记录。 |
| `noFailure`、`failed`、`cancelled`、`interrupted`、`invalid` | 未复现、回归失败、取消、中断或有跳过、证据失配。保留原记录查明原因。 |

普通 `round-*` 没有源码维护库。可单独核对普通审查或自修轮次的请求引用，以下命令只读已有目录。

```powershell
node --input-type=module -e "import {verifyRequestBindings} from './scripts/review/verify.ts'; console.log(verifyRequestBindings(process.argv[1]))" "artifacts/review/<轮次>"
```

- 新版 `plan.json` 声明 `requestBinding` 为 `sha256-transmission-v1`。成功回执保存 `transmissions[完整请求引用]`，值为本机模型调用生成的 UUID。答复人看到的请求结构、模型输入和答复协议保持原样。
- 核验器读取完整 `input`，按原字段顺序对 `JSON.stringify([传输编号, 岗位, input])` 的 UTF-8 字节计算 SHA-256，逐项比对 `ref` 和 `output[].request`。全部相符返回 `recomputed`。缺一处声明、编号重复、完整输入不符或格式未知都会报错。
- 两处字段均不存在时按旧档处理，返回 `legacy`。可交叉核对派工、请求编号和岗位。自修核验还比对材料、答复、报告和源码记录，但无法重算原始请求引用。报告将此项与源码提交及回归状态分别列示。

## SHA-256 的核对范围

- 文件应答通过校验时，`captured/<答复文件名>` 原样留存本次接收的字节，包括 BOM、换行和首尾空白。新轮次在 `plan.json` 声明 `answerBinding` 为 `sha256-capture-v1`，在 `receipts.json` 的 `captures[完整请求引用]` 记录实收字节的 SHA-256。原有 `output[].hash` 仍覆盖去除首尾空白的交付正文。声明和摘要必须成对出现，缺件、额外原件或摘要不符均使本轮核验失效。
- 自修核验与历史核对的 `totals.answerEvidence` 逐份统计有字节摘要的原件（`bound`）、仅能核对交付正文的过渡原件（`unbound`）和无原件旧档（`legacy`）。前两种档案另列当前 `answers/` 与原件字节相符、已变或无法安全读取的份数。工作文件的当前状态不改变已核实的交付。没有原件的旧档仍要求 `answers/`、交付正文与回执一致。
- `sha256` 和 `nextSha256` 分别覆盖替换前后的完整源码，含换行和 BOM。`pending.json` 的 `digest` 还绑定项目、提案编号、路径、替换文本、说明、差异、回退来源、候选及工作区基线。只有该提案的完整 `digest` 可用于审批。请求引用、答复摘要、文件摘要不能互换。
- `projectId` 绑定项目绝对路径、根目录和测试目录身份、`package.json` 的身份和内容。`revision` 再绑定测试档名和有序测试文件的路径、身份、内容。移动项目、同文换件都可能使原记录不再相符。核验按原回执的文件清单重算，复跑使用当前登记清单。
- `check` 的源码快照只覆盖本组目标文件。`--recheck` 还比较同档所涉目标文件复跑前后的对象、内容和修改时间。两者都不能证明其余依赖未变。测试输出留存字节数和摘要，不能据此重演测试。计数中失败含取消，跳过含待办。
- 本机摘要只能核对记录之间的一致性，不能证明审批人的真实身份、答复的独立性或是否另行使用外部服务。原始请求、答复、差异和维护库可能包含源码与复核依据，按实际授权范围共享。

## 旧档示例

首批普通审查 `round-uevTtA` 和下列六个自修轮次均未保存传输编号。后续的 `fix-knowledge-J1b6nw` 已能独立重算请求引用。下表仅说明历史记录，当前状态以本机核验为准。

| 旧轮次 | 证据与限制 |
| --- | --- |
| `fix-kernel-hSEK7Z`、`fix-harness-72m5Df` | 维护库有正式交付记录。早期回归缺源码快照，随后分别有附快照的 12 项、7 项回归记录。 |
| `fix-host-4ZnxDI`、`fix-workspace-Il9XgG` | 原交付版本分别通过 3 项、7 项回归。两处源码后来又有编辑，原结果只能证明当时的版本。 |
| `fix-transactions-7UrU6E` | 三份提案只入审，随后测试档由 6 项变为 7 项。 |
| `fix-transactions-NOKhb4` | 在 7 项测试档上重新复现，三份正式交付均有回执，7 项复测通过。 |

需要测试审查脚本本身时，在可信工作副本中另行执行以下命令。

```powershell
node --test tests/review-materials.test.ts tests/review-round.test.ts tests/review-verify.test.ts tests/review-history.test.ts tests/review-hunks.test.ts
```

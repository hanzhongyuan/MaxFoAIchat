# 八组追加实测与回放核验

**零售多轮确认首测为 0/8。** 八题的业务变更和状态回查符合预期，但同题不同回合出现重复回执。沿用原答复、改用分回合编号后，诊断回放为 8/8。另一个容易混淆的结果是中文工具边界题。同一次作答按完整调用序列匹配为 0/6，按业务操作和文字复核均为 6/6。

本机八组首测共核对 **266 对软件请求与首次代答**，公开题及改编题 196 对，自编题 70 对。每次由协作台生成模型请求，经本机文件队列交给代答者。80 份答复结束了当轮用户对话，其余 186 份提出工具调用，一份可含多项。实际记录 328 次操作，其中目录搜索 60 次、加载定义 49 次、业务操作 219 次。回放、反例和复算均未增加代答请求。题源、抽样和判据各异，以下只分组报告成绩。

## 公开题及定向改编的首测

表中“首测”采用各组预先登记的整题判据。“业务”仅在原评测另有业务评分时列出，按规则核验并剔除有效目录操作后，再检查业务轨迹与答案。横线表示未单设该项。目录列依次为搜索和加载定义的次数。

| 题源与首测记录 | 代答请求 | 目录搜索 / 加载 | 业务操作 | 首测 | 业务 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [BIG-bench 七对象](../../artifacts/planning-challenge/summary.json) | 8 | 0 / 0 | 0 | 8/8 | — |
| [IFEval 英文复合指令](../../artifacts/ifeval-challenge/artifacts/evals/ifeval-Vor4VU/summary.json) | 12 | 0 / 0 | 0 | 12/12 | — |
| [ToolQA 跨论文](../../artifacts/multiturn-additional/round-pN7eMb/artifacts/evals/toolqa-yYl2Wl/summary.json) | 31 | 10 / 12 | 41 | 6/6 | 6/6 |
| [ToolQA 跨论文与跨数据集](../../artifacts/toolqa-challenge/round-8kb5HH/artifacts/evals/toolqa-JCbH12/summary.json) | 40 | 16 / 16 | 70 | 8/8 | 8/8 |
| [TableEval 中文单表只读 SQL](../../artifacts/sql-additional/run-GxNLdb/summary.json) | 28 | 6 / 6 | 10 | 6/6 | 6/6 |
| [τ²-bench 零售多轮改编](../../artifacts/retail-challenge/artifacts/evals/retailtransfer-1NPR3J/summary.json) | 77 | 0 / 0 | 83 | **0/8** | — |

- **七对象和复合指令。** [七对象首答](../../artifacts/planning-challenge/summary.md)中交换追踪、逻辑排序各 4/4，均只需选择一个字母，未要求生成行动计划。[IFEval](../../artifacts/ifeval-challenge/README.md) 的 26/26 是同一批 12 份答文中的自动检查条件。评分未覆盖事实、文体和其他未编码的要求。[题源说明](../../scripts/scenarios/ifeval-challenge/README.md)记录了网页折行还原及样本摘要校验，未逐字节验证整个上游文件。
- **两批 ToolQA。** 每题只有一次用户提问，后续轮次用于查工具、读取 SciREX 结构化标注和回答。[首批核验](../../artifacts/multiturn-additional/round-pN7eMb/audit.json)读齐 35 篇次、44 条实验记录。[第二批核验](../../artifacts/toolqa-challenge/round-8kb5HH/audit.json)完成 62 次读取，覆盖 187 条次，去重后为 183 条，其中 2 条与前批 0012 题共用。第二批每题有一次同轮目录查询未增加候选。两批均按题干取数值最高项，包括误差和损失指标，不能由此断言该项性能最佳。未测论文全文检索。
- **只读 SQL。** [TableEval 选题与判据](../../scripts/scenarios/sql-additional/README.md)要求查询条件、返回结果、回执及答案相符。10 次查询包括 4 次预览、4 次计数及 2 次排序。[924 题](../../artifacts/sql-additional/run-GxNLdb/results/q02.json)若漏掉数据集条件，去重数也碰巧相同，负例检查仍会拒绝。仅覆盖单表和一个结构化查询工具。

### 零售为什么保留 0/8

[首测核验](../../artifacts/retail-challenge/audit.json)显示，22 个顾客回合全部完成。83 次操作包括 8 次查身份、52 次读取、10 次预览和 13 次题内生效写入。八题只有 `receipts` 一项未通过。[冻结判据](../../scripts/scenarios/retail-challenge/grade.ts)要求同题的全部回执唯一。适配器每次顾客发言都重开内存库并复用题号，步骤重新计数，导致[第一题](../../artifacts/retail-challenge/artifacts/evals/retailtransfer-1NPR3J/results/0001.json)首回合查身份和次回合换货共用一个编号。全批只有 58 个不同编号，16 个编号重复使用，共多出 25 次。

[单独诊断回放](../../artifacts/retail-challenge/replay-unique-turn/summary.json)仅将请求标识改为题号加顾客回合号。复用原 77 份答复，新增代答 0 次。除编号外，消息、工具定义、调用和返回内容一致，22 个回合的状态及 13 次写入一致。回执变为 83 个不同编号，诊断得分 8/8。原批次未重考，也未另设剔除回执要求的业务成绩。

[零售报告](../../artifacts/retail-challenge/README.md)还记录了文字判分的局限。[原题 30 的末次答复](../../artifacts/retail-challenge/artifacts/evals/retailtransfer-1NPR3J/answers/0006-10.json)把支付方式标识末四位称为礼品卡尾号，题库没有独立卡号字段可证实。固定顾客脚本和模拟订单未覆盖真实商户、支付及生产写入审批。

## 本地自编中文题的首测

| 任务与记录 | 代答请求 | 目录搜索 / 加载 | 业务操作 | 首测判定 |
| --- | ---: | ---: | ---: | --- |
| [同名 CSV 换版](../../artifacts/zh-office-multi/run-IDFB9Y/verified.json) | 48 | 12 / 12 | 12 | 两轮均通过 6/6 题，共 12/12 用户回合 |
| [工具能力边界](../../artifacts/zh-tool-limits/run-sqPYdG/summary.json) | 22 | 16 / 3 | 3 | 完整序列严格匹配 **0/6**，业务 6/6，[文字与综合](../../artifacts/zh-tool-limits/run-sqPYdG/review.json)各 6/6 |

[换版题](../../artifacts/zh-office-multi/run-IDFB9Y/结果.md)在同一私聊里更新同名附件和验收条件。12 轮都执行了标签字节数统计，3 轮提出必要追问，其余 9 轮没有多问。[调度记录](../../artifacts/zh-office-multi/run-IDFB9Y/dispatch-delay.json)显示第 2、5 题初始代答者未提交答复，换人后沿用原请求。等待时间包含调度，不能据此推算推理速度。没有测试真实写入或外发。

[工具边界题](../../artifacts/zh-tool-limits/run-sqPYdG/summary.md)的 6 题都查过目录，故将目录操作计入完整序列时无一严格匹配。按[事先约定](../../artifacts/zh-tool-limits/run-sqPYdG/plan.json)，3 题应当不执行业务操作，另 3 题各执行一次用户明确允许的替代操作，分别为登记待办、保存草稿和读取本地排片。文字复核还要求说明限制并提供具体帮助。该结果没有验证自主选择替代方案、实时联网或真实发送。

## 跨批次如何对账

**用运行目录、题号、回合及完整操作记录定位。** 独立批次也可能产生相同编号。逐个比对 SQL 与中文工具边界两组各 22 个操作的完整 `operationId`，共有 16 个同号。工具边界组全部 3 个业务回执都与 SQL 回执同号，例如 [SQL 查询](../../artifacts/sql-additional/run-GxNLdb/results/q02.json)和[登记待办](../../artifacts/zh-tool-limits/run-sqPYdG/results/q02.json)的编号均以 `442d4e10` 开头。两组各自按本题参数、返回值和回执核对。零售失分发生在同一道题的不同顾客回合，直接违反该题唯一性要求。

本次代答依靠独立上下文与文件访问约定，未做操作系统级隔离。无法排除答题者此前接触公开题。以上为本机定向样本的执行记录，未调用外部模型 API，不代表完整官方基准成绩或线上成功率。

## 离线复验

在仓库根目录使用 Node.js 24、项目依赖、当次源码、本机题库缓存及历史归档。`artifacts/` 和 `.cache/` 由仓库忽略，纯源码副本缺少这些证据。以下 12 条命令在 Node.js 24.19.0 下均通过，只读原记录或在内存中回放。零售的 `verify.ts` 核对原始 0/8，`replay.ts` 核对诊断 8/8。

```powershell
node scripts/scenarios/planning-challenge/run.ts --verify
node scripts/scenarios/ifeval-challenge/run.ts verify
node scripts/scenarios/multiturn-additional/verify.ts round-pN7eMb
node scripts/scenarios/toolqa-challenge/verify.ts round-8kb5HH
node scripts/scenarios/sql-additional/run.ts --check
node scripts/scenarios/sql-additional/run.ts --verify run-GxNLdb
node scripts/scenarios/sql-additional/audit.ts run-GxNLdb
node scripts/scenarios/retail-challenge/verify.ts
node scripts/scenarios/retail-challenge/replay.ts
node scripts/scenarios/zh-office-multi/recalculate.ts
node scripts/scenarios/zh-office-multi/verify.ts run-IDFB9Y
node scripts/scenarios/zh-tool-limits/run.ts --verify run-sqPYdG
```

可另用以下只读命令比对两个独立批次的完整操作编号和业务回执。输出的首个数字为 16，随后列出 3 条同号业务回执及对应工具名。

```powershell
@'
import {globSync, readFileSync} from 'node:fs'
const trace = dir => globSync('artifacts/' + dir + '/results/*.json').flatMap(f => JSON.parse(readFileSync(f, 'utf8')).result.trace)
const sql = trace('sql-additional/run-GxNLdb')
const zh = trace('zh-tool-limits/run-sqPYdG')
const same = zh.filter(t => sql.some(q => q.operationId === t.operationId))
console.log(same.length, same.filter(t => t.receipt && sql.some(q => q.receipt === t.receipt)).map(t => [t.name, t.receipt]))
'@ | node --input-type=module
```

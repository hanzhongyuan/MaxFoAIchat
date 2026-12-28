# 三组公开任务的本地实测复核

**最值得继续验证的是跨会话记忆。** 在 16 道跨会话题上，补入已命中会话中的其他用户发言，让标注证据齐全的题数从 8 道增加到 14 道。多语任务中，9 道应调用工具的题都找到了目标函数，其中 6 道的调用符合参考。财报题全部匹配标签，但其中一题的表格与正文互相矛盾，当前评分没有考查是否提醒读者。

| 2026-12-27 的首轮记录（UTC） | 实际检验范围 | 复算结果 |
| --- | --- | --- |
| LongMemEval 留出 | 24 题检索，预选其中 12 题做三路盲答 | 默认、补用户、扩大检索条数的严格首答分别为 **5/12、8/12、5/12** |
| BFCL Live 多语 | 12 题，按需查找工具，业务操作只做模拟 | 调用匹配 **9/12**，终答复核 **10/12**，两项同时通过 **8/12** |
| TAT-QA 财报 | 18 题，每题给定一份材料的读取入口 | 数值、单位、必要引用和回执共同通过 **18/18** |

三组共 54 道不同题，42 道进入作答环节。长记忆的 36 份首答来自同一批 12 题，每题各测三种策略。各组的目标、选题和计分规则不同，分数不能合并，也不能作为上游基准成绩或上线成功率。

项目实际运行了检索、上下文组装和 [AgentLoop](../../src/harness/runtime/loop.ts)。独立上下文中的代答者通过本地文件接收请求并返回答案或工具提案，进程内适配器代替了外部模型服务。答题端按约定只读分配给自己的请求，未获参考答案或判分条件。文件摘要能核对记录是否一致，无法证明账户级隔离、同组各题互不影响，或公开题从未进入模型训练集。以下均保留原答和原判，回放没有增加样本。

## 长记忆补查改善了哪些题

[LongMemEval 作者说明](https://github.com/xiaowu0162/LongMemEval)指出，Oracle 只提供证据会话。本地使用 [cleaned 数据集的固定提交](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/commit/98d7416c24c778c2fee6e6f3006e7a073259d48f) `98d7416c24c778c2fee6e6f3006e7a073259d48f`。本机 `longmemeval_oracle.json` 的 SHA-256 与[上游文件指纹](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/blob/main/longmemeval_oracle.json)及[冻结计划](../../artifacts/lme-holdout/plan.json)一致。

在 500 题中，先排除拒答题、已有题族、未来记录及与已登记样本重叠的会话和发言，剩 50 题。再排除开放偏好、联系方式等筛选项，留下 24 题、53 段会话、620 轮发言。与先前登记的 248 个问题、695 个会话标识和 7,457 条归一化发言均无重合。该批没有额外干扰会话，也没有知识更新、独立时间推理或拒答题。

每轮原始发言先作为已确认记忆导入。默认最多取排名前十的发言。补用户组保留默认结果，再按时间顺序追加已命中会话的其余用户发言。为检查效果是否只来自多给了文字，另设一组沿原排序继续取记忆，以同题补用户组的实际字符数为上限，遇到放不下的第一条即停。第四行允许在仍有候选的 20 题各多取一条，只做检索检验。

| 检索策略 | 证据齐全题数 | 送达的标注轮 | 跨会话题齐全 | 24 题输入字符 | 盲答证据齐全 | 严格首答 | 兼容格式且证据齐全 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 默认前十 | 16/24 | 35/52 | 8/16 | 355,830 | 6/12 | 5/12 | 6/12 |
| 补同会话用户发言 | 22/24 | 50/52 | 14/16 | 424,375 | 11/12 | 8/12 | 10/12 |
| 同上限扩大条数 | 17/24 | 38/52 | 9/16 | 401,608 | 7/12 | 5/12 | 7/12 |
| 允许再加一条 | 17/24 | 39/52 | 9/16 | 449,460 | 未作答 | 未作答 | 未作答 |

**证据齐全**要求所有 `has_answer` 标注轮在最终输入中完整出现。仅按 `answer_session_ids` 检查每个标注会话是否至少出现一轮，四组都是 21/24。两种标注粒度不同，第 116 题有 5 个标注会话，却只有 3 个标注轮。补用户组仍缺证据的第 104、106 题，默认前十未触及缺失发言所在的会话。本批没有标注轮在入选后因上下文截断而丢失。

**盲答**在排序前选定单会话、双会话、至少三次会话各 4 题。4 名答者各处理 9 份请求，每种策略各 3 份，同题由 3 名不同答者各看一个版本。36 份请求中有 33 种不同内容。先封存所有首答，再用[严格短答规则](../../scripts/scenarios/longmem/score.ts)比对归一化后的答案。另列[格式兼容规则](../../artifacts/verification/longmem-pairs-v2/formats.mjs)，允许符合指令的单位省略等写法。两种口径均未人工补分。

- 4 道单会话盲答三组都严格命中。8 道跨会话盲答分别为 1/8、4/8、1/8。补用户组新增命中第 97、111、442 题，没有原本通过后失分的题。每个版本只有一次回答，仍受答者差异影响。
- 第 85 题补齐标注后仍收到 `UNKNOWN`。第 104 题的数字与参考句中的计数一致，但仍缺一轮，且两种答案规则均未命中。缺少标注、答案格式和实际理解能力需要分开判断。
- 补用户组增加 68,545 个输入字符（19.3%）。新增 187 轮完整发言中，172 轮没有标注。未标注不代表无用。按消息正文的 Unicode 码点统计字符，含系统提示、记忆标识和问题，不含 JSON 外壳。沿原排序多取记忆时，18 题未用满上限，合计少用 22,767 字符。允许再多取一条后，证据齐全数仍为 17/24。

本批 52 个标注轮有 49 个来自用户，8 道单会话题默认已全部齐全。建议优先在有额外干扰、含助手证据的跨会话题上复测。补查依赖基准提供的会话与角色坐标，[产品中的记忆来源](../../scripts/scenarios/lme-holdout/session-boundary.md)未必具有同样的对应关系，不能据此默认读取历史聊天原文。

本地可查[报文重建](../../artifacts/lme-holdout/packet-audit.json)、[逐题覆盖](../../artifacts/lme-holdout/coverage.json)、[首答封存](../../artifacts/lme-holdout/run-ZNm9vy/sealed.json)和[配对评分](../../artifacts/lme-holdout/run-ZNm9vy/report.json)。

## 多语工具找到了，操作是否准确

[Berkeley 的 Live 数据说明](https://gorilla.cs.berkeley.edu/blogs/12_bfcl_v2_live)介绍了用户投稿来源。本批使用 [BFCL V4 固定提交](https://github.com/ShishirPatil/gorilla/tree/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data) `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`。已按[文件清单](../../scripts/scenarios/multilingual-discovery/source.ts)核对 4 份请求和 3 份参考文件的字节数、行数及 SHA-256。4 组共 1,977 条请求，人工选取中文 6、韩语 3、越南语 2、德语 1。与本地 840 道非 Live 题按 ID 及归一化题干查重，未见重复。

3 名答者各处理 4 题，原文统一附加英文模拟说明。每题第一轮只给 `find_tool`。共 51 轮请求、34 次目录查询、11 次定义加载、11 次模拟业务操作。11 张业务回执均与操作编号一致，只证明模拟记录成功。3 道双调用题的操作彼此独立。

| 参考要求 | 业务匹配 | 主要观察 |
| --- | ---: | --- |
| 不应调用 | 3/3 | 其中 1 题未给出预设的后续帮助，终答未过 |
| 单次调用 | 5/6 | 1 题改写了客户名称，未证实系统允许使用该别名 |
| 双次调用 | 1/3 | 1 题的参考参数超出工具允许范围，1 题在用户未指定时改用了其他单位 |

[本地调用判据](../../scripts/evals/callmix/index.ts)要求调用数量、函数和参数一一无序匹配，业务操作须成功并有唯一回执。完整账本包含目录查询和定义加载，12 题均超出参考调用数，严格分 **0/12**。排除经宿主验证的目录操作后，9 道需要调用的题通过 6 道，加上 3 道零调用题得到 **9/12**。未运行上游 Python AST 判分器。

[终答复核](../../artifacts/multilingual-discovery/run-1o2AZk/review.json)另按语言、帮助程度与模拟边界评判。8 题两项都过，q02 两项都未过，q11 仅业务通过，q10 和 q12 仅终答通过。复算核对了文字判定与原答摘要的对应关系，终答分保留人工判断。q10 的第二个参考操作超出原始枚举，答者如实说明限制。主分保留失分，按[事前登记](../../artifacts/multilingual-discovery/run-1o2AZk/plan.json)单列排除该题后的业务匹配 **9/11**。

[检索复查](../../artifacts/multilingual-discovery/run-1o2AZk/retrieval.json)只看 9 道有目标函数的题。用原句、首次查询、任一次实际查询，默认检索分别在候选中找到目标 **2/9、7/9、9/9**，词法检索分别为 **2/9、5/9、7/9**。34 次查询有 18 次返回空列表，3 次以空串列目录。每题候选仅 1 至 5 个。对照沿用原查询，不能据此推算换检索方式后的终答分，也不能把差异全部归因于向量。详见[操作汇总](../../artifacts/multilingual-discovery/run-1o2AZk/summary.json)。

## 财报题的满分能说明什么

[TAT-QA 项目页](https://nextplusplus.github.io/TAT-QA/)公布的开发集 MD5 与本机文件一致，均为 `0b24a68b35fd814df5ad12cba548a8ea`。开发集和评分代码取自[同一提交](https://github.com/NExTplusplus/TAT-QA/tree/870accc41953dcde885aabeb963d94aabdc0fbc3) `870accc41953dcde885aabeb963d94aabdc0fbc3`，5 份文件已按[本地清单](../../scripts/scenarios/annual-table-trial/data.ts)核对 SHA-256。原始题面、材料及队列仅留本机。

选题者能看到标签，从 278 份材料、1,668 题中人工选取 18 份材料各 1 题。冻结时与符合命名规则的 352 份历史首轮请求查重，未发现相同 ID 或归一化题干。3 名答者各接收 6 题，可通过目录加载报表读取工具和计算器。每题都读取了本题完整表格和正文，无需在整份年报中定位材料。

- 15 道算术题和 3 道年份比较题均首答通过。共 78 轮请求，48 次目录操作、42 次业务操作均成功。后者含 18 次读表、18 次读正文、6 次计算。无未完成题或订正。
- 上游评分程序只使用数值和单位，局部样本的精确匹配率、F1、单位匹配率均为 100%。[本地评分](../../scripts/scenarios/annual-table-trial/case.ts)另要求引用来自已读材料、覆盖预定数值证据，并核对工具输出及回执，18/18 通过。[逐题十进制复算](../../scripts/scenarios/annual-table-trial/score.py)与标签一致。每题 7 个改数值、单位、引用、轨迹或回执等反例共 126 个，均被拒绝，不计入题数。
- 上游标为表格 8 题、表文混合 7 题、正文 3 题。逐项检查[冻结证据清单](../../artifacts/annual-table-trial/first/frozen.json)与[实答引用](../../artifacts/annual-table-trial/first/audit.json)，混合题中仅第 1、4 题同时要求并引用表行及段落，另 5 题只要求并引用表行。引用核对到行或段落，未逐列判断，也不能由引用推断答者是否使用了其他上下文。

第 18 题按表格第 6 行两期合计复算下降 5.93%，同一份材料正文第 2 段写下降 6.14%，相差 0.21 个百分点。答者采用了与标签一致的表格口径。输出只允许数值、单位和证据编号，未检验主动提示冲突的能力。若应用于财报核对，仍应单独测试冲突提示、采用依据和待确认事项。

## 如何只读复核

在项目根目录运行，需保留本机 `artifacts`、`.cache` 和项目依赖。复核采用 Node.js 24.19.0、ICU 78.3、内置词表，未设置 `MAXFO_VECTORS_FILE`。财报复核环境为 Python 3.13.4、NumPy 2.5.2、pandas 3.0.6、SciPy 1.18.1。以下命令不派新题。

~~~powershell
node scripts/scenarios/lme-holdout/audit-packets.mjs
node scripts/scenarios/lme-holdout/verify.mjs
node scripts/scenarios/lme-holdout/tables.mjs
node scripts/scenarios/multilingual-discovery/retrieval.ts run-1o2AZk
node scripts/scenarios/annual-table-trial/run.ts --check
~~~

长记忆重建的 96 份报文全部匹配，共 84 种内容，另用 36 份原答复核配对结果。登记后 `src/host/library.ts` 有变，场景未执行该文件，[登记核对程序](../../scripts/scenarios/lme-holdout/registration.mjs)另验内置融合配置 `k=5` 和余弦加权。财报 `--check` 会重扫现有历史，复核时为 364 份，新增 12 份来自多语试验，冻结分母仍为 352 份。

以下两条原始验证命令要求 `src/harness/runtime/loop.ts` 与当时的 SHA-256 一致。复核时工作树摘要为 `d08d519c…`，直接运行会在版本核对处停止。下方给出使用本机历史副本的方法。

~~~powershell
node scripts/scenarios/multilingual-discovery/run.ts --verify run-1o2AZk
node scripts/scenarios/annual-table-trial/verify.ts
~~~

<details>
<summary>在现有工作树中用原版 AgentLoop 复核两份存档</summary>

本机留有 `.cache/learning-proof/baseline/src/harness/runtime/loop.ts`。下段 PowerShell 先验其完整摘要，仅在本次 Node 进程内将该文件的读取和模块加载指向历史版本。原验证器、断言、工作树和存档均保持原样。若副本缺失或摘要不符，命令会停止。

~~~powershell
@'
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const path = 'src/harness/runtime/loop.ts'
const saved = '.cache/learning-proof/baseline/' + path
const read = fs.readFileSync
const bytes = read(saved)
const hash = createHash('sha256').update(bytes).digest('hex')
assert.equal(hash, 'd2bf31e7a73cc8955e9d1ef976a806ac386df0fbec20b6e500b040004c1c401d')
const target = pathToFileURL(resolve(path)).href
fs.readFileSync = (p, ...args) => {
  const name = p instanceof URL ? fileURLToPath(p) : p
  return read(typeof name === 'string' && resolve(name) === resolve(path) ? saved : p, ...args)
}
syncBuiltinESMExports()
let loaded = 0
registerHooks({load(url, ctx, next) {
  if (url !== target) return next(url, ctx)
  loaded++
  return {format:'module-typescript',source:bytes,shortCircuit:true}
}})
const entry = './scripts/scenarios/'
process.argv = ['node','run.ts','--verify','run-1o2AZk']
await import(entry + 'multilingual-discovery/run.ts')
assert.equal(loaded, 1)
process.argv = ['node','verify.ts']
await import(entry + 'annual-table-trial/verify.ts')
console.log('Replayed with pinned AgentLoop', hash, loaded)
'@ | node --input-type=module
~~~

</details>

两份原验证器在上述历史版本下均通过。另在 `d08d519c…` 版本中用 [runEvaluation](../../scripts/evals/engine.ts) 重放多语 51 轮、财报 78 轮原答，逐轮请求一致。分别核实回执归属后，除运行时操作编号外，轨迹与判分一致。独立从原始数据、封存答案和账本复算三组计数，也与归档一致。此处验证的是已留记录能否重现，未对新模型或新题重新采样。

运行细节见[长记忆复核说明](../../scripts/scenarios/lme-holdout/README.md)、[多语复核说明](../../scripts/scenarios/multilingual-discovery/README.md)和[财报复核说明](../../scripts/scenarios/annual-table-trial/README.md)。

# 已确认记忆的检索验证

英文留出集共 100 题。取前 10 条记忆时，内置词表的排序从 k60 改为 k5cos，加入干扰会话后能找齐证据的题数**从 67 增至 77**，只用原生历史时**从 86 降至 84**。相同上限下，中文日常题找齐 24/24，密集干扰题只找齐 5/24。检索的主要弱点仍是近似内容挤占前排，以及改写后两路都找不到证据。

这里的**完整题**要求一题所需的每条证据都在候选内。**命中证据**逐条计数，一道多证据题可以贡献多条。只有下文的八题代答试验核对了最终答案。其他数字只衡量已确认记忆的检索，未评估自动提炼、上下文裁剪或线上模型。

## 当前默认值及其范围

[宿主记忆库](../../src/host/library.ts)仅在 `embeddingInfo().kind === 'builtin'` 时给记忆查询设置 `lookupFusion: { k: 5, weightByCosine: true }`。默认候选上限仍为 10。早期报告中的“默认混合”或“实际默认”对应 k60。不能把 k5cos 当作自选词表、所有检索组件或通用排序函数的新默认值。

| 方案 | 计分方式 |
| --- | --- |
| BM25 | 只按关键词相关度排序 |
| k60 | 词面与向量排名各贡献 `1 / (60 + 名次)` |
| k5cos | 词面贡献 `1 / (5 + 词面名次)`，向量贡献 `正余弦 / (5 + 向量名次)` |

混合方案先将两路正分候选分别从第 1 名排起，再按记录合并相加，缺失一路时该路贡献为零，最后截取前若干条。k60 中，两路都排第 22 名的记录得分约为 0.0244，高于仅词面第 1 名的 0.0164。k5cos 降低了微弱向量相似度的影响，同时保留只命中向量的记录。

[编码器](../../src/host/embeddings.ts)在宿主进程内固定使用首次加载的版本。未设置 `MAXFO_VECTORS_FILE` 时，使用内置中英文近义词表，本轮为 890 词、172 维。指定自选表时只接受本机普通文件，格式为 UTF-8 word2vec 文本，最大 64 MiB，仍用等权 k60。更换文件后需重启宿主。加载失败会提示并仅检索关键词，单次查询无法编码时也回退到 BM25。

## 英文短答首次试验与单题复试

从 [LongMemEval 作者发布的清理版](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f)定向选取 8 题。Oracle 已预选相关会话，8 题中含两对同源变体。每题使用独立空库，逐条提议并确认发言。独立代答人只看截获的模型请求，按短答案评分。隔离依靠分工和独立会话。流程见[场景说明](../../scripts/scenarios/longmem/README.md)和[作者的数据说明](https://github.com/xiaowu0162/LongMemEval)。

| 轮次 | 范围 | 标注发言完整送达 | 答题结果 |
| --- | --- | ---: | --- |
| 首次 `run-tKUidL` | 8 题，每题前 10 条 | 11/12 | **7/8**。可答题 5/6，信息不足题 2/2 正确拒答 |
| 复试 `run-M2W1XK` | 只重试第 1 题，前 20 条 | 4/4 | 新代答人答对该题，单列 1/1 |

首次共确认 16 个会话的 178 条发言，78 条完整进入请求。可答题的 12 个证据会话全部命中，仍漏掉一条关键发言。第 1 题计数所需的四条证据排在第 2、5、16、6 名，前十只能支持 9 次。复试中原始写入、指令、问题、工具和前十结果保持一致，第 16 名补上 1 次，回答为 10。复试换了答者，且只重测错题，首轮成绩保留 7/8。此结果无法估计全局扩到 20 条的净收益，也不能换算为官方榜单分数。

## 英文检索对照

首轮从六类各抽 20 题，用于比较 BM25、k60、k1、k5、k1cos 和 k5cos。另留出 100 题，预先固定三种方案和截断位置，先记录候选次序摘要，再加载证据标签。原生历史使用各题自己的 Oracle 会话，干扰历史在此基础上加入其他会话，只认原题标注。首轮 82 题可由内置词表编码，留出 59 题，严格子集 13 题。

**前 10 条结果**。各方案列为完整题数。最后两列分别列出 k5cos 相对 k60 补齐和丢失的题数，以及 k5cos 命中的证据轮次。

| 样本 | 历史 | BM25 | k60 | k5cos | 补齐 / 丢失 | 命中证据 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 首轮 120 题 | 原生 | 101 | 97 | 100 | 3 / 0 | 170/200 |
| 首轮 120 题 | 干扰 | 86 | 69 | 86 | 17 / 0 | 152/200 |
| 留出 100 题 | 原生 | 85 | 86 | 84 | 0 / 2 | 138/158 |
| 留出 100 题 | 干扰 | 78 | 67 | 77 | 11 / 1 | 130/158 |
| 其中严格独立 28 题 | 原生 | 24 | 25 | 24 | 0 / 1 | 42/47 |
| 其中严格独立 28 题 | 干扰 | 24 | 22 | 24 | 2 / 0 | 42/47 |

留出题的问题和原生会话与首轮原生样本均无重叠。其中 72 题的会话曾充当首轮无标注干扰，只有 **28 题的完整会话文本也从未出现**。这 28 题包含在 100 题内，不另计样本量。查重按整段会话进行，个别短语仍可能重复。新增干扰来自首轮未用过的 39 个会话，99 题各加 8 个，1 题加 4 个。

- **相同题数掩盖了个别退步。** 首轮干扰历史中，k5cos 和 BM25 都找齐 86 题。k5cos 把第 93 题的证据从第 16 名提到第 8 名，却把第 108 题的一条证据从第 9 名推到第 13 名。BM25 共命中 153 条证据，仍多 1 条。留出原生和干扰两组，BM25 各多找齐 1 题。
- **扩大候选有成本。** 留出干扰历史中，k5cos 从前 10 扩到前 20，完整题从 77 增至 83，平均正文从 11,611 增至 24,376 个 UTF-16 码元。前 10 条的 k60 为 12,880，BM25 为 11,414。英文统计包含日期和角色，未计提示和消息包装，无法直接换算为模型费用。
- **实现核对。** 两轮共 220 题，分别用两种历史、三种排序及前 3、默认前 10、前 20、全部命中四档核对 `MemoryManager.lookup`。5,280 次检查的候选顺序、分页状态及缺口数与预期一致。详见[压力测试说明](../../scripts/scenarios/retrieval-pressure/README.md)和本机 `artifacts/retrieval-pressure/` 下的 `fusion-results.md`、`holdout-results.md`、`lookup-check.json`。

## 两套中文题分别看

**日常业务**由四位未见项目源码和词表的出题者各写 20 条虚构记忆和 6 个问题。24 题共用同一份 80 条记忆，共需 28 条证据。**密集干扰**的出题者事先看过接口和词表，每题独立建库，放入 1 至 3 条证据、15 条专属干扰和 15 条背景消息，24 题共需 30 条证据。两组都在检索前固定材料和标注，不能合并推算真实流量的回答正确率。

每格先列命中证据条数，再列找齐全部证据的题数。自选表 k5cos 只作额外对照。

| 题库 | 上限 | BM25 | 内置 k60 | 内置 k5cos | 自选表 k60 | 自选表 k5cos |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 日常 · 28 条证据 | 3 | 24 条，21 题 | 19 条，16 题 | 22 条，18 题 | 19 条，16 题 | 23 条，20 题 |
| 日常 · 28 条证据 | 10 | 27 条，23 题 | 24 条，20 题 | **28 条，24 题** | 25 条，21 题 | 27 条，23 题 |
| 密集 · 30 条证据 | 3 | 0 条，0 题 | 0 条，0 题 | 0 条，0 题 | 0 条，0 题 | 0 条，0 题 |
| 密集 · 30 条证据 | 10 | 5 条，2 题 | 8 条，4 题 | **9 条，5 题** | 15 条，10 题 | 14 条，11 题 |
| 密集 · 30 条证据 | 20 | 26 条，20 题 | 26 条，20 题 | 26 条，20 题 | 25 条，19 题 | 24 条，18 题 |
| 密集 · 30 条证据 | 全部命中 | 26 条，20 题 | 26 条，20 题 | 26 条，20 题 | 30 条，24 题 | 30 条，24 题 |

### 前十条逐题定位图

每个符号代表一道题，从左到右按组内题号排列。● 表示证据齐全，○ 表示仍缺至少一条。例如 C 组内置 k5cos 的第二、第四格表示 C2、C4 找齐。

| 组别 | 题号 | BM25 | 内置 k60 | 内置 k5cos | 自选表 k60 |
| --- | --- | --- | --- | --- | --- |
| 日常 · 办公室行政 | QO1–6 | ●●●●●● | ●●●○○● | ●●●●●● | ●○●●●● |
| 日常 · 品牌和设计 | QB1–6 | ●●●●●● | ●●●●●● | ●●●●●● | ●●●●●● |
| 日常 · 项目和客户 | QP1–6 | ●●●●●● | ●●○●●● | ●●●●●● | ●●●●●● |
| 日常 · 内部学习 | QT1–6 | ●●●●●○ | ●●●○●● | ●●●●●● | ○○●●●● |
| 密集 · 零字面重合 | A1–4 | ○○○○ | ○○○○ | ○○○○ | ○○○○ |
| 密集 · 项目和阶段 | B1–4 | ○○●○ | ○○●○ | ○○●○ | ●●●○ |
| 密集 · 金额、日期和编号 | C1–4 | ○○○○ | ○●○○ | ○●○● | ○○○○ |
| 密集 · 否定与例外 | D1–4 | ○○○● | ●○○● | ●○○● | ●●○● |
| 密集 · 跨段证据 | E1–4 | ○○○○ | ○○○○ | ○○○○ | ○○○○ |
| 密集 · 场景推断 | F1–4 | ○○○○ | ○○○○ | ○○○○ | ●●●● |

日常的 QO4、QO5、QP3、QT4 所需的证据在 BM25 下都排第 1。四题的查询向量恰与“一”或“二”相同，与对应证据的余弦相似度均为零。内置 k60 将这些证据排到第 38、38、38、11 名，k5cos 恢复到第 4、5、3、6 名。但 QT1 的一条证据从第 2 名退到第 5 名。只取前 3 条时，日常题仍以 BM25 找齐的题最多。

密集干扰的 30 条证据中，18 条只命中词面，8 条两路都中，4 条两路都缺。后四条对应 A1–4，调整融合权重或取消条数限制都无法找回。内置 k5cos 从前 10 扩到前 20，平均正文从 219.33 字增到 435.13 字，按 Unicode 码点统计。E 组前十虽取到 4/10 条证据，仍没有一题齐全。

### 更换编码器的得失

固定等权 k60 后，换用本机表，日常前十新增 4 条、丢失 3 条证据，密集前十新增 9 条、丢失 2 条。密集前二十反而少了 1 条。零字面重合的 A1–4 能进入候选，但依次只排第 27、26、24、25 名。取消上限后，本机表等权在两套题的每道题上都返回所有输入，找齐证据的同时也没有节省正文。

本机表取自 [fastText 官方 Wikipedia 词向量](https://fasttext.cc/docs/en/pretrained-vectors.html)的 `wiki.zh.vec` 高频前 20,000 项，按规范化词形去重 25 项，剔除 4 项，保留 19,971 词、300 维，共 50,854,557 字节。源表标注 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)。本次只做静态词表查找和聚合，未测试完整模型、子词推断或句向量。一次 Windows x64 测量加载耗时 2.38 秒，进程峰值 RSS 约 334 MiB，主动回收后较加载前多约 63 MiB，不能作为其他环境的性能保证。

日常三种排序均经实际查询核对。密集组的 k60 和 BM25 经实际查询核对，k5cos 在相同完整候选上离线重排。更换词表前后，48 题的 BM25 排序完全一致。本机各组的 `summary.md` 和 `summary.json` 分别位于 `artifacts/zh-normal/`、`artifacts/zh-retrieval/`、`artifacts/zh-normal/external/`。

## 复核入口

以下命令按各场景说明及脚本参数核对，文中数字来自已有汇总。使用仓库根目录和 Node.js 24，本轮环境为 v24.19.0、ICU 78.3。内置实验保持 `MAXFO_VECTORS_FILE` 为空。部分入口会更新同名报告，比较新版本时应另存旧结果。带 `--lock` 的入口会生成或核对预登记方案，已有摘要与环境或脚本不符时应先检查版本差异。

### 英文数据与代答

将[固定版本的 Oracle JSON](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_oracle.json)放在 `.cache/longmem/longmemeval_oracle.json`。输入文件 SHA-256 为 `821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c`。下列回放命令还要求本机保有对应运行的请求和回执，重放不计新成绩。

```powershell
node --test scripts/scenarios/longmem/scenario.test.ts
node scripts/scenarios/longmem/verify.ts run-tKUidL
node scripts/scenarios/longmem/verify.ts run-M2W1XK
node scripts/scenarios/longmem/compare.ts run-tKUidL run-M2W1XK
```

新试验用 `node scripts/scenarios/longmem/run.ts`，单题复试加 `--top20`。两者都需为每份请求安排独立代答并写入回执，按新运行目录名复核。原题及请求只保留在本机缓存。

### 英文排序与实现核对

```powershell
node scripts/scenarios/retrieval-pressure/run.ts
node scripts/scenarios/retrieval-pressure/diagnose.ts
node scripts/scenarios/retrieval-pressure/fusion-run.ts --lock
node scripts/scenarios/retrieval-pressure/fusion-run.ts
node scripts/scenarios/retrieval-pressure/holdout.ts
node scripts/scenarios/retrieval-pressure/holdout-eval.ts --lock
node scripts/scenarios/retrieval-pressure/holdout-eval.ts
node scripts/scenarios/retrieval-pressure/lookup-check.ts
```

`holdout.ts` 只确定样本。[留出评分](../../scripts/scenarios/retrieval-pressure/holdout-eval.ts)先写入或核对候选顺序摘要，再读证据。[实现核对](../../scripts/scenarios/retrieval-pressure/lookup-check.ts)依赖两轮方案和留出次序摘要，会更新 `lookup-check.json`。

### 中文本地复核

```powershell
node scripts/scenarios/zh-normal/run.ts
node scripts/scenarios/zh-retrieval/run.ts
```

自选表实验还需上述两组原始报告及 `artifacts/vector-source/model.vec`，文件 SHA-256 为 `d213be24330c2b15d4a17af4aad887422b271014f3958ef72b8d6a96741c8d44`。取样和来源记录见[词向量场景说明](../../scripts/scenarios/vector-source/README.md)。下列复核命令不下载模型。

```powershell
node --test scripts/scenarios/vector-source/slice.test.mjs
node --expose-gc scripts/scenarios/vector-source/check.mjs
node scripts/scenarios/zh-normal/external.ts
```

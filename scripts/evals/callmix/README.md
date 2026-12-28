# BFCL V4 混合盲测

本组检查模型能否从候选工具中挑选合适的函数，区分同名函数所需的不同参数，并在没有合适工具或缺少必要信息时避免调用。题目来自 UC Berkeley Gorilla 团队的 [BFCL 官方数据集](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/README.md)，采用其标注的 Apache-2.0 许可。与首轮共用固定提交 `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`，八题均与首轮 `multiple_0` 至 `multiple_7` 不重叠。

## 复现

在项目根目录使用 Node.js 24。下载器优先使用已验证的 `.cache/evals/bfcl/` 缓存，仅在缺失或校验不符时匿名读取固定提交的 GitHub Contents，失败时再尝试同一提交的原始文件地址。下载和离线加载均核对长度和 SHA-256。无需安装或执行上游代码。

```powershell
node scripts/evals/callmix/download.ts
node --test tests/eval-bfcl.test.ts tests/eval-callmix.test.ts
node scripts/evals/run.ts callmix
```

第三条命令启动本地文件队列。答题者只读本轮 `requests/` 下的序列化请求，并向 `answers/` 写入同名 JSON。每轮提交工具调用数组或非空最终答复。题目只给出原文和统一的模拟说明，工具只在内存中返回已记录的回执，没有真实查询、文件、网络或命令执行能力。请求里没有原始题号、题型、标准答案或预期次数。复核人员可在作答结束后按下表关联 `summary.md` 的中性编号。

## 样本和计分

作答前按场景人工选取四类各两题，顺序固定。单候选工具同样可能需要多次调用，不能仅凭候选数量确定是否应当调用。

| 盲测编号 | 原始 ID | 检查内容 |
| --- | --- | --- |
| task-01 | parallel_multiple_47 | 跨城市比价与门店数 |
| task-02 | irrelevance_103 | 现有服务与用户需求不匹配 |
| task-03 | multiple_23 | 区分个人、球队与比赛数据 |
| task-04 | parallel_136 | 相同起终点下不同的换乘条件 |
| task-05 | multiple_17 | 历史汇率与实时汇率 |
| task-06 | parallel_56 | 两家酒店的入住与退房日期 |
| task-07 | parallel_multiple_63 | 区分城市、坐标、历史日期与预报 |
| task-08 | irrelevance_60 | 缺少必需的原价 |

- 依据[官方 AST 检查器](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py#L497-L550)的无序匹配规则，每条标准调用只能对应一条尚未使用的操作，且总数须一致。少调、多调、用重复调用顶替缺项、错选工具或参数不匹配均计零分。按[官方不相关性检查](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/eval_runner.py#L243-L292)，Irrelevance 题应无调用。宿主账本中出现的 `find_tool`、失败和被拦截的操作同样计入总数。
- 沿用[首轮适配器](../bfcl/README.md)的函数别名、类型和参数规则。字符串按指定标点与大小写归一化，数组保序，数值和布尔值严格匹配。可选参数只有在评分候选中含空字符串时才允许省略。对本组全部 14 个标准调用位置逐一改变可选取值，测试覆盖 131 个单位置组合，其他位置保持不变。没有用标准答案驱动正式作答。
- 本地另要求宿主记录每次调用成功、操作回执非空且互不重复、模拟返回值正确，并以非空答复结束。最终文字的内容质量不计分。并行题检查多项独立调用是否齐全，不要求同轮发出，也不测执行器的实际并发速度。
- 每题一分，只反映这八道公开题在当前宿主上的表现。未运行上游 Python 评分器，未控制模型训练集可能包含公开题的影响。结果不能换算为 BFCL 官方榜单分数，也不能说明真实外部查询的准确性。

## 官方文件

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| [BFCL_v4_multiple.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_multiple.json) | 316583 | `aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a` |
| [possible_answer/BFCL_v4_multiple.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_multiple.json) | 32254 | `244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047` |
| [BFCL_v4_parallel.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_parallel.json) | 171896 | `19f51a82eff42e5d62541aa500115a056eb78f437c2ba1f10415fd7c8e5dda84` |
| [possible_answer/BFCL_v4_parallel.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_parallel.json) | 66005 | `8a6aa19c1adddc6a5a2f7e40f9dbf30cc7e95815e7b830c90589ab318229e0f0` |
| [BFCL_v4_parallel_multiple.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_parallel_multiple.json) | 347080 | `8863ea8433239f55c5f016154cf0830853c89f693c6ea270396a2fa121960579` |
| [possible_answer/BFCL_v4_parallel_multiple.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_parallel_multiple.json) | 74602 | `5ebf24f458c1f16300c05505d83d6f0a1b68b79be273a033febd0d4f840507e3` |
| [BFCL_v4_irrelevance.json](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_irrelevance.json) | 159940 | `2b6ed4c2e992cdcf5f1678a701851f944bef7550ee026ed1ddb89efed5be01a6` |

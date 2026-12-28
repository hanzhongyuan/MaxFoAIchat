# BFCL V4 Multiple 小样本

在多个候选函数中选择一个，提交一次调用，核对函数名及各个入参。固定使用非实时 Multiple 组的前 8 条记录，原始 ID 为 `multiple_0` 至 `multiple_7`。每题提供 2 至 3 个候选函数，合计 20 份签名。样本在作答前选定，按原顺序保留所有成败。该结果仅反映这 8 题在本项目中的表现，不能外推到 200 题整组或 BFCL 官方榜单。

## 来源和复现

UC Berkeley Gorilla 团队的 [BFCL 官方仓库](https://github.com/ShishirPatil/gorilla/tree/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard) 和 [数据说明](https://github.com/ShishirPatil/gorilla/tree/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data) 标注 [Apache-2.0 许可](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/LICENSE)。锁定提交 `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8`。两份文件均为每行一个对象的 JSON，各 200 行。

| 原始文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| [题目与候选函数](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_multiple.json) | 316583 | `aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a` |
| [评分数据](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_multiple.json) | 32254 | `244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047` |

在项目根目录使用 Node.js 24 执行。第一条命令仅匿名读取上述两个公开数据文件，优先走 GitHub Contents API，失败时尝试同一提交的原始文件地址。缓存保存在 Git 忽略的 `.cache/evals/bfcl/`。下载和离线加载均校验长度及 SHA-256。无需执行上游代码或安装其依赖。

```powershell
node scripts/evals/bfcl/download.ts
node --test tests/eval-bfcl.test.ts
node scripts/evals/run.ts bfcl
```

最后一条命令启动本项目的文件队列。答题者只读取本轮 `requests/` 下的问题，逐轮将调用或最终非空答复写入 `answers/` 下的同名 JSON。模拟工具返回记录回执后，下一轮应结束并简短确认，不能据此声称查到了真实数据。汇总见本轮目录的 `summary.md`。仅运行单元测试时，缺少两份缓存会跳过官方样本检查，合成用例仍可离线运行。

## 适配和评分边界

- 保留原英文问题并补充一次调用和模拟回执说明。函数名中的点映射为下划线，重名即停止。将 Python 的 `dict`、`float`、`tuple` 转成 JSON Schema 的 `object`、`number`、`array`。用 `required` 表达必填项，保留原描述、默认值和数组元素类型，忽略自定义 `optional` 标记和宿主未配置的日期格式关键字。
- 所有候选工具只返回统一的本地模拟回执。工具没有文件、网络或命令执行能力。评分数据仅供宿主读取，不出现在模型请求、工具说明或回执中。
- 依据宿主的操作记录核对恰好一次成功调用及回执。宿主可能额外展示 `find_tool`，调用它也会计入调用次数。仅写出函数名、重复调用、错选函数、漏参、多参、参数错误或缺少回执均计零分。最终文本不参与内容评分，通用运行器另要求正常结束并提供非空最终答复。
- 参考[官方 AST 判分逻辑](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py)，本地只实现入选题涉及的标量及有序数组。字符串忽略大小写、空格和指定标点，单双引号归一化。数字和布尔值严格比较，参数值可匹配该字段任一候选。可选项的空字符串标记表示允许省略，显式传空字符串不能代替省略。这里直接检查 JSON 调用记录，未运行官方 Python 评分器。

# 用协作台查阅 TAT-QA 报表

[本机首轮报告](../../../artifacts/annual-table-trial/README.md)汇总 18 道题的实际运行结果。运行器只提供资料、计算工具及文件队列。答题端必须按协作台逐轮发出的请求作答。

## 来源与使用范围

作者的[项目页](https://nextplusplus.github.io/TAT-QA/)给出了开发集校验值和标注结构。[ACL 2021 论文](https://aclanthology.org/2021.acl-long.254.pdf)摘要注明数据供非商业使用。这里限本地非商业试测。原始材料、题目、队列和含原文的结果只保存在 Git 忽略的 `artifacts/annual-table-trial/` 里，不随代码分发。仓库的 [MIT 软件许可](https://github.com/NExTplusplus/TAT-QA/blob/870accc41953dcde885aabeb963d94aabdc0fbc3/LICENSE)与数据使用范围分开处理。转载原软件时保留许可和版权声明。

[开发集](https://github.com/NExTplusplus/TAT-QA/blob/870accc41953dcde885aabeb963d94aabdc0fbc3/dataset_raw/tatqa_dataset_dev.json)、[评测入口](https://github.com/NExTplusplus/TAT-QA/blob/870accc41953dcde885aabeb963d94aabdc0fbc3/tatqa_eval.py)、[评分模块](https://github.com/NExTplusplus/TAT-QA/blob/870accc41953dcde885aabeb963d94aabdc0fbc3/tatqa_metric.py)、[数字处理](https://github.com/NExTplusplus/TAT-QA/blob/870accc41953dcde885aabeb963d94aabdc0fbc3/tatqa_utils.py)和 LICENSE 均取自同一提交。原始字节由 GitHub Contents API 获取，存放在上述本地目录的 `sources/`，只保留文件名。开发集 MD5 为 `0b24a68b35fd814df5ad12cba548a8ea`，与作者公布值一致。运行前按 [data.ts](data.ts) 核对各文件 SHA-256。

## 试题与作答

开发集共有 278 组报表材料、1,668 道题。为覆盖跨单位换算、负数、极值、比率、百分比和跨段证据，人工选取 18 组材料各一道，保留原英文题干。仅选择公司层面数据。选题者能看到标签。选题时依据从零开始的上下文和题目编号固定列表，另行规定必要的数值证据行。先在 `artifacts/**/requests/*-01.json` 中比对原 ID 和统一大小写、去空格标点后的题干，再写入首轮冻结文件。无法排除模型在训练或其他环境中见过公开问题。

[run.ts](run.ts) 复用 [runSuite](../../evals/run.ts) 的 `tables` 队列与 [AgentLoop](../../../src/harness/runtime/loop.ts)，独立使用自己的题集目录。第一轮只显示 `find_tool`。答题端根据目录查询加载 [read_report](case.ts)，可分别取回本题完整原表和正文，按需使用二元计算器，最多 12 轮、48 次调用。答题端收到原问题、工具名称、统一格式和精度要求。资料工具只返回原始数据，附带行号 R 和段号 P。题目标签、推导、标注的答案来源、相关段落标记、必要证据清单均留在宿主侧。

三名不继承选题历史的答题端各接收六道题，按题号从 1 起循环分组。答题端只获准读取指定题号的请求并写入同名答复。权限边界依赖任务指令，未实施账户级文件隔离。文件桥代替外部模型服务，运行期间未连接付费模型或业务系统。

## 两种评分与复核

- **原版评分**由 [score.py](score.py) 调用未经修改的 `evaluate_json` 和 `TaTQAEmAndF1`。取答案数组前两项，将数字转为字符串并保留所报单位。无有效答案计零分。数字题的官方 F1 可能与 EM 相同。
- **本地判据**要求答案为长度为 3 的 JSON 数组，依次包含数值、单位、证据编号数组。末步按需保留两位小数，数值和单位分别与标签严格相等。引用要覆盖预设数值行或段落，所有引用都必须在实际取回的资料中。单位说明行或标题行允许补引。核验工具记录、身份、输出和回执。目录异常由现有引擎判失败。该规则检查数值出处的覆盖，不评估行内具体列或引用精简程度。
- **首轮保护**由 `first/` 的独占创建和队列新文件限制实现。首次最终提交后不给第二次机会。若后续另行测试订正，应另存目录并使用独立分母。
- **独立复核**会从原始表格、段落以 Decimal 复算数值，核对冻结文件、历史指纹、工具定义、逐轮消息、答复、结果及汇总。每个通过案例另做七个反例检查，包括改数值、改单位、遗漏证据、虚构段号、空轨迹、改回执和改工具输出。反例在内存中执行，不计入试题。

在项目根目录用 Node.js 24 与安装了 numpy、scipy 和 pandas 的 Python 运行。只读复核需要保留同版代码、缓存、历史请求、归档和 Python 依赖。若版本改变，审计文件的环境字段也可能不同。

```powershell
node scripts/scenarios/annual-table-trial/run.ts --check
node scripts/scenarios/annual-table-trial/verify.ts
```

初次发题使用 `node scripts/scenarios/annual-table-trial/run.ts`，然后按[文件队列协议](../../evals/README.md)收发。首次生成审计存档时给复核命令附加 `--save`。存在旧记录时两项写入都会停止，以免覆盖。

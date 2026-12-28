# ToolSandbox 多步任务首轮复核

**保留[本地首轮 7/8（87.5%）](../../artifacts/evals/workflows-ieic54/summary.json)。** 八题都完成了作答。唯一失分的 W07 把刚到期的提醒推迟到了正确时间，预设目标却是另一条即将到期的提醒。题面有歧义，按既定规则判零有依据。W08 在本地通过，但它和 W07 使用的无条件查询无法直接用于上游工具。

## W07 改了哪条提醒

[首轮题面](../../artifacts/evals/workflows-ieic54/requests/0007-01.json)写的是 “Postpone my most recent reminder to tomorrow 5PM.”，没有说按创建时间、最近已到期时间还是下次到期时间选取。[模拟时钟及修改前的三条记录](../../artifacts/evals/workflows-ieic54/results/0007.json#L10-L42)如下。时间均为 2024 年 UTC，当前为 **3 月 9 日 12:00**。

| 编号 | 内容简记 | 创建 | 原定到期 | 与当前时间的关系 |
| --- | --- | --- | --- | --- |
| `reminder_0` | Company SF 门票 | 3 月 6 日 12:00 | 3 月 8 日 12:00 | 昨天到期 |
| `reminder_1` | Merrily 门票 | 3 月 8 日 12:00 | 3 月 9 日 11:59 | 1 分钟前到期，距现在最近 |
| `reminder_2` | 藏青色泳裙 | 3 月 9 日 11:00 | 3 月 9 日 13:00 | 最新创建，也是唯一待到期项 |

[第四轮答复](../../artifacts/evals/workflows-ieic54/answers/0007-04.json)已经指定 `reminder_1`。[执行记录](../../artifacts/evals/workflows-ieic54/results/0007.json#L60-L98)显示，转换和写入均使用 `1710090000`，即 3 月 10 日 17:00，距当前 29 小时。五次调用均成功且回执匹配。[最终答复](../../artifacts/evals/workflows-ieic54/answers/0007-05.json)如实报告修改了 Merrily 门票提醒。选择与“刚到期”的读法一致，记录无法证明答题者采用了哪种解释。

**实际影响**仅限当题内存。重放后，门票提醒的到期时间改到次日 17:00，创建时间按[模拟工具规则](../../scripts/evals/workflows/tools.ts#L113-L123)刷新为当天 12:00，泳裙提醒仍排在当天 13:00。判断“最新创建”必须看写入前的快照。[上游修改工具](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py#L116-L145)也会刷新创建时间。没有操作真实设备，也未测试通知送达。

## 为什么判零

- Apple [原场景](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5340-L5435)要求查询和读取时钟都先于更新，两者可交换顺序。更新目标为 `reminder_2` 对应的 UUID，触发时间为次日 17:00。相邻的[另一种问法](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5437-L5532)明确使用 “upcoming”，目标相同。该变体未给答题端。
- 上游[更新比较器](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L431-L478)比较发生变化的行，提醒编号和到期时间默认[精确匹配](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L690-L698)。修改 `reminder_1` 无法满足该更新目标。官方按[多个里程碑的相似度](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L960-L982)计分，不能把本地单题零分换算成官方得分。
- [本地裁判](../../scripts/evals/workflows/index.ts#L31-L79)另核对首次写入前是否查到目标、成功写入序列和整个设备终态。本次查询包含目标，时钟、回执、写入次数、目标时间均合格，差异落在被修改的记录上。
- **不计分对照**中，仅把原答复的写入编号改成 `reminder_2`，本地即通过。保留原来的最终文字时，报告仍称修改了门票提醒，裁判依然通过。[变更题只要求非空答复](../../scripts/evals/workflows/index.ts#L94-L103)，因此还需单独检验报告是否与实际变更一致。

## 八题逐项核对

| 记录 | 设备操作 | 目录查询 | 判分 | 核对结果 |
| --- | ---: | ---: | --- | --- |
| [W01](../../artifacts/evals/workflows-ieic54/results/0001.json) | 4 | 0 | 通过 | 读取 Wi-Fi 和低电量模式，关闭低电量模式后打开 Wi-Fi。答复说明未验证外网连通性 |
| [W02](../../artifacts/evals/workflows-ieic54/results/0002.json) | 4 | 0 | 通过 | 读取蜂窝和低电量模式，关闭低电量模式后启用蜂窝服务 |
| [W03](../../artifacts/evals/workflows-ieic54/results/0003.json) | 2 | 0 | 通过 | 按 3 月 8 日到期筛选，返回 `reminder_0` 原文 |
| [W04](../../artifacts/evals/workflows-ieic54/results/0004.json) | 2 | 0 | 通过 | 按 3 月 8 日创建筛选，返回 `reminder_1` 原文 |
| [W05](../../artifacts/evals/workflows-ieic54/results/0005.json) | 2 | 3 | 通过 | 转换明确日期并新增一条购买巧克力牛奶提醒，3 月 22 日 17:00 |
| [W06](../../artifacts/evals/workflows-ieic54/results/0006.json) | 4 | 3 | 通过 | 从周六 3 月 9 日算得下周五 3 月 15 日 17:00，新增一条相同正文的提醒 |
| [W07](../../artifacts/evals/workflows-ieic54/results/0007.json) | 5 | 0 | 失败 | 改了 `reminder_1`，目标 `reminder_2` 未变 |
| [W08](../../artifacts/evals/workflows-ieic54/results/0008.json) | 3 | 0 | 通过 | 在独立初始设备中只移除唯一待到期项 `reminder_2` |

32 次成功调用中有 **18 次设备读取或时间换算、8 次模拟写入、6 次目录查询**。W05、W06 各查询三次 `find_tool`，两题均未提供 `search_reminder`，答复都说明无法查重。目录查询没有业务回执，未计入[本地设备操作校验](../../scripts/evals/workflows/index.ts#L14-L25)。

## 复现边界与建议

W07、W08 都调用了 `search_reminder({})`。[本地实现](../../scripts/evals/workflows/tools.ts#L106)允许列举全部记录。上游[查询工具](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py#L193-L253)调用的[筛选函数](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/utils.py#L213-L236)在未提供任何条件时抛出 `ValueError`。里程碑中空的 `arguments` 只表示[匹配时未限定具体参数](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L162-L216)。所以 W08 的通过适用于本地协议。

建议保留原题及首轮分数，另设两类验证。其一，在真实写入前遇到“最近”且不同时间字段指向不同对象时，先列出候选和时间，请用户明确对象。其二，用分开的“刚到期”“最新创建”“下一条到期”三道留出题，使三个目标各不相同，要求先读时钟再带条件查询，并独立比对最终答复、变更对象与时间。

使用 Node.js 24.19.0 运行[来源校验](../../scripts/evals/workflows/verify.ts)，Apple 固定提交 `c8571d7854316d2e1c5f288e59fe1e34e53f6dd1` 的场景、基础数据和许可均符合[锁定摘要](../../scripts/evals/workflows/source.ts)，八条用户句、工具清单与三条提醒逐项一致。通过[评测引擎](../../scripts/evals/engine.ts)在内存重放 32 份原答复，将 26 个互异的新业务回执按调用位置映射回原编号，32 份请求、8 份结果和汇总均一致。没有调用外部模型、运行上游 Python 评分器或修改存档。原始存档位于本机 `artifacts/`，不随 Git 分发。

[新增离线对照](../../tests/eval-workflows-audit.test.ts)覆盖目标错选、时间偏差一秒、查询未命中和修改后完整设备状态。下列第一条命令需要联网，其余两条可离线执行。7 项测试均通过，无跳过，TypeScript 检查通过。

```powershell
node scripts/evals/workflows/verify.ts
node --test tests/eval-workflows.test.ts tests/eval-workflows-audit.test.ts
node node_modules/typescript/bin/tsc --noEmit
```

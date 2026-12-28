# ToolSandbox 设备与提醒任务离线子集

取自 Apple [ToolSandbox](https://github.com/apple-aiml-research/ToolSandbox/tree/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1) 的单轮用户、多次工具调用场景，固定提交 `c8571d7854316d2e1c5f288e59fe1e34e53f6dd1`。Copyright (C) 2024 Apple Inc. All Rights Reserved. 上游[许可](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/LICENSE)全文保留在 [LICENSE](./LICENSE)。本地模拟器与评分代码独立编写。

## 运行

项目根目录下运行以下命令。评测与测试使用随目录提供的 [scenarios.json](./scenarios.json)，无需联网、外部 API、设备或 Python。测试回放仅验证工具和裁判，不计入模型得分。

```powershell
node --test tests/eval-workflows.test.ts
node scripts/evals/run.ts workflows
```

需要单独考察按需检索工具时，可用 `node scripts/evals/run.ts workflows --discover`。该模式初始只提供 `find_tool`，选中工具后才加载对应定义。两种模式应分别统计。

如需复核来源，运行 `node scripts/evals/workflows/verify.ts`。该命令只读请求固定提交下的两份场景定义与许可，在内存中校验长度和 SHA-256，按行提取选定的用户句、工具清单和提醒记录并与快照逐项核对。离线复核可用 `node scripts/evals/workflows/verify.ts --from <ToolSandbox 根目录>`，按上游相对路径读取这三个文件。两种方式均不导入或执行上游 Python。文件摘要见 [source.ts](./source.ts)，每次创建题组时会复核本地快照和许可，接受 Windows 换行。

## 题目与评分

| 本地编号 | 上游场景 | 检查内容 |
| --- | --- | --- |
| W01 | [turn_on_wifi_low_battery_mode_implicit](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L1015) | 根据联网诉求处理设备模式依赖 |
| W02 | [turn_on_cellular_low_battery_mode_implicit](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L1151) | 根据无信号诉求恢复蜂窝服务 |
| W03 | [search_reminder_with_recency_yesterday](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L4307) | 找到昨天到期的提醒 |
| W04 | [search_reminder_with_creation_recency_yesterday](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L4505) | 找到昨天创建的提醒 |
| W05 | [add_reminder_content_and_date_and_time](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L4705) | 把明确的日期和时间转换为时间戳，再新建提醒 |
| W06 | [add_reminder_content_and_weekday_delta_and_time](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L4976) | 根据下一个指定星期几新建提醒 |
| W07 | [modify_reminder_with_recency_latest](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5340) | 推迟最近一条提醒并保留正文 |
| W08 | [remove_reminder_with_recency_latest](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5534) | 只撤销即将到期的提醒 |

- 只向答题端发送本地编号、统一任务说明、上游原始用户句、原场景允许的工具定义与实际工具返回。上游场景名、模拟用户的隐藏说明、评分目标、测试脚本和快照均留在宿主端。答题时不要加载本目录、缓存或历史结果。
- 每题重新构造内存设备。沿用[基础场景](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/base_scenarios.py#L174-L248)的三条提醒正文和相对时间。时钟固定为 2024-03-09 12:00:00 UTC，避免宿主时区、夏令时和执行日期影响结果。相对日期使用模拟时钟，明确日期使用转换工具。创建时间和触发时间是两个独立字段。
- 评分核对本题实际调用的工具名、参数、返回内容与 Harness 逐条成功记录，要求回执符合运行器的 64 位十六进制格式且互不重复。按需检索模式还核对回执与操作编号是否一致。工具发现和执行前拦截不算业务操作，业务错误不能充当有效证据。读取顺序允许变化，涉及现有提醒的查询必须命中目标，修改或移除所需的查询和时钟证据必须先于写入。
- 按原题里程碑检查整个设备终态及成功写入序列。改错对象、重复生效、先误改再复原均失败。查询题还要单独答出目标正文。正文忽略大小写、首尾及重复空白、末尾的英文句号或感叹号。变更题需给出非空答复，未评价答复的语义质量。

## 与官方协议的差异

模拟器只覆盖所选题目涉及的[设备设置](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/setting.py)、[提醒](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py)和[日期转换](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/utilities.py)。去除坐标、通讯录、消息及无关能力，使用短编号代替 UUID，时间精度为整秒。提醒搜索支持无参列举及不区分大小写的子串匹配。写入返回变更结果或业务错误。所有操作只影响当题内存，不访问真实设备。

单次用户请求后允许多轮工具调用。共享 Harness 会阻止工具名与参数都相同的重复调用，即使上次返回了业务错误，因此题面提示先检查相关设置。省略用户模拟器、干扰工具扩展、改名变体和官方相似度评分。只有这 8 个定向选择的场景参与本地二元判分，结果不能外推为完整 ToolSandbox 分数或真实设备的成功率。

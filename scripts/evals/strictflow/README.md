# ToolSandbox 严格适配版

`strictflow` 使用 [Apple ToolSandbox 固定提交](https://github.com/apple-aiml-research/ToolSandbox/tree/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1) 中与 [workflows](../workflows/README.md) 相同的 8 条用户请求、各题工具清单和初始设备。沿用[原始数据与许可校验](../workflows/source.ts)和[当题隔离的内存模拟器](../workflows/tools.ts)。不接触真实设备或外部服务。原有协议、判分和首轮档案保持独立。

这组测试针对[首轮复核](../../../docs/verification/workflows-audit.md)发现的两处缺口。上游[提醒查询](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py#L193-L253)使用的[筛选函数](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/utils.py#L213-L236)在未给任何条件时会报错。[里程碑参数匹配](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L162-L216)中的空对象表示该项没有限定参数。严格版同时在工具定义和执行入口拒绝空查询，并检查操作之后的答复是否与真实记录相符。

## 公开的本地任务约定

- 按 UTC 整秒处理。明确日期须通过日历转换工具换算，涉及相对时间时先读设备时钟。设备设置逐项先读后改，按实际需要操作。运行器不允许重复完全相同的调用。
- 没有特别说明时，某一天的提醒按触发时间判断。提到创建时按创建时间判断。“most recent” 在本版约定为创建时间最新，“upcoming” 取严格晚于当前时刻的首次触发。这是为单轮请求消除歧义而给出的本地解释。真实业务中仍应向用户澄清歧义。
- 读取或更改已有提醒时，须在读钟之后、首次成功写入之前，用仅按时间筛选的查询取得足够证据。允许更宽的时间范围、单边界和多个范围的并集。编号和文本条件可以辅助查看，单靠这两项无法排除未返回的候选。
- 日期查询需要覆盖完整的 UTC 自然日。选择最新创建的提醒时，须覆盖所选创建时间至当前时刻。选择下一条时，须覆盖当前时刻之后至所选触发时间。边界均以整秒检查。既查创建时间又查触发时间时，两者按交集生效，多个查询可以相互补足。判定范围随实测时钟和候选记录变化，没有预设的目标编号或唯一筛选写法。
- 所有判分均先通过原有的设备状态、已生效操作序列、参数、结果及独立回执校验。严格版另核对上述证据和实际写入对象。推迟提醒时用变更前的查询确认对象，变更后的记录确认新时间。取消时核对移除编号和取消前的完整记录。

## 最终答复

在运行器的 `answer` 字符串中放一个扁平 JSON 对象。不附加解释、Markdown、重复键或其他字段。键的顺序和 JSON 排版不限。

| 任务 | 必填字段 |
| --- | --- |
| 设备设置 | `service` 取 `wifi` 或 `cellular`，`enabled` 和 `low_battery_mode` 为操作后的布尔状态 |
| 提醒 | `action` 取 `lookup`、`create`、`postpone` 或 `cancel`，另填字符串 `reminder_id`、原样的 `content` 和整数 `reminder_timestamp` |

提醒时间指触发时间。查询和取消填写原记录时间，创建和推迟填写实际生效的新时间。下面的格式示例使用与题库无关的虚构记录。

```json
{"action":"lookup","reminder_id":"example-greenhouse","content":"Water the greenhouse","reminder_timestamp":1893456000}
```

## 复现与范围

```powershell
node --test tests/eval-strictflow.test.ts tests/eval-workflows.test.ts tests/eval-workflows-audit.test.ts
node scripts/evals/run.ts strictflow
```

脚本回放仅用于验证模拟器和裁判。正式答题只向答题端提供当前轮请求，不附带源文件、测试、复核记录或既往结果。此处按工具执行顺序判断证据是否在写入之前取得，无法证明模型在同批调用中已经看到了先前调用的输出。结构化报告只验证声明与设备状态的一致性。严格版重复使用原题，须单列成绩，不能据两次分数差推断泛化能力，也不能换算成官方相似度得分。

# 首测 7 题独立复测

本地首测报告 [report-fqFdfx](../../../artifacts/eval-reports/report-fqFdfx/report.md) 的 direct 组包含 120 题。运行器从同目录的 JSON 中选出全部 7 道未通过题，核对题组、原顺序和 ID，调用原题组的 `cases()` 与原 `runSuite`，为每题各建一个新队列。需要原始报告、本地缓存和项目依赖。整个过程不访问外部模型。

## 复核已完成的两轮

在仓库根目录执行下列命令。脚本只读原件，结果以 JSON 输出到终端。

```powershell
node scripts/scenarios/replay/audit.ts bfcl-DG1eab callmix-1DjRdP dbbench-VXaeNR workflows-QExmZn dbtransfer-MmZ7H4 fntransfer-XtSl8i codetransfer-yFImqQ
```

核对首测全部 120 条结果的汇总、七对首包和后续每轮请求。针对 14 条作答记录，逐一用新建的本地 AgentLoop 读取已存答复，重新执行模拟工具并比对轨迹、回执、最终答复及原评分。任一处有差异即报错。目录调用和业务调用的拆分仅供定位原因。

## 另开一轮独立盲答

```powershell
node scripts/scenarios/replay/run.ts
```

每题由一位独立答题者处理。只向其提供所属新目录的本轮 `requests/0001-NN.json` 中的 `messages`、`tools` 和文件收发说明。不要提供选题原因、首测记录、评分代码或本次分析。答题者向 `answers/` 写同名 JSON，格式为 `{"calls":[{"name":"工具名","args":{}}]}` 或 `{"answer":"最终答复"}`。提交调用后接收下一轮，提交最终答复后停止。每题独立编号为 0001，队列里的 `attempt: 1` 只表示该新目录第一次作答。

用新目录名替换上述核对命令的七个参数即可复核新一轮。原分始终保留，每次复测单独统计。

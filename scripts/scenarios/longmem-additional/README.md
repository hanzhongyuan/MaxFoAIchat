# 追加时间与知识更新盲答

使用原 [LongMemEval 离线缓存和校验值](../longmem/README.md)，另需现有 `artifacts/retrieval-pressure/fusion-results.json`。仅按旧样本顺序和已有差异记录选题，未对整个题库执行检索。编号、抽样规则、实现指纹和分工在 [plan.json](../../../artifacts/longmem-additional/run-7OdiI4/plan.json) 中。源数据已预选相关会话，实验没有测试自动记忆提炼、桌面交互或完整干扰历史。

[engine.ts](engine.ts) 沿用 [原实现](../longmem/engine.ts) 的记忆确认、任务、上下文和模型传输。按 [宿主内置词表策略](../../../src/host/library.ts) 为 MemoryManager 指定 k 为 5、按余弦加权，调用不指定条数的 lookup。原脚本使用通用 k60。审计同时核对现行、旧版和纯 BM25 在前十的标注集合。

在项目根目录使用 Node 24 和内置词表。以下命令重建这 6 道题，复用本机同目录下保留的首答，不需要新答者。

```powershell
node scripts/scenarios/longmem-additional/verify.ts run-7OdiI4
```

如需独立再测，运行 `node scripts/scenarios/longmem-additional/run.ts` 会在 `artifacts/longmem-additional` 新建唯一目录。将新目录 `local/qN/request.json` 按 plan 中的三组分别交给未接触其他材料的答者。只提供分到的原始请求，禁止读取参考答案、外部资料或联网。每人返回以题号为键、字符串首答为值的 JSON 对象。将原文从标准输入交给 `node scripts/scenarios/longmem-additional/receive.ts <新目录名> <组号>`，使用 UTF-8。三组回执均只写入一次。新运行结束后首次执行 `verify.ts <新目录名> --save` 留下核验结果，此后去掉 `--save` 复核。请勿公开原始对话和请求。

[首轮结果与逐题语义复核说明](../../../artifacts/longmem-additional/README.md)

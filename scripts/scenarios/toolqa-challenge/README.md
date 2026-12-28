# 跨数据集和跨论文比较

运行记录见[逐题复核表](../../../artifacts/toolqa-challenge/README.md)。在项目根目录使用 Node.js 24 执行以下命令可只读复核已保存的首轮结果。需要保留本机[语料缓存](../../evals/toolqa/README.md)、历史选题记录和此次队列。

```powershell
node scripts/scenarios/toolqa-challenge/verify.ts round-8kb5HH
```

[运行脚本](run.ts)沿用本地 ToolQA 加载器、AgentLoop、工具目录与[文件队列协议](../../evals/README.md)。旧样本取自原五题、上一批六题和对应历史评分。题干按 NFKC 规范化，转小写并仅保留英文字母和数字。先按题号和题干去重，再筛选唯一最高值与原答案相符、计量格式一致的比较题。跨论文比较沿用原适配器。跨数据集题须含一篇论文、至少两个数据集，按原标注顺序每十条一页，必须检索并读取全部页。答题端开局仅能查工具目录。

首轮由 `node scripts/scenarios/toolqa-challenge/run.ts` 冻结选题后发出请求。已有冻结记录时脚本会停止，避免重考。首次生成核对文件时在复核命令末尾加 `--save`，只允许新建。默认模式按首轮记录重建核对结果并与已存文件比较。重放和评分反例只在内存里运行，不向软件模型队列提交新答复。

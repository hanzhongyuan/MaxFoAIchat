# 六道跨论文比较题

本地 ToolSandbox 快照的八题此前都已评测。这次采用 [ToolQA 的 SciREX Hard 原题](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/data/questions/hard/scirex-hard.jsonl) 和 [SciREX 实验标注](https://github.com/allenai/SciREX/tree/7daad660fe94f504433590b7a781cfabe1e179c6/scirex_dataset)。[现有加载器](../../evals/toolqa/source.ts) 校验两份缓存的字节数、SHA-256 和语料规模。运行全程使用本机文件。

按题库顺序跳过[原五题](../../evals/toolqa/index.ts)，对每种任务取首道能通过原适配器数据检查的题，取满六种任务即停止。要求问题询问得分最高的方法、至少涉及两篇论文、最高值唯一且对应原答案。六题编号在首轮发出前固定，依次为 hard-scirex-0005、0012、0053、0057、0063、0076。该样本侧重比较和逐篇查证，选题范围有限。

[原运行器](../../evals/run.ts) 在六个隔离的 AgentLoop 中发出模型请求。每题只有一次用户提问、多轮模型与工具交互。原英文问题后附检索、全量查阅和回答格式要求。开局仅提供工具目录，后续由模型选择工具。宿主从结构化标注检索，按篇返回实验分数，未运行论文全文检索和上游官方评分器。0063 问的是最高 MAE，结果只代表数值最大。

在项目根目录用 Node.js 24 运行 `node scripts/scenarios/multiturn-additional/run.ts` 可另开一轮。按[文件队列协议](../../evals/README.md)交付请求并收集独立答复。首次运行的三个答题端各处理两道题，只获准查看分配给自己的请求。隔离依靠任务约束，未另建操作系统权限边界。模型接口由进程内桥接到文件队列。没有调用外部推理服务。

只核对已有首轮可执行 `node scripts/scenarios/multiturn-additional/verify.ts round-pN7eMb`。核对脚本读取冻结记录、原始语料、各轮请求与答复、操作回执和评分。它按题干重建论文清单及各项实验分数，比较实际读取内容与数值最高的方法，并核对后续请求是否包含真实工具回包。加 `--save` 仅可首次新建 audit.json，默认只打印，不触发模型请求。

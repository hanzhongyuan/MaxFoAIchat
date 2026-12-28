# BIG-bench 七对象追加盲测

这 8 道单选题考查状态追踪和逻辑排序。题面、候选次序和单字母判分都沿用 [planningCase](../../evals/planning/index.ts)。原题没有要求输出行动计划。只报告本组定向抽样的首次回答，不能据此估计开放式规划能力、整个题库的准确率或独立外部模型的成绩。

## 数据和抽样

使用 [planning 的本地缓存及文件校验值](../../evals/planning/source.ts)，上游为 Google BIG-bench 提交 092b196。作者、Apache-2.0 许可及原始链接见 [上游说明](../../evals/planning/README.md)。请勿将题目、答案或日志纳入训练语料。

[选题清单](../../../artifacts/planning-challenge/plan.json)在发布模型请求前冻结。排除原 planning 和 plantransfer 两个适配器以及本地同名测评目录的所有已发请求。两批合计 16 个旧题号，其中 10 个为七对象题。另排除同一初始情境及一组 7 个问题里仅改变所问对象的变体。原始下标从 0 开始。

只读取题目文本和候选文本来排序，入选后再核对公开分值。两类任务均选择第 0、2、3、4 块，每块一题。交换题跳过把 ball 和 present 混用的礼物块，排序题跳过与书架题共用左右关系表述的鸟类块。选题不涉及实测答复。

- 交换题按逆向追踪所问人物时遇到的相关交换次数降序，再按沿途不同人数降序，最后优先小下标。解析覆盖 swap、trade 和 switch。
- 排序题枚举 5,040 个排列，记录每个线索子集允许的各位置候选集合，找出使所问位置唯一的最小子集。按最少必要线索数降序，再按相对关系数降序，优先靠近第四位，最后优先小下标。

## 离线核验

项目根目录使用 Node.js 24 和原有缓存。以下命令仅核对已保存的实验记录。

```powershell
node scripts/scenarios/planning-challenge/run.ts --verify
node --test scripts/scenarios/planning-challenge/audit.test.ts
```

第一条命令在内存数据库里重建 [AgentLoop 的模型请求和评分](../../evals/engine.ts)，逐字节核对请求、结果、附录和汇总，重算每份首次答复的 SHA-256。第二条命令独立核对旧题排除、完整终态最少交换次数和每条线索的必要性。所有检查都不需要外部服务或二次答题。

本轮目录固定为 `artifacts/planning-challenge`。在没有该目录、具备相同缓存和历史记录的工作副本上，先运行脚本参数 `--freeze`，再用 `--start`。脚本拒绝覆盖已存在的计划或请求目录。四名独立答者按清单各读取一对 `requests/qNN.json`，只接收 messages 和空 tools，不看答案或脚本，不借助程序解题。答者在 answers 下新建同名文件，唯一字段 answer 为单个英文字母。首次答复直接回到原运行中的 AgentLoop。答错、格式错和未完成均计 0 分。

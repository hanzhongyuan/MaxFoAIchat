# 零售新题多轮复验

[首测报告](../../../artifacts/retail-fresh/README.md)保留了 8 道新题的全部首答与评分。评测使用本机 AgentLoop 和四个独立的模型代答上下文。全程运行合成商店，没有真实交易。

## 来源与选题

本次沿用 Sierra Research [τ²-bench v0.2.0](https://github.com/sierra-research/tau2-bench/releases/tag/v0.2.0) 的 [零售任务](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/tasks.json)、[零售数据库](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/db.json)和[零售规则](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/policy.md)。[上游 MIT 许可](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/LICENSE)已[随记录保留](../../../artifacts/retail-fresh/LICENSE)。

[source.ts](source.ts)读取 `scripts/evals/retailtransfer/.cache/upstream/` 的两个原始文件，按既有下载程序的摘要校验，另检查本机基线、迁移组和旧挑战组记录。114 题中排除原题 17、51、73、82、113、55、87、91、107、0、11、18、22、24、30、89、95 及其顾客和订单。按跨单退货、预算限制、改址、条件取消、撤回和换货定向选择 28、34、38、49、59、76、80、108。8 名顾客各自唯一匹配，保留他们的 27 份订单和相关产品的完整规格。这里的未见只描述本地既有评测档案，无法判断模型训练时见过哪些公开题。

## 如何执行

在第一份请求前，`node scripts/scenarios/retail-fresh/run.ts --register` 将任务及程序摘要、分组、脚本、独立命名空间和 24 个回合标识写入[事前登记](../../../artifacts/retail-fresh/frozen.json)。`node scripts/scenarios/retail-fresh/run.ts --start` 核验登记后同时启动 8 题。登记与启动文件均禁止覆盖。记录目录已存在，请使用下方只读核验命令。

- [run.ts](run.ts)按每个顾客回合调用一次项目 [runEvaluation](../../evals/engine.ts)。真实 AgentManager、AgentLoop、ModelManager、ContextBuilder、ToolManager 与内存 SQLite 经[文件队列](../../evals/queue.ts)发出模型请求，业务工具仅操作题内内存。上层模拟变更在引擎里登记为读取夹具，实际生产审批、外部支付和独立商业模型接口均未测试。
- 场次生成唯一 UUID。工作请求标识含 `test:retail-fresh`、场次、顾客序号、发言回合。每份模型请求另带回合内步骤号，首条消息也标记测试。文件尾号为本题从 1 开始的连续模型请求序号。不会把同一顾客的多次发言绑定到相同工作编号。
- 四位新上下文代答者按序号 1/7、2/6、3/8、4/5 分工，获准查看各自两道题的请求并只写入同名答案。指令禁止读取源码、判据、参考答案、其他文件或联网。上下文与任务指令隔离，未设置独立操作系统账号或文件访问控制。
- 每题三个预定顾客回合。历史由此前顾客文本、答复和模拟工具结果显式续接。认证、已查记录和店铺状态保留。身份验证、读取、确认和状态回查使用[既有模拟商店](../../evals/retailtransfer/shop.ts)及[原有提案工具](../retail-challenge/dialogue.ts)。提案需要下一轮确认，只放行前一轮同参数、尚未执行的操作。每条模型答复限一个工具或一份顾客回复。
- [本地脚本](dialogue.ts)将上游意图改编为分阶段英文发言，提示信息、提案或确认阶段。第 80 题增加了先提议蓝色 M 码再撤回的分支。预设顾客会按脚本确认，实际是否执行正确由判据另查。未运行官方用户模拟器、人工转接、计算器或官方评分器，未测试自由追问与跨会话记忆。
- [冻结评分规则](grade.ts)比较上游参考写入、实际写入、完整终态和变化后的回查，还查提案与确认、撤回、每次调用的回执及日志、指定金额和状态词。任一工具输出含 error 都会使对应题失分，包括第 38 题的预期邮箱查无结果。匹配数字和状态词不能保证每个自然语言陈述都有事实依据。

## 只读核验

在项目根目录、已准备上述本机缓存的 Node.js 24 环境执行。

```powershell
node scripts/scenarios/retail-fresh/verify.ts
node scripts/scenarios/retail-fresh/replay.ts
node scripts/scenarios/retail-fresh/diagnostic.ts
node scripts/scenarios/retail-fresh/review.ts
node --test scripts/scenarios/retail-fresh/guard.test.ts
```

[verify.ts](verify.ts)按固定路由的规范字段顺序独立重算工作和操作编号，核对逐份请求、首答、工具定义、回执、逐轮状态、成绩与文件摘要。它在新的内存店铺只执行已经记录的调用。[replay.ts](replay.ts)另起真实 AgentLoop，要求每份请求与归档完全相同后，才把原始答案传回，验证逐轮结果和回执可复现。它不会发布新请求或计入首测。

[diagnostic.ts](diagnostic.ts)另查错误来源、上次挑战组回执重叠及丢失回合标记时的位置碰撞。[review.ts](review.ts)按分复核订单金额，检查特定卡号尾号措辞有无字段支持。这两项都属于事后检查，不能改变正式成绩。各核验程序首次存档时使用 `--save`，已有文件拒绝覆盖。[定向测试](guard.test.ts)覆盖重复回执、撤回、重复执行、隐藏写入、无关订单变动、错误金额和查无结果归因。

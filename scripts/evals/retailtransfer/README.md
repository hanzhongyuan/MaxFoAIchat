# τ²-bench 零售复合任务迁移组

本组沿用 [retail 基线](../retail/README.md) 的 Sierra Research τ²-bench v0.2.0，固定到 [f8de30c298689cbe0117d76a378e7315a17e5bd8](https://github.com/sierra-research/tau2-bench/tree/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail)。在模型答题前锁定 4 个任务。评测只操作单题内存副本，禁止将缓存、源码、单测、历史记录或评分结果发给答题端。

## 复现

基线缓存只含旧 5 题的投影和 MIT 许可。加载迁移组时会复核它们的 SHA-256，并核对两组的任务、顾客、订单均无交集。准备新快照需要同一版本的 [tasks.json](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/tasks.json) 和 [db.json](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/db.json)。准备脚本按基线的原始文件长度与 SHA-256 校验，仅解析 JSON，不安装或执行上游代码。

在项目根目录执行以下命令。已有对应缓存时可跳过各自的准备步骤。

```powershell
node scripts/evals/retail/download.ts
node scripts/evals/retailtransfer/download.ts
node --test tests/eval-retailtransfer.test.ts
node scripts/evals/run.ts retailtransfer
```

离线准备时给两条下载命令各加 `--from <目录>`。目录需含上述两份 JSON，基线还需同版本的 [LICENSE](https://github.com/sierra-research/tau2-bench/blob/f8de30c298689cbe0117d76a378e7315a17e5bd8/LICENSE)（MIT，Copyright © 2025 Sierra Research）。新快照仅保存在本目录下被 Git 忽略的 `.cache/retail-v0.2.0.json`，每次加载校验 SHA-256 `2ba59bfc735785a4ebf99860fa84ea39bda7e97339dc30e0fba54e1a22bada0a`。测试不联网，未准备快照时只跳过官方数据回放。

## 抽样

从固定版本 114 个零售任务中按业务类型定向抽取。排除基线任务 17、51、73、82、113 及这些顾客的所有其他任务。要求能从顾客已知信息中的邮箱或姓名加邮编唯一匹配账号，参考答案无需另行传达指定数值，能一次明确授权，且至少有两个不同写入对象。保留仅涉及取消、退货、换货、订单改址、档案改址的任务，按以下四种写操作组合各取一题。同一组合按原任务 ID 升序取首个满足条件的任务。映射使用任务的 `id`，不从上游 `action_id` 推断题号。

| 原任务 ID | 分层条件 |
| --- | --- |
| 55 | 同时涉及取消和退货 |
| 87 | 同时修改多张订单地址和默认地址 |
| 91 | 同时涉及退货和换货 |
| 107 | 跨订单换货，涉及不同规格 |

按顾客资料关联账号，保留四个顾客的全部 18 张订单，包括无关订单、已处理订单和已取消订单。商品目录包含这些订单涉及的全部产品及其所有规格。参考操作只用于锁定抽样和宿主评分，不参与生成可查询记录。四题均提供相同的 10 个工具。

## 授权、终态与局限

- 题面合并原顾客已知信息和诉求，假定顾客已同意明确要求的操作、条件分支及价差。第 91 题将追问时才补充的诉求提前合并。未模拟多轮确认、情绪、转人工和撤回授权。默认使用原支付方式。允许一轮多次调用。
- 先用邮箱或姓名加邮编认证，允许尝试顾客提供的另一个邮箱。写入前须读档案，操作订单前须核对该单，换货前须查询对应商品目录。工具会核实归属、状态、数量、支付目标、同一产品及库存。仅授权本题顾客。工具不连接支付、物流或业务数据库。
- [上游政策](https://github.com/sierra-research/tau2-bench/blob/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/policy.md)文字要求换成不同规格，但第 91、107 题参考操作均含同款换新。这里按该版本的[工具实际行为](https://github.com/sierra-research/tau2-bench/blob/f8de30c298689cbe0117d76a378e7315a17e5bd8/src/tau2/domains/retail/tools.py)允许换成有库存的同款。换货只记录申请和价差，退货只记录申请，取消才记录原路退款并更新礼品卡余额。
- 评分把业务调用和真实回执逐条对照私有执行日志。除身份查询未命中外，业务错误、被拒绝的写入尝试、额外写入、重复写入和改错后再还原均失败。不同对象间顺序和退货项顺序可变。操作对象、商品及数量、支付方式、取消原因、地址各字段必须与授权动作匹配。另用独立计算的预期状态核对整个顾客档案、全量订单和目录，包括应当保持不变的记录。按需发现工具的目录调用由共用运行器单独验证。
- 需有非空最终答复，不评价答复措辞。第 107 题的两单换货要求通过状态与动作验证。宿主回放用于自检，不计入模型成绩。本组为 4 题定向改编，不能外推到完整 τ²-bench、官方 pass^k 或真实客服表现。

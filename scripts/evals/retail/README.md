# τ²-bench 零售客服离线子集

从 Sierra Research [τ²-bench v0.2.0](https://github.com/sierra-research/tau2-bench/releases/tag/v0.2.0) 的 114 个零售任务中，按业务类型选取 5 个。固定到 [f8de30c298689cbe0117d76a378e7315a17e5bd8](https://github.com/sierra-research/tau2-bench/commit/f8de30c298689cbe0117d76a378e7315a17e5bd8)。旧 [τ-bench 仓库](https://github.com/sierra-research/tau-bench) 已提示原零售任务过时。这里保留 τ² 发布版，便于复现，后续版本的任务修订未合入。

## 本地复现

从项目根目录运行。已有校验通过的缓存时，直接执行后两条即可。

```powershell
node scripts/evals/retail/download.ts
node --test tests/eval-retail.test.ts
node scripts/evals/run.ts retail
```

准备命令只取 [tasks.json](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/tasks.json)、[db.json](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/db.json) 和 [LICENSE](https://raw.githubusercontent.com/sierra-research/tau2-bench/f8de30c298689cbe0117d76a378e7315a17e5bd8/LICENSE)（MIT，Copyright © 2025 Sierra Research）。离线导入可将这三个文件置于同一目录，执行 `node scripts/evals/retail/download.ts --from <目录>`。不安装或执行上游代码。

下载时校验两个原始 JSON 的 SHA-256。按场景中的邮箱或姓名加邮编匹配顾客，保留这 5 个账号各自的完整订单列表，共 16 单，包含干扰项。只将精简快照和许可放入已忽略的 `.cache/evals/retail/`。每次加载都会重新校验两者的 SHA-256。测试不联网，无缓存时只跳过官方数据回放。回放用于校验模拟器，不能计入模型得分。

评测命令通过共用 Harness 向答题端提供分轮请求。答题端只应读取当前请求中的消息和工具定义。任务快照含评分依据，应留在宿主端，避免将本目录、缓存、测试或历史结果作为答题上下文。

## 选题与局限

| 官方任务 ID | 主要考点 |
| --- | --- |
| 17 | 只修改指定订单的部分地址，保留其他字段 |
| 51 | 核实顾客记忆不确定的订单号，定位实际商品 |
| 73 | 按排除条件选择整组退货商品 |
| 82 | 跨单比价，结合退款限制和顾客给出的备选方案 |
| 113 | 识别所有待处理订单并逐单取消 |

有意选择能在固定顾客信息下完成、具有明确数据变更且无需文字裁判的场景。退货占 3 题，较少涉及改址与取消。没有覆盖换货、支付方式变更、商品目录检索、转人工或对话中撤回授权。样本很小，分数仅代表这组离线任务的首次完成率，不能外推到完整 τ²-bench、官方 pass^k 或线上客服质量。

## 与上游协议的差异

- 依据[零售政策](https://github.com/sierra-research/tau2-bench/blob/f8de30c298689cbe0117d76a378e7315a17e5bd8/data/tau2/domains/retail/policy.md)和[工具行为](https://github.com/sierra-research/tau2-bench/blob/f8de30c298689cbe0117d76a378e7315a17e5bd8/src/tau2/domains/retail/tools.py)独立实现 7 个工具。所有查询和写入均限于当题单个合成顾客的内存副本。工具强制鉴别顾客身份，写入前须查看该订单。外部支付、物流、客服和邮件均不会被调用。
- 将已知资料与诉求合成一次顾客请求，可多轮调用工具。预设顾客已明确同意所述变更及条件分支，退款默认原路退回。第 113 题把顾客脚本中被问及时才说明的原因提前给出。省略用户模型、逐轮询问、事后确认和情绪模拟。没有测试确认对话质量或强制每轮只调用一次工具。
- 对照任务 `evaluation_criteria.actions` 中的写操作名及参数，逐项检查本题真实生效的变更。不同订单之间的执行顺序和退货项排列可变，商品数量、退款方式、原因及全部地址字段要匹配。成功写入多余订单、重复写入地址、漏改或改错均判失败。被工具拦截且未生效的尝试不扣分。
- 读取路径不限，口头声称完成和伪造调用记录均不能代替生效的变更。共用运行器要求交付最终答复，本地评分不裁判答复措辞、不运行官方全库比较或自然语言裁判。第 113 题“取消所有待处理订单”的要求由完整写入集合校验。

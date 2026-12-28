# 年报四类组件交接复验

**运行循环能接手这笔年报工作。四类完整实现的独立迁移仍只有部分证据。** 在 Windows x64、Node.js 24.19.0、SQLite 3.53.3 上，[新增测试](../../tests/harness-full-swap.test.ts) 8/8 通过。与[年报对照](../../tests/annual-component-swap.test.ts)、[组件往返交接](../../tests/harness-component-transfer.test.ts)、[末轮与模型回执](../../tests/harness-handoff.test.ts)联跑共 18/18 通过，零跳过。模型和邮箱均为进程内替身。未联网、未使用付费服务，未改生产装配。

最需要保留的是**原操作的核对入口**。[直接调用工具与模型管理器的空库对照](../../tests/harness-full-swap.test.ts#L361)中，相同的工具引用、任务、操作号和参数到了新库，查不到原发送，登记原回执也失败。重放进入放行检查时，工具已生成另一枚效果编号。模型也查不到原传输，同号重放走到了新尝试。测试应用在 `beforeAttempt` 拒绝两次尝试，原模拟出口各调用一次。这是测试应用主动拦下的结果，不能据此承诺生产系统在空库重放时会自动拦截。

## 四轮怎样只换一项

[同一个无群聊调用方](../../tests/harness-full-swap.test.ts#L66)把 M42 从元修订为万元，删除旧批注，提供底表第 3 版和核准段落。每轮先启用原岗位，让候选在脱离数据库的快照上等待。此时原运行循环把「收入 128 万元」寄给丙，模拟邮箱收下后返回结果未知。调用方用公开的操作号和效果编号向岗位登记这笔未决发送。试启与发信的先后由 Promise 控制，不依赖计时。

1. 第一个候选漏掉试启期间新增的发送，第二个漏掉删除标记。[岗位管理器](../../src/harness/roles/bindings.ts#L222)分别拒绝发布。旧绑定仍有效，重放登记只返回原位置，恢复工作仍等原回执。
2. 完整核对后，绑定只增加一代。旧岗位写入被拒。测试调用方把绑定号核对接入运行循环的授权回调，旧循环也不能再恢复。原操作重放仍待核，改寄乙被拒。效果编号不符的回执无法解除等待。
3. 正确回执连续提交两次，只留下一个工具结果。两次模型输入都携带 M42 第 2 版和底表第 3 版，第二次还包含原回执。每轮只扣两次模型和一次工具用量，邮箱只收到一封。重开同一 SQLite 库重放工作，仍返回原候选稿。该检查覆盖工作终态，未模拟迁移中断。

| 每轮更换的入口 | 实际接手的实现及核对结果 | 仍缺的完整交接能力 |
| --- | --- | --- |
| [记忆读取](../../src/harness/memory/index.ts#L19) | [独立修订索引](../../tests/harness-full-swap.test.ts#L25)只取应用获准的 M42 历史，按编号和版本提供 `read`、`history`。可分别读到两版及原确认人，已删除批注不在结果中。 | [运行循环](../../src/harness/runtime/types.ts#L139)由应用提供上下文材料，没有直接注入整个 `MemoryService` 的参数。索引只覆盖这份样本的两项读取能力，未接管编辑、确认或提炼。 |
| [上下文回调](../../src/harness/runtime/types.ts#L148) | 原实现用 [ContextBuilder 桥接](../../src/harness/context/runtime.ts#L117)，接任者直接从当前材料和运行消息拼接带版本的文本，保留调用和回执配对。 | 回调只返回消息。原桥接显式接收 `ContextBuilder`，新回调未迁移摘要、清单或写入追溯。 |
| [模型回调](../../src/harness/runtime/types.ts#L45) | 原实现通过本地模拟的 `ModelManager` 提议发信，接任的 `RuntimeModel` 核对指定模型并调用计量回调，再从原金额换算出 128 万元。 | 这次替换发生在两步之间。回调没有导入模型尝试历史的入口，同库核对另测。 |
| [工具接口](../../src/harness/runtime/types.ts#L9) | [独立回执实现](../../tests/harness-full-swap.test.ts#L39)接收公开定义和一次 `inspect` 结果，核对原意图及效果编号，仅认一次。原 `ToolManager` 的操作仍为未知。 | 替身仅获准核对这一笔，拒绝新动作。它在内存里保存结果，未接管原工具台账、批准、写入占用或其他操作。切回旧工具前仍需补齐回执。 |

## 保留运行库时的工具交接

**保留原运行记录，更换工具库后可以继续等原回执。** [运行循环](../../src/harness/runtime/loop.ts#L816)在工具放行时记下效果编号和工具提供的意图摘要。恢复、批准、刷新和登记回执时，运行循环会[核对已知凭据](../../src/harness/runtime/operations.ts#L43)。当效果编号或意图摘要不符时，即使接任库的同号操作已获批准，原工作仍不会重发或采用该操作的回执。切回原工具后，原回执仍可完成工作。

| 节点 | 实测 | 关键观察 |
| --- | --- | --- |
| 修复前 | [空库与同号操作](../../tests/empty-swap-probe.test.ts)和[批准后的连续换库](../../tests/approval-swap-gap.test.ts)共 **2/11** | 原发送待核，新库只批准同号操作。恢复原工作后，模拟投递由一封变为两封。新库另一笔发送的回执也能让旧工作生成候选稿。 |
| 中间版 | [工具已放行、执行尚未返回](../../tests/inflight-swap-gap.test.ts) **1/5** | 用 Promise 停在原出口已受理的位置。仅在放行时核对能拦住第二次发送，但仍会把等待回执改成等待授权，或采纳另一笔已核实的结果。 |
| 软件首稿与二稿 | 上述三组加[运行循环](../../tests/harness-runtime.test.ts)与[年报交接](../../tests/harness-full-swap.test.ts)，从 **45/46** 到 **46/46** | 首稿仅剩[原工具已受理、运行记录还停在批准处](../../tests/approval-swap-gap.test.ts#L91)未通过。切回原工具时应等待回执，首稿却提示需要批准。 |
| 二稿追加复核 | [批准复核](../../tests/approval-recheck.test.ts) **1/3** | 工具确认旧批准已过期后，二稿重建等待时对调了操作号和摘要。唯一通过的是原操作仍在等批准时切换空库的对照。 |
| 人工复核后交付 | 六文件 **49/49**，零跳过、零取消 | 按[参数声明](../../src/harness/runtime/loop.ts#L20)纠正[等待条件](../../src/harness/runtime/loop.ts#L429)，用 `manual` 识别手动暂停。重新批准时 `wait.id` 为操作号，`wait.subject` 为摘要。错摘要与过期确认均被拒绝，重复提交有效确认只投递一次，工具用量只计一次。 |

**运行库和组件台账都丢失时，仍有重复执行风险。** 独立对照分别模拟邮件已投递但回执丢失、模型已受理但答复中断。保留运行库，只把工具库或模型库换成空库，调用 `resume` 后，邮件投递和模型调用各累计一次。运行库和对应台账都从空库开始，再以同一请求调用 `run`，两项各累计两次。工具操作号与模型请求号保持不变，效果编号和传输号却分别换了新值。两组均使用进程内替身，未计入 49 项。

本机独立复验按 SHA-256 核对 `loop.ts`，用 Node `registerHooks` 在内存载入中间版 `d03aa60e`、首稿 `71bbfe23` 和二稿 `0219d5f9`。中间版重跑前两组也得到 2/11。交付版 `d2bf31e7` 直接读取工作区文件。各版仅替换这一文件，其他依赖使用交付时的工作区版本。原档案保持只读。完整摘要、逐项输出和独立样本记录在本机 `artifacts/verification/swap-crosscheck-Hy9pe5/results.json`，该目录不随源码分发。

## 单独核实的状态边界

- [记忆快照和增量](../../tests/harness-full-swap.test.ts#L294)能在两个独立 SQLite 库之间交接。候选读不懂待确认项时，[原管理器拒绝更换](../../src/harness/memory/index.ts#L36)，隔离库拒绝导入且变更列表为空。兼容管理器导入后，原端确认产生的增量重复送达，仍只有两版和一个删除标记。两端均用 `MemoryManager`，原端失效由本地代次切换触发。
- [上下文写入依据](../../tests/harness-full-swap.test.ts#L331)在同库重建管理器后可查。M42 更新后，旧稿被准确定位到第三章，旧输入不再返回。新空库用原清单号无法核实或补记写入，[复核](../../src/harness/context/impact.ts#L108)明确列出缺少的原操作。
- [在途模型请求](../../tests/harness-full-swap.test.ts#L250)由两条 SQLite 连接同时观察。第一条尚未返回，第二条同号请求得到未知，错误传输号被拒。按原传输号核对两次后，旧连接迟到的不同文本不能覆盖核实结果。仅有一次实际模拟调用，一条用量记录。缺指定推理档位时零尝试。

[岗位发布](../../src/harness/roles/bindings.ts#L222)核对的是调用方登记的公开记录和引用。测试应用负责登记、选择实现及绑定授权，这些步骤与工具发送、回执入库分别发生。[工作台切换](component-set.md)和[宿主组合](../../src/host/component-set.ts#L40)覆盖记忆与调度等既有范围。[宿主会话](../../src/host/intelligence.ts#L277)仍直接装配工具和上下文，[模型管理器](../../src/host/intelligence.ts#L90)也由宿主构造。这里没有验证桌面四项热切换、异机交接或任意第三方实现。参见[通用约定](../../30-AI-Harness/20261226-Harness通用约定.md#L28)及[年报推演](../../30-AI-Harness/20261227-组件替换推演.md)。

## 本地复跑

```powershell
node --test --test-reporter=spec tests/harness-full-swap.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/harness-full-swap.test.ts tests/harness-component-transfer.test.ts tests/annual-component-swap.test.ts tests/harness-handoff.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/harness-runtime.test.ts tests/harness-full-swap.test.ts tests/empty-swap-probe.test.ts tests/approval-swap-gap.test.ts tests/inflight-swap-gap.test.ts tests/approval-recheck.test.ts
node node_modules/typescript/bin/tsc --noEmit --pretty false --target ES2024 --module NodeNext --moduleResolution NodeNext --types node --lib 'ES2024,DOM,DOM.Iterable,DOM.AsyncIterable' --strict --erasableSyntaxOnly --verbatimModuleSyntax --allowImportingTsExtensions --skipLibCheck tests/harness-full-swap.test.ts
```

最后一条只对 `harness-full-swap.test.ts` 及其依赖做严格类型检查。各组运行测试有交集，计数不相加。本机保留交付档案时，可用 `node artifacts/verification/swap-crosscheck-Hy9pe5/replay.mjs` 复验各版，或单独运行同目录的 `boundary.mjs` 对照两种空库恢复方式。

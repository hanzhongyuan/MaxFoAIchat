# 用自己的文件替换 Harness 部件

## 在本机界面替换

1. 打开「设置 → Harness 部件」。按职责、名称或文件名查找部件。在「流程图」中可切换部件内部流程和不同类型的任务流程，点击任务步骤里的部件名可跳到对应部件。
2. 在「替换与测试」查看当前源码、测试用例和测试数据。下载单文件模板，覆盖需要改变的方法或函数。示例见[三个独立源文件](../examples/harness/)。显示的内置源码可能包含同一模块的其他定义，模板可直接作为单文件入口。
3. 选择本机文件。「运行测试」只检查所选文件，未选文件时检查当前实现。「测试并启用」会把候选和其他待启用的自定义部件一起试跑。失败时保留原配置，可在「操作记录」查看未通过的用例。最近 500 条操作保存在本机。
4. 通过后，本机会保存一份源码副本。可先检查待启用源码或撤销变更。**完全退出程序并重启**后重新验证，通过才会切换。只关闭到托盘不会重启。切换影响这个本机安装中的所有账号，新版本不会混进正在运行的任务。要切回默认版本，选择「恢复内置」并重启。

每个部件的图描述内置实现的主要路径。也可直接在浏览器打开 `docs/harness-flows/index.html` 离线查看[任务执行流程](harness-flows/index.html#task/chat)和[部件内部流程](harness-flows/index.html#part/AgentLoop)。

## 查看实际任务

- 任务详情中的「任务规划图」展示当前环节、前置任务、改派、补做、目标变化与修订关系。点击上游或下游任务可以沿依赖关系浏览，待审批计划也有入口。「执行流程」按本机记录显示实际发生的步骤。只有任务已有相应事件时才会展示变更。
- 「设置 → 智能体 → 任务记录」可从某个智能体或群管理员查找任务。在「设置 → 工作记录 → 按智能体查看任务与上下文」可以跨项目筛选，打开另一会话的任务时会一并切换到所属会话。实际执行过但没调用模型的任务标为「仅执行步骤」。在「执行步骤」中选定某位智能体后，耗时和工具统计也随之切换。没有记录执行者身份的旧步骤仍可在「全部步骤」里查看。
- 在「执行流程 → 智能体与上下文」逐轮查看应用拼装的系统提示、消息顺序、图片、工具定义、工具结果与模型公开回复。普通聊天接口可展开实际发送的请求正文，本机 Codex 可展开适配器最终提交的提示词。续写、重试和修复参数分别记录。点击「定位执行步骤」回到对应环节，或复制这一轮完整上下文。
- 记录仅来自这台设备上的实际任务调用。原有任务未保存的正文无法补录，外部服务内部追加的指令与模型内部推理不在本机记录范围内。任务和触发它的管理员消息各保留最近 128 页，每页 32 次调用，达到上限后按整页轮换。工作记录的 CSV 仍仅导出摘要。

## 通过命令行加载目录

以下命令在 Windows PowerShell 的项目根目录执行，使用项目现有 Node.js 24 环境。示例把标题以「【加急】」开头的就绪任务排在前面，其他任务仍按原顺序排列。

```powershell
$env:MAXFO_HARNESS_DIR = Join-Path $PWD '.local/my-harness'
New-Item -ItemType Directory -Force -Path $env:MAXFO_HARNESS_DIR
Copy-Item examples/harness/orderReadyTasks.mjs $env:MAXFO_HARNESS_DIR
npm.cmd run harness:check
npm.cmd run desktop
```

也可以用 `npm.cmd start` 启动本机服务。关闭整个桌面程序后，从设置过环境变量的窗口重启。界面中明确保存的选择优先于同名目录文件，包括「恢复内置」。其余部件从该目录读取，移走其中一个文件再重启，即可恢复这一项的内置实现。取消目录配置可在启动前执行 `Remove-Item Env:MAXFO_HARNESS_DIR`。命令行检查和生成器只使用指定目录，独立于界面保存的选择。

## 写一个文件

通过界面选择时可以自定文件名。通过目录加载时，文件名要与清单中的名字完全一致。扩展名可以用 `.ts`、`.mts`、`.mjs` 或 `.js`。一个部件保留一个文件。Node 直接执行可擦除类型的 TypeScript，推荐使用 `.ts` 或 `.mjs`。文件在加载时同步求值，不支持顶层 await。部件本身可以按原接口提供异步方法。

```powershell
npm.cmd run harness:check -- --list
npm.cmd run harness:init -- .local/my-harness MemoryManager LoopGuard
```

最后一条命令为指定部件生成可编辑的 TypeScript 文件。省略部件名时会生成全套，已有文件保持不变。模板默认沿用内置实现。若只希望替换一项，只需保留该项。类型定义见[部件清单](../src/host/harness-catalog.ts)，示例见[三个独立源文件](../examples/harness/)。

**扩展原实现**可使用默认导出。加载器给工厂传入已接好其他部件的原类或函数。以下内容放在 `MemoryManager.mjs`，只修改查询前的空白处理。

```js
export default Base => class extends Base {
  lookup(ctx, query, limit = 10) {
    return super.lookup(ctx, query.trim(), limit)
  }
}
```

**独立实现**可使用与部件同名的命名导出。以下内容放在 `recommendationScore.ts`，让成功与失败的样本等权。

```ts
export function recommendationScore(successes: number, failures: number, offset = 2) {
  return successes + failures === 0 ? null : successes / (successes + failures + offset)
}
```

两种导出方式选一种。重写类时需保留构造参数、公开原型方法、访问器和静态成员，例如 `AgentLoop.snapshot`。为避免循环加载，在替换文件中用 `import type` 引用接口。要调用原实现用工厂参数。对于 `MemoryView`、`RagCatalog`、`SkillLibrary`、`SkillTrials`、`ToolCatalog` 和 `ToolLedger` 等基类，建议继承原类，子类依赖它们的受保护方法和字段。

## 启用与验证

1. 启动时合并指定目录与本机界面配置。没有配置时直接使用内置部件。每次启用都会重新测试，不依赖用户上一次手工运行的结果。
2. 试运行进程一起加载候选文件，每个候选运行同名数据集。使用内存库、样例输入和模拟模型或工具。测试代码在 [Harness 数据集](../src/harness/parts/datasets/)及[桌面数据集](../src/host/part-datasets/)。
3. 任一文件、接口或用例失败，数据集缺失，试运行中断或超过 30 秒，整组均不启用。界面配置在启动复测时失败，程序会用内置部件打开，便于重新提交或撤销。仅通过环境变量配置时，失败会停止启动。执行 `npm.cmd run harness:check` 可查看该目录的失败部件、用例和断言。
4. 全部通过后，宿主核对文件版本，再加载这组实现并打开账号。用 `npm.cmd run harness:check -- --all` 可在这组实现下复跑所有部件的数据集。未指定替换文件时，检查命令默认运行全部内置部件。

通过样例证明本次覆盖的行为符合契约。自定义实现仍需兼容已有数据、调用回执与未完成任务。重启不会自动转换旧存储格式，也不提供进程内热切换。

## 按职责找文件

| 想改变什么 | 使用的文件名，省略后缀 |
| --- | --- |
| 智能体、岗位和提示词 | `AgentManager`、`RoleManager`、`PromptManager` |
| 目标、调度、审查及变更事件 | `GoalManager`、`TaskScheduler`、`TaskGraph`、`TaskSession`、`TaskReviewer`、`TaskTransitions`、`affectedTasks`、`groupForReview`、`orderReadyTasks` |
| 单次运行、循环限制、等待及进展 | `AgentLoop`、`LoopGuard`、`ApprovalWait`、`DirectedInbox`、`ProgressManager`、`singleWindow`、`enterDelegation` |
| 上下文构建、压缩、渲染与回查 | `ContextBuilder`、`ContextPolicy`、`SummaryArchive`、`InputLedger`、`createRuntimeContext`、`optimize`、`renderPart`、`render`、`measure`、`inputCapacity`、`partCost` |
| 记忆与提炼 | `MemoryManager`、`MemoryView`、`ScopeLedger`、`createMemoryModel`、`analyzeSource`、`compareClaims`、`orderMemoryHits` |
| 知识阅读与查找 | `KnowledgeManager`、`Books`、`Ingestion`、`createKnowledgeReader`、`makeBook`、`lookupKnowledge`、`formatKnowledgeItem` |
| 经验、评分与技能 | `ExperienceManager`、`SkillManager`、`SkillLibrary`、`SkillTrials`、`recommendationScore`、`affectedSteps` |
| 检索和词向量 | `RagIndex`、`RagCatalog`、`TopScores`、`Bm25`、`indexText`、`fuse`、`rankHybrid`、`loadWordVectors` |
| 临时副本和内容处理 | `TemporaryCopies`、`RecordGuard`、`sanitizeText`、`sanitizeValue` |
| 模型请求、响应与续写 | `ModelManager`、`ModelCompletion`、`ProviderActionGateway`、`prepareHTTP`、`prepareFixture`、`chatPayload`、`joinContinuation`、`checkModelConfig`、`localModelAvailable` |
| 工具选择和执行 | `ToolManager`、`ToolCatalog`、`ToolLedger`、`rankTools`、`createTextStats`、`createTextReader` |
| MCP 桥接 | `McpBridge`、`McpConnection`、`openStdio` |
| 群管理员、计划草稿、对话与编码 | `managerIntent`、`managerAnswers`、`managerReview`、`suggestPlan`、`conversationBuilder`、`embed` |

**桌面实际调用路径**需要结合任务类型来看。例如，改项目就绪队列用 `orderReadyTasks`，改记忆检索后的命中顺序用 `orderMemoryHits`，改单次运行内部的配额判断用 `LoopGuard`。库中的 `GoalManager`、`ProgressManager`、`TaskTransitions`、`RagIndex` 等也可独立测试与替换，桌面已有的项目目标、进度记录和检索路径各有自己的调用方。只有经过该入口的工作才会变化。

在其他 Node 程序中使用时，先设置环境变量，再 `await import('./src/host/harness-parts.ts')`，从返回的 `parts` 取得已测试的部件。直接静态导入业务模块会提前绑定默认实现。

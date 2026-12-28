# 任务、目标与审查

入口为 [index.ts](./index.ts)，所有类型从同一入口导出。应用按当前账号打开独立的 Store，每个授权范围新建一个 TaskScheduler。任务、周期目标、审查记录和后备申请都留在该 Store 中。应用提供同步权限检查、时钟、执行权交还证明和成果有效性检查。默认拒绝未授权操作。

## 一次派工

```ts
import { TaskScheduler } from './src/harness/tasks/index.ts'

const scheduler = new TaskScheduler(store, {
  scopeId: projectId,
  authorize: policy.checkCurrentGrant,
  canRelease: policy.confirmCheckpointAndStop,
  validity: policy.checkInputVersion,
})
const batch = scheduler.dispatch({
  sourceId: dispatcherId,
  requestId: originalRequestId,
  roundId: reportingPeriod,
  tasks: [{
    id: workId,
    assignee: writerId,
    requirement: '核对第三章数据',
    acceptance: true,
  }],
})
if (batch.status === 'admitted') {
  const ticket = scheduler.claim(workId, writerId, runId)
  const candidate = await runWithCancellation(ticket)
  scheduler.submit(ticket, candidate)
}
```

- `requestId` 为原逻辑派工号。补投和管理员回看沿用原编号及内容。独立同文请求另取编号。重复受理只能取回已有结果，实际开工前仍要认领。
- 批次 `admitted` 代表已经准入，实际占用名额以单项 `admitted` 为准。检查单项状态和依赖时使用 `get` 或 `list`。领取、提交和正式放行均在事务内重新判断。权限回调不得等待网络。跨设备权威核实由宿主在事务外完成，回调校验仍有效的决定。
- `submit` 保存候选引用。`accept` 核实指定版本和证据。要求正式交付的任务还需 `beginDelivery` 先登记确切操作，再经已授权的实际出口执行，最后以 `receipt` 回填结果。中断后查原回执，不重发整次操作。
- `pause` 记录限制，`stopped` 只接受匹配的尝试和有效续点。已有可靠停机证明时可随 `pause` 一并传入续点。`resume` 一次只解除指定等待修订，换任沿用 `reassign`。外部旧执行资格的核销由授权回调验证。

## 目标与审查

`new GoalManager(store, scheduler)` 接收目标、计划和验收证据。恢复时应用向 `catchUp` 传入期次和补做策略。按自然周或自然月运行时传入明确的 `periods`，由应用处理当地日历和时区。仅固定时长周期使用 `cadence`。计划函数应只构造工作清单，以同一作用域内唯一的稳定编号标识每项工作。不传策略时，只列出周期缺项。

`new TaskReviewer(store, scheduler)` 在应用指定的审查时机运行。调用 `review(actorId, roundId, model)` 只对超出阈值的同组工作核查。传入的模型由调用方授权。任务调度不等待核查结果。结果只能进报告。异常隔离使用独立的 `quarantine` 授权和依据。

## 任务执行边界

- R-02　单项任务等待前置结果时不占名额。已在执行的任务需先交还执行权。确认返工或恢复后，调度器优先给已准入且就绪的任务分配空位。
- R-06　用 `delivery.writerId` 指定正式写入方。交付前重新校验当前授权、输入、候选版本和目标基线。工作区可在原执行者离线后继续接收已验收成果，无须再次认领任务。
- R-08　使用分段事件时，以同一事务存储创建 `new TaskTransitions(store, scheduler, eventBus)`。独立授权者用 `register` 登记每一段允许的选择及总段数，再用 `select` 指定内部推进、拆分或返工。内核事件服务核验已消费前缀、提交证据和跳数。换机时需一并恢复内核事件记录。
- R-13　修正已完成成果时，在同轮新派工中用 `supersedes` 引用前一任务。新任务沿用 `workId` 和尝试次数，原成果及验收记录留存。使用成果前调用 `usable(taskId, actorId, purpose)` 检查实际引用链。重做下游时应显式指定新版依赖。只等待任务结束的步骤不受成果替换影响。

## 恢复与替换

停止工作并交回执行权后，`exportState` 提供可移植快照。传入上次的 `head` 可以只导出变更记录。`importState` 需要来自已核实权威记录的独立摘要，完整包只接收到空范围，增量必须与本地基点相符。跨设备的 `exportScope` 和 `importScope` 还会拒绝未核对的外部操作和未消费的审批。调用方须先核实整个传输包的来源和当前执行资格。普通校验摘要只用于检测内容变化。

运行 `node --test tests/harness-tasks.test.ts tests/app-automation.test.ts tests/kernel-events.test.ts` 验证调度与项目执行、分段事件的交接。

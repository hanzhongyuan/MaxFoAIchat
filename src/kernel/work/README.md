# 工作与流水线

[工作引擎](./engine.ts)负责一项请求从受理到终止的状态转换。[流水线](./pipeline.ts)固定单次调用里的实现、输入输出契约和恢复位置。[名额池](./slots.ts)原子地分配在途名额和执行槽。业务授权、依赖图、模型选择与任务验收由调用方提供。

## 最小用法

```ts
import { SqliteStore } from '../store/index.ts'
import { Pipeline, WorkEngine } from './index.ts'

const db = new SqliteStore()
const engine = new WorkEngine(db)
const job = engine.accept({ domain: 'local', requestId: 'r1', input: 'raw text' })
const pipeline = new Pipeline(engine, {
  planRev: '1',
  suspendable: true,
  steps: [
    { id: 'normalize', run: text => String(text).trim() },
    {
      id: 'compress', version: '1', suspendable: true,
      run(text, ctx) {
        if (ctx.resume) return ctx.resume.answers[0].value
        return ctx.suspend([{
          id: 'summary', kind: 'job', operationId: 'r1.compress',
          responder: 'provider', child: { text },
        }], { cursor: 0 })
      },
    },
  ],
})

const first = await pipeline.run(job.workRef)
if (first.status === 'suspended') {
  const child = engine.takeChild(first.workRef, first.waitRev, 'summary')
  if (child) {
    engine.receipt(first.workRef, first.waitRev, child.id, 'sample summary', {
      operationId: child.operationId, responder: 'provider',
    })
  }
}
const result = await pipeline.run(job.workRef)
db.close()
```

示例使用内存库与模拟答复。跨重启工作需使用持久数据库。调用方从已验证的账号和定向应答绑定中取得身份，并通过 `authorize` 注入同步权限与写入代次检查。宿主持有数据库和票据，只向插件提供绑定后的操作。

## 续接约定

- 同一写入域、来源与原请求号只建一份工作。输入、输入版本、授权版本、作业截止时间必须一致。观察回调和发送回声不能接单。
- 每次 `claim` 生成一张新票据，最多 30 秒。挂起事务保存全部等待条件、步骤状态、作业期限和子工作待件，随后归还名额。全部条件满足后仍需重新认领。未指定作业总期限时只约束单次调用。
- 可幂等接收的子服务可按 `pendingChildren()` 投递，按子操作号去重。不可盲目重复的请求先调用 `takeChild`，只有实际取得待件的执行者可发起。取走后断线应查原操作。迟到答复用 `evidence` 核实，不能复活已经取消的工作。
- `PipelineStep.inputType` 和 `outputType` 表示带版本的契约标识。由装配端提供运行时校验器以及适用的数据、授权和引用版本。实现语义、内部续点格式或解释方式变化时同步改变 `version`。跨版本恢复只采纳语义相同、依赖匹配且仍获准的步骤。改变有外部操作的原位置会要求人工核对或显式迁移。
- `Memory` 只在当前引擎保留值，库内只留归属标记。`Persistent` 适用于重启续接。插件可调用 `ctx.save` 保存步骤内部状态。挂起续点和子答复采纳必须随事务持久提交。失败后显式传入 `{ retry: true }` 才会从有效位置继续。获准执行 `clearCheckpoints` 时只清理已终止工作的步骤检查点，保留工作、结果、去重和回执依据。
- 外部动作由 `EffectPort` 接到[效果账本](../effects/index.ts)。`invoke` 只能在获得已核实的成功结果后返回，结果不确定时抛错。再次遇到相同位置只走 `lookup`。授权复核、计费、放行和实际发送由效果账本与受控出口负责。
- [生成作业适配器](../../host/jobs.ts)让长请求复用运行循环的稳定编号。答复由宿主先写入 `app.replies`，再用同一版本和摘要关联到工作结果。即使在这两步之间重启，重送原请求也不会再次生成。

运行 `node --test tests/kernel-work.test.ts tests/host-jobs.test.ts` 可验证这些主路径与恢复反例。

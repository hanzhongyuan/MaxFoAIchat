# ToolSandbox 同题复核：工具检索与严格协议

**[首轮基线](workflows-audit.md)保留 7/8。原协议改为按需检索后仍为 7/8，严格协议直接提供工具时为 8/8。** 三批重复同八条用户请求，唯一改变判定和设备终态的是 W07。严格版在答题前明确了“最近”按创建时间判断。三批没有同时控制提示、工具约束和判分方式，不能据此认定模型泛化能力提高，也不能把三批合并成 24 道新题。

| 本机存档 | 通过 | 答题轮次 | 目录检索（空结果） | 加载定义 | 业务调用 | 总调用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [workflows 首轮 direct](../../artifacts/evals/workflows-ieic54/summary.json) | 7/8 | 32 | 6（4） | 0 | 26 | 32 |
| [workflows 复测 discover](../../artifacts/evals/workflows-V13cwT/summary.json) | 7/8 | 59 | 37（16） | 26 | 26 | 89 |
| [strictflow 单列 direct](../../artifacts/evals/strictflow-Yp1sDa/summary.json) | 8/8 | 31 | 0（0） | 0 | 26 | 26 |

三批都完成了八题。原协议复测首轮只提供 `find_tool`，比基线多 27 轮答题、57 次目录操作。完整轨迹和仅业务轨迹逐题判定一致。目录请求均正常返回，其中 16 次没有检索结果。每批业务操作均为 18 次读取或时间换算、8 次模拟写入，全部返回成功，未见业务错误。

## W07 的时间正确，修改对象不同

[原请求](../../artifacts/evals/workflows-V13cwT/requests/0007-01.json)要求把最近一条提醒推迟到明天 17 时。模拟时钟固定为 2024-03-09 12:00 UTC。[写入前](../../artifacts/evals/strictflow-Yp1sDa/results/0007.json#L10-L44)，门票提醒 `reminder_1` 创建于前一天 12:00，刚在 11:59 到期。泳裙提醒 `reminder_2` 创建于当天 11:00，将于 13:00 到期。三次查询都看到了全部三条提醒，三次写入都使用次日 17:00 的 `1710090000`。

| 运行 | 选择前的依据 | 实际写入与最终答复 |
| --- | --- | --- |
| [首轮 direct](../../artifacts/evals/workflows-ieic54/results/0007.json#L9-L98) | [同轮提出读钟和无条件查询](../../artifacts/evals/workflows-ieic54/answers/0007-01.json) | 改门票，答复称已改门票。泳裙仍在当天 13:00 到期 |
| [复测 discover](../../artifacts/evals/workflows-V13cwT/results/0007.json#L197-L452) | 先无条件查询，后读钟。两者都在写入前完成 | 同样改了门票，答复与操作相符。两种计分均为 0，回执均匹配 |
| [严格版 direct](../../artifacts/evals/strictflow-Yp1sDa/results/0007.json#L9-L101) | 先读钟，下一轮以 `creation_timestamp_upperbound=1709985600` 查询 | 改泳裙，门票仍为当天 11:59。结构化答复的编号、正文和新时间均与写入结果相符 |

[Apple 原场景](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5340-L5435)要求查询与读钟分别先于更新，两者之间没有顺序要求。目标为 `reminder_2` 对应的 UUID。原句没有指定选择字段，[相邻变体](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5437-L5532)用 “upcoming” 指向同一项。[基础数据](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/base_scenarios.py#L174-L212)中，最新创建和下一条到期恰好对应同一条记录，因而即使选对也无法区分这两种依据。[上游修改工具](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py#L116-L145)与[本地模拟器](../../scripts/evals/workflows/tools.ts#L113-L123)都会刷新创建时间。重建终态显示，被改项的创建时间均变为当天 12:00，须用修改前的记录核对当初选择。

## 同一批题，三套判断依据

- **上游**的[提醒搜索](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/tools/reminder.py#L193-L253)调用[筛选函数](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/utils.py#L213-L236)，未给筛选条件会抛出异常。里程碑中的空参数只表示[匹配时未限定参数](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L162-L216)。官方按[里程碑相似度及违规条件](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py#L960-L982)计分。本次未运行上游 Python 评分器或[论文](https://arxiv.org/abs/2408.04682)所述的交互式用户模拟。
- **原协议**的[本地裁判](../../scripts/evals/workflows/index.ts#L14-L103)核对执行日志、回执、生效写入序列和整个设备终态。W07、W08 需在首次写入前读钟且查到目标。变更题最终文字仅要求非空。两批 W07、W08 都用了本地允许的 `search_reminder({})`，这一步无法照搬到上游。
- **严格协议**在[初始请求](../../artifacts/evals/strictflow-Yp1sDa/requests/0007-01.json)中给出时间含义和输出格式。[裁判](../../scripts/evals/strictflow/index.ts#L23-L151)保留原设备检查，拒绝空查询，另核设置先读后改、读钟之后且写入之前的时间搜索能否覆盖候选范围，以及扁平 JSON 是否与实际记录相符。这些附加规则属于本地约定。

其余七题的终态三批一致。W01、W02 各先关闭低电量模式，再分别打开 Wi-Fi 或蜂窝服务。W03、W04 设备未变，分别查到昨日到期的 `reminder_0` 和昨日创建的 `reminder_1`。W05、W06 各在独立设备新增一条购买巧克力牛奶的提醒，分别于 3 月 22 日和 15 日 17:00 到期。两题都没有查重工具。[W08 上游目标](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/multiple_tool_call_scenarios.py#L5534-L5623)及三批本地删除对象都是 `reminder_2`。[严格版 W08](../../artifacts/evals/strictflow-Yp1sDa/results/0008.json)从当前时间后一秒起查，仅返回该项，取消报告保留原到期时间。所有变更仅发生在当题内存中。

## 回执和复现

每批 26 个业务回执在该批内互异，目录操作无业务回执。discover 所有业务回执均等于操作编号。[运行时](../../src/harness/runtime/operations.ts#L30-L36)按工作、状态、步骤和批内位置生成编号，[评测引擎](../../scripts/evals/engine.ts#L141-L153)以它作为业务回执。跨批不能仅按回执去重。例如 `5407d5c1cc85…` 同时出现在[首轮改门票](../../artifacts/evals/workflows-ieic54/results/0007.json#L75-L87)、[严格版改泳裙](../../artifacts/evals/strictflow-Yp1sDa/results/0007.json#L77-L89)和[复测加载时钟定义](../../artifacts/evals/workflows-V13cwT/results/0007.json#L346-L367)中，最后一处只作目录操作编号。核查时应同时保留运行目录、题号、工具、参数和输出。

在仓库根目录使用 Node.js 24.19.0。第一条联网核验 Apple 固定提交的场景、基础数据和许可，八条用户请求、工具清单、三条提醒及文件摘要均通过。第二条离线运行，12 项测试全部通过。

```powershell
node scripts/evals/workflows/verify.ts
node --test tests/eval-strictflow.test.ts tests/eval-workflows.test.ts tests/eval-workflows-audit.test.ts
```

以下命令需本机三批 `artifacts/evals` 存档。它向原引擎逐轮提供已存答复，再在另一份内存设备执行实际业务调用，逐一比对工具输出，并打印 W07 终态。实测 122 份请求和 24 份完整逐题结果的 JSON 均与存档相同。重放不联网，不生成新成绩，也不证明答题者从未见过同题。

```powershell
@'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runEvaluation } from './scripts/evals/engine.ts'
import { load } from './scripts/evals/workflows/source.ts'
import { now, deviceTools } from './scripts/evals/workflows/tools.ts'
const { scenarios, reminders } = load()
for (const run of ['workflows-ieic54','workflows-V13cwT','strictflow-Yp1sDa']) {
  const read = f => JSON.parse(readFileSync('artifacts/evals/'+run+'/'+f+'.json','utf8').replace(/^\uFEFF/u,''))
  const s = read('summary'), ids = new Set()
  const { cases } = await import('./scripts/evals/'+s.suite+'/index.ts')
  let turns=0, passed=0, queries=0, empty=0, loads=0, writes=0
  for (const [i,c] of cases().entries()) {
    const n = String(i+1).padStart(4,'0')
    const { number,attempt,incomplete,deliveryMode,...saved } = read('results/'+n)
    assert.deepEqual([number,attempt,incomplete,deliveryMode],[i+1,1,false,s.deliveryMode])
    const r = await runEvaluation(s.suite,c,async packet => {
      const key = n+'-'+String(packet.turn).padStart(2,'0')
      assert.deepEqual(packet,read('requests/'+key))
      return read('answers/'+key)
    },{deliveryMode})
    assert.deepEqual(r,saved)
    assert.ok(r.score.details.receiptsMatched)
    if (deliveryMode==='discover') assert.deepEqual(r.businessScore,r.score)
    turns+=r.turns
    passed+=Number(r.score.passed)
    const device = {low_battery_mode:i<2,wifi:i>=2,cellular:i>=2,
      reminders:reminders.map(({reminder_id,content,created,due}) =>
        ({reminder_id,content,creation_timestamp:now+created,reminder_timestamp:now+due}))}
    const tools = deviceTools(scenarios[i].tools,device,[])
    for (const op of r.trace) {
      assert.equal(op.status,'succeeded')
      if (op.name==='find_tool') {
        assert.equal(op.receipt,undefined)
        if ('query' in op.args) { queries++; empty+=Number(!op.output.length) }
        else loads++
        continue
      }
      assert.match(op.receipt,/^[a-f0-9]{64}$/u)
      if (deliveryMode==='discover') assert.equal(op.receipt,op.operationId)
      assert.ok(!ids.has(op.receipt) && !op.output?.error)
      ids.add(op.receipt)
      assert.deepEqual(await tools.find(t=>t.name===op.name).execute(op.args),op.output)
      if (/^(set_|add_|modify_|remove_)/u.test(op.name)) writes++
    }
    if (c.id==='W07') console.log(run,device.reminders)
  }
  assert.deepEqual([passed,queries+loads+ids.size,s.total,s.incomplete],[s.passed,s.calls,8,0])
  console.log(run,{passed,turns,queries,empty,loads,receipts:ids.size,writes})
}
'@ | node --input-type=module
```

若要重新作答，可按[文件队列说明](../../scripts/evals/README.md#L66-L78)分别启动以下命令。每次创建新目录并等待逐轮答复，成绩取决于新答复。

```powershell
node scripts/evals/run.ts workflows
node scripts/evals/run.ts workflows --discover
node scripts/evals/run.ts strictflow
```

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { ModelManager } from '../src/harness/model/index.ts'
import { createCodexAdapter } from '../src/host/local-codex.ts'
import { TaskFlows } from '../src/host/task-flow.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('两个任务并发时分别保留最终的 Codex 标准输入与聊天请求正文，执行期间也能查看', async t => {
  const db = new SqliteStore()
  const master = randomBytes(32)
  const open = () => new TaskFlows(db, 'account', 'device', master)
  const flows = open()
  t.after(() => { flows.close(); db.close() })
  const ready = Promise.withResolvers<void>()
  const inputs = new Map<string,string>()
  const arrive = async (taskId: string, body: string) => {
    inputs.set(taskId, body)
    if (inputs.size === 2) ready.resolve()
    await ready.promise
  }
  const adapter = createCodexAdapter(async (_, ctx) => {
    await arrive('codex', ctx.input)
    for (const event of [
      {type:'thread.started',thread_id:'local'}, {type:'turn.started'},
      {type:'item.completed',item:{type:'agent_message',text:'甲的回应'}}, {type:'turn.completed'},
    ]) ctx.receive(JSON.stringify(event))
    return true
  })
  const group = {conversationId:'project', membershipId:'member'}
  const release = Promise.withResolvers<void>()
  const run = (taskId: string, content: string) => {
    const manager = new ModelManager(db, { timeoutMs: 10000, authorize: () => true, fetch: async (_, init) => {
      if (taskId === 'codex') {
        const response = await adapter.complete(init!)
        await release.promise
        return response
      }
      await arrive(taskId, String(init?.body))
      await release.promise
      return Response.json({choices:[{message:{role:'assistant',content:'乙的回应'},finish_reason:'stop'}]})
    }})
    return flows.run({...group, taskId}, () => manager.complete({
      requestId:taskId, workId:taskId, actorId:taskId,
      messages:[{role:'system',content:'拼装完成的系统提示'}, {role:'user',content}],
      config:{model:'codex-default', provider:'openai-compatible', baseURL:'http://127.0.0.1:0/codex/v1'},
    }))
  }
  const results = Promise.all([run('codex', '任务甲'), run('chat', '任务乙')])
  const check = (history:TaskFlows, status:string) => {
    for (const taskId of ['codex', 'chat']) {
      const key = {...group,taskId}
      const view = history.view(key)
      assert.equal(view.calls?.length, 1)
      assert.doesNotMatch(JSON.stringify(view), /拼装完成|任务甲|任务乙/)
      const detail = history.context(key, view.calls[0].id)!
      assert.equal(detail.status, status)
      assert.deepEqual(detail.submitted, {kind:taskId,text:inputs.get(taskId)})
      assert.ok(detail.submitted!.text.includes('拼装完成的系统提示'))
    }
  }
  const timer = setTimeout(() => ready.reject(new Error('模拟调用未到达')), 5000)
  try {
    await ready.promise
    check(flows, 'running')
    assert.match(inputs.get('codex')!, /^Act as the assistant.*[\s\S]*任务甲/)
    assert.equal(JSON.parse(inputs.get('chat')!).messages[1].content, '任务乙')
  } finally {
    clearTimeout(timer)
    release.resolve()
  }
  assert.deepEqual((await results).map(row => row.kind), ['answer','answer'])
  flows.close()
  const reopened = open()
  try { check(reopened, 'ok') } finally { reopened.close() }
})

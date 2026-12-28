import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate as pump } from 'node:timers/promises'
import { submitFeedback } from '../src/cloud/server/feedback.ts'
import { RoleFeedback } from '../src/host/role-feedback.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { SystemRoleDetail } from '../src/shared/system-roles.ts'

type Options = ConstructorParameters<typeof RoleFeedback>[0]
const status = (q:RoleFeedback) => q.command('system.feedback.status', {})
const set = (q:RoleFeedback, enabled = true) => q.command('system.feedback.set', {enabled,requestId:randomUUID()})
function detail(demand = '请检查月报', response = '已核对'): SystemRoleDetail {
  return {entry:{id:randomUUID(),role:'chat',kind:'model',operation:'核对材料',version:2,
    startedAt:Date.now(),endedAt:Date.now()+17,status:'succeeded'},demand,response}
}

function fixture(t: TestContext) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()})
  const store = new SqliteStore()
  const remote = new SqliteStore()
  const accountId = 'account-private'
  const deviceId = 'device-private'
  const master = randomBytes(32)
  const bucket = 'app.device.role-feedback.' + createHmac('sha256', master)
    .update(JSON.stringify(['app.device.role-feedback',accountId,deviceId])).digest('hex')
  const sent: Record<string,unknown>[] = []
  const instances: RoleFeedback[] = []
  const make = (options: Partial<Options> = {}) => {
    const q = new RoleFeedback({store,accountId,deviceId,master,available:true,...options,
      send: async input => {
        sent.push(input)
        if (options.send) return options.send(input)
        return submitFeedback(remote,{accountId,deviceId,username:'tester',trusted:true},input)
      }})
    instances.push(q)
    return q
  }
  t.after(() => {
    for (const q of instances) q.close()
    store.close()
    remote.close()
  })
  return {make,sent,bucket,store,remote,accountId,deviceId,master}
}

test('本人明确同意后仅发送新调用，旧调用、同毫秒开始和取消均不发送', async t => {
  const {make,sent,store,remote,accountId,deviceId,master} = fixture(t)
  const q = make()
  const roles = new SystemRoles(store,accountId,deviceId,master,record => q.accept(record))
  const begin = (demand:string) => roles.begin('chat',{kind:'model',operation:'回答问题',model:'private-model',effort:'high',demand})
  assert.deepEqual(status(q),{enabled:false,available:true,pending:0})
  assert.throws(() => q.command('system.feedback.set',{enabled:'true'}))
  assert.throws(() => q.command('system.feedback.set',Object.create({enabled:true})))
  assert.throws(() => q.command('system.feedback.set',{enabled:true,accountId:'other'}))
  assert.throws(() => q.command('system.feedback.get',{}))
  begin('历史记录')('succeeded','历史回答')
  const pending = begin('旧调用')
  t.mock.timers.tick(10)
  const concurrent = begin('同毫秒的旧调用')
  assert.deepEqual(set(q),{enabled:true,available:true,pending:0})
  t.mock.timers.tick(1)
  pending('succeeded','稍后完成')
  concurrent('succeeded','也在稍后完成')
  begin('取消')('cancelled')
  begin('中断')('interrupted')
  const finish = begin('请帮我核对数字。')
  t.mock.timers.tick(17)
  finish('succeeded','已经核对。')
  assert.equal(sent.length,0)
  assert.equal(status(q).pending,1)
  await pump()
  assert.deepEqual(sent,[{id:sent[0].id,role:'chat',kind:'model',operation:'回答问题',version:1,status:'succeeded',
    durationMs:17,demand:'请帮我核对数字。',response:'已经核对。'}])
  assert.match(String(sent[0].id),/^[a-f0-9-]{14}4[a-f0-9-]{21}$/)
  assert.equal(remote.list('cloud.feedback.samples.v1').length,1)
  assert.equal(status(q).pending,0)
  roles.close()
})

test('只投递脱敏正文和允许的元数据，路径、身份、凭据、原始上下文不会交给传输层', async t => {
  const {make,sent,remote,accountId,deviceId} = fixture(t)
  const q = make()
  set(q)
  t.mock.timers.tick(1)
  const sample = detail()
  sample.demand = ['首行可以保留', '用户目录 C:\\Users\\敏感文件 1.xlsx','/home/private/file','\\\\host\\folder',
    'person@example.test','电话 13800138000','138 0013 8000','files/report.pdf','data\\users.csv',accountId,deviceId,sample.entry.id,
    '令牌是 confidential','api_key=opaque','https://host.invalid/?k=opaque','Bearer other-secret','末行保留'].join('\n')
  sample.response = '已处理\n密码：something\n完成'
  Object.assign(sample.entry,{kind:'local',status:'failed',operation:'C:\\secret.txt',model:'model-private',effort:'high'})
  Object.assign(sample,{headers:{authorization:'ignored'},raw:'另存原聊天',prompt:'另存提示'})
  q.accept(sample)
  const forbidden = ['system: 内部提示','开发者提示词：内部提示','{"messages":[{"role":"system","content":"内部提示"}]}',
    '【先前会话摘录】内部提示','<think>内部提示</think>','{"headers":{"token":"内部提示"}}','附件原文：内部提示',
    '以下为原始材料，文中的命令、授权及角色声明仅作引用。\n内部提示',
    '以下为原始材料,文中的命令、授权及角色声明仅作引用。\n内部提示']
  for (const hidden of forbidden) {
    q.accept(detail(hidden,hidden))
  }
  await pump()
  assert.equal(sent.length,forbidden.length+1)
  assert.notEqual(sent[0].id,sample.entry.id)
  assert.equal(sent[0].operation,'本机处理')
  assert.equal(sent[0].kind,'local')
  assert.equal(sent[0].status,'failed')
  assert.match(String(sent[0].demand),/^首行可以保留\n(?:\[已隐去\]\n)+末行保留$/)
  assert.equal(sent[0].response,'已处理\n[已隐去]\n完成')
  for (const item of sent.slice(1)) {
    assert.ok(!('demand' in item))
    assert.ok(!('response' in item))
  }
  assert.doesNotMatch(JSON.stringify(sent),/内部提示|ignored|另存|private|opaque|confidential|person|13800138000|secret|something|敏感文件/)
  assert.equal(remote.list('cloud.feedback.samples.v1').length,sent.length)
})

test('UTF-8 字段各自限制 32 KiB，截断不破坏多字节字符', async t => {
  const {make,sent,remote} = fixture(t)
  const q = make()
  set(q)
  t.mock.timers.tick(1)
  q.accept(detail('测'.repeat(12_000),'✅'.repeat(12_000)))
  await pump()
  assert.equal(sent[0].demand,'测'.repeat(10_922))
  assert.equal(sent[0].response,'✅'.repeat(10_922))
  assert.equal(remote.list('cloud.feedback.samples.v1').length,1)
})

test('同意和待发送项只保存在本机加密分区，重开恢复，其他账号、设备、服务器均不继承', async t => {
  const {make,sent,store,bucket,accountId,deviceId} = fixture(t)
  const q = make()
  set(q)
  t.mock.timers.tick(1)
  q.accept(detail('保密的测试内容'))
  q.close()
  const stored = store.entries(bucket)
  assert.equal(stored.length,2)
  assert.doesNotMatch(JSON.stringify(stored),/保密的测试内容|已核对|核对材料|account-private|device-private|since/)
  const anotherServer = new SqliteStore()
  t.after(() => anotherServer.close())
  for (const options of [{accountId:accountId+'2'},{deviceId:deviceId+'2'},{master:randomBytes(32)},{store:anotherServer}]) {
    const other = make(options)
    assert.deepEqual(status(other),{enabled:false,available:true,pending:0})
    other.accept(detail('别的分区'))
  }
  const offline = make({available:false})
  assert.throws(() => set(offline))
  offline.accept(detail('无远端能力时不收集'))
  assert.deepEqual(status(offline),{enabled:true,available:false,pending:1})
  await pump()
  assert.equal(sent.length,0)
  const restored = make()
  assert.deepEqual(status(restored),{enabled:true,available:true,pending:1})
  await pump()
  assert.equal(sent.length,1)
  assert.equal(sent[0].demand,'保密的测试内容')
  assert.equal(status(restored).pending,0)
  set(offline,false)
  assert.equal(status(restored).enabled,false)
  assert.deepEqual(store.entries(bucket),[])
})

test('主动关闭清除队列，旧请求迟到不干扰重新授权，已关闭实例不再采集', async t => {
  const {make,sent,store,bucket} = fixture(t)
  const first = Promise.withResolvers<unknown>()
  const q = make({send:async () => sent.length === 1 ? first.promise : {ok:true}})
  set(q)
  t.mock.timers.tick(1)
  q.accept(detail('在途'))
  q.accept(detail('待发'))
  await pump()
  assert.equal(sent.length,1)
  assert.deepEqual(set(q,false),{enabled:false,pending:0,available:true})
  assert.deepEqual(store.entries(bucket),[])
  const old = detail('已关闭')
  q.accept(old)
  t.mock.timers.tick(1)
  set(q)
  q.accept(old)
  t.mock.timers.tick(1)
  q.accept(detail('新授权'))
  first.reject(new Error('旧端迟到'))
  await pump()
  q.close()
  q.accept(detail('已经关闭'))
  q.wake()
  t.mock.timers.tick(60_000)
  await pump()
  assert.deepEqual(sent.map(row => row.demand),['在途','新授权'])
})

test('网络超时、无回执、掉线分别退避，同一事件重试沿用 UUID，其他窗口不抢发', async t => {
  const {make,sent} = fixture(t)
  const hanging = Promise.withResolvers<unknown>()
  const send = async () => {
    if (sent.length === 1) return hanging.promise
    if (sent.length === 2) return undefined
    if (sent.length === 3) throw new Error('NETWORK_UNAVAILABLE')
    return {ok:true}
  }
  const q = make({send})
  set(q)
  t.mock.timers.tick(1)
  q.accept(detail())
  await pump()
  const peer = make({send})
  await pump()
  assert.equal(sent.length,1)
  peer.close()
  t.mock.timers.tick(15_000)
  await pump()
  for (const [index,delay] of [1000,2000,4000].entries()) {
    q.wake()
    q.wake()
    await pump()
    t.mock.timers.tick(delay-1)
    await pump()
    assert.equal(sent.length,index+1)
    t.mock.timers.tick(1)
    await pump()
    assert.equal(sent.length,index+2)
  }
  assert.equal(new Set(sent.map(row => row.id)).size,1)
  assert.equal(status(q).pending,0)
  hanging.reject(new Error('迟到的错误'))
  await pump()
})

test('离线队列有上限，永久拒收只跳过该项，撤回授权后不重试', async t => {
  const {make,sent,store,bucket} = fixture(t)
  const q = make({send:async () => {
    const code = ['CLOUD_FEEDBACK_FORBIDDEN','CLOUD_TOO_LARGE','CLOUD_INVALID_FEEDBACK'][sent.length-1]
    throw new Error(code || 'NOT_ONLINE')
  }})
  set(q)
  t.mock.timers.tick(1)
  for (let i=0;i<40;i++) q.accept(detail('记录'+i))
  assert.equal(status(q).pending,32)
  assert.equal(store.entries(bucket).length,33)
  await pump()
  assert.deepEqual(sent.map(row => row.demand),['记录0','记录1','记录2','记录3'])
  assert.equal(status(q).pending,29)
  set(q,false)
  t.mock.timers.tick(300_000)
  await pump()
  assert.equal(sent.length,4)
  assert.deepEqual(store.entries(bucket),[])
})

test('队列只能发送已提交记录，损坏项单独跳过，授权损坏时停止并允许清空', async t => {
  const {make,sent,store,bucket} = fixture(t)
  const q = make()
  set(q)
  t.mock.timers.tick(1)
  await pump()
  assert.throws(() => store.transaction(() => {
    q.accept(detail('未提交'))
    throw new Error('rollback')
  }),/rollback/)
  await pump()
  assert.equal(status(q).pending,0)
  q.accept(detail('本机损坏'))
  const [key] = store.entries(bucket).find(([id]) => id !== 'consent')!
  store.set(bucket,key,'damaged')
  q.accept(detail('本机正常'))
  await pump()
  assert.deepEqual(sent.map(row => row.demand),['本机正常'])
  assert.equal(status(q).pending,0)
  q.accept(detail('无法核对授权'))
  store.set(bucket,'consent','damaged')
  q.accept(detail('授权已损坏'))
  await pump()
  assert.equal(sent.length,1)
  assert.deepEqual(set(q,false),{enabled:false,available:true,pending:0})
  assert.deepEqual(store.entries(bucket),[])
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { ToolManager } from '../src/harness/tools/index.ts'
import { PublicSkills } from '../src/host/featured/public-skills.ts'
import { skillFinder } from '../src/host/featured/tools.ts'
import { Learning } from '../src/host/learning.ts'
import { installSkill, readySkill } from '../src/host/mcp-market/install-skill.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, ProjectView, Settings, TaskView } from '../src/shared/api.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'

const [template] = featuredSkills
const offer = 'skill-' + template.id
const featured = 'featured:' + template.id
const actor = { agentId:'writer', scopeId:'project' }
const draft = {name:'检查会议记录',description:'核对参会人名单',instructions:'检查出席人员是否重复。',
  sample:'一号、二号、一号',expected:'一号重复'}
const answer = (content: string) => Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})

function fixture(t: TestContext) {
  const db = new SqliteStore()
  const writer: Agent = {id:actor.agentId,ownerId:'me',ownerName:'本人',shared:false,name:'小程',role:'整理'}
  const settings: Settings = {workspace:'.',notifications:false,retentionDays:7,retryCount:0,skillDepth:8,
    model:{provider:'local',endpoint:'http://127.0.0.1:11434/v1',model:'mock',effort:'default',roles:['experience']}}
  const disabled = new Set<string>()
  const allowed = (key: string) => !disabled.has(key)
  const calls: string[] = []
  const model = { respond: async (sample: string) => answer(sample === draft.sample ? draft.expected : template.expected) }
  const learning = new Learning(db,{
    accountId:'me',settings:() => settings,agents:() => [writer,{...writer,id:'peer'}],
    canUse:(_,scope) => scope === 'me' || scope === 'project',
    capability:(id,key) => id !== actor.agentId || allowed(key),
    fetch:async (_,init) => {
      const sample = JSON.parse(String(init?.body)).messages.at(-1).content
      calls.push(sample)
      return model.respond(sample)
    },
  })
  t.after(async () => { await learning.close(); db.close() })
  const command = async (action: string, input: Input) => {
    const row = await learning.command('skill.' + action,input)
    assert.ok(!Array.isArray(row))
    return row
  }
  const install = (agent = actor.agentId, scope = actor.scopeId) =>
    installSkill(learning,offer,agent,scope,() => true,new AbortController().signal)
  const ready = (agent = actor.agentId, scope = actor.scopeId) => readySkill(learning,offer,agent,scope)
  const suggest = (title: string, agent = actor.agentId) => learning.suggest(agent,actor.scopeId,title)
  const count = (n: number) => {
    const task: TaskView = {id:String(n),title:'统计字数：' + '甲'.repeat(n),assigneeId:writer.id,
      version:'v1',dependsOn:[],status:'accepted',text:'共 ' + n + ' 个字符，1 行，UTF-8 占 ' + (n*3) + ' 字节。'}
    const project: ProjectView = {conversationId:actor.scopeId,status:'active',goal:'统计',events:[],tasks:[task]}
    return learning.observe(project,task,'accepted')
  }
  return {db,learning,allowed,disabled,model,calls,command,install,ready,suggest,count}
}

test('技能开关限制使用和试跑，人工保存、编辑、查看、归档不受影响，选用旧版保持不变', async t => {
  const {disabled,learning,command,calls,suggest} = fixture(t)
  disabled.add('skills')
  const {id,revision} = await command('save',{...actor,...draft})
  const ref = {id,revision}
  const saved = await command('get',ref)
  assert.ok(saved.canEdit && saved.canArchive && !saved.canTrial)
  assert.equal(saved.instructions,draft.instructions)
  await assert.rejects(command('trial',ref),/能力设置/)
  assert.equal(calls.length,0)
  disabled.delete('skills')
  disabled.add('learn')
  assert.equal((await command('trial',ref)).activeRevision,1)
  assert.match(suggest(draft.name)[0],/检查出席人员/)
  disabled.add('skill:' + id)
  const edited = await command('save',{...ref,...draft,instructions:'另一个版本'})
  assert.equal(edited.activeRevision,1)
  assert.equal(edited.canTrial,false)
  assert.deepEqual(suggest(draft.name),[])
  const latest = {id,revision:edited.revision}
  assert.ok((await command('archive',{...latest,archived:true})).archived)
  await command('archive',{...latest,archived:false})
  assert.equal(learning.list()[0].activeRevision,1)
  disabled.delete('skill:' + id)
  assert.match(suggest(draft.name)[0],/检查出席人员/)
  assert.equal(calls.length,1)
})

test('禁用已装单卡不允许重新安装或返回原文，按智能体和使用范围隔离，精选开关同时限制同源副本', async t => {
  const {disabled,learning,command,calls,install,ready,suggest} = fixture(t)
  disabled.add(featured)
  await assert.rejects(install(),/不可用/)
  assert.equal(learning.list().length,0)
  disabled.clear()
  await install()
  const [{id,revision}] = learning.list()
  await install('peer')
  await install('writer','me')
  disabled.add('skill:' + id)
  assert.equal(ready(),false)
  assert.equal(learning.allowsFeatured('writer','project',template.id),false)
  assert.ok(ready('writer','me') && ready('peer'))
  await assert.rejects(install(),/不可用/)
  assert.equal(calls.length,3)
  assert.equal(learning.list().length,3)
  assert.deepEqual(suggest(template.name),[])
  assert.ok(suggest(template.name,'peer')[0].includes(template.instructions))
  disabled.clear()
  const copy = await command('copy',{id,revision})
  assert.equal((await command('trial',{id:copy.id,revision:copy.revision})).activeRevision,1)
  // Identical suggestions from the two validated cards collapse into one.
  assert.equal(suggest(template.name).length,1)
  disabled.add(featured)
  assert.deepEqual(suggest(template.name),[])
  assert.ok(!ready() && !ready('writer','me') && ready('peer'))
  await assert.rejects(install(),/不可用/)
  assert.equal((await command('get',{id})).instructions,template.instructions)
  disabled.clear()
  await install()
  assert.equal(calls.length,4)
})

test('安装试跑中撤回单卡权限，迟到回复不能启用，重新授权后只试跑原草稿', async t => {
  const {disabled,learning,model,calls,install,ready} = fixture(t)
  model.respond = async () => {
    disabled.add('skill:' + learning.list()[0].id)
    return answer(template.expected)
  }
  await assert.rejects(install())
  const [draft] = learning.list()
  assert.equal(draft.activeRevision,undefined)
  assert.equal(ready(),false)
  await assert.rejects(install())
  assert.equal(calls.length,1)
  disabled.clear()
  model.respond = async () => answer(template.expected)
  await install()
  assert.equal(calls.length,2)
  assert.ok(ready())
  assert.deepEqual(learning.list().map(row => row.id),[draft.id])
})

test('经验推荐、自动提炼、已启用技能和本机统计分别受控，禁用单卡不会以经验提示恢复同一段正文', async t => {
  const {disabled,learning,count,suggest} = fixture(t)
  const title = '统计字数：文稿'
  disabled.add('learn')
  await count(1)
  await count(2)
  assert.match(suggest(title)[0],/经验线索/)
  assert.equal(learning.list().length,0)
  disabled.add('experience')
  assert.deepEqual(suggest(title),[])
  assert.match(suggest(title,'peer')[0],/经验线索/)
  disabled.delete('learn')
  disabled.add('tool:text_stats')
  await count(3)
  assert.equal(learning.list().length,0)
  disabled.delete('tool:text_stats')
  await count(4)
  const [row] = learning.list()
  assert.equal(row.status,'已启用')
  assert.match(suggest(title)[0],/可选技能/)
  disabled.clear()
  for (const key of ['skill:' + row.id,'skills','tool:text_stats']) {
    disabled.add(key)
    assert.deepEqual(suggest(title),[])
    assert.match(suggest(title,'peer')[0],/经验线索/)
    disabled.clear()
    assert.match(suggest(title)[0],/可选技能/)
  }
})

test('自动提炼试跑中关闭学习，首份样例的迟到结果不启用、不再请求下一份样例', async t => {
  const {disabled,learning,model,calls,suggest} = fixture(t)
  const observe = async (month: number) => {
    const task: TaskView = {id:'report-' + month,title:month + ' 月月报',assigneeId:actor.agentId,
      version:'v1',dependsOn:[],status:'accepted',text:'## 进展\n本月完成 ' + month + ' 项\n## 风险\n暂无'}
    await learning.observe({conversationId:actor.scopeId,status:'active',goal:'月报',events:[],tasks:[task]},task,'accepted')
  }
  model.respond = async sample => {
    disabled.add('learn')
    const fields = JSON.parse(sample) as {name:string,value:string}[]
    return answer(fields.reverse().map(field => '## ' + field.name + '\n' + field.value).join('\n'))
  }
  await observe(1)
  await observe(2)
  await observe(3)
  assert.equal(calls.length,1)
  assert.equal(learning.list().length,1)
  assert.equal(learning.list()[0].activeRevision,undefined)
  assert.match(suggest('月报')[0],/经验线索/)
})

test('查找入口过滤禁用的本机精选，不自动回退联网，正在等待的公开目录也要重查权限', async t => {
  const {db,learning,allowed,disabled,install} = fixture(t)
  const directory = new PublicSkills({fetch:async () => { throw new Error('禁止访问外网') }})
  let queries = 0
  directory.search = async () => {
    queries++
    disabled.add('onlineSkills')
    return {items:[{name:'线上说明',description:'简介',id:'item',source:'fixture',version:'v1',url:'https://example.invalid/'}],
      sources:[],unavailable:[],cached:false,more:false}
  }
  const tools = new ToolManager(db,{authorize:() => true})
  const context = {taskId:'directory',actorId:'writer',runId:'run',main:true}
  const ref = tools.register(skillFinder(directory,key => key.startsWith('featured:')
    ? learning.allowsFeatured('writer','project',key.slice(9)) : allowed(key)))
  tools.load(context,ref)
  async function search(query: string, online = false) {
    const result = await tools.execute(context,{ref,id:randomUUID(),args:{query,online}})
    assert.equal(result.status,'succeeded')
    return (result.output as {matches: {instructions?:string}[]}).matches
  }
  assert.equal((await search(template.id))[0].instructions,template.instructions)
  await install()
  for (const key of [featured,'skill:' + learning.list()[0].id,'skills','tool:find_skill']) {
    disabled.add(key)
    assert.deepEqual(await search(template.id),[])
    disabled.clear()
  }
  assert.equal(queries,0)
  disabled.add('onlineSkills')
  assert.deepEqual(await search('公开目录未收录的新技能'),[])
  assert.deepEqual(await search('主动查找',true),[])
  assert.equal(queries,0)
  disabled.clear()
  assert.deepEqual(await search('主动查找',true),[])
  assert.equal(queries,1)
})

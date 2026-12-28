import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { defaultAgents } from '../src/app/defaults/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { displayCards, setLocalPortrait } from '../src/host/agent-avatars.ts'
import type { Agent } from '../src/shared/api.ts'
import { avatarGroups, avatarSlots, isPreset, photoPrefix } from '../src/shared/agent-avatars.ts'
import { collection, defaultPortrait, items } from '../ui/avatars/catalog.ts'
import { illustration } from '../ui/avatars/illustrate.ts'

const personal:Agent={id:'a',templateId:'assistant',name:'小满',role:'通用助手',shared:true,ownerId:'mine',ownerName:'云'}
const peer:Agent={...personal,id:'b',ownerId:'other'}
const manager:Agent={...personal,id:'c',templateId:undefined,manager:true,role:'管理员',name:'AI 管理员'}

test('每个岗位和管理员有十张独立头像，默认映射和实际模板一致',()=>{
  assert.deepEqual([...avatarGroups],[...defaultAgents.map(a=>a.id),'manager'])
  for(const agent of defaultAgents){
    const series=collection[avatarGroups.find(k=>k===agent.id)!]
    assert.equal(series.name,agent.name)
    assert.equal(series.role,agent.role)
    assert.equal(defaultPortrait({...personal,...agent,templateId:agent.id}),agent.id+'-01')
  }
  assert.equal(defaultPortrait(manager),'manager-01')
  for(const key of avatarGroups)assert.equal(collection[key].designs.length,avatarSlots)
  const drawings=items.map(illustration)
  const total=avatarGroups.length*avatarSlots
  assert.equal(items.length,total)
  assert.equal(new Set(items.map(i=>i.label)).size,total)
  assert.equal(new Set(drawings).size,total)
  assert.equal(new Set(items.map(i=>i.animal+':'+i.accessory)).size,total)
  for(const svg of drawings)assert.doesNotMatch(svg,/undefined|NaN|<script|<image|href=/)
  assert.ok(items.every(i=>isPreset(i.id)))
})

test('扩充常用模板后，旧版 120 个头像引用及图形保持原样',()=>{
  const original=['assistant','planning','memory','knowledge','experience','audit','architecture','harness',
    'product','verification','synthesis','manager']
  const legacy=items.filter(item=>original.includes(item.group)).map(item=>[item.id,illustration(item)])
  assert.equal(legacy.length,120)
  assert.equal(createHash('sha256').update(JSON.stringify(legacy)).digest('hex'),
    'ce6e6dcc22f97001399c893ed81af6269c15f40f647920b1ee7213169553e66d')
})

test('头像仅保存到本机当前账号，只能改自己的智能体，恢复默认不影响其他智能体',()=>{
  const store=new SqliteStore()
  try{
    const key=randomBytes(32)
    const agents=[personal,peer,manager]
    const set=(agentId:string,avatar:unknown)=>setLocalPortrait(store,key,'mine',agents,{agentId,avatar})
    const view=(user='mine')=>displayCards(store,key,user,agents).map(a=>a.avatar)
    set('a','memory-03')
    set('c','manager-10')
    assert.deepEqual(view(),['memory-03',undefined,'manager-10'])
    assert.deepEqual(view('other'),[undefined,undefined,undefined])
    assert.throws(()=>set('b','assistant-02'))
    assert.throws(()=>set('missing','assistant-02'))
    for(const invalid of ['assistant-00','assistant-11','notarole-01','https://example.org/a.png',
      'data:image/svg+xml,test',photoPrefix+'YmFk',undefined,{}]) assert.throws(()=>set('a',invalid))
    assert.equal(view()[0],'memory-03')
    assert.equal(personal.avatar,undefined)
    set('a',null)
    assert.deepEqual(view(),[undefined,undefined,'manager-10'])
    assert.equal(displayCards(store,key,'mine',[{...personal,avatar:'planning-01'}])[0].avatar,undefined)
  } finally {store.close()}
})

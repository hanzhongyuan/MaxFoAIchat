import assert from 'node:assert/strict'
import test from 'node:test'
import { canRequestPrivateChat, memberLabel, memberName, nameFor, privateChatStatus, titleFor } from '../view.ts'

test('按同一主人下不同身份辨认，搜索排序不影响编号，保留原名用于 @ 指派', () => {
  const first={ id:'first-12345678',name:'晓衡@年报',ownerName:'陈悦',ownerId:'chen',role:'校对员' }
  const other={ ...first,id:'other-87654321',ownerName:'林舟',ownerId:'lin' }
  const state={session:{accountId:'xu'},agents:[first,other,{...first}]}
  assert.deepEqual(memberLabel(state,first.id),{name:first.name,owner:'@陈悦',tag:''})
  const twin={ ...first,id:'twin-11111111' }
  state.agents.push(twin)
  const room={ kind:'ai',agentIds:[first.id] }
  assert.equal(titleFor(state,room),'晓衡@年报@陈悦（12345678）')
  state.agents.reverse()
  assert.equal(memberName(state,first.id),titleFor(state,room))
  assert.equal(memberName(state,other.id),'晓衡@年报@林舟')
  assert.equal(nameFor(state,first.id),'晓衡@年报@陈悦')
  state.session.accountId='chen'
  assert.equal(memberName(state,twin.id),'晓衡@年报（11111111）')
  const collision={...first,id:'third-12345678'}
  state.agents.push(collision)
  assert.equal(memberName(state,first.id),'晓衡@年报（first-12345678）')
  assert.equal(memberName(state,collision.id),'晓衡@年报（third-12345678）')
})

test('私聊状态只依赖当前账号的在线授权快照，旧云缺字段和离线不显示可私聊', () => {
  const state={session:{accountId:'xu'},online:true,links:[{status:'accepted'}]}
  const card={ownerId:'chen',shared:true}
  assert.equal(privateChatStatus(state,card),'私聊待确认')
  assert.equal(canRequestPrivateChat(state,card),true)
  assert.equal(canRequestPrivateChat(state,{...card,canChat:false}),false)
  assert.equal(canRequestPrivateChat(state,{...card,shared:false}),false)
  assert.equal(canRequestPrivateChat(state,{...card,manager:true}),false)
  assert.equal(privateChatStatus(state,{...card,canChat:false}),'私聊未授权')
  assert.equal(privateChatStatus(state,{...card,canChat:true}),'可私聊')
  state.online=false
  assert.equal(canRequestPrivateChat(state,{...card,canChat:true}),false)
  assert.equal(privateChatStatus(state,{...card,canChat:true}),'私聊待确认')
  assert.equal(privateChatStatus(state,{ownerId:'xu'}),'')
})

import { isDeepStrictEqual } from 'node:util'
import type { ChatState, ConversationView } from '../cloud/chat/types.ts'
import type { DirectoryOutboxView, Input } from '../shared/api.ts'
import { bool, choice, digest, id, list, string } from './config.ts'
import { UserError } from './http.ts'
import { isProject, type Rooms } from './rooms.ts'

const bucket='directory.pending.v1'
type Change = {
  id:string, action:string, input:Input, title:string,
  attempted?:boolean, issue?:string, scope?:string, announcement?:string, activity?:string
}
type Environment = {
  valid:()=>boolean
  online:()=>boolean
  publish:(action:string,input:Input)=>Promise<unknown>
  validateAgent:(input:Input)=>void
  networkError:(error:unknown)=>boolean
  changed:()=>void
}
// Separate views of one local account use the same encrypted drafts. A process
// restart drops the in-flight flag, never the original idempotency key.
const running=new Set<string>()
const changed=()=>new UserError('群成员或会话权限已变化，请重新打开后核对')

/** The directory remains authoritative. Offline edits are stored as intents,
 * never as membership, disclosure permission, or a synthetic manager card. */
export class DirectoryOutbox {
  readonly #rooms:Rooms
  readonly #env:Environment
  readonly #prefix:string
  #flushing?:Promise<void>
  constructor(rooms:Rooms,env:Environment){
    this.#rooms=rooms
    this.#env=env
    const {deviceId,identityVersion,accountId}=rooms.client.session
    this.#prefix=digest(JSON.stringify([deviceId,identityVersion,accountId]))
  }
  get #client(){return this.#rooms.client}
  #get(key:string){return this.#client.getSecret<Change>(bucket,key)}
  #list(){
    return this.#client.secretKeys(bucket).map(key=>this.#get(key)).filter((c):c is Change=>!!c)
  }
  #busy(row:Change){return running.has(this.#prefix+row.id)}
  #ensure(){
    if(!this.#env.valid())throw new UserError('会话已结束')
    const session=this.#client.session
    if(session.locked||!session.trusted||session.accountId!==this.#rooms.accountId||
      !this.#env.online()&&!this.#client.canAskOffline())throw new UserError('请联网确认本机的账号授权')
  }
  #activity(room:ConversationView){
    const children=this.#rooms.state.conversations.filter(c=>c.parentId===room.id)
      .map(c=>JSON.stringify([c.id,c.lastSeq])).sort()
    return digest(JSON.stringify([room.lastSeq,children]))
  }
  #scope(room:ConversationView){
    return digest(JSON.stringify([room.id,room.membershipId,room.revision,room.ownerId,room.asAgentId]))
  }
  #room(action:string,input:Input){
    const room=this.#rooms.room(input.conversationId)
    if(room.staleMemberIds?.length||room.asAgentId||!room.memberIds.includes(this.#rooms.accountId)||
      input.viewKey!==this.#rooms.viewKey(room)||input.revision!==room.revision||
      action!=='archive'&&(room.ownerId!==this.#rooms.accountId||room.kind!=='group'&&!isProject(room)))throw changed()
    return room
  }
  #stage(action:string,input:Input):Change{
    const {state,accountId}=this.#rooms
    const key=digest(JSON.stringify([action,action==='create'||action.startsWith('agent.')?id(input.requestId):id(input.conversationId)]))
    const row:Change={id:key,action,input,title:''}
    if(action==='agent.create'||action==='agent.copy'){
      if(input.shared!==undefined)bool(input.shared)
      if(action==='agent.create'){
        this.#env.validateAgent(input)
        string(input.role??'助手',128)
        row.title='创建智能体「'+string(input.name,64)+'」'
      }else{
        const source=state.agents.find(a=>a.id===input.agentId)
        if(!source||source.manager)throw new UserError('请重新选择可复制的智能体')
        row.title='复制智能体「'+string(input.name??source.name,64)+'」'
      }
    }else if(action==='create'){
      const kind=choice(input.kind,['group','project','task','ai','direct','agent'])
      list(input.memberIds??[])
      list(input.agentIds??[])
      if(input.goal)string(input.goal,16000)
      if(kind==='task'){
        const parent=this.#rooms.room(input.parentId)
        if(parent.kind!=='project'||parent.ownerId!==accountId||parent.asAgentId||parent.staleMemberIds?.length)throw changed()
        row.scope=this.#scope(parent)
      }
      row.title=['group','project','task'].includes(kind)?'创建「'+string(input.title,128)+'」':'创建会话'
    }else{
      const room=this.#room(action,input)
      row.scope=this.#scope(room)
      if(action==='group.member'){
        const remove=bool(input.remove)
        if((input.agentId===undefined)===(input.accountId===undefined))throw new UserError('请指定一名群成员')
        const target=id(input.agentId??input.accountId)
        let name:string|undefined
        if(input.agentId!==undefined){
          const actor=state.agents.find(a=>a.id===target&&a.ownerId===accountId&&!a.manager)
          if(!actor||!isProject(room))throw changed()
          name=actor.name
        }else{
          if(target===accountId)throw changed()
          name=(remove?room.members.find(m=>!m.asAgentId&&m.accountId===target):
            state.friends.find(f=>f.accountId===target))?.username
          if(!name)throw changed()
          if(isProject(room)&&!remove&&input.memoryHistory!==true)throw new UserError('请先确认对新成员公开群记忆及历史')
        }
        row.title='「'+room.title+'」'+(remove?'移出':'添加')+name
      }else if(action==='group.announce'){
        id(input.requestId)
        if(input.messageId!==null)id(input.messageId)
        row.announcement=room.announcementId
        row.title=(input.messageId===null?'移除':'设置')+'「'+room.title+'」公告'
      }else if(action==='archive'){
        row.activity=this.#activity(room)
        row.title=(bool(input.archived)?'归档':'取消归档')+'「'+room.title+'」'
      }else throw new UserError('不支持此项操作')
    }
    return row
  }
  // Preserve the first observed viewer, membership, parent and announcement.
  // Checking only the current list would silently retarget an earlier edit.
  #satisfied(row:Change){
    const {action,input}=row
    if(!row.scope)return false
    if(action==='create'){
      const parent=this.#rooms.room(input.parentId)
      if(this.#scope(parent)!==row.scope||parent.staleMemberIds?.length)throw changed()
      return false
    }
    const room=this.#rooms.room(input.conversationId)
    if(room.staleMemberIds?.length||room.asAgentId||this.#rooms.viewKey(room)!==input.viewKey)throw changed()
    if(action==='group.member'){
      const present=input.agentId!==undefined?room.agentIds.includes(id(input.agentId)):room.memberIds.includes(id(input.accountId))
      if(present!==input.remove)return true
    }
    if(this.#scope(room)!==row.scope)throw changed()
    if(action==='group.announce'){
      if((room.announcementId??null)===input.messageId)return true
      if(row.announcement!==room.announcementId)throw new UserError('群公告已在其他设备更新，请重新核对')
    }
    if(action==='archive'){
      if(room.archived===input.archived)return true
      if(row.activity!==this.#activity(room))throw new UserError('群或小群有新消息，已保留最新状态')
    }
    return false
  }
  view():DirectoryOutboxView[]{
    return this.#list().map(row=>{
      const busy=this.#busy(row)
      return {id:row.id,action:row.action,title:row.title,canCancel:!busy&&(!row.attempted||!!row.issue),
        status:busy?'syncing':row.issue?'blocked':'pending',
        ...(row.issue&&{issue:row.issue}),...(row.input.conversationId!==undefined&&{conversationId:id(row.input.conversationId)})}
    })
  }
  removing(roomId:string){
    const row=this.#get(digest(JSON.stringify(['group.member',roomId])))
    return row?.input.remove===true
  }
  /** An acknowledgement lost before learning the room id must not seed
   * an implicit project goal. Wait for the matching creation receipt. */
  ready(state:ChatState):ChatState{
    const uncertain=this.#list().filter(c=>c.attempted&&!c.issue&&c.action==='create'&&
      (c.input.kind==='project'||c.input.kind==='task'))
    if(!uncertain.length)return state
    const conversations=state.conversations.filter(r=>!isProject(r)||r.ownerId!==this.#rooms.accountId||
      this.#client.store.get('app.group.goal',r.id)||this.#client.store.get('app.group.defaultGoal',r.id)||
      !uncertain.some(c=>c.input.kind===r.kind&&c.input.parentId===r.parentId&&c.input.title===r.title))
    return {...state,conversations}
  }
  cancel(input:Input){
    this.#client.store.transaction(()=>{
      const key=id(input.id), row=this.#get(key)
      if(!row)return
      if(this.#busy(row)||row.attempted&&!row.issue)throw new UserError('正在核对服务器回执，请稍后再试')
      this.#client.deleteSecret(bucket,key)
    })
    this.#env.changed()
  }
  async submit(action:string,payload:Input){
    this.#ensure()
    // Keep an immutable JSON copy. Local model settings and private
    // instructions only reach the normal per-action validators and adapters.
    const input=JSON.parse(JSON.stringify(payload)) as Input
    const row=this.#stage(action,input)
    const fresh=this.#client.store.transaction(()=>{
      const old=this.#get(row.id)
      if(old){
        if(!isDeepStrictEqual(old.input,input)||old.issue)throw new UserError('此操作已有待同步记录，请先核对原记录')
        return false
      }
      this.#client.setSecret(bucket,row.id,row)
      return true
    })
    if(!fresh||!this.#env.online())return {queued:true,id:row.id}
    return this.#send(row,true)
  }
  async #send(row:Change,foreground=false){
    const key=this.#prefix+row.id
    if(running.has(key))return {queued:true,id:row.id}
    running.add(key)
    try{
      this.#ensure()
      if(!foreground&&this.#satisfied(row)){
        this.#client.deleteSecret(bucket,row.id)
        return
      }
      if(!row.attempted){
        row.attempted=true
        this.#client.setSecret(bucket,row.id,row)
      }
      const result=await this.#env.publish(row.action,row.input)
      if(this.#env.valid())this.#client.deleteSecret(bucket,row.id)
      return result
    }catch(error){
      if(!this.#env.valid())throw error
      if(this.#env.networkError(error))return {queued:true,id:row.id}
      if(foreground){
        this.#client.deleteSecret(bucket,row.id)
        throw error
      }
      row.issue=error instanceof UserError?error.message:'当前权限或内容已变化，请核对后重新操作'
      this.#client.setSecret(bucket,row.id,row)
    }finally{
      running.delete(key)
      if(this.#env.valid())this.#env.changed()
    }
  }
  wake(){
    if(this.#flushing||!this.#env.valid()||!this.#env.online())return
    const waiting=this.#list().filter(row=>!row.issue&&!this.#busy(row))
    if(!waiting.length)return
    this.#flushing=(async()=>{
      for(const draft of waiting){
        if(!this.#env.valid()||!this.#env.online())return
        const current=this.#get(draft.id)
        if(!current||current.issue||this.#busy(current)||!isDeepStrictEqual(current,draft))continue
        await this.#send(current)
      }
    })().catch(()=>{/* The next authenticated refresh checks the same stored intents. */})
      .finally(()=>{this.#flushing=undefined})
  }
  async drain(){await this.#flushing}
}

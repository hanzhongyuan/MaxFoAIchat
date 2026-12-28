import { randomUUID,createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { ChatAgent,ChatRequest,ChatState,ConversationView } from '../cloud/chat/types.ts'
import type { Conversation,FriendSearchResult,Input,Message,Agent } from '../shared/api.ts'
import type { PlainMessage,SendOptions } from '../app/sync/types.ts'
import type { SyncClient } from '../app/sync/index.ts'
import { FileTransfers,type FileDescriptor } from '../app/transfers/index.ts'
import { safePath } from '../app/workspace/paths.ts'
import {defaultAgent,type DefaultAgent} from '../app/defaults/index.ts'
import { open,seal } from '../app/sync/envelope.ts'
import {agentName,bool,choice,digest,id,integer,list,record,string} from './config.ts'
import { UserError } from './http.ts'
import { attachRelayDisclosure, checkRelayDisclosure, delegationFor, type Delegation } from './partners.ts'
import { backupExpiry, type BackupExpiry } from './backup-expiry.ts'
import type { ReadReceipts } from './read-receipts.ts'

const drafts='app.rooms.drafts'
const localReads='app.rooms.read'
const local='app.rooms'
interface LocalRead { roomId:string,membershipId:string,seq:number,atEnd?:{readSeq:number,unread:number} }
interface Draft { text:string,scroll?:number,anchor?:{seq:number,offset:number} }
interface Content { attachment?:FileDescriptor; assignment?:string; delegation?:Delegation; relay?:{version:1,digest:string} }
interface Creation {original?:DefaultAgent,commit:(agent:Agent)=>void}
interface BackupInput {
  conversationId:string
  taskId:string
  version:string
  filename:string
  bytes:Buffer
  deliveryId:string
  retentionDays?:number
}
interface BackupEnvelope {
  type:'delivery.backup'
  conversationId:string
  taskId:string
  file:FileDescriptor
  expiry?:BackupExpiry
}
function summary(file:FileDescriptor) {
  const {id,name,size,version}=file
  return {id,name,size,version}
}
function backupKey(accountId:string,conversationId:string,taskId:string,deliveryId:string) {
  return 'backup.'+digest(JSON.stringify([accountId,conversationId,taskId,deliveryId]))
}
function fileName(value:unknown) {
  const name=string(value,255)
  if(basename(name)!==name||/[\\/:]/.test(name)||name==='.'||name==='..')throw new UserError('文件名无效')
  return name
}
export const isProject=(r:{kind:string})=>r.kind==='project'||r.kind==='task'
export function attachmentDescriptor(m:PlainMessage) {
  const d=(m.data as Content|undefined)?.attachment
  return d?.kind==='attachment' && d.ownerId===m.senderId && d.conversationId===m.conversationId &&
    m.attachmentIds?.includes(d.id) ? d : undefined
}

export class Rooms {
  readonly client:SyncClient
  readonly files:FileTransfers
  readonly accountId:string
  readonly #key:Buffer
  readonly #sending=new Map<string,Promise<PlainMessage>>()
  state:ChatState
  activeId?:string
  constructor(client:SyncClient,state:ChatState,key:Buffer) {
    this.client=client
    this.state=state
    this.accountId=client.session.accountId
    this.#key=key
    const ctx=['transfer',this.accountId,client.session.deviceId,client.session.identityVersion]
    this.files=new FileTransfers(client.store,{accountId:this.accountId,call:client.call,
      localSecrets:{wrap:v=>seal(key,ctx,v),unwrap:v=>open<string>(key,ctx,v)}})
    this.activeId=this.client.store.get<string>(local,'active')
    this.update(state)
  }

  update(state:ChatState) {
    this.state=state
    if(!state.conversations.some(r=>r.id===this.activeId)){
      this.activeId=state.conversations.filter(r=>!r.archived&&!r.parentId).sort((a,b)=>b.updatedAt-a.updatedAt)[0]?.id
    }
  }
  room(roomId:unknown):ConversationView {
    const key=id(roomId)
    const target=this.state.conversations.find(r=>r.id===key)
    if(!target)throw new UserError('会话不存在，或已不在可见范围内')
    return target
  }

  async focus(roomId:string) {
    const r=this.room(roomId)
    await this.client.sync(r.id)
    this.focusLocal(r.id)
  }

  focusLocal(roomId:string) {
    const r=this.room(roomId)
    this.activeId=r.id
    this.client.store.set(local,'active',r.id)
  }

  page(input:Input):{messages:Message[],hasMore:boolean} {
    const room=this.room(input.conversationId)
    if(this.client.session.accountId!==this.accountId||!room.memberIds.includes(this.accountId)){
      throw new UserError('会话权限已改变，请重新打开')
    }
    const before=integer(input.beforeSeq,1)
    const limit=input.limit===undefined?100:integer(input.limit,1,500)
    const {messages,hasMore}=this.client.page(room,before,limit)
    return {messages:messages.map(m=>this.projectMessage(m)),hasMore}
  }

  #draftKey(r:ConversationView) { return JSON.stringify([r.id,r.membershipId]) }
  viewKey(r:ConversationView) { return digest(this.#draftKey(r)) }
  /** Keep the server watermark intact until the server confirms the receipt. */
  read(r:ConversationView,seq:number) {
    if(this.accountId!==this.client.session.accountId||!r.memberIds.includes(this.accountId)||
       r.staleMemberIds?.includes(this.accountId)||this.room(r.id).membershipId!==r.membershipId)
      throw new UserError('会话成员资格已变化，请重新打开')
    const visible=this.client.visibleSeq(r)
    if(!Number.isSafeInteger(seq)||seq<0||seq>visible||
       seq<visible&&seq>this.client.cursor(r.id)&&!this.client.recent(r.id,Math.min(visible-seq+1,500)).some(m=>m.seq===seq))
      throw new UserError('已读位置超出当前记录，请稍后重试')
    const key=this.viewKey(r)
    if(seq>r.readSeq)this.client.store.transaction(()=>{
      const saved=this.client.getSecret<LocalRead>(localReads,key)
      if(!saved||seq>saved.seq)this.client.setSecret(localReads,key,{roomId:r.id,membershipId:r.membershipId,seq,
        ...(seq===r.lastSeq&&{atEnd:{readSeq:r.readSeq,unread:r.unread}})})
    })
    return {unread:this.#unread(r,key)}
  }
  resumeReads(receipts:ReadReceipts) {
    if(this.accountId!==this.client.session.accountId)return
    const keys=this.client.secretKeys(localReads)
    if(!keys.length)return
    const rooms=new Map(this.state.conversations.map(r=>[r.id,r]))
    const pending:LocalRead[]=[]
    this.client.store.transaction(()=>{
      for(const key of keys){
        const saved=this.client.getSecret<LocalRead>(localReads,key)
        if(!saved)continue
        const r=rooms.get(saved.roomId)
        if(!r||r.membershipId!==saved.membershipId||!r.memberIds.includes(this.accountId)||
           r.staleMemberIds?.includes(this.accountId)||r.readSeq>=saved.seq){
          this.client.deleteSecret(localReads,key)
        }else if(this.client.visibleSeq(r)>=saved.seq)pending.push(saved)
      }
    })
    // Receipt microtasks must not inherit the completed transaction's scope.
    for(const r of pending){
      receipts.push(r.roomId,r.membershipId,r.seq)
      // A failed send may already be queued at exactly this position.
      receipts.wake(r.roomId)
    }
  }
  #unread(r:ConversationView,key:string) {
    if(!r.unread||r.staleMemberIds?.includes(this.accountId))return r.unread
    const saved=this.client.getSecret<LocalRead>(localReads,key)
    if(!saved||saved.seq<=r.readSeq||saved.seq>this.client.visibleSeq(r))return r.unread
    if(saved.seq>=r.lastSeq)return 0
    // If the server watermark hasn't moved, the count delta is exact even
    // before downloading the new messages or after a long disconnection.
    if(saved.atEnd?.readSeq===r.readSeq&&saved.atEnd.unread<=r.unread)return r.unread-saved.atEnd.unread
    // Own human messages and private history imports never raised a badge.
    // Keep unknown rows as potentially unread while a missing page catches up.
    const remaining=r.lastSeq-saved.seq
    const silent=this.client.recent(r.id,Math.min(remaining,500)).filter(m=>m.seq>saved.seq&&m.seq<=r.lastSeq&&
      (m.mode==='history'||!m.agentId&&m.senderId===this.accountId))
    return Math.min(r.unread,remaining-silent.length)
  }
  #draft(r:ConversationView):Draft {
    const key=this.#draftKey(r)
    const value=this.client.store.get<string>(drafts,key)
    return value?open<Draft>(this.#key,[drafts,this.accountId,key],value):{text:''}
  }
  saveDraft(input:Input){
    const r=this.room(input.conversationId)
    const key=this.#draftKey(r)
    const text=string(input.text,100000,true)
    const previous=this.#draft(r)
    const scroll=input.scroll===undefined?previous.scroll:integer(Math.round(Number(input.scroll)),0)
    let anchor=previous.anchor
    if(input.anchor===null)anchor=undefined
    else if(input.anchor!==undefined){
      const a=record(input.anchor)
      anchor={seq:integer(a.seq,1),offset:integer(Math.round(Number(a.offset)),-1000000,1000000)}
    }
    this.client.store.set(drafts,key,seal(this.#key,[drafts,this.accountId,key],{text,scroll,anchor}))
  }
  view(r:ConversationView):Conversation {
    const viewKey=this.viewKey(r)
    const draft=this.#draft(r)
    const last=this.client.latest(r.id)
    const announcement=r.announcementId?this.client.cachedAnnouncement(r.id,r.announcementId)?.text:undefined
    const bot=r.kind==='ai'?this.state.agents.find(a=>a.id===r.agentIds[0]):undefined
    return {id:r.id,kind:r.kind,lastSeq:r.lastSeq,title:bot?agentName(bot,this.accountId):r.title,ownerId:r.ownerId,
      memberIds:r.memberIds,agentIds:r.agentIds,parentId:r.parentId,managerId:r.managerId,asAgentId:r.asAgentId,
      ...(r.staleMemberIds?.includes(this.accountId)&&{viewerMembershipStale:true as const}),
      ...(!last&&r.lastSeq>0&&!r.staleMemberIds?.length&&{historyPending:true as const}),
      managerRoleId:r.managerRoleId,managerGeneration:r.managerGeneration,
      creatorAgentId:r.creatorAgentId,
      members:r.members.map(({accountId,username,asAgentId})=>({accountId,username,asAgentId})),archived:r.archived,unread:this.#unread(r,viewKey),
      announcement,revision:r.revision,lastText:(last?.text??'').slice(0,120),lastAt:last?.createdAt??r.updatedAt,
      viewKey,draft:draft.text,scroll:draft.scroll,anchor:draft.anchor}
  }
  projectMessage(m:PlainMessage):Message {
    const a=m.agentId?this.state.agents.find(bot=>bot.id===m.agentId):undefined
    const room=m.agentId?this.state.conversations.find(r=>r.id===m.conversationId):undefined
    const manager=m.agentId&&room&&m.senderId===room.ownerId&&
      (room.managerId===m.agentId||room.previousManagerIds?.includes(m.agentId))
    const label=a??(manager?this.state.agents.find(bot=>bot.id===room.managerId&&bot.manager):undefined)
    const assignment=(m.data as Content|undefined)?.assignment
    const file=attachmentDescriptor(m)
    return {id:m.id,conversationId:m.conversationId,senderId:m.senderId,senderName:label?agentName(label,this.accountId):m.senderName,
      ...(m.senderId===this.accountId&&!m.agentId&&m.mode==='message'&&m.status==='sent'&&{clientId:m.clientId}),
      role:label?.role,...(manager&&{manager:true}),text:m.text,createdAt:m.createdAt,seq:m.seq,agentId:m.agentId,replyTo:m.replyTo,
      ...(m.mode==='forward'&&{forwarded:true}),
      assigneeId:!a&&typeof assignment==='string'?assignment:undefined,
      mine:m.senderId===this.accountId&&!m.agentId,status:m.status==='sent'?'sent':m.status==='queued'?(m.mode==='history'?'syncing':'pending'):'checking',
      ...(file&&{attachment:{name:file.name,id:file.id,size:file.size}})}
  }

  /** Resolve evidence from our own authenticated history, never the UI's quoted text. */
  deliveredMessage(room:ConversationView,messageId:unknown) {
    const key=id(messageId)
    let before=Number.MAX_SAFE_INTEGER
    for(;;){
      const page=this.client.page(room,before,100)
      const m=page.messages.find(row=>row.id===key)
      if(m&&m.status==='sent'&&m.conversationId===room.id)return m
      const oldest=page.messages[0]?.seq
      if(!page.hasMore||!oldest||oldest>=before)throw new UserError('没有找到可核对的群内发言，请同步后再试。')
      before=oldest
    }
  }

  publicSource(room:ConversationView,messageId:unknown) {
    const m=this.deliveredMessage(room,messageId)
    if(m.mode!=='message'||m.agentId||m.attachmentIds?.length||
      (m.data as Content|undefined)?.assignment||!m.text.trim()||
      !room.members.some(member=>member.accountId===m.senderId&&!member.asAgentId))
      throw new UserError('请选用本群现任真人成员已送达的普通文字发言。')
    return {id:m.id,authorId:m.senderId,text:m.text,createdAt:m.createdAt}
  }

  #creatingProjects=0

  /** A directory notification may arrive between the server commit and the
   * creator learning the room ID. Keep newly discovered projects out of the
   * scheduler until their local goal has been associated with that receipt. */
  readyDirectory(state:ChatState):ChatState {
    if(!this.#creatingProjects)return state
    const known=new Set(this.state.conversations.map(room=>room.id))
    return {...state,conversations:state.conversations.filter(room=>
      !isProject(room)||room.ownerId!==this.accountId||known.has(room.id))}
  }

  async create(input:Input){
    const project=input.kind==='project'||input.kind==='task'
    if(project)this.#creatingProjects++
    try{return await this.#createRoom(input)}
    finally{if(project)this.#creatingProjects--}
  }
  async #createRoom(input:Input){
    const kind=choice(input.kind,['direct','ai','agent','group','project','task'])
    const people=list(input.memberIds??[]),agents=list(input.agentIds??[])
    const goal=input.goal&&(kind==='project'||kind==='task')?string(input.goal,16000):undefined
    const delegation=input.creatorAgentId!==undefined||input.creatorConfirmed!==undefined||input.parentRevision!==undefined
      ? {creatorAgentId:id(input.creatorAgentId),creatorConfirmed:bool(input.creatorConfirmed),
        parentRevision:integer(input.parentRevision,1),memoryHistory:bool(input.memoryHistory)}
      : undefined
    const room=await this.client.call<ConversationView>('chat.create',{
      kind,memberIds:people,agentIds:agents,requestId:id(delegation?input.requestId:input.requestId??randomUUID()),
      ...delegation,
      ...(kind==='task'&&{parentId:id(input.parentId)}),
      ...(['group','project','task'].includes(kind)&&{title:string(input.title,128)}),
    })
    if(room.kind!==kind||!room.id||!room.membershipId||room.asAgentId||!room.memberIds.includes(this.accountId)||
      !room.members.some(m=>m.accountId===this.accountId&&!m.asAgentId)||
      kind==='direct'&&(!people.some(uid=>uid!==this.accountId&&room.memberIds.includes(uid))||room.memberIds.length!==2)||
      (kind==='ai'||kind==='agent')&&(room.agentIds.length!==agents.length||!agents.every(a=>room.agentIds.includes(a)))||
      (kind==='group'||isProject(room))&&room.ownerId!==this.accountId||
      kind==='task'&&room.parentId!==input.parentId)
      throw new UserError('请核对新会话的成员和所属项目')
    if(goal&&isProject(room)&&room.ownerId===this.accountId&&!this.client.store.get('app.group.goal',room.id)){
      this.client.store.set('app.group.goal',room.id,goal)
    }
    if(!goal&&isProject(room)&&room.ownerId===this.accountId){
      // Only the creating device knows whether the owner chose the default.
      this.client.store.set('app.group.defaultGoal',room.id,room.membershipId)
    }
    return room
  }
  hasInitialGoal(conversationId:string){
    return !!this.client.store.get<string>('app.group.goal',conversationId)||
      this.client.store.get<string>('app.group.defaultGoal',conversationId)===this.room(conversationId).membershipId
  }
  async searchFriend(p:Input):Promise<FriendSearchResult>{
    const username=string(p.username,128).trim()
    const match=await this.client.call<FriendSearchResult>('chat.searchFriend',{username})
    if(match.status==='notFound')return {status:'notFound'}
    const status=choice(match.status,['self','friend','incoming','outgoing','available'])
    return {status,accountId:id(match.accountId),username:string(match.username,128),
      ...(status==='incoming'&&{requestId:id(match.requestId)})}
  }
  async requestFriend(p:Input):Promise<FriendSearchResult>{
    if(p.accountId!==undefined&&p.username!==undefined)throw new UserError('请选择一个好友申请对象')
    const target=p.accountId===undefined?{username:string(p.username,128).trim()}:{accountId:id(p.accountId)}
    const row=await this.client.call<ChatRequest>('chat.request',target)
    const incoming=row.to.accountId===this.accountId
    const {accountId,username}=incoming?row.from:row.to
    if(row.status==='accepted')return {status:'friend',accountId,username}
    if(row.status!=='pending')throw new UserError('好友申请已失效，请重新搜索')
    return incoming?{status:'incoming',accountId,username,requestId:row.id}:{status:'outgoing',accountId,username}
  }
  async #createActor(action:string,p:Input,local?:Creation,live=()=>true) {
    const req=id(p.requestId??randomUUID())
    const template=action==='agent.create'&&p.templateId!==undefined?local?.original??defaultAgent(id(p.templateId)):undefined
    if(p.templateId!==undefined&&(!template||p.role!==template.role))throw new UserError('请核对所选模板和岗位')
    const agent=await this.client.call<ChatAgent>(action==='agent.create'?'chat.createAgent':'chat.copyAgent',{
      requestId:req,shared:bool(p.shared??false),...(p.name!==undefined&&{name:string(p.name,64)}),
      ...(template&&{templateId:template.id}),
      ...(action==='agent.create'?{role:string(p.role??'助手',128)}:{agentId:id(p.agentId)})})
    if(!live()||agent.ownerId!==this.accountId||agent.manager||!agent.id)throw new UserError('智能体所属账号已变化')
    local?.commit(agent)
    // Both operations deduplicate on the original click. A lost second
    // receipt can be retried without creating another card.
    const room=await this.create({kind:'ai',agentIds:[agent.id],requestId:digest('private:'+req)})
    if(!live()||room.kind!=='ai'||room.asAgentId||room.ownerId!==this.accountId||room.memberIds.length!==1||
      room.memberIds[0]!==this.accountId||room.agentIds.length!==1||room.agentIds[0]!==agent.id)
      throw new UserError('智能体会话未确认，请同步后重试')
    return {room,agent}
  }

  #changeRoom(action:string,p:Input,r:ConversationView){
    const call=this.client.call
    if(action==='group.member'){
      if((p.agentId===undefined)===(p.accountId===undefined))throw new UserError('请指定一名群成员')
      return call<ConversationView>(bool(p.remove)?'chat.remove':'chat.invite',{conversationId:r.id,revision:r.revision,membershipId:r.membershipId,
        ...(p.agentId!==undefined?{agentId:id(p.agentId)}:{accountId:id(p.accountId)}),memoryHistory:p.memoryHistory===true})
    }
    if(action==='group.announce')return call<ConversationView>('chat.announce',{conversationId:r.id,revision:r.revision,membershipId:r.membershipId,
      requestId:id(p.requestId??randomUUID()),messageId:p.messageId===null?null:id(p.messageId)})
    if(action==='archive')return call<ConversationView>('chat.archive',{conversationId:r.id,archived:bool(p.archived),
      revision:r.revision,membershipId:r.membershipId})
    throw new UserError('不支持的会话操作')
  }

  /** Only the server's single-room receipt can update membership. Local
   * render requests carry the admission the user was looking at, never a
   * replacement directory, a new grant or an instruction to change focus. */
  async changeDirectory(action:string,p:Input,live:()=>boolean,local?:Creation) {
    let next:ConversationView
    let card:ChatAgent|undefined
    if(action==='create'){
      id(p.requestId)
      next=await this.create(p)
      if(!live())throw new UserError('账号已切换')
      if(isProject(next)){
        // chat.create includes the manager ID, but only chat.state returns
        // its actual card. Never construct one from a user-provided name.
        const receipt=next
        const state=await this.client.call<ChatState>('chat.state',{})
        const confirmed=state.conversations.find(r=>r.id===receipt.id)
        const manager=state.agents.find(a=>a.id===receipt.managerId)
        if(!confirmed||confirmed.kind!==receipt.kind||confirmed.ownerId!==this.accountId||
          confirmed.asAgentId||confirmed.staleMemberIds?.includes(this.accountId)||
          confirmed.membershipId!==receipt.membershipId||confirmed.revision!==receipt.revision||
          confirmed.parentId!==receipt.parentId||confirmed.managerId!==receipt.managerId||
          confirmed.managerGeneration!==receipt.managerGeneration||
          !manager?.manager||manager.shared||manager.ownerId!==this.accountId||!confirmed.agentIds.includes(manager.id))
          throw new UserError('项目已创建，管理员或成员信息有变化，请刷新后核对')
        next=confirmed
        card=manager
      }
    }else if(action==='agent.create'||action==='agent.copy'){
      id(p.requestId)
      const {room,agent}=await this.#createActor(action,p,local,live)
      next=room
      card=agent
    }else{
      const room=this.room(p.conversationId)
      if(room.revision!==p.revision||this.viewKey(room)!==p.viewKey||room.staleMemberIds?.includes(this.accountId)||
        action!=='archive'&&(room.ownerId!==this.accountId||room.asAgentId||room.kind!=='group'&&!isProject(room)))
        throw new UserError('群成员或会话权限已变化，请重新打开后核对')
      next=await this.#changeRoom(action,p,room)
      if(!live()||next.id!==room.id||next.kind!==room.kind||next.ownerId!==room.ownerId||
        next.membershipId!==room.membershipId||next.revision<room.revision)
        throw new UserError('操作回执与当前会话不一致，请同步后核对')
      if(action==='group.member'&&
        (p.agentId!==undefined?next.agentIds.includes(id(p.agentId)):next.memberIds.includes(id(p.accountId)))===p.remove)
        throw new UserError('成员变更尚未确认，请刷新群成员后核对')
      if(action==='archive'&&next.archived!==p.archived||
        action==='group.announce'&&(next.announcementId??null)!==p.messageId)
        throw new UserError('会话设置尚未确认，请刷新后核对')
    }
    if(!live()||this.accountId!==this.client.session.accountId)throw new UserError('账号已切换')
    const current=this.state.conversations.find(r=>r.id===next.id)
    if((!current&&!card&&action!=='create')||current&&(current.membershipId!==next.membershipId||current.revision>next.revision))
      throw new UserError('会话已变化，请重新核对')
    // The list has aggregate and identity fields absent from a mutation
    // receipt. Do not forget a stale identity or undo a newer read marker.
    if(current){
      const stale=current.staleMemberIds?.filter(uid=>next.memberIds.includes(uid))
      next={...next,unreadSubgroups:current.unreadSubgroups,...(stale?.length&&{staleMemberIds:stale})}
      if(current.lastSeq>next.lastSeq||current.lastSeq===next.lastSeq&&current.readSeq>next.readSeq){
        if(current.lastSeq>next.lastSeq)next.archived=current.archived
        next.lastSeq=current.lastSeq
        next.readSeq=current.readSeq
        next.unread=current.unread
        next.updatedAt=Math.max(next.updatedAt,current.updatedAt)
      }
    }
    this.client.adoptRoomReceipt(next)
    const agents=card&&!this.state.agents.some(a=>a.id===card.id)?[...this.state.agents,card]:this.state.agents
    const conversations=[next,...this.state.conversations.filter(r=>r.id!==next.id)]
      .sort((a,b)=>b.updatedAt-a.updatedAt||a.id.localeCompare(b.id))
    this.state={...this.state,agents,conversations}
    return next
  }

  async directory(action:string,p:Input,local?:Creation):Promise<string|undefined> {
    const call=this.client.call
    if(action==='create')return (await this.create(p)).id
    if(action==='agent.create'||action==='agent.copy') {
      return (await this.#createActor(action,p,local)).room.id
    }
    if(action==='friend.respond')await call('chat.respond',{requestId:id(p.requestId),accept:bool(p.accept)})
    else if(action==='agent.grant')await call('chat.grantAgent',{agentId:id(p.agentId),accountId:id(p.accountId),mode:choice(p.mode,['chat','copy']),allow:bool(p.allow)})
    else if(action==='agent.link')await call('chat.requestAgent',{fromAgentId:id(p.fromAgentId),toAgentId:id(p.toAgentId)})
    else if(action==='agent.respond')await call('chat.respondAgent',{linkId:id(p.id),accept:bool(p.accept)})
    else if(action==='agent.revoke')await call('chat.revokeAgent',{linkId:id(p.id)})
    else if(action==='group.member'||action==='group.announce'||action==='archive'){
      await this.#changeRoom(action,p,this.room(p.conversationId))
    }else if(action==='collaboration.requestCreator'){
      const parent=this.room(p.conversationId)
      if(parent.kind!=='project'||parent.asAgentId||parent.ownerId!==this.accountId||
        parent.revision!==p.revision||parent.lastSeq!==p.expectedLastSeq)throw new UserError('请先核对项目群主、成员和最新计划')
      await call('chat.requestCreator',{...p,conversationId:parent.id,membershipId:parent.membershipId,
        requestId:id(p.requestId),title:string(p.title,128),agentId:id(p.agentId),taskId:id(p.taskId),
        materialVersion:string(p.materialVersion,128),modelId:string(p.modelId,128),payerId:id(p.payerId),
        expiresAt:integer(p.expiresAt),creatorConfirmed:bool(p.creatorConfirmed),invite:bool(p.invite),
        memoryHistory:bool(p.memoryHistory),materials:bool(p.materials),payment:bool(p.payment)})
    }else if(action==='collaboration.startTask'){
      const room=await call<ConversationView>('chat.startTask',{...p,id:id(p.id),requestId:id(p.requestId),
        creatorAgentId:id(p.creatorAgentId),cooperate:bool(p.cooperate),creatorConfirmed:bool(p.creatorConfirmed)})
      return room.id
    }else if(action==='collaboration.request'){
      const r=this.room(p.conversationId)
      await call('chat.requestCollaboration',{conversationId:r.id,revision:r.revision,agentId:id(p.agentId),taskId:id(p.taskId),
        materialVersion:string(p.materialVersion,128),modelId:string(p.modelId,128),payerId:id(p.payerId),
        expiresAt:integer(p.expiresAt),requestId:id(p.requestId??randomUUID()),duration:choice(p.duration??'once',['once','longTerm'])})
    }else if(action==='collaboration.authorize') {
      await call('chat.authorize',{id:id(p.id),approvals:record(p.approvals)})
    }else if(['collaboration.activate','collaboration.finish','collaboration.revoke'].includes(action)){
      await call('chat.'+action.split('.')[1],{id:id(p.id)})
    }else throw new UserError('不支持的会话操作')
    return undefined
  }

  #prepare(input:Input,offline:boolean) {
    const room=this.room(input.conversationId)
    const clientId=id(input.requestId)
    let text=string(input.text??'',100000,!!input.attachment)
    const data:Content={}
    const options:SendOptions={clientId,offline,expectedRevision:room.revision}
    if(input.replyTo)options.replyTo=id(input.replyTo)
    if(room.asAgentId)options.agentId=room.asAgentId
    if(room.kind==='agent'){
      const sender=this.state.agents.find(a=>room.agentIds.includes(a.id)&&a.ownerId===this.accountId)
      if(!sender)throw new UserError('缺少明确的本机发言授权')
      options.agentId=sender.id
    }
    if(input.agentId&&isProject(room)){
      const target=id(input.agentId)
      if(!room.agentIds.includes(target))throw new UserError('指定的智能体不在当前群中')
      const actor=this.state.agents.find(a=>a.id===target)
      if(!actor||room.asAgentId)throw new UserError('不能转派本次协作，请由原派工方核对授权')
      if(actor.manager||room.managerId===target)throw new UserError('管理员负责协调，请选择执行成员接收派工')
      if(actor.ownerId!==this.accountId){
        if(input.attachment)throw new UserError('外部委托仅可提供已授权版本的文字摘录，请移除附件')
        const terms=delegationFor(this.state,room,target)
        if(!terms||room.ownerId!==this.accountId)throw new UserError('请先取得有效的任务、材料、模型和付款授权')
        data.delegation=terms
        attachRelayDisclosure(data,input,terms,actor.ownerId,text)
      }
      data.assignment=target
    }
    if(input.attachment) {
      const item=record(input.attachment),name=fileName(item.name)
      const bytes=Buffer.from(string(item.base64,17*1024*1024,true),'base64')
      if(bytes.length>12*1024*1024||bytes.toString('base64')!==item.base64)throw new UserError('请选择不超过 12 MiB 的完整文件')
      const fingerprint=createHash('sha256').update(bytes).digest('hex')
      const key=JSON.stringify([room.id,clientId])
      const stage=this.client.store.transaction(()=>{
        const existing=this.client.store.get<{id:string,revision:number}>('app.uploads',key)
        if(existing)return existing
        const file=this.files.stageAttachment({conversationId:room.id,name,bytes,revision:room.revision})
        const created={id:file.id,revision:room.revision}
        this.client.store.set('app.uploads',key,created)
        return created
      })
      data.attachment=this.files.descriptor(stage.id)
      if(data.attachment.sha256!==fingerprint||data.attachment.name!==name||stage.revision!==room.revision){
        throw new UserError('附件版本或接收范围已变化，请重新发送')
      }
      // Persist the encrypted draft before the first file request. If the
      // connection drops mid-upload it remains selectable in the same outbox.
      options.offline=true
      options.attachmentIds=[stage.id]
      if(!text.trim())text='[附件] '+name
    }
    if(Object.keys(data).length)options.data=data
    return {room,clientId,text,options,data}
  }

  /** Called inside the transaction which records the original compose intent.
   * A duplicate local receipt must never clear the next draft. */
  enqueue(input:Input) {
    const {room,text,options}=this.#prepare(input,true)
    const result=this.client.enqueue(room,text,options)
    if(result.created)this.saveDraft({conversationId:room.id,text:''})
    return result
  }

  async send(input:Input,offline:boolean) {
    const {room,clientId,text,options,data}=this.#prepare(input,offline)
    const m=await this.client.send(room.id,text,options)
    this.saveDraft({conversationId:room.id,text:''})
    if(data.attachment&&!offline&&m.status!=='sent')return this.sendQueued(clientId)
    return m
  }
  checkAssignment(m:PlainMessage) {
    const room=this.room(m.conversationId)
    const data=m.data as Content|undefined
    const target=data?.assignment
    const error=new UserError('请核对派工、协作、成员或授权后重新发送')
    if(!isProject(room)||room.ownerId!==this.accountId||room.asAgentId||room.staleMemberIds?.length||
      m.senderId!==this.accountId||m.agentId||!data||typeof target!=='string'||!target||!room.agentIds.includes(target))throw error
    const actor=this.state.agents.find(a=>a.id===target)
    if(!actor||actor.manager||room.managerId===target)throw error
    const original=data.delegation
    if(actor.ownerId===this.accountId){
      if(original!==undefined||data.relay!==undefined)throw error
      return
    }
    if(data.attachment!==undefined||m.attachmentIds?.length||!original)throw error
    const terms=delegationFor(this.state,room,target)
    const fields=['grantId','taskId','materialVersion','modelId','payerId'] as const
    if(!terms||fields.some(key=>typeof terms[key]!=='string'||!terms[key]||terms[key]!==original[key]))throw error
    checkRelayDisclosure(data,terms,actor.ownerId,m.text)
  }
  #queuedFile(message:PlainMessage) {
    const file=attachmentDescriptor(message)
    if(!file||message.attachmentIds?.length!==1)throw new UserError('请重新选择原附件')
    const local=this.files.descriptor(file.id)
    if(local.manifestHash!==file.manifestHash||local.conversationId!==file.conversationId||
      local.version!==file.version||local.sha256!==file.sha256||local.key!==file.key){
      throw new UserError('所选附件已改变，请重新发送')
    }
    return file
  }
  editBlocked(m:PlainMessage) {
    const data=m.data as Content|undefined
    if(m.mode==='forward')return '修改转发摘要需回到原消息重新确认披露'
    if(m.agentId)return '修改代发内容需回到原会话重新确认发言身份'
    if(data?.delegation||data?.relay)return '修改外部委托需回到原会话重新授权'
    if(this.#sending.has(m.clientId)||!this.client.canEditQueued(m.clientId))return '已发起过发送，请按原编号核对回执'
  }
  /** Called inside the same transaction that replaces the host's send intent. */
  editQueued(m:PlainMessage,input:Input) {
    const blocked=this.editBlocked(m)
    if(blocked)throw new UserError(blocked)
    const target=(m.data as Content|undefined)?.assignment
    if(input.confirmAssigneeId!==target)throw new UserError('请重新确认原执行者和本次派工内容')
    const file=m.attachmentIds?.length?this.#queuedFile(m):undefined
    const text=string(input.text,100000,!!file&&!target)
    const content=text.trim()?text:'[附件] '+file!.name
    if(content===m.text)throw new UserError('请先修改待发内容')
    const next=this.client.editQueued(m.clientId,content)
    if(file){
      const old=JSON.stringify([m.conversationId,m.clientId])
      const stage=this.client.store.get<{id:string,revision:number}>('app.uploads',old)
      if(stage?.id!==file.id||stage.revision!==this.room(m.conversationId).revision){
        throw new UserError('附件版本或接收范围已变化，请重新选择原附件')
      }
      this.client.store.set('app.uploads',JSON.stringify([m.conversationId,next.clientId]),stage)
      this.client.store.delete('app.uploads',old)
    }
    return next.clientId
  }
  async sendQueued(clientId:string,signal?:AbortSignal):Promise<PlainMessage> {
    const key=id(clientId)
    const running=this.#sending.get(key)
    if(running)return running
    const upload=this.#sendQueued(key,signal)
    this.#sending.set(key,upload)
    try{return await upload}
    finally{this.#sending.delete(key)}
  }
  async #sendQueued(key:string,signal?:AbortSignal) {
    const message=this.client.localPost(key)
    // Unknown messages must reconcile their original receipt first, even
    // if the selected local attachment is no longer available.
    if(message?.status==='queued'&&message.attachmentIds?.length){
      this.room(message.conversationId)
      const file=this.#queuedFile(message)
      await this.files.upload(file.id,{confirmed:true})
    }
    signal?.throwIfAborted()
    return this.client.sendQueued(key,signal)
  }
  discard(clientId:string) {
    const key=id(clientId)
    if(this.#sending.has(key))throw new UserError('消息正在发送，请先核对回执')
    return this.client.store.transaction(()=>{
      const message=this.client.outbox().find(m=>m.clientId===key)
      if(!message||!this.client.discard(key))return false
      const file=attachmentDescriptor(message)
      if(file){
        this.files.discardStage(file.id)
        this.client.store.delete('app.uploads',JSON.stringify([message.conversationId,key]))
      }
      return true
    })
  }
  /** Host only. The account-private envelope binds this file to one delivery, not just a name. */
  async backupRecords() {
    const files=new Map<string,BackupEnvelope & {senderDeviceId?:string}>()
    for(const m of await this.client.syncPrivate()){
      const data=m.data as BackupEnvelope|undefined
      if(m.status!=='sent'||m.mode!=='history'||m.senderId!==this.accountId||data?.type!=='delivery.backup')continue
      const file=data.file
      if(typeof data.conversationId==='string'&&typeof data.taskId==='string'&&
        file?.kind==='backup'&&file.ownerId===this.accountId&&file.deliveryId&&
        m.clientId===backupKey(this.accountId,data.conversationId,data.taskId,file.deliveryId)){
        files.set(m.clientId,{...data,senderDeviceId:m.senderDeviceId})
      }
    }
    return files
  }
  /** Called only for the immutable bytes named by a successful local delivery
   * receipt and the user's explicit backup selection. Never back up a path. */
  async backup(input:BackupInput) {
    const room=this.room(input.conversationId)
    const owner=(r:ConversationView)=>isProject(r)&&r.ownerId===this.accountId&&!r.asAgentId
    if(!owner(room))throw new UserError('只有项目群主可以备份正式成果')
    const conversationId=room.id,taskId=id(input.taskId),deliveryId=string(input.deliveryId)
    const version=string(input.version),name=fileName(basename(safePath(input.filename))),bytes=Buffer.from(input.bytes)
    const sha256=createHash('sha256').update(bytes).digest('hex')
    if(/^[a-f0-9]{64}$/.test(version)&&version!==sha256)throw new UserError('备份内容与正式交付版本不符')
    const key=backupKey(this.accountId,conversationId,taskId,deliveryId)
    const verify=(d:FileDescriptor)=>{
      if(d.kind!=='backup'||d.deliveryId!==deliveryId||d.version!==version||d.name!==name||d.sha256!==sha256){
        throw new UserError('交付记录绑定的文件已更改，请为修订稿重新确认备份')
      }
    }
    const latest=await this.client.call<ConversationView>('chat.room',{conversationId})
    if(!owner(latest)||latest.membershipId!==room.membershipId)throw new UserError('项目权限已变化，请重新核实')
    const known=(await this.backupRecords()).get(key)?.file
    if(known){
      verify(known)
      await this.client.call('files.inspect',{id:known.id})
      return summary(known)
    }
    const fileId=this.client.store.transaction(()=>{
      const saved=this.client.store.get<string>('app.delivery.upload',key)
      if(saved)return saved
      const staged=this.files.stageBackup({deliveryId,version,name,bytes,sha256,selected:true})
      this.client.store.set('app.delivery.upload',key,staged.id)
      return staged.id
    })
    verify(this.files.descriptor(fileId))
    const file=await this.files.upload(fileId,{confirmed:true})
    const data:BackupEnvelope={type:'delivery.backup',conversationId,taskId,file}
    if(input.retentionDays!==undefined){
      data.expiry=backupExpiry(this.client.store,room.membershipId,conversationId,taskId,file,input.retentionDays)
    }
    const result=await this.client.savePrivate(key,'正式成果备份',data)
    if(result.status!=='sent')throw new UserError('本地交付已保留，备份目录等待云端确认')
    return summary(file)
  }
  async backups() {
    const items=[]
    for(const {file} of (await this.backupRecords()).values()){
      try{
        await this.client.call('files.inspect',{id:file.id})
        items.push(summary(file))
      }catch(error){
        if(!(error instanceof Error)||error.message!=='FILES_FORBIDDEN')throw error
      }
    }
    return items
  }
  async downloadBackup(fileId:string) {
    const key=id(fileId)
    const file=[...(await this.backupRecords()).values()].find(row=>row.file.id===key)?.file
    if(!file)throw new UserError('当前账号没有这份正式成果的备份')
    const bytes=await this.files.download(file)
    return {name:fileName(file.name),base64:bytes.toString('base64')}
  }
  async download(p:Input) {
    const r=this.room(p.conversationId)
    const key=id(p.id)
    const message=this.client.messages(r.id).find(m=>attachmentDescriptor(m)?.id===key&&
      (p.messageId===undefined||m.id===p.messageId))
    if(!message)throw new UserError('附件已不可用，请核对原消息权限')
    const file=attachmentDescriptor(message)!
    if(p.version!==undefined&&p.version!==file.version)throw new UserError('附件版本已变化，请核对原消息')
    const bytes=await this.files.download(file,{messageId:message.id})
    return {name:fileName(file.name),base64:bytes.toString('base64')}
  }
}
